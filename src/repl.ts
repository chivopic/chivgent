import { Consultations, type GuestTarget } from "./consult.js";
import { TuiInput } from "./tui/input.js";
import { EditorController } from "./tui/editor-input.js";
import { formatFooterIdentity, formatUserPrompt, idlePermissionHint } from "./tui/chrome.js";
import { readLiveGitDiff, type GitDiffMode } from "./tui/git-diff.js";
import { displayWidth, terminalText } from "./tui/text.js";
import { terminalColorEnabled } from "./tui/selection.js";
import { PatchReviewController } from "./tui/review.js";
import { ProviderPickerController, providerPickerLabel } from "./tui/provider-picker.js";
import { ModelPickerController, type ModelPickerItem, type ModelPickerResult } from "./tui/model-picker.js";
import { SecretInputController, type SecretInputOutcome } from "./tui/secret-input.js";
import type { SlashArgumentProviders, SlashSuggestion } from "./tui/slash.js";
import { createInterface, type Interface } from "node:readline";
import type { AgentSession } from "./session.js";
import type { OutputStream } from "./render.js";
import type { RegisteredCommand } from "./extensions/api.js";
import { formatTokens } from "./providers/usage.js";
import { approvalPreview, commandReviewable } from "./tui/activity.js";
import { fitLine } from "./tui/text.js";
import { terminalWidth } from "./tui/live.js";
import { formatDiffPage, mostRecentSuccessfulPatch } from "./tui/diff.js";
import type { LiveRegion } from "./tui/live.js";
import type { ApprovalDecision, ShellApprovalGate } from "./shell/approval.js";
import { describePermissionMode, parsePermissionMode, WEB_SEARCH_APPROVAL_PREFIX, type PermissionMode, type PermissionPolicy } from "./permissions.js";
import { HeuristicTokenEstimator } from "./context/token-estimator.js";
import type { Question, QuestionAnswer, QuestionPresenter } from "./questions.js";

export const REPL_PROMPT = "› ";

function parseQuestionAnswer(question: Question, input: string): string | readonly string[] | undefined {
  const value = input.trim();
  if (value.length === 0 || value.length > 2_000) return undefined;
  if (question.options === undefined) return value;
  if (question.multiple === true) {
    const selected: string[] = [];
    for (const part of value.split(",").map(item => item.trim())) {
      if (/^text:/i.test(part) && question.allowFreeText === true) {
        const custom = part.slice(5).trim();
        if (custom.length === 0 || custom.length > 2_000) return undefined;
        selected.push(custom);
      } else {
        if (!/^\d+$/.test(part)) return undefined;
        const option = question.options[Number(part) - 1];
        if (option === undefined || selected.includes(option.label)) return undefined;
        selected.push(option.label);
      }
    }
    return selected.length === 0 ? undefined : selected;
  }
  if (/^text:/i.test(value) && question.allowFreeText === true) {
    const custom = value.slice(5).trim();
    return custom.length > 0 && custom.length <= 2_000 ? custom : undefined;
  }
  if (!/^\d+$/.test(value)) return undefined;
  const option = question.options[Number(value) - 1];
  return option?.label;
}

function wrapQuestionText(value: string, width: number): readonly string[] {
  const lines: string[] = [];
  let line = "";
  let cells = 0;
  for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
    if (part.segment === "\n") {
      lines.push(line);
      line = "";
      cells = 0;
      continue;
    }
    const cellsInPart = displayWidth(part.segment);
    if (line.length > 0 && cells + cellsInPart > width) {
      lines.push(line);
      line = "";
      cells = 0;
    }
    line += part.segment;
    cells += cellsInPart;
  }
  if (line.length > 0 || lines.length === 0) lines.push(line);
  return lines;
}

export type SlashCommandOutcome =
  | "handled"
  | "exit"
  | "not-a-command"
  /** The REPL runs the sign-in or sign-out flow, which needs to read from the terminal. */
  | { readonly kind: "login"; readonly providerArgument: string }
  | { readonly kind: "logout"; readonly providerArgument: string }
  | { readonly kind: "provider"; readonly argument: string }
  | { readonly kind: "model"; readonly argument: string }
  | { readonly kind: "endpoint"; readonly argument: string }
  | { readonly kind: "compact" }
  | { readonly kind: "rename"; readonly title: string }
  | { readonly kind: "plan"; readonly enabled: boolean }
  | { readonly kind: "permission-mode"; readonly mode: PermissionMode }
  | { readonly kind: "new-session"; readonly title?: string }
  | { readonly kind: "resume-session"; readonly id?: string }
  /** An extension command matched; the REPL runs it, since it may be async. */
  | {
      readonly kind: "extension";
      readonly command: RegisteredCommand;
      readonly argument: string;
    };

export interface SlashCommandContext {
  readonly session: AgentSession;
  readonly write: (text: string) => void;
  readonly sessionFile?: string;
  /** Commands contributed by extensions, keyed by name without the slash. */
  readonly extensionCommands?: readonly RegisteredCommand[];
  /** Present when this session can store a key; absent for a signed-in remote. */
  readonly signIn?: SignIn;
  readonly providers?: ProviderControl;
  readonly width?: number;
  readonly color?: boolean;
  readonly compactionEnabled?: boolean;
  readonly providerName?: string;
  readonly modelName?: string;
  /** Configured search provider, absent when web_search is not registered. */
  readonly webSearch?: { readonly provider: string; readonly approved?: boolean; readonly automatic?: boolean };
  readonly permissions?: readonly string[];
  readonly permissionPolicy?: PermissionPolicy;
  readonly tui?: boolean;
  readonly interactivePicker?: boolean;
  readonly sessionOptions?: {
    readonly list?: () => Promise<readonly { readonly id: string; readonly title?: string }[]>;
    readonly create?: (title?: string) => Promise<AgentSession>;
    readonly resume?: (id: string) => Promise<AgentSession | undefined>;
  };
  readonly sessionFileForSession?: (session: AgentSession) => string | undefined;
}

export interface ProviderSelection {
  readonly ok: boolean;
  readonly message: string;
}

export interface ProviderCredentialStatus {
  readonly provider: string;
  readonly source: "startup" | "env" | "file" | "oauth" | "unknown" | "none";
  readonly detail?: string;
  readonly hasStoredApiKey: boolean;
  readonly hasStoredOAuth: boolean;
  readonly envOverride?: string;
  readonly startupOverride: boolean;
  readonly supportsOAuth: boolean;
}

export interface CredentialSubmitResult {
  readonly error?: string;
  readonly warning?: string;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly custom?: boolean;
}

export interface ProviderControl {
  guestTarget?(id: string, model: string): Promise<GuestTarget | undefined>;
  mainTarget?(): string | undefined;
  readonly provider: string;
  readonly model?: string;
  readonly authSummary?: string;
  readonly missingSetup?: readonly ("model" | "endpoint")[];
  describe(): string;
  unavailableMessage?(): string;
  providerIds(): readonly string[];
  modelCatalog?(): readonly ModelCatalogEntry[];
  select(argument: string, mode?: "switch" | "setup"): Promise<ProviderSelection>;
  selectModel?(spec: string, mode?: "switch" | "setup"): Promise<ProviderSelection>;
  changeModel(model: string, mode?: "switch" | "setup"): Promise<ProviderSelection>;
  changeEndpoint(url: string, mode?: "switch" | "setup"): Promise<ProviderSelection>;
}

export interface SignIn {
  readonly provider: string;
  readonly authFile: string;
  readonly authSummary?: string;
  /** Live check: /login can make this true part-way through a session. */
  ready(): boolean;
  /** Checks credentials even if the current model or endpoint is still incomplete. */
  needsApiKey?(): Promise<boolean>;
  credentialStatus?(providerId?: string): Promise<ProviderCredentialStatus>;
  /** Saves the key and puts it to use, or returns why it could not. */
  submit(apiKey: string): Promise<string | undefined>;
  submitForProvider?(providerId: string, apiKey: string): Promise<CredentialSubmitResult>;
  oauth?(provider: "openai" | "xai", signal?: AbortSignal): Promise<string | undefined>;
  oauthForProvider?(
    provider: "openai" | "xai",
    signal?: AbortSignal,
    options?: { readonly activate?: boolean },
  ): Promise<string | undefined>;
  signOut?(): Promise<string | undefined>;
  clearCredentials?(providerId: string, scope?: "all" | "api-key" | "oauth"): Promise<string>;
  unavailableMessage?(): string;
}

export const BUILT_IN_COMMANDS = [
  "help",
  "status",
  "new",
  "resume",
  "rename",
  "diff",
  "clear",
  "compact",
  "permissions",
  "model",
  "reviewer",
  "adopt",
  "login",
  "logout",
  "exit",
] as const;

export const LEGACY_COMMAND_ALIASES = [
  "session",
  "plan",
  "tools",
  "quit",
  "provider",
  "endpoint",
] as const;

export const BUILT_IN_DESCRIPTIONS: Readonly<Record<string, string>> = {
  help: "show this help",
  status: "show session, model, tokens & permissions",
  new: "save and start a fresh session",
  resume: "switch to a saved session in workspace",
  rename: "set current session title",
  diff: "review workspace Git changes (/diff patch for patch)",
  clear: "clear transcript in current session",
  compact: "summarise older history for the model",
  permissions: "inspect or change permission policy",
  reviewer: "set a session reviewer for @reviewer",
  adopt: "send a selected external reference with a request",
  model: "choose or switch provider and model",
  login: "add, replace, or inspect API key / subscription",
  logout: "remove saved API key or sign out of subscription",
  exit: "leave chivgent",
};

const HELP = `Commands:
  /help      Show this help
  /status    Show live session, model, auth source, permissions, plan state, and usage (alias: /session)
  /compact   Summarise older history for the model; keeps the full transcript
  /permissions [ask-first|workspace|unrestricted|plan]  Inspect or change this process's policy
  /new [title]    Save this session and start a fresh session
  /resume [id]    Switch to a saved session in this workspace
  /rename TITLE  Set the current session title
  /diff [--staged|patch]  Review workspace Git changes (or latest patch)
  /clear     Start a new transcript in the same session
  @PROVIDER/MODEL QUESTION  Ask once without sharing history or tools
  /reviewer [PROVIDER/MODEL|clear]  Configure @reviewer QUESTION (rich TUI Git review)
  /adopt R1[.1] REQUEST  Send a reference to the main model after confirmation
  /model [PROVIDER/MODEL]  Choose or switch provider and model (aliases: /provider, /endpoint)
  /login [PROVIDER]        Manage API keys or subscription sign-in
  /logout [PROVIDER]       Remove saved API key or sign out of subscription
  /exit      Leave chivgent

Anything else is sent to the model. Ctrl+C stops a running answer.
`;

function helpText(context: SlashCommandContext): string {
  const controls = context.tui
    ? `Rich TUI input: Enter sends; Ctrl+O inserts a newline; ↑/↓ cycles prompt history; arrows move the cursor. Ctrl+C clears the current draft; Ctrl+D exits when it is empty.${context.permissionPolicy === undefined ? "" : " Shift+Tab cycles Plan → Auto mode → Ask for me at the idle prompt."}\n\n`
    : "";
  const exit = context.tui ? "" : "At the simple prompt Ctrl+C or Ctrl+D exits.\n";
  const extras = context.extensionCommands ?? [];
  if (extras.length === 0) {
    return `${controls}${HELP}${exit}`;
  }
  const width = Math.max(...extras.map((command) => command.name.length)) + 3;
  const lines = extras.map(
    (command) => `  /${command.name.padEnd(width)}${command.description}`,
  );
  // Extension commands are listed apart from the built-ins so it is always
  // clear which of them came from code this project supplied.
  return `${controls}${HELP}${exit}\nFrom extensions:\n${lines.join("\n")}\n`;
}

/**
 * Interprets one line of REPL input. Returns `not-a-command` when the line is
 * an ordinary prompt for the model.
 */
export function handleSlashCommand(
  line: string,
  context: SlashCommandContext,
): SlashCommandOutcome {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) {
    return "not-a-command";
  }

  switch (trimmed.split(/\s+/, 1)[0]) {
    case "/help":
    case "/?":
      context.write(helpText(context));
      return "handled";

    case "/session":
    case "/status":
      context.write(describeStatus(context));
      return "handled";

    case "/compact":
      return { kind: "compact" };

    case "/rename": {
      const title = trimmed.slice("/rename".length).trim();
      if (!title || title.length > 120 || /[\x00-\x1f\x7f]/.test(title)) {
        context.write("Usage: /rename <title> (1–120 characters, no control characters)\n");
        return "handled";
      }
      return { kind: "rename", title };
    }

    case "/plan": {
      const argument = trimmed.slice("/plan".length).trim().toLowerCase();
      if (argument && argument !== "on" && argument !== "off") {
        context.write("Usage: /plan [on|off]\n");
      } else {
        const enabled = argument === "on" ? true : argument === "off" ? false : !context.session.planMode;
        return { kind: "plan", enabled };
      }
      return "handled";
    }

    case "/permissions": {
      const argument = trimmed.slice("/permissions".length).trim().toLowerCase();
      if (argument === "plan" || argument === "plan on") {
        return { kind: "plan", enabled: true };
      }
      if (argument === "plan off") {
        return { kind: "plan", enabled: false };
      }
      if (context.permissionPolicy === undefined) {
        context.write("Named permission modes are unavailable because this session uses legacy capability flags. Start with --permission-mode to enable them.\n");
      } else if (!argument) {
        context.write(`Permission mode: ${context.permissionPolicy.mode}\n${describePermissionMode(context.permissionPolicy.mode)}\nMode changes last for this process and are not restored from saved sessions.\n`);
      } else {
        try { return { kind: "permission-mode", mode: parsePermissionMode(argument) }; }
        catch { context.write("Usage: /permissions [ask-first|workspace|unrestricted|plan]\n"); }
      }
      return "handled";
    }

    case "/new":
      if (context.sessionOptions?.create === undefined) context.write("/new is unavailable in this session.\n");
      else {
        const title = trimmed.slice("/new".length).trim();
        if (title.length > 120 || /[\x00-\x1f\x7f]/.test(title)) {
          context.write("Usage: /new [title] (title must be at most 120 characters, without control characters)\n");
          return "handled";
        }
        return { kind: "new-session", ...(title ? { title } : {}) };
      }
      return "handled";

    case "/resume":
      if (context.sessionOptions?.resume === undefined) context.write("/resume is unavailable in this session.\n");
      else return { kind: "resume-session", ...(trimmed.slice("/resume".length).trim() ? { id: trimmed.slice("/resume".length).trim() } : {}) };
      return "handled";

    case "/tools":
      context.write(
        `${context.session.toolNames.map((name) => `  ${name}`).join("\n")}\n`,
      );
      return "handled";

    case "/diff": {
      const argument = trimmed.slice("/diff".length).trim();
      if (argument === "patch" || argument.startsWith("patch ")) {
        const pageArg = argument.slice("patch".length).trim();
        if (pageArg.length > 0 && !/^[1-9]\d*$/.test(pageArg)) {
          context.write("Usage: /diff patch [positive page number]\n");
          return "handled";
        }
        const patch = mostRecentSuccessfulPatch(context.session.messages);
        if (patch === undefined) {
          context.write("No successfully applied patch found in this session.\n");
          return "handled";
        }
        const page = pageArg.length === 0 ? 1 : Number(pageArg);
        context.write(formatDiffPage(patch, page, context.width ?? 80, context.color === true).text);
        return "handled";
      }
      if (argument.length > 0 && !/^[1-9]\d*$/.test(argument) && argument !== "--staged") {
        context.write("Usage: /diff [--staged|patch [positive page number]]\n");
        return "handled";
      }
      const patch = mostRecentSuccessfulPatch(context.session.messages);
      if (patch === undefined) {
        context.write("No successfully applied patch found in this session. In interactive TUI, use /diff to review workspace Git changes.\n");
        return "handled";
      }
      const page = argument.length === 0 ? 1 : Number(argument);
      context.write(formatDiffPage(patch, page, context.width ?? 80, context.color === true).text);
      return "handled";
    }

    case "/clear":
      context.session.clear();
      context.write("Transcript cleared.\n");
      return "handled";

    case "/provider":
      if (context.providers === undefined) {
        context.write("Provider switching is unavailable in this session.\n");
        return "handled";
      }
      if (trimmed === "/provider") {
        if (context.interactivePicker === true) {
          return { kind: "provider", argument: "" };
        }
        context.write(context.providers.describe());
        return "handled";
      }
      return { kind: "provider", argument: trimmed.slice("/provider".length).trim() };

    case "/model":
      if (context.providers === undefined) {
        context.write("Model switching is unavailable in this session.\n");
        return "handled";
      }
      if (trimmed === "/model") {
        if (context.interactivePicker === true) {
          return { kind: "model", argument: "" };
        }
        context.write(`Current model: ${context.providers.provider} / ${context.providers.model ?? "not set"}. Use /model MODEL or /model PROVIDER/MODEL to change it.\n`);
        return "handled";
      }
      return { kind: "model", argument: trimmed.slice("/model".length).trim() };

    case "/endpoint":
      if (context.providers === undefined) {
        context.write("Endpoint configuration is unavailable in this session.\n");
        return "handled";
      }
      if (trimmed === "/endpoint") {
        context.write("Use /endpoint https://api.example.com/v1 for an OpenAI-compatible Provider.\n");
        return "handled";
      }
      return { kind: "endpoint", argument: trimmed.slice("/endpoint".length).trim() };

    case "/login": {
      const argument = trimmed.slice("/login".length).trim();
      if (argument === "logout" || argument === "--logout" || /^logout\s+/i.test(argument)) {
        if (context.signIn?.clearCredentials === undefined && context.signIn?.signOut === undefined) {
          context.write("Credential sign-out is unavailable in this session.\n");
          return "handled";
        }
        const rest = /^logout\s+/i.test(argument) ? argument.replace(/^logout\s+/i, "").trim() : "";
        return { kind: "logout", providerArgument: rest };
      }
      if (context.signIn === undefined) {
        context.write(
          "This session cannot store a key; it is attached to a server that already has one.\n",
        );
        return "handled";
      }
      return { kind: "login", providerArgument: argument };
    }

    case "/logout": {
      if (context.signIn?.clearCredentials === undefined && context.signIn?.signOut === undefined) {
        context.write("Credential sign-out is unavailable in this session.\n");
        return "handled";
      }
      const argument = trimmed.slice("/logout".length).trim();
      return { kind: "logout", providerArgument: argument };
    }

    case "/exit":
    case "/quit":
      return "exit";

    default: {
      const name = (trimmed.split(/\s+/, 1)[0] ?? "").slice(1);
      const command = (context.extensionCommands ?? []).find(
        (candidate) => candidate.name === name,
      );
      if (command !== undefined) {
        return { kind: "extension", command, argument: trimmed.slice(name.length + 1).trim() };
      }
      context.write(`Unknown command: ${trimmed}. Try /help.\n`);
      return "handled";
    }
  }
}

function describeUsage(context: SlashCommandContext): readonly string[] {
  const usage = context.session.usage;
  if (usage === undefined || usage.usage.totalTokens === 0) {
    return [];
  }
  // Shown on request rather than after every answer: a token count printed
  // beneath each reply is noise for the ninety-nine turns you did not ask.
  const parts = [
    `${formatTokens(usage.usage.totalTokens)} total`,
    `${formatTokens(usage.usage.inputTokens)} in`,
    `${formatTokens(usage.usage.outputTokens)} out`,
  ];
  if (usage.usage.cachedInputTokens !== undefined) {
    parts.push(`${formatTokens(usage.usage.cachedInputTokens)} cached`);
  }
  return [
    `tokens:    ${parts.join(", ")}${usage.complete ? "" : " (a turn reported none)"}`,
  ];
}


function describeStatus(context: SlashCommandContext): string {
  const usage = describeUsage(context);
  let contextEstimate = "unavailable";
  try { contextEstimate = `approximately ${new HeuristicTokenEstimator().estimateMessages(context.session.messages)} tokens (transcript only; excludes system prompt and tool schemas)`; }
  catch { /* inaccessible estimates are reported explicitly */ }
  const sessionFile = context.sessionFileForSession?.(context.session) ?? context.sessionFile;
  const authSummary = context.providers?.authSummary ?? context.signIn?.authSummary;
  const lines = [
    `provider:  ${context.providers?.provider ?? context.providerName ?? "unavailable"}`,
    `model:     ${context.providers === undefined ? context.modelName ?? "unavailable" : context.providers.model ?? "unavailable"}`,
    ...(authSummary === undefined ? [] : [`auth:      ${authSummary}`]),
    `workspace: ${context.session.cwd}`,
    `id:        ${context.session.id}${context.session.title ? ` · ${context.session.title}` : ""}`,
    `prompts:   ${context.session.turns}`,
    `messages:  ${context.session.messages.length}`,
    `plan:      ${context.session.planMode ? "on (writes and Shell blocked for this session)" : "off"}`,
    ...(context.permissionPolicy === undefined ? [] : [`permissions: ${context.permissionPolicy.mode} (${describePermissionMode(context.permissionPolicy.mode)})`]),
    ...(context.webSearch === undefined ? [] : [
      `web search: ${context.webSearch.provider}${context.webSearch.automatic ? " (automatic)" : context.webSearch.approved ? " (approved for this process)" : context.permissionPolicy === undefined || context.permissionPolicy.mode === "unrestricted" ? "" : " (each query asks for approval)"}`,
    ]),
    ...(context.permissionPolicy === undefined ? [
      `file write grant: ${context.permissions === undefined ? "unavailable" : context.permissions.includes("file-write") ? "enabled" : "disabled"}`,
      `Shell grant:      ${context.permissions === undefined ? "unavailable" : context.permissions.includes("shell") ? "enabled" : "disabled"}`,
      `network grant:    ${context.permissions === undefined ? "unavailable" : !context.permissions.includes("shell") ? "unavailable (Shell disabled)" : context.permissions.includes("network") ? "enabled" : "disabled"}`,
    ] : []),
    ...usage,
    `context:   ${contextEstimate}`,
    ...(sessionFile !== undefined ? [`log:       ${sessionFile}`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

export interface ReplOptions {
  readonly tui?: boolean;
  readonly session: AgentSession;
  readonly shellApproval?: ShellApprovalGate;
  readonly liveRegion?: Pick<LiveRegion, "pause" | "resume">;
  /** Injectable read-only Git implementation for terminal integration tests. */
  readonly gitDiffReader?: typeof readLiveGitDiff;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly stderr: OutputStream;
  readonly banner?: string;
  readonly sessionFile?: string;
  readonly extensionCommands?: readonly RegisteredCommand[];
  readonly signIn?: SignIn;
  readonly providers?: ProviderControl;
  readonly offerProviderSetup?: boolean;
  readonly rememberProviderSetup?: () => Promise<void>;
  readonly sessionOptions?: SlashCommandContext["sessionOptions"];
  readonly compactionEnabled?: boolean;
  readonly providerName?: string;
  readonly modelName?: string;
  /** Configured search provider, absent when web_search is not registered. */
  readonly webSearch?: { readonly provider: string; readonly approved?: boolean };
  readonly automaticWebSearch?: () => string | undefined;
  readonly permissions?: readonly string[];
  readonly permissionPolicy?: PermissionPolicy;
  readonly sessionFileForSession?: SlashCommandContext["sessionFileForSession"];
}

/**
 * Hides what is typed for the duration of one answer.
 *
 * readline echoes every keystroke through `_writeToOutput`, so silencing that
 * keeps an API key off the screen and out of the scrollback. The original
 * writer is always restored, even if reading throws.
 */
async function withoutEcho<T>(
  readline: Interface,
  read: () => Promise<T>,
  echoWhile: () => boolean = () => false,
): Promise<T> {
  const internals = readline as unknown as {
    _writeToOutput?: (text: string) => void;
  };
  const original = internals._writeToOutput?.bind(readline);
  if (original === undefined) {
    return read();
  }
  internals._writeToOutput = (text: string): void => { if (echoWhile()) original(text); };
  try {
    return await read();
  } finally {
    internals._writeToOutput = original;
  }
}

async function readSetupChoice(
  readNextLine: () => Promise<string | undefined>,
  write: (text: string) => void,
  ids: readonly string[],
  active: string,
  title: string,
  label: (id: string) => string,
): Promise<string | undefined> {
  write(`${title}\n`);
  ids.forEach((id, index) => {
    write(`  ${index + 1}. ${label(id)}${id === active ? " (current)" : ""}\n`);
  });
  write("Choice (number or name, Enter cancels): ");
  const answer = await readNextLine();
  if (answer === undefined) return undefined;
  const choice = answer.trim();
  if (choice.length === 0) return undefined;
  const number = Number(choice);
  if (Number.isInteger(number) && number >= 1 && number <= ids.length) {
    return ids[number - 1];
  }
  return ids.find((id) => id.toLowerCase() === choice.toLowerCase());
}

function formatStatusBadge(status: ProviderCredentialStatus | undefined): string | undefined {
  if (status === undefined) return undefined;
  switch (status.source) {
    case "startup": return "--api-key";
    case "env": return `env (${status.detail ?? "ENV"})`;
    case "file": return status.detail ? `auth.json (${status.detail})` : "auth.json";
    case "oauth": return "OAuth";
    case "unknown": return "auth.json error";
    case "none": return "not configured";
  }
}

function isAuthenticationError(error: unknown, message: string): boolean {
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
  if (status === 401 || status === 403) return true;
  return /\b(401|403)\b|invalid[_\s-]?api[_\s-]?key|incorrect api key|authentication\s+fail|unauthorized/i.test(message);
}

async function writeAuthRecoveryHint(
  write: (text: string) => void,
  signIn: SignIn,
  provider: string,
): Promise<void> {
  let status: ProviderCredentialStatus | undefined;
  try {
    status = await signIn.credentialStatus?.(provider);
  } catch {
    status = undefined;
  }
  if (status?.source === "env") {
    const envName = status.detail ?? "environment variable";
    write(`Authentication failed using env (${envName}). Update ${envName} in your shell, or unset it and run /login ${provider}.\n`);
    return;
  }
  if (status?.source === "startup") {
    write(`Authentication failed using --api-key. Run /login ${provider} to save a replacement key.\n`);
    return;
  }
  const badge = formatStatusBadge(status);
  const origin = badge && badge !== "not configured" ? ` (${badge})` : "";
  write(`Authentication failed for ${provider}${origin}. Run /login ${provider} to update credentials, or /logout ${provider} to remove saved credentials.\n`);
}

async function submitApiKey(
  write: (text: string) => void,
  signIn: SignIn,
  targetProvider: string,
  key: string,
  activeProvider: string,
  activeModel?: string,
): Promise<boolean> {
  let result: CredentialSubmitResult;
  if (signIn.submitForProvider !== undefined) {
    result = await signIn.submitForProvider(targetProvider, key);
  } else {
    const error = await signIn.submit(key);
    result = error === undefined ? {} : { error };
  }
  if (result.error !== undefined) {
    write(`${result.error}\n`);
    return false;
  }
  if (result.warning !== undefined) {
    write(`${result.warning}\n`);
  }
  if (targetProvider !== activeProvider && signIn.submitForProvider !== undefined) {
    const active = activeModel ? `${activeProvider} / ${activeModel}` : activeProvider;
    write(`Stored the key for ${targetProvider}. Active model unchanged (${active}). Use /model to switch.\n`);
    return true;
  }
  write(signIn.ready()
    ? `Stored the key for ${targetProvider}. Ready for your next prompt.\n`
    : `Stored the key for ${targetProvider}. ${signIn.unavailableMessage?.() ?? "Finish Provider setup before sending a prompt."}\n`);
  return true;
}

async function runSignIn(
  readline: Interface,
  readNextLine: () => Promise<string | undefined>,
  write: (text: string) => void,
  signIn: SignIn,
  targetProvider: string = signIn.provider,
  activeProvider: string = signIn.provider,
  activeModel?: string,
): Promise<boolean> {
  // The key is read from the same line source the loop uses. readline's
  // question() competes with the loop's own iterator for input, so the answer
  // would be swallowed or never arrive.
  // The hidden readline answer must also be unavailable through the Up key.
  const discardKey = (history: string[]): void => { history.shift(); };
  readline.once("history", discardKey);
  let answer: string | undefined;
  try {
    answer = await withoutEcho(readline, () => {
      write(`API key for ${targetProvider} (hidden, saved locally; Enter skips): `);
      return readNextLine();
    });
  } finally {
    readline.off("history", discardKey);
  }
  write("\n");
  if (answer === undefined) {
    return false;
  }

  const key = answer.trim();
  if (key.length === 0) {
    write("Nothing entered; no key was stored.\n");
    return false;
  }

  return submitApiKey(write, signIn, targetProvider, key, activeProvider, activeModel);
}

/**
 * Reads prompts until the user leaves. Ctrl+C cancels a running answer, keeping
 * its transcript and log; at an idle prompt it closes the REPL.
 */
export async function runRepl(options: ReplOptions): Promise<number> {
  const consultations = new Consultations();
  let activeSession = options.session;
  const write = (text: string): void => {
    options.stderr.write(text);
  };
  const tuiInput = options.tui ? new TuiInput(options.input) : undefined;
  const readline = createInterface({
    input: tuiInput ?? options.input,
    output: options.output,
    terminal: true,
    prompt: REPL_PROMPT,
  });

  const menuPriority = ["status", "diff", "model", "login", "logout", "new", "resume", "help"];
  const commands: readonly SlashSuggestion[] = [...BUILT_IN_COMMANDS, ...(options.extensionCommands ?? []).map((command) => command.name)]
    .filter((name, index, all) => all.indexOf(name) === index)
    .sort((a, b) => {
      const rank = (name: string): number => {
        const index = menuPriority.indexOf(name);
        return index < 0 ? menuPriority.length : index;
      };
      return rank(a) - rank(b);
    })
    .map((name) => {
      const description = BUILT_IN_DESCRIPTIONS[name]
        ?? options.extensionCommands?.find(command => command.name === name)?.description;
      const suffix = description === undefined ? "" : `  ·  ${description}`;
      return { value: name, label: `/${name}${suffix}` };
    });

  const slashArguments: SlashArgumentProviders = {
    login: () => (options.providers?.providerIds() ?? []).map((id) => ({
      value: id,
      label: id === "deepseek" ? "Recommended" : "API key / subscription",
    })),
    logout: () => (options.providers?.providerIds() ?? []).map((id) => ({
      value: id,
      label: "remove saved credentials",
    })),
    provider: () => (options.providers?.providerIds() ?? []).map((id) => ({
      value: id,
      label: id === "deepseek" ? "Recommended" : "",
    })),
    model: () => (options.providers?.modelCatalog?.() ?? [])
      .filter((entry) => !entry.custom)
      .map((entry) => ({
        value: entry.id,
        label: entry.provider === options.providers?.provider && entry.model === options.providers?.model
          ? "current"
          : entry.provider,
      })),
    permissions: [
      { value: "ask-first", label: "ask before writes and shell" },
      { value: "workspace", label: "auto-allow workspace edits" },
      { value: "unrestricted", label: "allow without sandbox" },
      { value: "plan", label: "toggle read-only plan mode" },
    ],
  };

  let controller: AbortController | undefined;
  let questionMode = false;
  let promptVisible = false;
  let inputClosed = false;
  let signingIn = false;
  let interrupted = false;

  const showPrompt = (): void => {
    if (inputClosed || tuiInput !== undefined) return;
    promptVisible = true;
    readline.prompt();
  };
  let receivedLines = 0;
  readline.on("line", () => { receivedLines++; promptVisible = false; });
  readline.on("close", () => {
    inputClosed = true;
    controller?.abort();
    if (options.tui && promptVisible) {
      // Ctrl+D closes an empty input line without printing a newline.
      options.output.write("\r\u001B[2K");
      promptVisible = false;
    }
  });
  readline.on("SIGINT", () => {
    if (controller === undefined) {
      if (!options.tui) options.output.write("\n");
      interrupted = true;
      readline.close();
      return;
    }
    controller.abort();
  });

  if (options.banner !== undefined) {
    write(options.banner);
  }

  const lines = readline[Symbol.asyncIterator]();
  const readNextLine = async (): Promise<string | undefined> => {
    tuiInput?.acceptLine();
    const next = await lines.next();
    return next.done === true ? undefined : next.value;
  };

  const confirmConsultation = async (preview: string): Promise<boolean> => {
    if (inputClosed || !(options.input as { isTTY?: boolean }).isTTY ||
        !(options.stderr as { isTTY?: boolean }).isTTY) {
      write("An interactive terminal is required for confirmation.\n");
      return false;
    }
    const before = receivedLines;
    tuiInput?.setApprovalMode("skip");
    try {
      write("\n" + terminalText(preview) + " [y/N]\n");
      const answer = await readNextLine();
      // A line already queued before the preview cannot grant consent.
      return !inputClosed && receivedLines === before + 1 && answer?.trim().toLowerCase() === "y";
    } finally {
      tuiInput?.setApprovalMode();
    }
  };

  const runConsultation = async <T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    controller = new AbortController();
    tuiInput?.setBusy(true);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    try {
      signal.throwIfAborted();
      const result = await call(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      controller = undefined;
      tuiInput?.setBusy(false);
    }
  };

  const questionPresenter: QuestionPresenter = async (request, signal) => {
    if (inputClosed || controller?.signal.aborted === true) return { status: "unavailable", reason: "the local input channel is closed" };
    options.liveRegion?.pause();
    tuiInput?.setBusy(false);
    questionMode = true;
    const answers: QuestionAnswer[] = [];
    try {
      for (let index = 0; index < request.questions.length; index += 1) {
        const question = request.questions[index];
        if (question === undefined) continue;
        if (signal?.aborted) return { status: "cancelled" };
        let answer: QuestionAnswer["value"] | undefined;
        for (;;) {
          const width = Math.max(1, terminalWidth({ columns: (options.output as typeof options.output & { columns?: number }).columns }) - 1);
          const line = (value: string): void => { for (const part of wrapQuestionText(terminalText(value), width)) write(`${part}\n`); };
          line(`Question ${index + 1}/${request.questions.length} · ${question.header}`);
          line(question.question);
          question.options?.forEach((option, optionIndex) => {
            line(`  ${optionIndex + 1}. ${option.label}${option.description === undefined ? "" : ` — ${option.description}`}`);
          });
          if (question.options === undefined) line("Enter your answer.");
          else if (question.multiple === true) line(`Enter choice numbers separated by commas${question.allowFreeText === true ? "; use text:… to add a custom answer" : ""}.`);
          else line(`Enter a choice number${question.allowFreeText === true ? " or text:… for another answer" : ""}.`);
          line(options.tui === true
            ? "Type /cancel or press Esc to cancel this question. Ctrl+C cancels the run."
            : "Type /cancel to cancel this question. Ctrl+C cancels the run.");
          readline.setPrompt("answer> ");
          readline.prompt();
          let escaped = false;
          const cancelOnEscape = (): void => { escaped = true; if (!inputClosed) readline.write("\n"); };
          tuiInput?.setEscapeHandler(cancelOnEscape);
          const unblockOnAbort = (): void => { if (!inputClosed) readline.write("\n"); };
          signal?.addEventListener("abort", unblockOnAbort, { once: true });
          try {
            if (signal?.aborted) return { status: "cancelled" };
            const input = await readNextLine();
            if (signal?.aborted) return { status: "cancelled" };
            if (input === undefined) return { status: "unavailable", reason: "the local input channel closed before an answer arrived" };
            if (escaped || input.trim().toLowerCase() === "/cancel") return { status: "cancelled" };
            answer = parseQuestionAnswer(question, input);
            if (answer !== undefined) break;
            line("That answer does not match this question. Choose a listed number or enter a non-empty answer.");
          } finally {
            tuiInput?.setEscapeHandler(undefined);
            signal?.removeEventListener("abort", unblockOnAbort);
          }
        }
        answers.push({ questionId: question.id, value: answer });
      }
      if (inputClosed) return { status: "unavailable", reason: "the local input channel closed before the answer could be submitted" };
      return { ...request, answers };
    } finally {
      questionMode = false;
      readline.setPrompt(REPL_PROMPT);
      tuiInput?.setBusy(true);
      options.liveRegion?.resume();
    }
  };

  // Approval and normal input share the same readline iterator.
  if (options.shellApproval !== undefined) {
    options.shellApproval.setHandler(async (command, signal, context): Promise<ApprovalDecision> => {
      if (signal?.aborted) return { approved: false, reason: "cancelled" };
      let resizeListener: (() => void) | undefined;
      options.liveRegion?.pause();
      try {
        const width = terminalWidth({ columns: (options.output as typeof options.output & { columns?: number }).columns });
        const wraps = context?.startsWith(WEB_SEARCH_APPROVAL_PREFIX) === true;
        const reviewable = wraps || commandReviewable(command, width);
        const approvalOutput = options.output as typeof options.output & { columns?: number };
        let previewInvalidated = false;
        const invalidateOnResize = (): void => {
          if (approvalOutput.columns !== width) previewInvalidated = true;
        };
        if (!wraps) {
          resizeListener = invalidateOnResize;
          options.output.on("resize", invalidateOnResize);
        }
        write(approvalPreview(command, width, context ?? "Shell command", {
          wrap: wraps,
          compact: tuiInput !== undefined,
        }));
        if (!reviewable) {
          return { approved: false, reason: "unreviewable" };
        }
        tuiInput?.setApprovalMode("allow");
        tuiInput?.setBusy(false);
        if (tuiInput === undefined) {
          readline.setPrompt("approve> ");
          readline.prompt();
        }
        // Ctrl+C must unblock the pending line read, not leave the agent
        // stuck waiting for a reply to an approval that was cancelled.
        const unblockOnAbort = (): void => {
          if (!inputClosed) readline.write("\n");
        };
        signal?.addEventListener("abort", unblockOnAbort, { once: true });
        try {
          if (signal?.aborted) return { approved: false, reason: "cancelled" };
          const answer = await readNextLine();
          if (signal?.aborted) return { approved: false, reason: "cancelled" };
          if (answer === undefined) return { approved: false, reason: "unavailable" };
          if (answer.trim().toLowerCase() !== "y") return { approved: false, reason: "user" };
          const currentWidth = terminalWidth({ columns: (options.output as typeof options.output & { columns?: number }).columns });
          if (!wraps && (previewInvalidated || currentWidth !== width || !commandReviewable(command, currentWidth))) {
            write(`${fitLine("  Denied: resized; review again.", currentWidth - 1)}\n`);
            return { approved: false, reason: "unreviewable" };
          }
          return { approved: true };
        } finally {
          signal?.removeEventListener("abort", unblockOnAbort);
        }
      } finally {
        if (resizeListener !== undefined) options.output.off("resize", resizeListener);
        readline.setPrompt(REPL_PROMPT);
        tuiInput?.setApprovalMode();
        tuiInput?.setBusy(true);
        options.liveRegion?.resume();
      }
    });
  }

  /** Rounded inline composer with exclusive keyboard and paint ownership. */
  const collectEditor = async (): Promise<string | undefined> => {
    if (tuiInput === undefined) return undefined;
    let resolveDraft!: (draft: string | undefined) => void;
    const pending = new Promise<string | undefined>(resolve => { resolveDraft = resolve; });
    const output = options.output as typeof options.output & { columns?: number; rows?: number };
    const recent = activeSession.messages
      .filter((message): message is Extract<(typeof activeSession.messages)[number], { role: "user" }> => message.role === "user")
      .map(message => message.content)
      .filter(message => message.length > 0)
      .slice(-100);
    const footerIdentity = (): string | undefined => {
      const provider = options.providers?.provider ?? options.providerName;
      // A live Provider wins. Do not fall back to the startup model, and do
      // not invent a name when the model or provider is still unset.
      const model = options.providers === undefined ? options.modelName : options.providers.model;
      return formatFooterIdentity(provider, model);
    };
    const editor = new EditorController(output, resolveDraft, {
      history: recent,
      slashCommands: commands,
      slashArguments,
      color: terminalColorEnabled((output as { isTTY?: boolean }).isTTY === true, process.env),
      footerIdentity,
      ...(options.permissionPolicy !== undefined ? {
        footerStatus: () => idlePermissionHint(activeSession.planMode, options.permissionPolicy!.mode),
        onShiftTab: async () => {
          const policy = options.permissionPolicy;
          if (policy === undefined) return;
          if (activeSession.planMode) {
            await activeSession.setPlanMode(false);
            policy.setMode("workspace");
          } else if (policy.mode === "workspace") {
            policy.setMode("ask-first");
          } else {
            await activeSession.setPlanMode(true);
          }
        },
      } : {}),
    });
    const resized = (): void => { editor.resized(); };
    const closed = (): void => { editor.cancel(); };
    tuiInput.setRawHandler(chunk => { editor.receive(chunk); });
    output.on("resize", resized);
    readline.once("close", closed);
    options.input.once("end", closed);
    try {
      editor.begin();
      const result = await pending;
      if (editor.exitRequested.value) readline.close();
      return result;
    } finally {
      tuiInput.setRawHandler(undefined);
      output.off("resize", resized);
      readline.off("close", closed);
      options.input.off("end", closed);
    }
  };

  /** Read-only patch viewer, safe and separate from the model's tool calls. */
  const inspectPatch = async (override?: string, label?: string): Promise<void> => {
    const patch = override ?? mostRecentSuccessfulPatch(activeSession.messages);
    if (patch === undefined) {
      write("No successfully applied patch found in this session.\n");
      return;
    }
    if (tuiInput === undefined) {
      write("Interactive patch review requires the rich TUI in an interactive terminal; use /diff instead.\n");
      return;
    }
    let resolveReview!: () => void;
    const pending = new Promise<void>(resolve => { resolveReview = resolve; });
    const output = options.output as typeof options.output & { columns?: number; rows?: number };
    const review = new PatchReviewController(output, patch, resolveReview,
      process.env.NO_COLOR === undefined && process.env.TERM !== "dumb", label);
    const resized = (): void => { review.resized(); };
    const closed = (): void => { review.cancel(); };
    tuiInput.setRawHandler(chunk => { review.receive(chunk); });
    output.on("resize", resized);
    readline.once("close", closed);
    try {
      review.begin();
      await pending;
    } finally {
      tuiInput.setRawHandler(undefined);
      output.off("resize", resized);
      readline.off("close", closed);
    }
  };

  const inspectLiveGitDiff = async (mode: GitDiffMode): Promise<void> => {
    if (tuiInput === undefined) {
      write("Live Git review requires the rich TUI in an interactive terminal.\n");
      return;
    }
    // Explicit user confirmation before starting any local Git process.
    const root = terminalText(activeSession.cwd);
    write(`\nRead-only local Git diff (${mode}) in:\n${root}\nNo network, hooks, external diff or file writes. Approve once? [y/N]\n`);
    tuiInput.acceptLine();
    tuiInput.setApprovalMode("skip");
    readline.setPrompt("gitdiff> ");
    let allowed = false;
    try {
      readline.prompt();
      const answer = await readNextLine();
      allowed = answer?.trim().toLowerCase() === "y";
    } finally {
      tuiInput.setApprovalMode();
      readline.setPrompt(REPL_PROMPT);
    }
    if (!allowed) {
      write("Git diff review denied; no process started.\n");
      return;
    }
    try {
      const diff = await (options.gitDiffReader ?? readLiveGitDiff)(activeSession.cwd, mode);
      if (diff.trim().length === 0) {
        write(`No ${mode} tracked Git changes found.\n`);
        return;
      }
      await inspectPatch(diff, `live Git diff (${mode})`);
    } catch (error: unknown) {
      write(`${error instanceof Error ? error.message : "Git diff unavailable"}\n`);
    }
  };

  const chooseSetupOption = async (
    ids: readonly string[],
    active: string,
    title: string,
    label: (id: string) => string,
  ): Promise<string | undefined> => {
    if (ids.length === 0) return undefined;
    if (tuiInput === undefined) {
      return readSetupChoice(readNextLine, write, ids, active, title, label);
    }

    let resolveChoice!: (provider: string | undefined) => void;
    const pending = new Promise<string | undefined>(resolve => { resolveChoice = resolve; });
    const output = options.output as typeof options.output & { columns?: number; rows?: number };
    const picker = new ProviderPickerController(output, ids, active, resolveChoice, { title, item: label });
    const resized = (): void => { picker.resized(); };
    const closed = (): void => { picker.cancel(); };
    tuiInput.setRawHandler(chunk => { picker.receive(chunk); });
    output.on("resize", resized);
    readline.once("close", closed);
    options.input.once("end", closed);
    try {
      picker.begin();
      return await pending;
    } finally {
      tuiInput.setRawHandler(undefined);
      output.off("resize", resized);
      readline.off("close", closed);
      options.input.off("end", closed);
    }
  };

  const persistSetupIfReady = async (): Promise<void> => {
    if (!options.signIn?.ready()) return;
    try { await options.rememberProviderSetup?.(); }
    catch (error: unknown) { write(`Could not save model setup: ${error instanceof Error ? error.message : String(error)}\n`); }
  };

  const loadProviderStatuses = async (): Promise<ReadonlyMap<string, ProviderCredentialStatus>> => {
    const map = new Map<string, ProviderCredentialStatus>();
    const providers = options.providers;
    const statusFn = options.signIn?.credentialStatus;
    if (providers === undefined || statusFn === undefined) return map;
    for (const id of providers.providerIds()) {
      try {
        map.set(id, await statusFn.call(options.signIn, id));
      } catch {
        // Leave individual status absent if unavailable.
      }
    }
    return map;
  };

  const formatProviderLabel = (
    id: string,
    statuses: ReadonlyMap<string, ProviderCredentialStatus>,
  ): string => {
    const base = providerPickerLabel(id);
    const badge = formatStatusBadge(statuses.get(id));
    return badge === undefined ? base : `${base} · ${badge}`;
  };

  const promptForApiKey = async (targetProvider: string): Promise<boolean> => {
    const signIn = options.signIn;
    if (signIn === undefined) return false;
    const activeProvider = options.providers?.provider ?? signIn.provider;
    const activeModel = options.providers?.model;
    if (tuiInput === undefined) {
      return runSignIn(readline, readNextLine, write, signIn, targetProvider, activeProvider, activeModel);
    }

    let resolveSecret!: (outcome: SecretInputOutcome) => void;
    const pending = new Promise<SecretInputOutcome>((resolve) => { resolveSecret = resolve; });
    const output = options.output as typeof options.output & { columns?: number; rows?: number };
    const secret = new SecretInputController(output, resolveSecret, {
      title: `API key for ${targetProvider} (saved to auth.json)`,
    });
    const resized = (): void => { secret.resized(); };
    const closed = (): void => { secret.cancel("eof"); };
    tuiInput.setRawHandler((chunk) => { secret.receive(chunk); });
    output.on("resize", resized);
    readline.once("close", closed);
    options.input.once("end", closed);
    let outcome: SecretInputOutcome;
    try {
      secret.begin();
      outcome = await pending;
    } finally {
      tuiInput.setRawHandler(undefined);
      output.off("resize", resized);
      readline.off("close", closed);
      options.input.off("end", closed);
    }

    if (outcome.status === "interrupt") {
      interrupted = true;
      readline.close();
      return false;
    }
    if (outcome.status === "eof") {
      readline.close();
      return false;
    }
    if (outcome.status === "cancel") {
      write("Cancelled; no key was stored.\n");
      return false;
    }
    const key = outcome.value.trim();
    if (key.length === 0) {
      write("Nothing entered; no key was stored.\n");
      return false;
    }
    return submitApiKey(write, signIn, targetProvider, key, activeProvider, activeModel);
  };

  const chooseModelInteractive = async (): Promise<ModelPickerResult | undefined> => {
    const providers = options.providers;
    if (providers === undefined || tuiInput === undefined) return undefined;
    const statuses = await loadProviderStatuses();
    const catalog = providers.modelCatalog?.() ?? providers.providerIds().map((id) => ({
      id: `${id}/`,
      provider: id,
      model: "",
      custom: true,
    }));
    const items: ModelPickerItem[] = catalog.map((entry) => {
      const badge = formatStatusBadge(statuses.get(entry.provider));
      if (entry.custom) {
        return {
          id: entry.id,
          provider: entry.provider,
          model: "",
          label: `${entry.provider} · custom endpoint & model…`,
          ...(badge === undefined ? {} : { badge }),
          custom: true,
        };
      }
      return {
        id: entry.id,
        provider: entry.provider,
        model: entry.model,
        label: `${entry.provider} / ${entry.model}`,
        ...(badge === undefined ? {} : { badge }),
      };
    });
    const activeId = `${providers.provider}/${providers.model ?? ""}`;
    let resolveModel!: (result: ModelPickerResult | undefined) => void;
    const pending = new Promise<ModelPickerResult | undefined>((resolve) => { resolveModel = resolve; });
    const output = options.output as typeof options.output & { columns?: number; rows?: number };
    const picker = new ModelPickerController(output, items, activeId, resolveModel);
    const resized = (): void => { picker.resized(); };
    const closed = (): void => { picker.cancel(); };
    tuiInput.setRawHandler((chunk) => { picker.receive(chunk); });
    output.on("resize", resized);
    readline.once("close", closed);
    options.input.once("end", closed);
    try {
      picker.begin();
      return await pending;
    } finally {
      tuiInput.setRawHandler(undefined);
      output.off("resize", resized);
      readline.off("close", closed);
      options.input.off("end", closed);
    }
  };

  const chooseProvider = async (
    title: string,
    ids?: readonly string[],
  ): Promise<string | undefined> => {
    const providers = options.providers;
    if (providers === undefined) return undefined;
    const statuses = await loadProviderStatuses();
    return chooseSetupOption(
      ids ?? providers.providerIds(),
      providers.provider,
      title,
      (id) => formatProviderLabel(id, statuses),
    );
  };

  const signInWithSubscription = async (
    target: "openai" | "xai",
    activate = true,
  ): Promise<void> => {
    const signIn = options.signIn;
    if (signIn?.oauth === undefined && signIn?.oauthForProvider === undefined) {
      write("OAuth sign-in is unavailable in this session.\n");
      return;
    }
    controller = new AbortController();
    tuiInput?.setBusy(true);
    try {
      write("Waiting for subscription sign-in. Ctrl+C cancels.\n");
      const failure = signIn.oauthForProvider !== undefined
        ? await signIn.oauthForProvider(target, controller.signal, { activate })
        : await signIn.oauth!(target, controller.signal);
      if (failure !== undefined) {
        write(failure);
      } else if (!activate && options.providers !== undefined && options.providers.provider !== target) {
        write(`Signed in to ${target} subscription. Active model unchanged (${options.providers.provider}${options.providers.model ? ` / ${options.providers.model}` : ""}). Use /model to switch.\n`);
      } else {
        write(`Signed in to ${target} subscription for this session. Ready for your next prompt.\n`);
      }
    } finally {
      tuiInput?.setBusy(false);
      controller = undefined;
    }
  };

  const promptMissingSetup = async (): Promise<boolean> => {
    const providers = options.providers;
    if (providers === undefined) return false;
    for (const field of providers.missingSetup ?? []) {
      write(field === "model" ? "Model ID (Enter cancels): " : "API endpoint URL (Enter cancels): ");
      const value = (await readNextLine())?.trim();
      if (!value) return false;
      const configured = field === "model"
        ? await providers.changeModel(value, "setup")
        : await providers.changeEndpoint(value, "setup");
      write(configured.message);
      if (!configured.ok) return false;
    }
    return true;
  };

  const connectProvider = async (startup: boolean): Promise<void> => {
    const { providers, signIn } = options;
    if (providers === undefined || signIn === undefined) return;
    const wasReady = signIn.ready();
    signingIn = true;
    try {
      const statuses = await loadProviderStatuses();
      const chosen = await chooseSetupOption(
        providers.providerIds(),
        providers.provider,
        startup ? "Connect a model · Select a Provider" : "Select a Provider for /login",
        (id) => formatProviderLabel(id, statuses),
      );
      if (chosen === undefined) {
        write("No Provider selected; no key was stored.\n");
        return;
      }

      const shouldActivate = startup || !wasReady || signIn.submitForProvider === undefined;
      if (!shouldActivate) {
        const status = statuses.get(chosen);
        const supportsOAuth = (signIn.oauth !== undefined || signIn.oauthForProvider !== undefined)
          && (chosen === "openai" || chosen === "xai");
        const hasStored = status?.hasStoredApiKey === true || status?.hasStoredOAuth === true;
        const actions: string[] = ["key"];
        if (supportsOAuth) actions.push("oauth");
        if (hasStored && signIn.clearCredentials !== undefined) actions.push("remove");

        let action: string | undefined = "key";
        if (actions.length > 1) {
          const badge = formatStatusBadge(status);
          action = await chooseSetupOption(
            actions,
            "key",
            `Manage ${chosen} credentials${badge ? ` (${badge})` : ""}`,
            (id) => {
              if (id === "key") return status?.hasStoredApiKey ? "Replace saved API key" : "Enter an API key";
              if (id === "oauth") {
                return status?.hasStoredOAuth
                  ? "Re-authenticate subscription (OAuth)"
                  : chosen === "openai" ? "Sign in with ChatGPT" : "Sign in with xAI";
              }
              return "Remove saved credential";
            },
          );
          if (action === undefined) {
            write("Cancelled; credentials unchanged.\n");
            return;
          }
        }

        if (action === "remove") {
          write(`${await signIn.clearCredentials!(chosen, "all")}\n`);
          return;
        }
        if (action === "oauth" && (chosen === "openai" || chosen === "xai")) {
          await signInWithSubscription(chosen, chosen === providers.provider);
          return;
        }
        await promptForApiKey(chosen);
        return;
      }

      const selected = await providers.select(chosen, "setup");
      write(selected.message);
      if (!selected.ok || (startup && signIn.ready())) return;

      if (!(await promptMissingSetup())) return;
      if (startup && signIn.ready()) return;

      if (signIn.oauth !== undefined && (chosen === "openai" || chosen === "xai")) {
        const method = await chooseSetupOption(["key", "oauth"], "", `Connect ${chosen} · Choose a sign-in method`, (id) =>
          id === "key" ? "Enter an API key" : chosen === "openai" ? "Sign in with ChatGPT" : "Sign in with xAI");
        if (method === undefined) return;
        if (method === "oauth") {
          await signInWithSubscription(chosen, true);
          return;
        }
      }
      await promptForApiKey(chosen);
    } finally {
      signingIn = false;
      await persistSetupIfReady();
    }
  };

  const signInAfterProviderSelection = async (): Promise<void> => {
    if (!options.tui || options.signIn === undefined) return;
    let missingKey: boolean;
    try {
      missingKey = options.signIn.needsApiKey === undefined
        ? !options.signIn.ready()
        : await options.signIn.needsApiKey();
    } catch (error: unknown) {
      write(`Could not check saved API key: ${error instanceof Error ? error.message : String(error)}\n`);
      return;
    }
    if (!missingKey) return;
    const activeProvider = options.providers?.provider ?? options.signIn.provider;
    signingIn = true;
    try {
      if (options.signIn.oauth !== undefined && (activeProvider === "openai" || activeProvider === "xai")) {
        const method = await chooseSetupOption(["key", "oauth"], "key", `Connect ${activeProvider} · Choose a sign-in method`, (id) =>
          id === "key" ? "Enter an API key" : activeProvider === "openai" ? "Sign in with ChatGPT" : "Sign in with xAI");
        if (method === undefined) return;
        if (method === "oauth") {
          await signInWithSubscription(activeProvider, true);
          return;
        }
      }
      await promptForApiKey(activeProvider);
    } finally {
      signingIn = false;
    }
  };

  try {
    if (options.offerProviderSetup && options.signIn?.ready() === false) {
      await connectProvider(true);
      if (!inputClosed && !options.signIn.ready()) write("Run /login to connect a model before sending a prompt.\n");
    }
    showPrompt();
    for (;;) {
      let line = tuiInput !== undefined
        ? await collectEditor()
        : await readNextLine();
      if (line === undefined) {
        if (inputClosed) break;
        continue;
      }
      if (line.trim().length === 0) {
        showPrompt();
        continue;
      }

      const trimmed = line.trim();
      if (consultations.matches(trimmed, options.providers)) {
        try {
          line = await consultations.handle(trimmed, options.providers, {
            write, confirm: confirmConsultation, run: runConsultation, workspace: activeSession.cwd,
            diff: tuiInput ? () => (options.gitDiffReader ?? readLiveGitDiff)(activeSession.cwd, "head") : undefined,
          });
        } catch (error) {
          // Provider errors can include credentials or the original request body.
          if (error instanceof DOMException && error.name === "TimeoutError") write("Consultation timed out.\n");
          else if (error instanceof DOMException && error.name === "AbortError") write("Consultation cancelled.\n");
          else write("Consultation failed. Check /login and the target model.\n");
          line = undefined;
        }
        if (inputClosed) break;
        if (line === undefined) {
          showPrompt();
          continue;
        }
      }
      if (/^\/clear(?:\s|$)/.test(trimmed)) consultations.reset();
      if (tuiInput !== undefined && trimmed === "/diff patch") {
        await inspectPatch();
        if (inputClosed) break;
        showPrompt();
        continue;
      }
      if (tuiInput !== undefined && (trimmed === "/diff" || trimmed === "/diff --staged")) {
        await inspectLiveGitDiff(trimmed.endsWith("--staged") ? "staged" : "working");
        if (inputClosed) break;
        showPrompt();
        continue;
      }
      if (tuiInput !== undefined) {
        const isOutputTTY = typeof options.output === "object" && options.output !== null && "isTTY" in options.output && options.output.isTTY === true;
        const useColor = terminalColorEnabled(isOutputTTY, process.env);
        const promptWidth = terminalWidth({ columns: (options.output as typeof options.output & { columns?: number }).columns });
        write(`${formatUserPrompt(line, promptWidth, useColor)}\n\n`);
      }
      const automaticSearchName = options.automaticWebSearch?.();
      const webSearch = options.webSearch ?? (automaticSearchName === undefined
        ? undefined
        : { provider: automaticSearchName, automatic: true });
      const outcome = handleSlashCommand(line, {
        session: activeSession,
        write,
        width: terminalWidth({ columns: (options.output as typeof options.output & { columns?: number }).columns }),
        color: options.tui === true && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb",
        ...(options.sessionFile === undefined
          ? {}
          : { sessionFile: options.sessionFile }),
        ...(options.sessionFileForSession === undefined ? {} : { sessionFileForSession: options.sessionFileForSession }),
        ...(options.extensionCommands === undefined
          ? {}
          : { extensionCommands: options.extensionCommands }),
        ...(options.signIn === undefined ? {} : { signIn: options.signIn }),
        ...(options.providers === undefined ? {} : { providers: options.providers }),
        ...(options.compactionEnabled === undefined ? {} : { compactionEnabled: options.compactionEnabled }),
        ...(options.providerName === undefined ? {} : { providerName: options.providerName }),
        ...(options.modelName === undefined ? {} : { modelName: options.modelName }),
        ...(webSearch === undefined ? {} : { webSearch }),
        ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
        ...(options.permissionPolicy === undefined ? {} : { permissionPolicy: options.permissionPolicy }),
        ...(options.tui === true ? { tui: true } : {}),
        ...(tuiInput !== undefined ? { interactivePicker: true } : {}),
        ...(options.sessionOptions === undefined ? {} : { sessionOptions: options.sessionOptions }),
      });
      if (outcome === "exit") {
        break;
      }
      if (typeof outcome === "object" && outcome.kind === "logout") {
        const signIn = options.signIn;
        if (signIn !== undefined) {
          if (outcome.providerArgument.length > 0) {
            if (signIn.clearCredentials !== undefined) {
              write(`${await signIn.clearCredentials(outcome.providerArgument, "all")}\n`);
            } else {
              const result = await signIn.signOut?.();
              write(`${result ?? "Signed out of the current OAuth subscription."}\n`);
            }
          } else if (options.providers !== undefined && signIn.credentialStatus !== undefined && signIn.clearCredentials !== undefined) {
            const statuses = await loadProviderStatuses();
            const storedIds = options.providers.providerIds().filter((id) => {
              const status = statuses.get(id);
              return status?.hasStoredApiKey === true || status?.hasStoredOAuth === true;
            });
            if (storedIds.length === 0) {
              const activeStatus = statuses.get(options.providers.provider);
              const envHint = activeStatus?.source === "env"
                ? ` (${activeStatus.detail} is set in your environment and cannot be cleared by /logout.)`
                : "";
              write(`No saved credentials found in auth.json or oauth.json.${envHint}\n`);
            } else {
              signingIn = true;
              let chosen: string | undefined;
              try {
                chosen = await chooseSetupOption(
                  storedIds,
                  options.providers.provider,
                  "Select a Provider to /logout",
                  (id) => formatProviderLabel(id, statuses),
                );
              } finally {
                signingIn = false;
              }
              if (chosen === undefined) {
                write("Cancelled; no credentials were removed.\n");
              } else {
                write(`${await signIn.clearCredentials(chosen, "all")}\n`);
              }
            }
          } else {
            const result = await signIn.signOut?.();
            write(`${result ?? "Signed out of the current OAuth subscription."}\n`);
          }
        }
        if (tuiInput !== undefined && inputClosed) break;
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "login") {
        if (outcome.providerArgument === "oauth" || /^oauth\s+(openai|xai)$/.test(outcome.providerArgument)) {
          const [, requested] = outcome.providerArgument.split(/\s+/, 2);
          const target = requested ?? options.providers?.provider ?? options.providerName;
          if (target !== "openai" && target !== "xai") {
            write("Use /login oauth openai or /login oauth xai.\n");
            showPrompt();
            continue;
          }
          if (options.signIn?.oauth === undefined && options.signIn?.oauthForProvider === undefined) {
            write("OAuth sign-in is unavailable in this session.\n");
            showPrompt();
            continue;
          }
          if (options.providers && options.providers.provider !== target) {
            const selected = await options.providers.select(target);
            write(selected.message);
            if (!selected.ok) { showPrompt(); continue; }
          }
          await signInWithSubscription(target, true);
          await persistSetupIfReady();
          showPrompt();
          continue;
        }
        if (outcome.providerArgument.length > 0) {
          if (options.providers === undefined) {
            write("Provider switching is unavailable in this session.\n");
            showPrompt();
            continue;
          }
          const target = outcome.providerArgument;
          if (!options.providers.providerIds().includes(target)) {
            write("Unknown Provider. Use /login to see the available Providers.\n");
            showPrompt();
            continue;
          }
          const shouldActivate = options.signIn === undefined
            || !options.signIn.ready()
            || options.signIn.submitForProvider === undefined;
          if (shouldActivate) {
            const selected = await options.providers.select(target);
            write(selected.message);
            if (!selected.ok) {
              showPrompt();
              continue;
            }
          }
          if (options.signIn !== undefined) {
            signingIn = true;
            try {
              await promptForApiKey(target);
            } finally {
              signingIn = false;
            }
            if (target === options.providers.provider) await persistSetupIfReady();
          }
          if (tuiInput !== undefined && inputClosed) break;
          showPrompt();
          continue;
        }
        if (options.providers !== undefined && options.signIn !== undefined) {
          await connectProvider(false);
          if (tuiInput !== undefined && inputClosed) break;
          showPrompt();
          continue;
        }
        if (options.signIn !== undefined) {
          signingIn = true;
          try {
            await promptForApiKey(options.signIn.provider);
          } finally {
            signingIn = false;
          }
          await persistSetupIfReady();
        }
        if (tuiInput !== undefined && inputClosed) break;
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && (outcome.kind === "provider" || outcome.kind === "model" || outcome.kind === "endpoint")) {
        if (options.providers !== undefined) {
          if (outcome.kind === "model" && outcome.argument.length === 0 && tuiInput !== undefined) {
            signingIn = true;
            let chosen: ModelPickerResult | undefined;
            try {
              chosen = await chooseModelInteractive();
            } finally {
              signingIn = false;
            }
            if (chosen === undefined) {
              write("No model selected; current model retained.\n");
              if (inputClosed) break;
              showPrompt();
              continue;
            }
            if (chosen.kind === "item" && chosen.item.custom) {
              const selected = await options.providers.select(chosen.item.provider, "setup");
              write(selected.message);
              if (selected.ok && await promptMissingSetup()) {
                await signInAfterProviderSelection();
                await persistSetupIfReady();
              }
            } else {
              const spec = chosen.kind === "custom-model" ? chosen.spec : chosen.item.id;
              const selected = options.providers.selectModel !== undefined
                ? await options.providers.selectModel(spec)
                : await options.providers.changeModel(spec);
              write(selected.message);
              if (selected.ok) {
                await signInAfterProviderSelection();
                await persistSetupIfReady();
              }
            }
            if (inputClosed) break;
            showPrompt();
            continue;
          }
          if (outcome.kind === "provider" && outcome.argument.length === 0 && tuiInput !== undefined) {
            signingIn = true;
            let chosen: string | undefined;
            try {
              chosen = await chooseProvider("Select a Provider");
            } finally {
              signingIn = false;
            }
            if (chosen === undefined) {
              write("No Provider selected; current Provider retained.\n");
              if (inputClosed) break;
              showPrompt();
              continue;
            }
            const selected = await options.providers.select(chosen);
            write(selected.message);
            if (selected.ok) {
              await signInAfterProviderSelection();
              await persistSetupIfReady();
            }
            if (inputClosed) break;
            showPrompt();
            continue;
          }
          const selected = outcome.kind === "provider"
            ? await options.providers.select(outcome.argument)
            : outcome.kind === "model"
              ? (options.providers.selectModel !== undefined
                ? await options.providers.selectModel(outcome.argument)
                : await options.providers.changeModel(outcome.argument))
              : await options.providers.changeEndpoint(outcome.argument);
          write(selected.message);
          if (selected.ok) {
            if (outcome.kind === "provider" || outcome.kind === "model") {
              await signInAfterProviderSelection();
            }
            await persistSetupIfReady();
          }
        }
        if (tuiInput !== undefined && inputClosed) break;
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "compact") {
        if (options.compactionEnabled === false) write("Manual compaction is unavailable because --no-compaction is active.\n");
        else {
          controller = new AbortController();
          tuiInput?.setBusy(true);
          write("Compacting older conversation history… Ctrl+C cancels.\n");
          try {
            const compacted = await activeSession.compact(controller.signal);
            write(compacted ? "Compaction checkpoint saved. Full transcript retained.\n" : "Nothing new to compact; existing checkpoint retained.\n");
          } catch (error: unknown) {
            write(`Compaction failed: ${error instanceof Error ? error.message : String(error)}\n`);
          } finally { controller = undefined; tuiInput?.setBusy(false); }
        }
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "rename") {
        try { await activeSession.rename(outcome.title); write(`Session renamed: ${activeSession.title}\n`); }
        catch (error: unknown) { write(`Rename failed: ${error instanceof Error ? error.message : String(error)}\n`); }
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "plan") {
        try {
          await activeSession.setPlanMode(outcome.enabled);
          write(`Plan Mode ${activeSession.planMode ? "on" : "off"}. ${activeSession.planMode ? "Built-in read tools, configured web_search, update_plan, and question may execute." : "Session capabilities restored."}\n`);
        } catch (error: unknown) { write(`Could not change Plan Mode: ${error instanceof Error ? error.message : String(error)}\n`); }
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "permission-mode") {
        options.permissionPolicy?.setMode(outcome.mode);
        write(`Permission mode set to ${outcome.mode}. ${describePermissionMode(outcome.mode)} This mode lasts for this process and will not be restored from a saved session.\n`);
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "new-session") {
        try {
          const next = await options.sessionOptions?.create?.(outcome.title);
          if (next === undefined) throw new Error("Session creation is unavailable.");
          await activeSession.close();
          activeSession = next;
          consultations.reset();
          write(`Started a new session${next.title ? ` · ${next.title}` : ""}. Previous session saved.\n`);
        } catch (error: unknown) { write(`Could not start a new session: ${error instanceof Error ? error.message : String(error)}\n`); }
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "resume-session") {
        try {
          let id = outcome.id;
          if (!id) {
            const items = await options.sessionOptions?.list?.();
            if (!items?.length) throw new Error("No saved sessions in this workspace.");
            write(`Saved sessions in ${activeSession.cwd}:\n${items.map(item => `  ${item.id}${item.title ? ` · ${item.title}` : ""}`).join("\n")}\nUse /resume ID to switch.\n`);
          } else {
            const next = await options.sessionOptions?.resume?.(id);
            if (next === undefined) throw new Error(`Unknown session in this workspace: ${id}`);
            await activeSession.close();
            activeSession = next;
            consultations.reset();
            write(`Resumed saved session${next.title ? ` · ${next.title}` : ""}.\n`);
          }
        } catch (error: unknown) { write(`Could not resume session: ${error instanceof Error ? error.message : String(error)}\n`); }
        showPrompt();
        continue;
      }
      if (typeof outcome === "object" && outcome.kind === "extension") {
        // An extension command runs here rather than inside the parser so it may
        // be async, and so a throwing command cannot take the REPL down.
        try {
          await outcome.command.run({
            session: activeSession,
            write,
            argument: outcome.argument,
          });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          write(`/${outcome.command.name} failed: ${message}\n`);
        }
        showPrompt();
        continue;
      }
      if (outcome === "handled") {
        showPrompt();
        continue;
      }

      if (options.signIn !== undefined && !options.signIn.ready()) {
        // Saying this before the run starts is clearer than letting the Provider
        // call fail and reporting it as an agent failure.
        write(`${options.providers?.unavailableMessage?.() ?? `No API key for ${options.signIn.provider}. Run /login or use /provider to switch.`}\n`);
        showPrompt();
        continue;
      }

      controller = new AbortController();
      tuiInput?.setBusy(true);
      try {
        const signal = controller.signal;
        const prompt = () => activeSession.prompt(line, { signal, questionPresenter });
        if (options.tui) await withoutEcho(readline, prompt, () => questionMode);
        else await prompt();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Unknown error";
        write(`Agent failed: ${message}\n`);
        if (options.signIn !== undefined && isAuthenticationError(error, message)) {
          await writeAuthRecoveryHint(write, options.signIn, options.providers?.provider ?? options.signIn.provider);
        }
      } finally {
        controller = undefined;
        tuiInput?.setBusy(false);
      }
      showPrompt();
    }

  } finally {
    options.shellApproval?.setHandler(undefined);
    readline.close();
    tuiInput?.dispose();
    await activeSession.close();
  }
  return interrupted ? 130 : 0;
}
