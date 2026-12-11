#!/usr/bin/env node

import process from "node:process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  helpText,
  parseCliArgs,
  VERSION,
  type CliOptions,
  type Provider,
} from "./cli-options.js";
import { createEventRenderer, createJsonEventWriter } from "./render.js";
import { welcome } from "./tui/welcome.js";
import { formatFooterIdentity, permissionModeLabel } from "./tui/chrome.js";
import { fitLine, fitLineTail, terminalText, displayWidth } from "./tui/text.js";
import { createLiveRegion, terminalWidth } from "./tui/live.js";
import { terminalColorEnabled, terminalTrueColorEnabled, useTui } from "./tui/selection.js";
import { runRepl } from "./repl.js";
import { AgentSession } from "./session.js";
import { createLocalSession } from "./cli-runtime.js";
import {
  defaultSessionHome,
  FileSessionStore,
  type SessionStore,
} from "./session-store.js";
import { killTrackedChildren } from "./shell/process.js";
import { killTrackedDockerContainers } from "./shell/docker.js";
import { ShellApprovalGate } from "./shell/approval.js";
import { initialPermissionMode, PermissionPolicy } from "./permissions.js";
import { decideTrust } from "./extensions/decide-trust.js";
import { discoverExtensions } from "./extensions/discover.js";
import { loadExtensions } from "./extensions/loader.js";
import { TrustStore } from "./extensions/trust.js";
import type { ExtensionRegistry } from "./extensions/registry.js";
import type { RegisteredCommand } from "./extensions/api.js";
import { BUILT_IN_COMMANDS, LEGACY_COMMAND_ALIASES } from "./repl.js";
import { SessionServer, SocketInUseError } from "./remote/server.js";
import { RemoteSession } from "./remote/client.js";
import {
  listServers,
  resolveSocketTarget,
  socketPathFor,
  SocketPathTooLongError,
} from "./remote/socket-path.js";
import { runRemoteRepl } from "./remote/repl.js";
import type { Message } from "./messages.js";
import { createConfiguredClient, defaultCredentialResolver } from "./providers/client.js";
import { DeferredLLMClient } from "./providers/deferred-client.js";
import { InteractiveProvider } from "./providers/interactive.js";
import { defaultProviderRegistry } from "./providers/registry.js";
import { DeepSeekSearchBackend, webSearchProviderName } from "./websearch/backend.js";

const EXIT_INTERRUPTED = 130;

/**
 * Detached commands outlive this process, so they are killed whenever it goes
 * away: a Ctrl+C that reaches the run aborts the tool, but a SIGTERM, a crash,
 * or a plain exit would otherwise leave a build running with nobody watching.
 *
 * Installed only when the shell is enabled. A run without it has no children to
 * clean up, and claiming SIGTERM would change its exit code for no reason.
 */
function installShellCleanup(): void {
  const cleanup = (): void => {
    killTrackedChildren();
    killTrackedDockerContainers();
  };
  process.on("exit", cleanup);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      cleanup();
      process.exit(EXIT_INTERRUPTED);
    });
  }
}

const BUILT_IN_TOOL_NAMES = [
  "list_files",
  "search_text",
  "read_file",
  "write_file",
  "edit_file",
  "apply_patch",
  "bash",
  "read_shell_output",
  "web_search",
  "question",
] as const;

/** Why --tui cannot run here, or undefined when it can. */
function tuiRefusal(
  options: CliOptions,
  interactive: boolean,
): string | undefined {
  if (options.serve) {
    return "--tui has nothing to draw with --serve: the server has no terminal of its own.";
  }
  if (options.json) {
    return "--tui and --json cannot be combined: one draws a region, the other emits a machine-readable stream.";
  }
  if (!interactive) {
    return "--tui only applies to an interactive session; a one-shot run has nothing to keep live.";
  }
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) {
    return "--tui needs a terminal on both stdin and stderr.";
  }
  if (process.env.TERM === "dumb") {
    return "--tui cannot run with TERM=dumb; remove --tui or unset TERM.";
  }
  return undefined;
}

/** Check project trust before importing any extension code. */
async function setupExtensions(
  options: CliOptions,
  cwd: string,
): Promise<ExtensionRegistry | undefined> {
  if (!options.extensions) {
    return undefined;
  }

  const store = new TrustStore();
  let trusted = false;
  try {
    const outcome = await decideTrust({
      cwd,
      store,
      stderr: process.stderr,
      ...(process.stdin.isTTY === true ? { input: process.stdin } : {}),
      listExtensions: async () =>
        (await discoverExtensions({ cwd, includeProject: true })).
          filter((extension) => extension.origin === "project").
          map((extension) => extension.path),
    });
    trusted = outcome.trusted;
  } catch (error: unknown) {
    // A broken trust file must not stop chivgent; it means "not trusted".
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message} Project extensions are not loaded.\n`);
  }

  const discovered = await discoverExtensions({ cwd, includeProject: trusted });
  if (discovered.length === 0) {
    return undefined;
  }

  const { registry } = await loadExtensions(discovered, {
    reservedToolNames: [...BUILT_IN_TOOL_NAMES],
    reservedCommandNames: [...BUILT_IN_COMMANDS, ...LEGACY_COMMAND_ALIASES],
    onWarning: (message) => process.stderr.write(`extension: ${message}\n`),
  });
  return registry;
}

/**
 * A closed pipe (`chivgent … | head`) is a normal way to stop reading, not a
 * crash. Without this, streamed writes turn into an unhandled EPIPE.
 */
function ignoreBrokenPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      throw error;
    }
    process.exit(0);
  });
}

interface RestoredSession {
  readonly id?: string;
  readonly messages?: readonly Message[];
  readonly compaction?: import("./context/context-manager.js").AppliedCompaction;
  readonly promptCount?: number;
  readonly usage?: import("./providers/usage.js").UsageTotal;
  readonly title?: string;
  readonly planMode?: boolean;
  readonly resumed: boolean;
}

export async function main(argv: readonly string[]): Promise<number> {
  ignoreBrokenPipe(process.stdout);
  ignoreBrokenPipe(process.stderr);
  if (argv[0] === "update") {
    const { runUpdate } = await import("./update.js");
    return runUpdate(argv.slice(1), { version: VERSION });
  }
  const options = parseCliArgs(argv, process.env);
  if (options.help) {
    process.stdout.write(helpText());
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const cwd = process.cwd();
  const store = options.session
    ? new FileSessionStore(defaultSessionHome(process.env))
    : undefined;

  if (options.listSessions) {
    return listSessions(store ?? new FileSessionStore(), cwd);
  }

  if (options.forgetTrust) {
    return forgetTrust(cwd);
  }

  if (options.listServers) {
    return showServers();
  }

  if (options.connect !== undefined) {
    return connectToServer(options, options.connect);
  }

  const registry = await setupExtensions(options, cwd);

  if (options.listExtensions) {
    return describeExtensions(registry);
  }

  // A server takes its prompts from clients, so it needs neither a prompt on
  // the command line nor a terminal, and it must not consume stdin looking for
  // one.
  const prompt = options.serve
    ? undefined
    : (options.prompt ?? (await readPipedPrompt()));
  const interactive = prompt === undefined;
  if (!options.serve && interactive && process.stdin.isTTY !== true) {
    process.stderr.write("Missing prompt. Run chivgent --help for usage.\n");
    return 1;
  }

  const richTui = useTui({
    explicit: options.tui,
    simple: options.simple,
    interactive,
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    stderrIsTTY: process.stderr.isTTY === true,
    json: options.json,
    serve: options.serve,
    connect: options.connect !== undefined,
    term: process.env.TERM,
  });

  if (options.tui) {
    // Refused rather than quietly ignored: a switch that silently does nothing
    // makes a mistyped command look like it worked.
    const reason = tuiRefusal(options, interactive);
    if (reason !== undefined) {
      process.stderr.write(`${reason}\n`);
      return 1;
    }
  }

  const searchOptions = options.webSearch;
  let webSearchBackend: DeepSeekSearchBackend | undefined;
  if (searchOptions !== undefined && "provider" in searchOptions) {
    const resolver = defaultCredentialResolver(options.provider === "deepseek" ? options : {});
    const credential = await resolver.resolve(defaultProviderRegistry.get("deepseek"));
    if (credential === undefined) {
      process.stderr.write("DeepSeek Search needs a DeepSeek API key. Set DEEPSEEK_API_KEY or use /login deepseek and restart.\n");
      return 1;
    }
    webSearchBackend = new DeepSeekSearchBackend({ apiKey: credential.apiKey });
  }
  const webSearchName = webSearchBackend?.name ??
    (searchOptions !== undefined && "url" in searchOptions ? webSearchProviderName(searchOptions.url) : undefined);

  const configured = await createConfiguredClient(options);
  let signedOutMessage =
    typeof configured === "string" ? configured : undefined;
  if (signedOutMessage !== undefined && (!interactive || options.serve)) {
    process.stderr.write(`${signedOutMessage}\n`);
    return 1;
  }
  const llm = new DeferredLLMClient(
    signedOutMessage ?? "No API key configured. Run /login to add one.",
  );
  if (typeof configured !== "string") {
    llm.set(configured);
  }
  const automaticWebSearch = searchOptions === undefined && !options.noWebSearch && !options.serve
    ? () => llm.webSearchBackend
    : undefined;
  const webSearchConfig = {
    ...(webSearchBackend === undefined ? {} : { webSearchBackend }),
    ...(automaticWebSearch === undefined ? {} : { automaticWebSearch }),
  };

  const restored = await restoreSession(options, store, cwd);
  if (typeof restored === "string") {
    process.stderr.write(`${restored}\n`);
    return 1;
  }

  const initialMode = initialPermissionMode({
    interactive,
    tui: richTui,
    permissionMode: options.permissionMode,
    allowWrites: options.allowWrites,
    allowShell: options.allowShell,
    approveAllShell: options.approveAllShell,
    shellNetwork: options.shellNetwork,
  });
  const permissionPolicy = initialMode === undefined ? undefined : new PermissionPolicy(initialMode);
  if (options.allowShell || permissionPolicy !== undefined) {
    installShellCleanup();
  }
  const shellApproval = options.allowShell || permissionPolicy !== undefined
    ? new ShellApprovalGate(options.approveAllShell)
    : undefined;
  permissionPolicy?.setApproval((action, signal, context) => shellApproval?.approveDecision(action, signal, context) ?? Promise.resolve({ approved: false, reason: "unavailable" }));

  const providerControl = interactive ? new InteractiveProvider(options, llm, undefined, process.env) : undefined;
  const implicitTerminalSetup = providerControl !== undefined && !options.serve && !options.json
    && !options.explicitProviderSelection && options.apiKey === undefined;
  const maySwitchProvider = signedOutMessage?.startsWith(`No API key for ${options.provider}.`) === true;
  if (implicitTerminalSetup && (providerControl.ready() || maySwitchProvider)) {
    try {
      await providerControl.restoreStartupSetup(maySwitchProvider);
    } catch (error: unknown) {
      process.stderr.write(`Could not reuse Provider configuration: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    if (maySwitchProvider && !providerControl.ready()) {
      try {
        await providerControl.useConfiguredFallback(options.provider);
      } catch (error: unknown) {
        process.stderr.write(`Could not find a configured Provider: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    signedOutMessage = providerControl.ready() ? undefined : llm.guidance;
  }
  await providerControl?.refreshAuthSummary();
  const modelSelection = () => ({
    provider: providerControl?.provider ?? options.provider,
    model: providerControl === undefined ? options.model : providerControl.model,
  });
  const session = createLocalSession({
    options,
    ...webSearchConfig,
    cwd,
    llm,
    modelSelection,
    ...(shellApproval === undefined ? {} : { shellApproval }),
    ...(permissionPolicy === undefined ? {} : { permissionPolicy }),
    ...(registry === undefined ? {} : { extensions: registry }),
    restored,
    ...(store === undefined ? {} : { store }),
  });

  // In TUI mode the live region *is* the renderer: it owns both the region and
  // the transcript it flushes to scrollback, so attaching the append-only
  // renderer as well would print every answer twice.
  let currentSession = session;
  const stderrInteractive = process.stderr.isTTY === true && process.env.TERM !== "dumb";
  const liveRegion = richTui
    ? createLiveRegion({
        stream: process.stderr,
        width: () => terminalWidth(process.stderr),
        height: () => process.stderr.rows || 24,
        answerStream: process.stdout,
        markdown: process.stdout.isTTY === true && process.env.TERM !== "dumb",
        color: terminalColorEnabled(process.stderr.isTTY === true, process.env),
        synchronizedOutput: stderrInteractive,
        hideCursor: stderrInteractive,
        footerIdentity: () => {
          const current = modelSelection();
          return formatFooterIdentity(current.provider, current.model);
        },
        ...(permissionPolicy === undefined ? {} : {
          footerStatus: () => permissionModeLabel(currentSession.planMode === true, permissionPolicy.mode),
        }),
      })
    : undefined;
  const renderer = options.json
      ? undefined
      : (liveRegion?.listener ??
        createEventRenderer(
          { stdout: process.stdout, stderr: process.stderr },
          {
            stream: options.stream,
            showToolActivity: !options.quiet,
            // A progress line rewrites itself with a carriage return, which is
            // only meaningful on a terminal; piped stderr keeps one line per event.
            showToolProgress:
              !options.quiet && process.stderr.isTTY === true,
            color: terminalColorEnabled(process.stderr.isTTY === true, process.env),
          },
        ));
  let detachSession = (): void => undefined;
  let hasAttachedSession = false;
  const attachSession = (target: AgentSession): void => {
    detachSession();
    currentSession = target;
    if (hasAttachedSession) liveRegion?.reset();
    const detachRender = target.subscribe(options.json
      ? createJsonEventWriter(process.stdout, target.header())
      : renderer!);
    const detachExtensions = registry === undefined ? undefined : target.subscribe(registry.eventListener);
    detachSession = () => { detachRender(); detachExtensions?.(); };
    hasAttachedSession = true;
  };
  attachSession(session);

  if (liveRegion !== undefined) {
    // A resize reflows what is on screen, so the diff baseline no longer
    // describes it. This is the one moment a full repaint is correct.
    process.stderr.on("resize", liveRegion.resized);
  }

  if (options.serve) {
    return serveSession(options, session);
  }

  if (interactive) {
    const offerProviderSetup = !options.json && signedOutMessage !== undefined;
    const selection = modelSelection();
    try {
      return await runRepl({
        session,
        ...(shellApproval === undefined ? {} : { shellApproval }),
        ...(permissionPolicy === undefined ? {} : { permissionPolicy }),
        ...(liveRegion === undefined ? {} : { liveRegion }),
        signIn: providerControl,
        providers: providerControl,
        offerProviderSetup,
        ...(!options.json && providerControl !== undefined ? { rememberProviderSetup: () => providerControl.rememberSetup() } : {}),
        compactionEnabled: options.compaction,
        providerName: options.provider,
        modelName: options.model,
        ...(webSearchName === undefined
          ? {}
          : { webSearch: {
              provider: webSearchName,
              ...(searchOptions?.approved === true ? { approved: true } : {}),
            } }),
        ...(automaticWebSearch === undefined ? {} : {
          automaticWebSearch: () => automaticWebSearch()?.name,
        }),
        permissions: [
          ...(options.permissionMode === undefined ? [] : [`mode:${options.permissionMode}`]),
          ...(options.allowWrites ? ["file-write"] : []),
          ...(options.allowShell ? ["shell"] : []),
          ...(options.shellNetwork ? ["network"] : []),
        ],
        sessionOptions: store === undefined ? undefined : {
          list: async () => (await store.list({ cwd })).map(({ id, title }) => ({ id, ...(title === undefined ? {} : { title }) })),
          create: async (title) => {
            await store.flush?.();
            const next = createLocalSession({ options, ...webSearchConfig, cwd, llm, modelSelection, ...(shellApproval === undefined ? {} : { shellApproval }), ...(permissionPolicy === undefined ? {} : { permissionPolicy }), ...(registry === undefined ? {} : { extensions: registry }), restored: { resumed: false }, store });
            await next.initialize();
            if (title) await next.rename(title);
            attachSession(next);
            return next;
          },
          resume: async (id) => {
            await store.flush?.();
            const record = await store.read(id);
            if (record === undefined || record.header.cwd !== cwd) return undefined;
            const next = createLocalSession({ options, ...webSearchConfig, cwd, llm, modelSelection, ...(shellApproval === undefined ? {} : { shellApproval }), ...(permissionPolicy === undefined ? {} : { permissionPolicy }), ...(registry === undefined ? {} : { extensions: registry }), restored: { id, messages: record.messages, compaction: record.compaction, promptCount: record.promptCount, usage: record.usage, title: record.title, planMode: record.planMode, resumed: true }, store });
            attachSession(next);
            return next;
          },
        },
        sessionFileForSession: store === undefined ? undefined : (current) => store.location(current.id),
        input: process.stdin,
        // In JSON mode stdout carries the event stream and nothing else:
        // readline writes its prompt and echo to the same stream it is given,
        // which would otherwise prefix the first event with escape codes.
        output: options.json || richTui ? process.stderr : process.stdout,
        tui: richTui,
        stderr: process.stderr,
        banner: richTui ? welcome({
          version: VERSION,
          provider: selection.provider,
          ...(selection.model === undefined ? {} : { model: selection.model }),
          cwd,
          resumed: restored.resumed,
          signedOut: signedOutMessage !== undefined && !offerProviderSetup,
          ...(!offerProviderSetup && selection.model === undefined ? { setupIssue: "model" as const }
            : !offerProviderSetup && providerControl?.missingSetup.includes("endpoint")
              ? { setupIssue: "base-url" as const } : {}),
          width: terminalWidth(process.stderr),
          color: terminalColorEnabled(process.stderr.isTTY === true, process.env),
          trueColor: terminalTrueColorEnabled(process.stderr.isTTY === true, process.env),
        }) : banner(selection, cwd, restored.resumed, offerProviderSetup ? undefined : signedOutMessage),
        ...(store === undefined ? {} : { sessionFile: store.location(session.id) }),
        ...(registry === undefined
          ? {}
          : { extensionCommands: registry.registeredCommands }),
      });
    } finally {
      // A region left on screen after the process leaves would be mistaken for
      // output that belongs to the shell.
      liveRegion?.stop();
      if (liveRegion !== undefined) process.stderr.off("resize", liveRegion.resized);
    }
  }

  return runOnce(session, prompt);
}

async function runOnce(
  session: AgentSession,
  prompt: string,
): Promise<number> {
  const controller = new AbortController();
  const interrupt = (): void => {
    controller.abort();
  };
  process.on("SIGINT", interrupt);

  try {
    const result = await session.prompt(prompt, { signal: controller.signal });
    switch (result.status) {
      case "completed":
        return 0;
      case "aborted":
        return EXIT_INTERRUPTED;
      case "max_turns":
        return 2;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    process.stderr.write(`Agent failed: ${message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    await session.close();
  }
}

async function forgetTrust(cwd: string): Promise<number> {
  try {
    const forgotten = await new TrustStore().forget(cwd);
    process.stdout.write(
      forgotten === undefined
        ? `No trust decision covers ${cwd}.\n`
        : `Forgot the trust decision for ${forgotten}.\n`,
    );
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

function describeExtensions(registry: ExtensionRegistry | undefined): number {
  const tools = registry?.registeredTools ?? [];
  const commands: readonly RegisteredCommand[] = registry?.registeredCommands ?? [];
  const prompts = registry?.systemPromptContributions ?? [];

  if (tools.length === 0 && commands.length === 0 && prompts.length === 0) {
    process.stdout.write("No extensions are loaded.\n");
    return 0;
  }

  const lines: string[] = [];
  for (const entry of tools) {
    lines.push(`tool     ${entry.tool.name}  (${entry.source})`);
  }
  for (const command of commands) {
    lines.push(`command  /${command.name}  (${command.source})`);
  }
  for (const contribution of prompts) {
    const firstLine = contribution.split("\n", 1)[0] ?? "";
    lines.push(`prompt   ${firstLine}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function capabilitiesOf(options: CliOptions): readonly string[] {
  const granted: string[] = [];
  if (options.allowWrites) {
    granted.push("--allow-writes");
  }
  if (options.allowShell) {
    granted.push("--allow-shell");
  }
  if (options.webSearch !== undefined) {
    granted.push("--web-search");
  }
  if (!options.extensions) {
    granted.push("--no-extensions");
  }
  return granted;
}

/**
 * Serves one session until interrupted.
 *
 * The capabilities are printed because whoever attaches later cannot see which
 * flags were typed here, and attaching grants all of them.
 */
async function serveSession(
  options: CliOptions,
  session: AgentSession,
): Promise<number> {
  const server = new SessionServer({
    session,
    socketPath: socketPathFor(session.id),
    capabilities: capabilitiesOf(options),
    onWarning: (message) => process.stderr.write(`${message}\n`),
  });

  try {
    await server.listen();
  } catch (error: unknown) {
    if (
      error instanceof SocketInUseError ||
      error instanceof SocketPathTooLongError
    ) {
      process.stderr.write(`${error.message}\n`);
      await session.close();
      return 1;
    }
    await session.close();
    throw error;
  }

  const granted = capabilitiesOf(options);
  process.stderr.write(
    [
      `chivgent ${VERSION} serving session ${session.id}`,
      `socket:       ${server.socketPath}`,
      `workspace:    ${session.cwd}`,
      `capabilities: ${granted.length === 0 ? "read-only" : granted.join(" ")}`,
      "",
      `Attach with: chivgent --connect ${session.id}`,
      "Anyone who can reach that socket has the capabilities above.",
      "Ctrl+C to stop serving.",
      "",
    ].join("\n"),
  );

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

  process.stderr.write("\nStopping.\n");
  await server.close();
  await session.close();
  return 0;
}

async function showServers(): Promise<number> {
  const servers = await listServers();
  if (servers.length === 0) {
    process.stdout.write("No chivgent servers are running.\n");
    return 0;
  }
  for (const entry of servers) {
    process.stdout.write(`${entry.id}  ${entry.path}\n`);
  }
  return 0;
}

async function connectToServer(
  options: CliOptions,
  target: string,
): Promise<number> {
  const socketPath = resolveSocketTarget(target);
  const renderer = createEventRenderer(
    { stdout: process.stdout, stderr: process.stderr },
    {
      stream: options.stream,
      showToolActivity: !options.quiet,
      showToolProgress: !options.quiet && process.stderr.isTTY === true,
      color: process.stderr.isTTY === true,
    },
  );
  const remote = new RemoteSession({
    socketPath,
    onEvent: options.json
      ? createJsonEventWriter(process.stdout)
      : renderer,
  });

  try {
    await remote.connect();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error";
    process.stderr.write(`${message}\n`);
    return 1;
  }

  const prompt = options.prompt ?? (await readPipedPrompt());
  try {
    if (prompt === undefined) {
      return await runRemoteRepl({
        remote,
        input: process.stdin,
        output: options.json ? process.stderr : process.stdout,
        stderr: process.stderr,
        socketPath,
      });
    }
    return await runRemoteOnce(remote, prompt);
  } finally {
    remote.close();
  }
}

async function runRemoteOnce(
  remote: RemoteSession,
  prompt: string,
): Promise<number> {
  const interrupt = (): void => remote.interrupt();
  process.on("SIGINT", interrupt);
  try {
    const result = await remote.prompt(prompt);
    switch (result.status) {
      case "completed":
        return 0;
      case "aborted":
        return EXIT_INTERRUPTED;
      case "max_turns":
        return 2;
      default:
        return 1;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error";
    process.stderr.write(`${message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

/** Returns the restored session, or the message explaining why it failed. */
async function restoreSession(
  options: CliOptions,
  store: SessionStore | undefined,
  cwd: string,
): Promise<RestoredSession | string> {
  if (store === undefined || (options.resume === undefined && !options.continueSession)) {
    return { resumed: false };
  }

  let id = options.resume;
  if (id === undefined) {
    const [latest] = await store.list({ cwd, limit: 1 });
    if (latest === undefined) {
      return `No recorded session for ${cwd}.`;
    }
    id = latest.id;
  }

  const transcript = await store.read(id);
  if (transcript === undefined) {
    return `Unknown session: ${id}`;
  }
  return { id, messages: transcript.messages, compaction: transcript.compaction, promptCount: transcript.promptCount, usage: transcript.usage, title: transcript.title, planMode: transcript.planMode, resumed: true };
}

async function listSessions(
  store: SessionStore,
  cwd: string,
): Promise<number> {
  const sessions = await store.list({ cwd });
  if (sessions.length === 0) {
    process.stderr.write(`No recorded sessions for ${cwd}.\n`);
    return 0;
  }
  for (const summary of sessions) {
    const prompt = summary.lastPrompt ?? "";
    process.stdout.write(
      `${summary.id}  ${summary.updatedAt}  ${summary.promptCount} prompt(s)  ${summary.title ? `${summary.title}  ` : ""}${prompt.split("\n", 1)[0] ?? ""}\n`,
    );
  }
  return 0;
}

function banner(
  options: { readonly provider: string; readonly model?: string },
  cwd: string,
  resumed: boolean,
  signedOutMessage?: string,
): string {
  const width = terminalWidth(process.stdout);
  const model = terminalText(options.model ?? "unknown model");
  const provider = terminalText(options.provider);
  const cleanCwd = terminalText(cwd);
  const prefix = `${provider} · ${model} · `;
  const detailsWidth = Math.max(1, width - 2);
  const availablePathWidth = detailsWidth - Math.min(displayWidth(prefix), detailsWidth - 1);
  const pathWidth = Math.min(detailsWidth - 1, Math.max(9, availablePathWidth));
  const lines = [
    `◆ chivgent v${VERSION}${resumed ? " · resumed" : ""}`,
    `${fitLine(prefix, detailsWidth - pathWidth)}${fitLineTail(cleanCwd, pathWidth)}`,
  ];
  if (signedOutMessage !== undefined) {
    // First thing on screen, because nothing else works until it is dealt
    // with. The wording is the in-session one: the message the CLI prints when
    // it has nobody to ask tells you to start chivgent, which you just did.
    lines.push(
      "",
      `No API key for ${options.provider} yet.`,
      "Run /login to store one, or leave and set an environment variable.",
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Reads a prompt piped into stdin, so `cat question.txt | chivgent` works. */
async function readPipedPrompt(): Promise<string | undefined> {
  if (process.stdin.isTTY === true) {
    return undefined;
  }
  let contents = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    contents += chunk;
  }
  return contents.trim().length === 0 ? undefined : contents.trim();
}

const cliEntry = process.argv[1] === undefined
  ? undefined
  : (() => {
      try { return realpathSync(resolve(process.argv[1]!)); }
      catch { return resolve(process.argv[1]!); }
    })();
if (cliEntry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "Unknown error";
      process.stderr.write(`CLI error: ${message}\n`);
      process.exitCode = 1;
    });
}
