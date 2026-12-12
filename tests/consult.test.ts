import type { ProviderDefinition } from "../src/providers/definitions.js";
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

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function setup(tui: boolean, environment = { DEEPSEEK_API_KEY: "guest-only" }) {
  vi.stubEnv("TERM", "xterm-256color");
  const screen = terminalHarness(100, 32);
  const main = new FakeLLMClient([assistant("done"), assistant("ok"), assistant("ok")]);
  const guest = new FakeLLMClient([assistant('["first finding","second finding"]'), assistant("another answer")]);
  const createClient = vi.fn<ProviderDefinition["createClient"]>(() => guest);
  const registry = new ProviderRegistry([defaultProviderRegistry.get("openai"),
    { ...defaultProviderRegistry.get("deepseek"), createClient }]);
  const providers = new InteractiveProvider(parseCliArgs(["--api-key", "main-only"], {}),
    new DeferredLLMClient("missing"), registry, environment, "/nonexistent/test/auth.json");
  const session = new AgentSession({ cwd: "/workspace", agent: { systemPrompt: "private instructions", tools: [], maxTurns: 2,
    workspace: new LocalWorkspace(process.cwd()), llm: main } });
  const read = vi.fn(async () => "diff --git a/file b/file\n+snapshot");
  const next = () => new AgentSession({ cwd: "/workspace", agent: { systemPrompt: "new", tools: [], maxTurns: 2,
    workspace: new LocalWorkspace(process.cwd()), llm: main } });
  const repl = runRepl({ session, sessionOptions: { resume: async () => next(), create: async () => next() }, ...screen, tui, stderr: screen.output, providers, gitDiffReader: read });
  let position = 0;
  const send = async (line: string, expected: string) => {
    position = screen.bytes().length;
    screen.input.write(tui && ["y","n"].includes(line) ? line : line + "\r");
    await vi.waitFor(() => expect(screen.bytes().slice(position)).toContain(expected));
  };
  const close = async () => { screen.input.end(); await repl; screen.dispose(); };
  return { main, guest, read, send, close, providers, createClient, screen };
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

it("requires both approvals and adopts only the selected finding after another call", async () => {
  const t = setup(true);
  try {
    await vi.waitFor(() => expect(t.screen.bytes()).toContain("/help for shortcuts"));
    await t.send("/reviewer deepseek/test", "Reviewer: deepseek/test");
    await t.send("@reviewer check", "Read Git diff?");
    await t.send("n", "Cancelled");
    expect(t.read).not.toHaveBeenCalled();
    await t.send("@reviewer check", "Read Git diff?");
    await t.send("y", "Send once?");
    await t.send("n", "Cancelled");
    expect(t.guest.requests).toHaveLength(0);
    await t.send("@reviewer check", "Read Git diff?");
    await t.send("y", "Send once?");
    t.read.mockResolvedValue("changed after preview");
    await t.send("y", "R1.2");
    expect(t.read.mock.calls).toHaveLength(2);
    expect(t.guest.requests[0]?.messages[0]?.content).toContain("+snapshot");
    expect(t.guest.requests[0]?.tools).toEqual([]);
    await t.send("@deepseek/other explain", "Send once?");
    await t.send("y", "R2");
    await t.send("/adopt R1.3 fix", "Unknown or expired");
    await t.send("/adopt R1.2 fix", "Send once?");
    await t.send("n", "Cancelled");
    expect(t.main.requests).toHaveLength(0);
    await t.send("/adopt R1.2 fix", "Send once?");
    await t.send("y", "/help for shortcuts");
    expect(t.main.requests).toHaveLength(1);
    const body = JSON.stringify(t.main.requests);
    expect(body).toContain("second finding");
    expect(body).not.toMatch(/first finding|snapshot|another answer/);
  } finally { await t.close(); }
});

it("does not fall through to the main model on missing credentials or unsupported review", async () => {
  const t = setup(false, { DEEPSEEK_API_KEY: "" });
  try {
    await t.send("@deepseek/test secret", "credentials");
    await t.send("/reviewer deepseek/test", "Reviewer: deepseek/test");
    await t.send("@reviewer check", "requires the rich TUI");
    expect(t.read).not.toHaveBeenCalled();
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
    await t.send("/reviewer deepseek/test", "Reviewer: deepseek/test");
    await t.send("/resume other", "Resumed saved session");
    await t.send("/adopt R2 fix", "Unknown or expired");
    await t.send("/reviewer", "Reviewer: not set");
    expect(t.main.requests).toHaveLength(1);
  } finally { await t.close(); }
});

it("does not send empty, failed, or over-budget reviews", async () => {
  const t = setup(true);
  try {
    await vi.waitFor(() => expect(t.screen.bytes()).toContain("/help for shortcuts"));
    await t.send("/reviewer deepseek/test", "Reviewer: deepseek/test");
    t.read.mockResolvedValueOnce("").mockRejectedValueOnce(new Error("unavailable"));
    for (const result of ["No tracked changes", "Cannot read Git diff"]) {
      await t.send("@reviewer check", "Read Git diff?");
      await t.send("y", result);
    }
    const target = await t.providers.guestTarget("deepseek", "test");
    vi.spyOn(t.providers, "guestTarget").mockResolvedValue({ ...target!, budget: 10 });
    await t.send("@reviewer check", "Read Git diff?");
    await t.send("y", "context budget");
    expect(t.guest.requests).toHaveLength(0);
    expect(t.main.requests).toHaveLength(0);
  } finally { await t.close(); }
});

it("sends only the approved snapshot and guest key through the Chat Completions SDK", async () => {
  const transport = vi.fn(async (url: string, init: RequestInit) => Response.json({
    id: "chatcmpl-review", object: "chat.completion", created: 1700000000, model: "deepseek-chat",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Check file:1" } }],
  }));
  vi.stubGlobal("fetch", transport);
  const t = setup(true);
  t.createClient.mockImplementation(defaultProviderRegistry.get("deepseek").createClient);
  try {
    await vi.waitFor(() => expect(t.screen.bytes()).toContain("/help for shortcuts"));
    await t.send("private history", "/help for shortcuts");
    await t.send("/reviewer deepseek/deepseek-chat", "Reviewer: deepseek/deepseek-chat");
    await t.send("@reviewer audit", "Read Git diff?");
    await t.send("y", "Send once?");
    expect(transport).not.toHaveBeenCalled();
    await t.send("y", "whole reply only");
    expect(transport).toHaveBeenCalledOnce();
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe("https://api.deepseek.com/chat/completions");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer guest-only");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("deepseek-chat");
    expect(body.messages).toEqual([{ role: "system", content: expect.any(String) },
      { role: "user", content: "audit\n\nGit diff against HEAD:\ndiff --git a/file b/file\n+snapshot" }]);
    expect(body.tools).toBeUndefined();
    expect(String(init.body)).not.toMatch(/private history|main-only|private instructions/);
    await t.send("/adopt R1.1 verify", "Unknown or expired");
    await t.send("/adopt R1 verify", "Send once?");
    await t.send("y", "/help for shortcuts");
    expect(JSON.stringify(t.main.requests.at(-1))).toContain("Check file:1");
  } finally { await t.close(); }
});
