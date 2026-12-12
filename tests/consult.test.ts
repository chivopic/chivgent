import { afterEach, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/cli-options.js";
import { InteractiveProvider } from "../src/providers/interactive.js";
import { DeferredLLMClient } from "../src/providers/deferred-client.js";
import { ProviderRegistry, defaultProviderRegistry } from "../src/providers/registry.js";
import { runRepl } from "../src/repl.js";
import { AgentSession } from "../src/session.js";
import { LocalWorkspace } from "../src/workspace.js";
import { terminalHarness } from "./helpers/terminal.js";
import { assistant, FakeLLMClient } from "./fakes.js";

afterEach(() => { vi.unstubAllEnvs(); });

function setup(tui: boolean, environment = { DEEPSEEK_API_KEY: "guest-only" }) {
  vi.stubEnv("TERM", "xterm-256color");
  const screen = terminalHarness(100, 32);
  const main = new FakeLLMClient([assistant("done"), assistant("ok"), assistant("ok")]);
  const guest = new FakeLLMClient([assistant('["first finding","second finding"]'), assistant("another answer")]);
  const createClient = vi.fn(() => guest);
  const registry = new ProviderRegistry([defaultProviderRegistry.get("openai"),
    { ...defaultProviderRegistry.get("deepseek"), createClient }]);
  const providers = new InteractiveProvider(parseCliArgs(["--api-key", "main-only"], {}),
    new DeferredLLMClient("missing"), registry, environment, "/nonexistent/test/auth.json");
  const session = new AgentSession({ agent: { systemPrompt: "private instructions", tools: [], maxTurns: 2,
    workspace: new LocalWorkspace(process.cwd()), llm: main } });
  const next = () => new AgentSession({ agent: { systemPrompt: "new", tools: [], maxTurns: 2,
    workspace: new LocalWorkspace(process.cwd()), llm: main } });
  const repl = runRepl({ session, sessionOptions: { resume: async () => next(), create: async () => next() }, ...screen, tui, stderr: screen.output, providers });
  let position = 0;
  const send = async (line: string, expected: string) => {
    position = screen.bytes().length;
    screen.input.write(tui && ["y","n"].includes(line) ? line : line + "\r");
    await vi.waitFor(() => expect(screen.bytes().slice(position)).toContain(expected));
  };
  const close = async () => { screen.input.end(); await repl; screen.dispose(); };
  return { main, guest, send, close, providers, createClient, screen };
}

it("isolates a one-shot question from the simple REPL transcript and credentials", async () => {
  const t = setup(false);
  try {
    await t.send("private @deepseek/test", "› ");
    await t.send("@deepseek/test check", "Send once?");
    await t.send("y", "R1");
    await t.send("next", "› ");
    await vi.waitFor(() => expect(t.main.requests).toHaveLength(2));
    expect(t.guest.requests).toMatchObject([{ tools: [], messages: [{ role: "user", content: "check" }] }]);
    expect(JSON.stringify(t.guest.requests)).not.toContain("private");
    expect(JSON.stringify(t.main.requests)).not.toContain("finding");
    expect(t.providers.provider).toBe("openai");
    expect(t.createClient).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "guest-only", model: "test" }));
  } finally { await t.close(); }
});

it("does not fall through to the main model on missing credentials", async () => {
  const t = setup(false, { DEEPSEEK_API_KEY: "" });
  try {
    await t.send("@deepseek/test secret", "credentials");
    expect(t.main.requests).toHaveLength(0);
    expect(t.createClient).not.toHaveBeenCalled();
  } finally { await t.close(); }
});

it("stops a guest on Ctrl+C and discards tool calls and provider errors", async () => {
  const t = setup(true);
  try {
    const complete = vi.spyOn(t.guest, "complete")
      .mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      }))
      .mockResolvedValueOnce(assistant("ignore", [{ id: "1", name: "bash", arguments: {} }]))
      .mockRejectedValueOnce(new Error("401 secret-error-detail"));
    await vi.waitFor(() => expect(t.screen.bytes()).toContain("/help for shortcuts"));
    await t.send("@deepseek/test check", "Send once?");
    await t.send("y", "Consulting");
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    t.screen.input.write("\x03");
    await vi.waitFor(() => expect(t.screen.bytes()).toContain("cancelled"));
    await t.send("@deepseek/test check", "Send once?");
    await t.send("y", "No tools were executed");
    await t.send("@deepseek/test check", "Send once?");
    await t.send("y", "Consultation failed");
    expect(t.screen.bytes()).not.toContain("secret-error-detail");
    await t.send("/adopt R1 fix", "Unknown or expired");
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("timeout", "TimeoutError")));
    try {
      await t.send("@deepseek/test check", "Send once?");
      await t.send("y", "timed out");
    } finally { timeout.mockRestore(); }
    await t.send("ordinary", "/help for shortcuts");
    expect(t.main.requests).toHaveLength(1);
  } finally { await t.close(); }
});

it("expires the oldest reply, keeps IDs across a model switch and resets on resume", async () => {
  const t = setup(false);
  try {
    vi.spyOn(t.guest, "complete").mockResolvedValue(assistant("guest text"));
    for (let i = 1; i <= 6; i++) {
      await t.send("@deepseek/test ask", "Send once?");
      await t.send("y", "R" + i);
    }
    await t.send("/adopt R1 fix", "Unknown or expired");
    await t.send("/adopt R2 verify", "Send once?");
    await t.send("y", "› ");
    await vi.waitFor(() => expect(t.main.requests).toHaveLength(1));
    expect(t.main.requests[0]?.messages[0]?.content).toContain("guest text");
    await t.send("/model deepseek/changed", "Selected deepseek");
    await t.send("/adopt R2 fix", "To main model deepseek/changed");
    await t.send("n", "Cancelled");
    await t.send("/resume other", "Resumed saved session");
    await t.send("/adopt R2 fix", "Unknown or expired");
    expect(t.main.requests).toHaveLength(1);
  } finally { await t.close(); }
});
