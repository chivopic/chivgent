import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionPolicy } from "../src/permissions.js";
import { ShellApprovalGate } from "../src/shell/approval.js";
import type { ProviderControl } from "../src/repl.js";
import type { ModelSelection } from "../src/prompts.js";

const harness = vi.hoisted(() => {
  const stream = () => ({
    isTTY: true,
    rows: 24,
    columns: 80,
    write: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    setEncoding: vi.fn(),
  });
  const liveRegion = {
    listener: vi.fn(),
    stop: vi.fn(),
    resized: vi.fn(),
    reset: vi.fn(),
  };
  return {
    process: {
      argv: ["node", "/workspace/dist/cli.js"],
      env: {} as Record<string, string>,
      stdin: stream(),
      stdout: stream(),
      stderr: stream(),
      cwd: vi.fn(() => "/workspace"),
      on: vi.fn(),
      off: vi.fn(),
      exitCode: 0,
    },
    runRepl: vi.fn(async (_options: Record<string, unknown>) => 0),
    createConfiguredClient: vi.fn(async (): Promise<object | string> => ({})),
    resolveCredential: vi.fn(async () => ({ apiKey: "fake-deepseek-key" })),
    defaultCredentialResolver: vi.fn(),
    createLocalSession: vi.fn((_config: Record<string, unknown>) => ({
      id: "session-test",
      subscribe: vi.fn(() => () => undefined),
    })),
    createLiveRegion: vi.fn((_options: Record<string, unknown>) => liveRegion),
    liveRegion,
    createEventRenderer: vi.fn(() => vi.fn()),
  };
});

vi.mock("node:process", () => ({ default: harness.process }));
vi.mock("../src/repl.js", () => ({
  BUILT_IN_COMMANDS: [],
  runRepl: harness.runRepl,
}));
vi.mock("../src/providers/client.js", () => ({
  createConfiguredClient: harness.createConfiguredClient,
  defaultCredentialResolver: harness.defaultCredentialResolver,
}));
vi.mock("../src/cli-runtime.js", () => ({
  createLocalSession: harness.createLocalSession,
}));
vi.mock("../src/tui/live.js", () => ({
  createLiveRegion: harness.createLiveRegion,
  terminalWidth: () => 80,
}));
vi.mock("../src/tui/welcome.js", () => ({ welcome: () => "welcome" }));
vi.mock("../src/render.js", () => ({
  createEventRenderer: harness.createEventRenderer,
  createJsonEventWriter: vi.fn(() => vi.fn()),
}));

const { main } = await import("../src/cli.js");

describe("CLI terminal UI wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.process.env = {};
    harness.process.stdin.isTTY = true;
    harness.process.stdout.isTTY = true;
    harness.process.stderr.isTTY = true;
  });

  it("wires default local TTY sessions to the live region and inline composer", async () => {
    expect(await main(["--no-session", "--no-extensions"])).toBe(0);

    expect(harness.createLiveRegion).toHaveBeenCalledOnce();
    const liveOptions = harness.createLiveRegion.mock.calls[0]?.[0] as {
      hideCursor?: boolean;
      footerIdentity?: () => string | undefined;
      footerStatus?: () => string | undefined;
    };
    const replOptions = harness.runRepl.mock.calls[0]?.[0] as {
      providers?: ProviderControl;
      permissionPolicy?: PermissionPolicy;
    };
    expect(liveOptions.hideCursor).toBe(true);
    expect(liveOptions.footerIdentity?.()).toBe(`${replOptions.providers?.provider} · ${replOptions.providers?.model}`);
    expect(liveOptions.footerStatus?.()).toBe("Ask for me");
    replOptions.permissionPolicy?.setMode("workspace");
    expect(liveOptions.footerStatus?.()).toBe("Auto mode");
    replOptions.permissionPolicy?.setMode("ask-first");
    expect(harness.runRepl).toHaveBeenCalledOnce();
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({
      tui: true,
      output: harness.process.stderr,
      liveRegion: harness.liveRegion,
    });
    expect((harness.createLocalSession.mock.calls[0]?.[0].options as Record<string, unknown>)).toMatchObject({
      allowWrites: false,
      allowShell: false,
    });
    expect(harness.createLocalSession.mock.calls[0]?.[0].permissionPolicy).toMatchObject({ mode: "ask-first" });
    expect(harness.runRepl.mock.calls[0]?.[0].permissionPolicy).toMatchObject({ mode: "ask-first" });
    expect(harness.createLocalSession.mock.calls[0]?.[0].options).not.toHaveProperty("permissionMode");
    expect(harness.runRepl.mock.calls[0]?.[0].banner).not.toContain("session-test");
  });

  it("keeps --simple on the append-only renderer and stdout REPL", async () => {
    expect(await main(["--simple", "--no-session", "--no-extensions"])).toBe(0);

    expect(harness.createLiveRegion).not.toHaveBeenCalled();
    expect(harness.createEventRenderer).toHaveBeenCalledOnce();
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({
      tui: false,
      output: harness.process.stdout,
    });
    expect(harness.createLocalSession.mock.calls[0]?.[0].permissionPolicy).toBeUndefined();
    expect(harness.runRepl.mock.calls[0]?.[0].banner).not.toContain("session-test");
  });

  it("offers model setup when an interactive launch has no configured client", async () => {
    harness.createConfiguredClient.mockResolvedValueOnce("No API key for openai.");
    const status = await main(["--provider", "openai", "--no-session", "--no-extensions"]);

    expect(status).toBe(0);
    expect(harness.runRepl.mock.calls[0]?.[0].offerProviderSetup).toBe(true);
  });

  it("reuses a saved DeepSeek key on bare launch and honors an explicit Provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "chivgent-startup-"));
    harness.process.env.CHIVGENT_HOME = home;
    try {
      await writeFile(join(home, "auth.json"), JSON.stringify({ deepseek: "fake-deepseek-key" }), { mode: 0o600 });
      harness.createConfiguredClient.mockResolvedValueOnce("No API key for openai.");
      const flags = ["--no-session", "--no-extensions"];

      expect(await main(flags)).toBe(0);
      const fallback = harness.runRepl.mock.calls.at(-1)?.[0];
      expect(fallback?.offerProviderSetup).toBe(false);
      expect((fallback?.providers as ProviderControl).provider).toBe("deepseek");

      harness.createConfiguredClient.mockResolvedValueOnce("No API key for openai.");
      expect(await main([...flags, "--provider", "openai"])).toBe(0);
      const explicit = harness.runRepl.mock.calls.at(-1)?.[0];
      expect(explicit?.offerProviderSetup).toBe(true);
      expect((explicit?.providers as ProviderControl).provider).toBe("openai");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("exits a one-shot run without opening setup when credentials are missing", async () => {
    harness.createConfiguredClient.mockResolvedValueOnce("No API key for openai.");

    expect(await main(["--no-session", "--no-extensions", "Hello"])).toBe(1);
    expect(harness.runRepl).not.toHaveBeenCalled();
  });

  it.each([{ flags: [] }, { flags: ["--simple"] }])("reads the live provider control for model identity with flags $flags", async ({ flags }) => {
    expect(await main([...flags, "--no-session", "--no-extensions", "--provider", "deepseek", "--model", "deepseek-chat"])).toBe(0);
    const selection = harness.createLocalSession.mock.calls[0]?.[0].modelSelection as () => ModelSelection;
    const control = harness.runRepl.mock.calls[0]?.[0].providers as ProviderControl;
    expect(selection()).toMatchObject({ provider: "deepseek", model: "deepseek-chat" });
    vi.spyOn(control, "provider", "get").mockReturnValue("openai-compatible");
    vi.spyOn(control, "model", "get").mockReturnValue("switched-model");
    expect(selection()).toMatchObject({ provider: "openai-compatible", model: "switched-model" });
  });

  it("keeps explicit --tui working with redirected stdout", async () => {
    harness.process.stdout.isTTY = false;

    expect(await main(["--tui", "--no-session", "--no-extensions"])).toBe(0);
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({
      tui: true,
      output: harness.process.stderr,
    });
  });

  it.each([
    { flags: ["--allow-writes"], label: "--allow-writes" },
    { flags: ["--allow-shell"], label: "--allow-shell" },
    { flags: ["--allow-shell", "--approve-all-shell"], label: "--approve-all-shell" },
    { flags: ["--allow-shell", "--shell-network"], label: "--shell-network" },
  ])("keeps legacy permission flag $label in the rich TUI", async ({ flags }) => {
    expect(await main([...flags, "--no-session", "--no-extensions"])).toBe(0);
    expect(harness.createLocalSession.mock.calls[0]?.[0].permissionPolicy).toBeUndefined();
  });

  it("honors an explicit modern permission mode", async () => {
    expect(await main(["--permission-mode", "workspace", "--no-session", "--no-extensions"])).toBe(0);
    expect(harness.createLocalSession.mock.calls[0]?.[0].permissionPolicy).toMatchObject({ mode: "workspace" });
  });

  it("wires detailed approval decisions into the modern shell permission policy", async () => {
    expect(await main(["--permission-mode", "workspace", "--no-session", "--no-extensions"])).toBe(0);
    const config = harness.createLocalSession.mock.calls[0]?.[0];
    const gate = config?.shellApproval as ShellApprovalGate;
    const policy = config?.permissionPolicy as PermissionPolicy;
    gate.setHandler(async () => ({ approved: false, reason: "unreviewable" }));

    await expect(policy.authorizeShell("curl https://example.test", "network"))
      .resolves.toMatchObject({ approved: false, reason: "unreviewable" });
  });

  it("passes an explicitly configured search provider to the REPL", async () => {
    expect(await main([
      "--simple", "--no-session", "--no-extensions",
      "--web-search", "https://search.example",
    ])).toBe(0);
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({
      webSearch: { provider: "searxng (search.example)" },
    });
    expect(harness.createLocalSession.mock.calls[0]?.[0].options).toMatchObject({
      webSearch: { url: "https://search.example" },
    });
  });

  it("uses only the DeepSeek credential source for approved DeepSeek web search", async () => {
    harness.defaultCredentialResolver.mockReturnValue({ resolve: harness.resolveCredential });
    expect(await main([
      "--provider", "openai", "--api-key", "openai-only-key", "--no-session", "--no-extensions",
      "--web-search", "deepseek", "--approve-web-search",
    ])).toBe(0);
    expect(harness.defaultCredentialResolver).toHaveBeenCalledWith({});
    expect(harness.resolveCredential).toHaveBeenCalledWith(expect.objectContaining({ id: "deepseek" }));
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({
      webSearch: { provider: "DeepSeek Search (api.deepseek.com)", approved: true },
    });
  });

  it("offers the active model's search backend in the TUI without launch flags", async () => {
    const backend = { name: "DeepSeek Search (api.deepseek.com)", search: vi.fn() };
    harness.createConfiguredClient.mockResolvedValueOnce({ webSearchBackend: backend });
    expect(await main(["--provider", "deepseek", "--no-session", "--no-extensions"])).toBe(0);
    const config = harness.createLocalSession.mock.calls[0]?.[0];
    expect(config?.automaticWebSearch).toEqual(expect.any(Function));
    expect((config?.automaticWebSearch as (() => unknown) | undefined)?.()).toBe(backend);
    expect(backend.search).not.toHaveBeenCalled();
  });

  it("honors --no-web-search even when the active model has a search backend", async () => {
    harness.createConfiguredClient.mockResolvedValueOnce({ webSearchBackend: { name: "DeepSeek Search" } });
    expect(await main(["--provider", "deepseek", "--no-session", "--no-extensions", "--no-web-search"])).toBe(0);
    expect(harness.createLocalSession.mock.calls[0]?.[0]).not.toHaveProperty("automaticWebSearch");
    expect(harness.runRepl.mock.calls[0]?.[0]).not.toHaveProperty("automaticWebSearch");
  });

  it("leaves the rich interface active under NO_COLOR without passing ANSI color", async () => {
    harness.process.env.NO_COLOR = "1";

    expect(await main(["--no-session", "--no-extensions"])).toBe(0);
    expect(harness.createLiveRegion.mock.calls[0]?.[0]).toMatchObject({ color: false });
    expect(harness.runRepl.mock.calls[0]?.[0].tui).toBe(true);
  });

  it("uses the simple renderer for TERM=dumb and rejects an explicit rich request", async () => {
    harness.process.env.TERM = "dumb";

    expect(await main(["--no-session", "--no-extensions"])).toBe(0);
    expect(harness.runRepl.mock.calls[0]?.[0]).toMatchObject({ tui: false });

    vi.clearAllMocks();
    expect(await main(["--tui", "--no-session", "--no-extensions"])).toBe(1);
    expect(harness.process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("TERM=dumb"));
    expect(harness.runRepl).not.toHaveBeenCalled();
  });
});
