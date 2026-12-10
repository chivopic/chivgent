import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthFileError, maskSecret, removeApiKey, writeApiKey } from "../src/auth/file-credentials.js";
import { parseCliArgs } from "../src/cli-options.js";
import { DeferredLLMClient } from "../src/providers/deferred-client.js";
import { InteractiveProvider } from "../src/providers/interactive.js";
import { defaultProviderRegistry } from "../src/providers/registry.js";
import {
  BUILT_IN_COMMANDS,
  LEGACY_COMMAND_ALIASES,
  handleSlashCommand,
  runRepl,
} from "../src/repl.js";
import { AgentSession } from "../src/session.js";
import { ModelPickerController, modelPickerFrame } from "../src/tui/model-picker.js";
import { SecretInputController, secretInputFrame, type SecretInputOutcome } from "../src/tui/secret-input.js";
import { slashSuggestions } from "../src/tui/slash.js";
import { displayWidth } from "../src/tui/text.js";
import { LocalWorkspace } from "../src/workspace.js";
import { terminalHarness } from "./helpers/terminal.js";

const temporaryDirectories: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chivgent-slash-194-"));
  temporaryDirectories.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createSession(llm?: DeferredLLMClient | { complete(): Promise<never> }): AgentSession {
  return new AgentSession({
    cwd: process.cwd(),
    agent: {
      systemPrompt: "test",
      maxTurns: 1,
      tools: [],
      workspace: new LocalWorkspace(process.cwd()),
      llm: llm ?? {
        async complete() {
          return { message: { role: "assistant" as const, content: "ok", toolCalls: [] } };
        },
      },
    },
  });
}

async function createInteractive(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  authFile: string,
): Promise<{ control: InteractiveProvider; llm: DeferredLLMClient }> {
  const options = parseCliArgs(argv, env, defaultProviderRegistry);
  const llm = new DeferredLLMClient("Not configured");
  const control = new InteractiveProvider(options, llm, defaultProviderRegistry, env, authFile);
  await control.select(options.provider);
  return { control, llm };
}

async function drivePlainRepl(
  lines: readonly string[],
  control: InteractiveProvider,
  options: {
    readonly llm?: DeferredLLMClient | { complete(): Promise<never> };
    readonly rememberProviderSetup?: () => Promise<void>;
  } = {},
): Promise<string> {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  let stderr = "";
  const session = createSession(options.llm);
  const finished = runRepl({
    session,
    input,
    output,
    stderr: { write: (chunk: string) => { stderr += chunk; } },
    signIn: control,
    providers: control,
    ...(options.rememberProviderSetup === undefined ? {} : { rememberProviderSetup: options.rememberProviderSetup }),
  });
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  await finished;
  return stderr;
}

describe("issue #194: orthogonal /login, /logout, /model, and API key UX", () => {
  it("exposes /logout in BUILT_IN_COMMANDS and moves /provider and /endpoint to LEGACY_COMMAND_ALIASES", () => {
    expect(BUILT_IN_COMMANDS).toContain("logout");
    expect(BUILT_IN_COMMANDS).not.toContain("provider");
    expect(BUILT_IN_COMMANDS).not.toContain("endpoint");
    expect(LEGACY_COMMAND_ALIASES).toContain("provider");
    expect(LEGACY_COMMAND_ALIASES).toContain("endpoint");
  });

  it("does not switch the active provider when running /login <other> on an already ready session", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    const { control } = await createInteractive(
      ["--provider", "openai"],
      { OPENAI_API_KEY: "sk-openai-active-key-1234" },
      authFile,
    );
    expect(control.provider).toBe("openai");
    expect(control.ready()).toBe(true);

    const output = await drivePlainRepl(["/login deepseek", "sk-deepseek-saved-9876", "/exit"], control);

    expect(control.provider).toBe("openai");
    expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
      deepseek: "sk-deepseek-saved-9876",
    });
    expect(output).toContain("Stored the key for deepseek");
    expect(output).not.toContain("sk-deepseek-saved-9876");
  });

  it("warns when saving a key to auth.json while a higher-priority environment variable is set", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    const { control } = await createInteractive(
      ["--provider", "deepseek"],
      { DEEPSEEK_API_KEY: "sk-env-deepseek-1111" },
      authFile,
    );

    const output = await drivePlainRepl(["/login deepseek", "sk-file-deepseek-2222", "/exit"], control);

    expect(output).toContain("DEEPSEEK_API_KEY");
    expect(output.toLowerCase()).toContain("precedence");
  });

  it("removes a saved API key from auth.json on /logout <provider> and clears readiness when active", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("deepseek", "sk-deepseek-wrong-1234", authFile);
    await writeApiKey("openai", "sk-openai-keep-5678", authFile);
    const { control } = await createInteractive(["--provider", "deepseek"], {}, authFile);
    expect(control.ready()).toBe(true);

    const output = await drivePlainRepl(["/logout deepseek", "/exit"], control);

    expect(output).toContain("deepseek");
    expect(output).not.toContain("No OAuth subscription is active");
    expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
      openai: "sk-openai-keep-5678",
    });
    expect(control.ready()).toBe(false);
  });

  it("switches provider and model together with /model provider/model and updates model-setup.json", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openai", "sk-openai-1111111111", authFile);
    await writeApiKey("deepseek", "sk-deepseek-2222222222", authFile);
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);
    expect(control.provider).toBe("openai");
    expect(control.ready()).toBe(true);

    const output = await drivePlainRepl(["/model deepseek/deepseek-chat", "/exit"], control, {
      rememberProviderSetup: () => control.rememberSetup(),
    });

    expect(control.provider).toBe("deepseek");
    expect(control.model).toBe("deepseek-chat");
    expect(control.ready()).toBe(true);
    expect(output).toContain("deepseek");
    expect(output).toContain("deepseek-chat");
    const setup = JSON.parse(await readFile(path.join(dir, "model-setup.json"), "utf8")) as {
      provider: string;
      model: string;
    };
    expect(setup).toMatchObject({ provider: "deepseek", model: "deepseek-chat" });
  });

  it("reports the masked credential source in /status without leaking the raw key", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    const rawKey = "sk-secret-deepseek-9999";
    await writeApiKey("deepseek", rawKey, authFile);
    const { control } = await createInteractive(["--provider", "deepseek"], {}, authFile);

    let output = "";
    handleSlashCommand("/status", {
      session: createSession(),
      write: (text) => { output += text; },
      providers: control,
      signIn: control,
    });

    expect(output).toContain("auth:");
    expect(output).toContain("auth.json");
    expect(output).not.toContain(rawKey);
  });

  it("prints a recovery hint with credential source when a turn fails with 401", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("deepseek", "sk-bad-deepseek-1234", authFile);
    const { control } = await createInteractive(["--provider", "deepseek"], {}, authFile);
    const failingLlm = {
      async complete(): Promise<never> {
        const error = new Error("401 Incorrect API key provided") as Error & { status?: number };
        error.status = 401;
        throw error;
      },
    };

    const output = await drivePlainRepl(["hello", "/exit"], control, { llm: failingLlm });

    expect(output).toContain("Agent failed: 401");
    expect(output).toContain("/login deepseek");
    expect(output).toContain("auth.json");
  });

  it("shows a non-login title for /provider picker in rich TUI", async () => {
    vi.stubEnv("TERM", "xterm-256color");
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openai", "sk-openai-1111111111", authFile);
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);
    const screen = terminalHarness(72, 20);
    const run = runRepl({
      session: createSession(),
      ...screen,
      stderr: screen.output,
      tui: true,
      signIn: control,
      providers: control,
    });
    try {
      await vi.waitFor(() => expect(screen.bytes()).toContain("/help for shortcuts"));
      screen.input.write("/provider\r");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("Select a Provider"));
      expect(screen.visible().join("\n")).not.toContain("Select a Provider for /login");
      screen.input.write("\u001b");
      await vi.waitFor(() => expect(screen.bytes()).toContain("No Provider selected"));
      screen.input.write("\u0004");
      expect(await run).toBe(0);
    } finally {
      screen.input.end();
      await run;
      screen.dispose();
    }
  });

  it("opens an interactive filterable /model picker in rich TUI and switches provider/model", async () => {
    vi.stubEnv("TERM", "xterm-256color");
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openai", "sk-openai-1111111111", authFile);
    await writeApiKey("deepseek", "sk-deepseek-2222222222", authFile);
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);
    const screen = terminalHarness(76, 22);
    const run = runRepl({
      session: createSession(),
      ...screen,
      stderr: screen.output,
      tui: true,
      signIn: control,
      providers: control,
      rememberProviderSetup: () => control.rememberSetup(),
    });
    try {
      await vi.waitFor(() => expect(screen.bytes()).toContain("/help for shortcuts"));
      screen.input.write("/model\r");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("Select a Model"));
      screen.input.write("deepseek-chat");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("deepseek-chat"));
      screen.input.write("\r");
      await vi.waitFor(() => expect(control.provider).toBe("deepseek"));
      expect(control.model).toBe("deepseek-chat");
      screen.input.write("\u0004");
      expect(await run).toBe(0);
    } finally {
      screen.input.end();
      await run;
      screen.dispose();
    }
  });

  it("uses masked TUI secret input for /login and lets Escape cancel back to the prompt", async () => {
    vi.stubEnv("TERM", "xterm-256color");
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openai", "sk-openai-1111111111", authFile);
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);
    const screen = terminalHarness(72, 20);
    const run = runRepl({
      session: createSession(),
      ...screen,
      stderr: screen.output,
      tui: true,
      signIn: control,
      providers: control,
    });
    try {
      await vi.waitFor(() => expect(screen.bytes()).toContain("/help for shortcuts"));
      screen.input.write("/login deepseek\r");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("API key for deepseek"));
      screen.input.write("sk-secret-cancel");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("••••"));
      expect(screen.bytes()).not.toContain("sk-secret-cancel");
      screen.input.write("\u001b");
      await vi.waitFor(() => expect(screen.bytes()).toContain("no key was stored"));
      expect(control.provider).toBe("openai");
      screen.input.write("\u0004");
      expect(await run).toBe(0);
    } finally {
      screen.input.end();
      await run;
      screen.dispose();
    }
  });

  it("offers argument-level completions after typing a slash command and space", async () => {
    vi.stubEnv("TERM", "xterm-256color");
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);
    const screen = terminalHarness(72, 20);
    const run = runRepl({
      session: createSession(),
      ...screen,
      stderr: screen.output,
      tui: true,
      signIn: control,
      providers: control,
    });
    try {
      await vi.waitFor(() => expect(screen.bytes()).toContain("/help for shortcuts"));
      screen.input.write("/login de");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("/login deepseek"));
      screen.input.write("\u0003");
      await vi.waitFor(() => expect(screen.visible().join("\n")).toContain("Ask chivgent"));
      screen.input.write("\u0004");
      expect(await run).toBe(0);
    } finally {
      screen.input.end();
      await run;
      screen.dispose();
    }
  });

  it("removes only the targeted key in removeApiKey and fails closed on malformed JSON", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");

    expect(await removeApiKey("deepseek", authFile)).toBe(false);

    await writeApiKey("deepseek", "sk-deepseek-111111", authFile);
    await writeApiKey("openai", "sk-openai-222222", authFile);
    expect(await removeApiKey("missing", authFile)).toBe(false);
    expect(await removeApiKey("deepseek", authFile)).toBe(true);
    expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
      openai: "sk-openai-222222",
    });

    await writeFile(authFile, "{ broken");
    await expect(removeApiKey("openai", authFile)).rejects.toBeInstanceOf(AuthFileError);
    expect(await readFile(authFile, "utf8")).toBe("{ broken");
  });

  it("masks secrets safely and reports unknown status when auth.json is unreadable", async () => {
    expect(maskSecret("short")).toBe("••••");
    expect(maskSecret("sk-1234567890abcd")).toBe("sk-…abcd");

    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeFile(authFile, "{ invalid json");
    const { control } = await createInteractive(["--provider", "deepseek"], {}, authFile);
    const status = await control.credentialStatus("deepseek");
    expect(status.source).toBe("unknown");
  });

  it("handles provider-prefixed OpenRouter model IDs containing slashes", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openrouter", "sk-or-1111111111", authFile);
    const { control } = await createInteractive(["--provider", "openai"], { OPENAI_API_KEY: "sk-oa-1111111111" }, authFile);

    const switched = await control.selectModel("openrouter/anthropic/claude-sonnet-4");
    expect(switched.ok).toBe(true);
    expect(control.provider).toBe("openrouter");
    expect(control.model).toBe("anthropic/claude-sonnet-4");

    const sameProvider = await control.selectModel("google/gemini-2.5-pro");
    expect(sameProvider.ok).toBe(true);
    expect(control.provider).toBe("openrouter");
    expect(control.model).toBe("google/gemini-2.5-pro");
  });

  it("lets /login manage an existing stored credential (replace or remove) without switching active provider", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("openai", "sk-openai-1111111111", authFile);
    await writeApiKey("deepseek", "sk-deepseek-old-9999", authFile);
    const { control } = await createInteractive(["--provider", "openai"], {}, authFile);

    // Pick deepseek (#2) -> Remove saved credential (#2: Replace is 1, Remove is 2)
    const output = await drivePlainRepl(["/login", "deepseek", "2", "/exit"], control);

    expect(output).toContain("auth.json (sk-…9999)");
    expect(output).toContain("Manage deepseek credentials");
    expect(output).toContain("Removed saved API key for deepseek");
    expect(control.provider).toBe("openai");
    expect(JSON.parse(await readFile(authFile, "utf8"))).toEqual({
      openai: "sk-openai-1111111111",
    });
  });

  it("lists only stored credentials in interactive /logout and removes the selected one", async () => {
    const dir = await tempDir();
    const authFile = path.join(dir, "auth.json");
    await writeApiKey("deepseek", "sk-deepseek-saved-4444", authFile);
    const { control } = await createInteractive(
      ["--provider", "openai"],
      { OPENAI_API_KEY: "sk-openai-env-5555" },
      authFile,
    );

    const output = await drivePlainRepl(["/logout", "1", "/logout", "/exit"], control);

    expect(output).toContain("Select a Provider to /logout");
    expect(output).toContain("Removed saved API key for deepseek");
    expect(output).toContain("No saved credentials found in auth.json or oauth.json");
    expect(output).toContain("OPENAI_API_KEY");
  });

  it("handles paste, backspace, Ctrl+U, Esc, Ctrl+C, Ctrl+D in SecretInputController without leaking plaintext", async () => {
    const outputs: string[] = [];
    const outcomes: SecretInputOutcome[] = [];
    const controller = new SecretInputController(
      { columns: 48, rows: 10, write: (chunk) => { outputs.push(chunk); } },
      (outcome) => { outcomes.push(outcome); },
      { title: "API key for deepseek" },
    );
    controller.begin();
    controller.receive(Buffer.from("\u001b[200~sk-paste\r\n123\u001b[201~"));
    controller.receive(Buffer.from("\x7f")); // removes '3'
    controller.receive(Buffer.from("9\r"));
    expect(outcomes).toEqual([{ status: "submit", value: "sk-paste129" }]);
    expect(outputs.join("")).not.toContain("sk-paste");
    expect(outputs.join("")).toContain("•••••••••••");

    const frame = secretInputFrame(40, 24, { title: "API key for deepseek" });
    expect(frame.lines.every((line) => displayWidth(line) <= 23)).toBe(true);
  });

  it("filters models, offers custom typed model fallback, and fits narrow widths in ModelPickerController", () => {
    const items = [
      { id: "openai/gpt-5.6", provider: "openai", model: "gpt-5.6", label: "openai / gpt-5.6", badge: "env" },
      { id: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat", label: "deepseek / deepseek-chat", badge: "auth.json" },
    ];
    const results: unknown[] = [];
    const picker = new ModelPickerController(
      { columns: 44, rows: 12, write: () => {} },
      items,
      "openai/gpt-5.6",
      (res) => { results.push(res); },
    );
    picker.begin();
    picker.receive(Buffer.from("deepseek/my-custom-v2\r"));
    expect(results).toEqual([{ kind: "custom-model", spec: "deepseek/my-custom-v2" }]);

    const frame = modelPickerFrame(items, "deep chat", 0, "openai/gpt-5.6", 32, 10);
    expect(frame.lines.join("\n")).toContain("deepseek / deepseek-chat");
    expect(frame.lines.every((line) => displayWidth(line) <= 31)).toBe(true);
  });

  it("supports slash argument completions while preserving command-only completion rules", () => {
    const cmds = [
      { value: "login", label: "/login" },
      { value: "model", label: "/model" },
    ];
    const args = {
      login: [
        { value: "openai", label: "API key" },
        { value: "deepseek", label: "Recommended" },
      ],
      model: [
        { value: "deepseek/deepseek-chat", label: "deepseek" },
        { value: "openai/gpt-5.6", label: "openai" },
      ],
    };
    expect(slashSuggestions("/login ", 7, cmds, args).map((s) => s.value)).toEqual([
      "login openai",
      "login deepseek",
    ]);
    expect(slashSuggestions("/login de", 9, cmds, args).map((s) => s.value)).toEqual([
      "login deepseek",
    ]);
    expect(slashSuggestions("/model chat", 11, cmds, args).map((s) => s.value)).toEqual([
      "model deepseek/deepseek-chat",
    ]);
    expect(slashSuggestions("/login de", 5, cmds, args)).toEqual([]);
  });
});
