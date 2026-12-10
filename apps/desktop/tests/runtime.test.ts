import { mkdtempSync, mkdirSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_TURNS, DEFAULT_WRITE_MAX_TURNS } from "@chivgent/cli-options.ts";
import { createDesktopSession } from "@chivgent/runtime/desktop-runtime.ts";
import type { LLMRequest } from "@chivgent/llm.ts";
import { HostService, type HostServiceOptions } from "../src/host/service.js";
import { isHostToMain, type HostToMain, type StartRequest } from "../src/protocol/messages.js";

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chivgent-runtime-test-")));
  temporaryRoots.push(root);
  return root;
}

function canCreateFileSymlink(): boolean {
  if (process.platform !== "win32") return true;
  const dir = mkdtempSync(join(tmpdir(), "chivgent-symlink-probe-"));
  try {
    const target = join(dir, "t.txt");
    writeFileSync(target, "x");
    symlinkSync(target, join(dir, "l.txt"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const supportsFileSymlink = canCreateFileSymlink();

function fixture() {
  const root = temporaryProject();
  const first = join(root, "first project 中文");
  const second = join(root, "second");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(join(first, "facts.txt"), "first-project-fact\n");
  writeFileSync(join(second, "facts.txt"), "second-project-fact\n");
  writeFileSync(join(root, "outside.txt"), "outside-secret\n");
  if (supportsFileSymlink) symlinkSync(join(root, "outside.txt"), join(first, "escape.txt"));
  const messages: HostToMain[] = [];
  const requests: LLMRequest[] = [];
  let call = 0;
  const service = new HostService({
    send: (message) => messages.push(message),
    createAgent: () => { throw new Error("The real path must never fall back to the demo."); },
    createSession: async (cwd, provider, model, history) => {
      const result = await createDesktopSession({
        cwd, provider, model, messages: history,
        environment: { CHIVGENT_PROVIDER: "openai-compatible", OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
        authFile: join(root, "absent-auth.json"),
        createClient: () => ({ async complete(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          const last = request.messages.at(-1);
          if (last?.role === "tool") {
            return { message: { role: "assistant", content: last.content, toolCalls: [] } };
          }
          const prompt = last?.role === "user" ? last.content : "";
          if (prompt === "question") {
            return { message: { role: "assistant", content: "", toolCalls: [{
              id: `question-${++call}`, name: "question", arguments: { questions: [{
                id: "choice", header: "Approach", question: "Which approach?", options: [{ label: "Fast" }, { label: "Careful" }],
              }] },
            }] } };
          }
          const path = prompt === "escape" ? "../outside.txt" : prompt === "symlink" ? "escape.txt" : "facts.txt";
          return { message: { role: "assistant", content: "Reading selected project.", toolCalls: [{
            id: `read-${++call}`, name: "read_file", arguments: { path, start_line: 1, line_count: 20 },
          }] } };
        } }),
      });
      expect(result.session.toolNames.slice().sort()).toEqual(["list_files", "question", "read_file", "search_text", "update_plan"]);
      return result;
    },
  });
  return { root, first, second, messages, requests, service };
}

async function select(service: HostService, messages: HostToMain[], path: string, requestId = "project") {
  service.handle({ type: "select-project", requestId, path });
  await until(() => messages.some((item) => item.type === "project-selected" && item.requestId === requestId));
}

async function run(service: HostService, messages: HostToMain[], requestId: string, prompt: string, model = "fixture-model") {
  service.handle({ type: "start", requestId, prompt, provider: "openai-compatible", model });
  const started = messages.find((item) => item.type === "started" && item.requestId === requestId);
  expect(started?.type).toBe("started");
  if (started?.type !== "started") throw new Error(`Start rejected: ${JSON.stringify(messages.at(-1))}`);
  await until(() => messages.some((item) => item.type === "event" && item.runId === started.runId && item.event.type === "agent_end"));
  await new Promise(setImmediate);
  return messages.filter((item) => item.type === "event" && item.runId === started.runId);
}

describe("desktop real runtime", () => {
  it("writes only after an explicit workspace mode and keeps an ask-first run closed without an approval channel", async () => {
    const root = temporaryProject();
    const target = join(root, "result.txt");
    const makeSession = (permissionMode: "ask-first" | "workspace", approval?: (action: string, signal?: AbortSignal, context?: string) => Promise<boolean>) => createDesktopSession({
      cwd: root, provider: "openai-compatible", model: "fixture", permissionMode, approval,
      environment: { CHIVGENT_PROVIDER: "openai-compatible", OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
      authFile: join(root, "absent-auth.json"),
      createClient: () => ({ async complete(request: LLMRequest) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") return { message: { role: "assistant" as const, content: last.content, toolCalls: [] } };
        return { message: { role: "assistant" as const, content: "", toolCalls: [{ id: "write-call", name: "write_file", arguments: { path: "result.txt", contents: "written\n" } }] } };
      } }),
    });
    const workspace = await makeSession("workspace");
    await workspace.session.prompt("write");
    expect(readFileSync(target, "utf8")).toBe("written\n");
    writeFileSync(target, "before\n");
    const askFirst = await makeSession("ask-first");
    await askFirst.session.prompt("write");
    expect(readFileSync(target, "utf8")).toBe("before\n");
    expect(askFirst.session.messages.at(-2)).toMatchObject({ role: "tool", isError: true, content: expect.stringContaining("approval was declined or unavailable") });
  });

  it("requires a correlated approval before a real file write and fails closed when approval journaling fails", async () => {
    const root = temporaryProject();
    const project = join(root, "project");
    const historyDirectory = join(root, "history");
    mkdirSync(project);
    const target = join(project, "result.txt");
    writeFileSync(target, "before\n");
    const messages: HostToMain[] = [];
    let requestNumber = 0;
    const service = new HostService({
      send: (message) => messages.push(message),
      createAgent: () => { throw new Error("real session expected"); },
      historyDirectory,
      createSession: async (cwd, provider, model, history, _compaction, permissionMode, approval) => createDesktopSession({
        cwd, provider, model, messages: history, permissionMode, approval,
        environment: { CHIVGENT_PROVIDER: "openai-compatible", OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
        authFile: join(root, "absent-auth.json"),
        createClient: () => ({ async complete(request) {
          requestNumber += 1;
          const last = request.messages.at(-1);
          if (last?.role === "tool") return { message: { role: "assistant", content: last.content, toolCalls: [] } };
          return { message: { role: "assistant", content: "", toolCalls: [{ id: `write-${requestNumber}`, name: "write_file", arguments: { path: "result.txt", contents: "after\n" } }] } };
        } }),
      }),
    });
    service.handle({ type: "select-project", requestId: "write-project", path: project });
    await until(() => messages.some((message) => message.type === "project-selected"));
    service.handle({ type: "start", requestId: "write-approved", prompt: "write", provider: "openai-compatible", model: "fixture", permissionMode: "ask-first" });
    await until(() => messages.some((message) => message.type === "approval" || (message.type === "event" && message.event.type === "agent_end") || (message.type === "error" && message.runId !== undefined)));
    const approval = messages.find((message) => message.type === "approval");
    expect(approval, JSON.stringify(messages.slice(-8))).toBeDefined();
    if (approval?.type !== "approval") throw new Error("Expected write approval.");
    service.handle({ type: "initialize", requestId: "approval-snapshot" });
    expect(messages.filter((message) => message.type === "initialized").at(-1)).toMatchObject({ snapshot: { pendingApprovals: [expect.objectContaining({ approvalId: approval.approvalId, runId: approval.runId })] } });
    expect(readFileSync(target, "utf8")).toBe("before\n");
    service.handle({ type: "approval-respond", requestId: "approve-write", hostInstanceId: approval.hostInstanceId, sessionId: approval.sessionId, runId: approval.runId, approvalId: approval.approvalId, approved: true });
    await until(() => messages.some((message) => message.type === "event" && message.runId === approval.runId && message.event.type === "agent_end"));
    service.handle({ type: "approval-respond", requestId: "approve-twice", hostInstanceId: approval.hostInstanceId, sessionId: approval.sessionId, runId: approval.runId, approvalId: approval.approvalId, approved: true });
    expect(messages.at(-1)).toMatchObject({ type: "approval-responded", requestId: "approve-twice", accepted: false });
    expect(readFileSync(target, "utf8")).toBe("after\n");
    expect(messages.filter((message) => message.type === "approval")).toHaveLength(1);
    const historyLog = join(historyDirectory, readdirSync(historyDirectory).find((name) => name.endsWith(".jsonl"))!);
    expect(readFileSync(historyLog, "utf8")).toContain("approval_requested");
    expect(readFileSync(historyLog, "utf8")).toContain("approval_decision");

    writeFileSync(target, "before\n");
    service.handle({ type: "start", requestId: "write-denied", prompt: "write denied", provider: "openai-compatible", model: "fixture", permissionMode: "ask-first" });
    const deniedRun = messages.find((message) => message.type === "started" && message.requestId === "write-denied");
    expect(deniedRun?.type).toBe("started");
    if (deniedRun?.type !== "started") throw new Error("Denied run was not accepted.");
    const denied = await untilValue(() => messages.find((message) => message.type === "approval" && message.runId === deniedRun.runId));
    service.handle({ type: "approval-respond", requestId: "deny-write", hostInstanceId: denied.hostInstanceId, sessionId: denied.sessionId, runId: denied.runId, approvalId: denied.approvalId, approved: false });
    await until(() => messages.some((message) => message.type === "event" && message.runId === denied.runId && message.event.type === "agent_end"));
    await new Promise(setImmediate);
    expect(readFileSync(target, "utf8")).toBe("before\n");

    await startUntilAccepted(service, messages, { type: "start", requestId: "write-cancelled", prompt: "write then cancel", provider: "openai-compatible", model: "fixture", permissionMode: "ask-first" });
    const cancelledRun = messages.find((message) => message.type === "started" && message.requestId === "write-cancelled");
    if (cancelledRun?.type !== "started") throw new Error("Cancellable run was not started.");
    await untilValue(() => messages.find((message) => message.type === "approval" && message.runId === cancelledRun.runId));
    service.handle({ type: "interrupt", requestId: "cancel-write", runId: cancelledRun.runId });
    expect(messages.at(-1)).toMatchObject({ type: "interrupted", accepted: true });
    await until(() => messages.some((message) => message.type === "event" && message.runId === cancelledRun.runId && message.event.type === "agent_end"));
    expect(readFileSync(target, "utf8")).toBe("before\n");

    await startUntilAccepted(service, messages, { type: "start", requestId: "write-unlogged", prompt: "write again", provider: "openai-compatible", model: "fixture", permissionMode: "ask-first" });
    const latestRun = messages.find((message) => message.type === "started" && message.requestId === "write-unlogged");
    if (latestRun?.type !== "started") throw new Error("Unlogged run was not started.");
    const finalApproval = await untilValue(() => messages.find((message) => message.type === "approval" && message.runId === latestRun.runId));
    const historyFile = join(historyDirectory, readdirSync(historyDirectory).find((name) => name.endsWith(".jsonl"))!);
    unlinkSync(historyFile);
    mkdirSync(historyFile);
    service.handle({ type: "approval-respond", requestId: "approve-unlogged", hostInstanceId: finalApproval.hostInstanceId, sessionId: finalApproval.sessionId, runId: finalApproval.runId, approvalId: finalApproval.approvalId, approved: true });
    await until(() => messages.some((message) => message.type === "approval-responded" && message.requestId === "approve-unlogged"));
    expect(messages.find((message) => message.type === "approval-responded" && message.requestId === "approve-unlogged")).toMatchObject({ accepted: false });
    await until(() => messages.some((message) => message.type === "event" && message.runId === latestRun.runId && message.event.type === "agent_end"));
    expect(readFileSync(target, "utf8")).toBe("before\n");
    expect(messages.some((message) => message.type === "approval" && message.runId === latestRun.runId)).toBe(true);
    await service.shutdown();
  });

  it("reads the selected project's bytes and rejects traversal and symlink escapes with no writes", async () => {
    const f = fixture();
    await select(f.service, f.messages, f.first);
    const read = await run(f.service, f.messages, "read", "read project");
    expect(read).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      type: "tool_execution_end", content: expect.stringContaining("first-project-fact"), isError: false,
    }) }));
    for (const prompt of supportsFileSymlink ? ["escape", "symlink"] : ["escape"]) {
      const events = await run(f.service, f.messages, prompt, prompt);
      expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
        type: "tool_execution_end", content: expect.stringContaining("escapes the workspace"), isError: true,
      }) }));
      expect(JSON.stringify(events)).not.toContain("outside-secret");
    }
    expect(readdirSync(f.first).sort()).toEqual(supportsFileSymlink ? ["escape.txt", "facts.txt"] : ["facts.txt"]);
    expect(readdirSync(f.root).sort()).toEqual(["first project 中文", "outside.txt", "second"]);
    await f.service.shutdown();
  });

  it("returns an immediate unavailable result without waiting for UI or adding capabilities", async () => {
    const f = fixture();
    await select(f.service, f.messages, f.first);
    const events = await run(f.service, f.messages, "desktop-question", "question");

    const firstRequest = f.requests[0];
    expect(firstRequest?.tools.map(tool => tool.name).sort()).toEqual([
      "list_files", "question", "read_file", "search_text", "update_plan",
    ]);
    expect(firstRequest?.tools.map(tool => tool.name)).not.toContain("bash");
    expect(firstRequest?.tools.map(tool => tool.name)).not.toContain("write_file");
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool", toolName: "question", isError: true,
      content: expect.stringContaining("unavailable"),
    });
    expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      type: "tool_execution_end", toolName: "question", isError: true, content: expect.stringContaining("unavailable"),
    }) }));
    expect(events.at(-1)).toMatchObject({ event: { type: "agent_end", status: "completed" } });
    await f.service.shutdown();
  });

  it("keeps context when changing model and clears it when selecting a different project", async () => {
    const f = fixture();
    await select(f.service, f.messages, f.first);
    await run(f.service, f.messages, "first", "remember this project");
    expect(f.requests[0]?.systemPrompt).toContain('"provider":"openai-compatible","model":"fixture-model"');
    await run(f.service, f.messages, "next", "follow up", "different-model");
    expect(f.requests.at(-2)?.systemPrompt).toContain('"provider":"openai-compatible","model":"different-model"');
    expect(f.requests.at(-2)?.systemPrompt).not.toContain("fixture-model");
    expect(f.requests.at(-2)?.messages).toContainEqual(expect.objectContaining({ role: "user", content: "remember this project" }));
    expect(JSON.stringify(f.requests.at(-2)?.messages)).toContain("first-project-fact");
    await select(f.service, f.messages, f.second, "project-second");
    const second = await run(f.service, f.messages, "second", "read second project");
    expect(JSON.stringify(f.requests.at(-2)?.messages)).not.toContain("remember this project");
    expect(JSON.stringify(second)).toContain("second-project-fact");
    expect(JSON.stringify(second)).not.toContain("first-project-fact");
    await f.service.shutdown();
  });

  it("replays an identical start and rejects changed model or project under the same requestId", async () => {
    const f = fixture();
    await select(f.service, f.messages, f.first);
    await run(f.service, f.messages, "same", "read");
    const calls = f.requests.length;
    f.service.handle({ type: "start", requestId: "same", prompt: "read", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", replayed: true });
    expect(f.requests.length).toBe(calls);
    f.service.handle({ type: "start", requestId: "same", prompt: "read", provider: "openai-compatible", model: "changed" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", code: "request_conflict" });
    await select(f.service, f.messages, f.second, "new-project");
    f.service.handle({ type: "start", requestId: "same", prompt: "read", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", code: "request_conflict" });
    await f.service.shutdown();
  });

  it("reclaims settled request ids past the 100-request active window without silently re-executing old ids", async () => {
    const f = fixture();
    await select(f.service, f.messages, f.first);
    for (let index = 0; index < 100; index += 1) {
      await run(f.service, f.messages, `request-${index}`, `prompt-${index}`);
    }
    const callsBeforeOverflow = f.requests.length;
    await run(f.service, f.messages, "request-100", "prompt-100");
    expect(f.requests.length).toBeGreaterThan(callsBeforeOverflow);
    const callsAfterOverflow = f.requests.length;
    f.service.handle({ type: "start", requestId: "request-0", prompt: "prompt-0", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "request-0", code: "request_expired" });
    f.service.handle({ type: "start", requestId: "request-100", prompt: "prompt-100", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", requestId: "request-100", replayed: true });
    expect(f.requests.length).toBe(callsAfterOverflow);
    await f.service.shutdown();
  });

  it("reports missing credentials without touching the auth directory or constructing a Provider", async () => {
    const cwd = temporaryProject();
    let constructed = false;
    await expect(createDesktopSession({ cwd, provider: "openai", environment: {}, authFile: join(cwd, "auth.json"),
      createClient: () => { constructed = true; throw new Error("No key must mean no Provider."); },
    })).rejects.toThrow("API key");
    expect(constructed).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("registers automatic DeepSeek search, sends the UTC date, and returns results to the desktop model", async () => {
    const cwd = temporaryProject();
    const query = "today's launch schedule";
    const resultTitle = "Fixture launch schedule";
    const fakeSearch = vi.fn<typeof fetch>(async () => Response.json({
      results: [{ title: resultTitle, url: "https://launch.example.test/", snippet: "Launch fixture." }],
    }));
    const requests: LLMRequest[] = [];
    vi.stubGlobal("fetch", fakeSearch);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T23:45:00Z"));
    try {
      const { session } = await createDesktopSession({
        cwd, provider: "deepseek", baseURL: "https://api.deepseek.com/", permissionMode: "ask-first",
        environment: { DEEPSEEK_API_KEY: "fixture-deepseek-key" }, authFile: join(cwd, "absent-auth.json"),
        createClient: () => ({ async complete(request) {
          requests.push({ ...request, messages: structuredClone(request.messages) });
          const toolCalls = requests.length === 1 ? [{ id: "search-1", name: "web_search", arguments: { query } }] : [];
          return { message: { role: "assistant", content: toolCalls.length === 0 ? "Search complete." : "", toolCalls } };
        } }),
      });
      try {
        expect(session.toolNames).toContain("web_search");
        expect(session.toolNames).not.toContain("bash");
        await session.prompt("Find today's launch schedule.");

        expect(requests).toHaveLength(2);
        expect(requests[0]?.tools.map(({ name }) => name)).toContain("web_search");
        for (const request of requests) {
          expect(request.systemPrompt).toContain("Current date (UTC): 2026-12-10");
        }
        expect(fakeSearch).toHaveBeenCalledTimes(1);
        const [url, init] = fakeSearch.mock.calls[0]!;
        expect(String(url)).toBe("https://api.deepseek.com/v1/tools/search");
        expect(init).toMatchObject({
          method: "POST", redirect: "error", headers: { authorization: "Bearer fixture-deepseek-key" },
        });
        expect(JSON.parse(String(init?.body))).toEqual({ query, count: 5 });
        expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
          role: "tool", toolName: "web_search", content: expect.stringContaining(resultTitle),
        }));
      } finally {
        await session.close();
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { provider: "deepseek", baseURL: undefined, webSearch: true },
    { provider: "deepseek", baseURL: "http://127.0.0.1:1/v1", webSearch: false },
    { provider: "deepseek", baseURL: "https://api.deepseek.com/v1", webSearch: false },
    { provider: "openai", baseURL: undefined, webSearch: false },
    { provider: "openai-compatible", baseURL: "https://api.deepseek.com", webSearch: false },
  ])("reports search availability for $provider at $baseURL", async ({ provider, baseURL, webSearch }) => {
    const cwd = temporaryProject();
    const messages: HostToMain[] = [];
    const requests: LLMRequest[] = [];
    const service = new HostService({
      send: (event) => messages.push(event),
      createAgent: () => { throw new Error("Expected a real desktop session"); },
      createSession: (project, selectedProvider, model) => createDesktopSession({
        cwd: project, provider: selectedProvider, model, baseURL, desktopApiKey: "fixture-key",
        environment: {}, authFile: join(cwd, "absent-auth.json"),
        createClient: () => ({ async complete(request) {
          requests.push(request);
          return { message: { role: "assistant", content: "ok", toolCalls: [] } };
        } }),
      }),
    });
    try {
      await select(service, messages, cwd);
      service.handle({ type: "start", requestId: "search-config", prompt: "hello", provider, model: "fixture-model" });
      await until(() => messages.some((entry) => entry.type === "event" && entry.event.type === "agent_end"));
      const runtime = messages.find((entry) => entry.type === "runtime-config");
      expect(runtime).toMatchObject({ type: "runtime-config", provider, model: "fixture-model" });
      expect(isHostToMain(runtime)).toBe(true);
      expect(runtime?.webSearch ?? false).toBe(webSearch);
      expect((requests[0]?.tools.map(({ name }) => name) ?? []).includes("web_search")).toBe(webSearch);
      expect(requests[0]?.systemPrompt.includes("Current date (UTC): ")).toBe(webSearch);
    } finally {
      await service.shutdown();
    }
  });

  it("accepts only a boolean web search flag in runtime-config", () => {
    const config = { type: "runtime-config", provider: "deepseek", model: "fixture-model" };
    expect(isHostToMain(config)).toBe(true);
    expect(isHostToMain({ ...config, webSearch: true })).toBe(true);
    expect(isHostToMain({ ...config, webSearch: false })).toBe(true);
    expect(isHostToMain({ ...config, webSearch: "true" })).toBe(false);
  });

  it("uses a saved desktop profile for an isolated OpenAI-compatible request", async () => {
    const cwd = temporaryProject();
    let selected: { apiKey: string; baseURL?: string } | undefined;
    const config = {
      cwd, provider: "openai-compatible", model: "desktop-model",
      desktopApiKey: "desktop-compatible-key", baseURL: "http://127.0.0.1:43127/v1",
      environment: {}, authFile: join(cwd, "absent-auth.json"),
      createClient: (value: { apiKey: string; baseURL?: string }) => {
        selected = value;
        return { async complete() { return { message: { role: "assistant" as const, content: "ok", toolCalls: [] } }; } };
      },
    } as unknown as Parameters<typeof createDesktopSession>[0];
    await createDesktopSession(config);
    expect(selected).toEqual({ apiKey: "desktop-compatible-key", model: "desktop-model", baseURL: "http://127.0.0.1:43127/v1" });
  });

  it("keeps environment and CLI auth.json keys ahead of the desktop profile", async () => {
    const cwd = temporaryProject();
    const authFile = join(cwd, "auth.json");
    writeFileSync(authFile, JSON.stringify({ openai: "cli-auth-key" }));
    const selected: string[] = [];
    const createClient = ({ apiKey }: { apiKey: string }) => {
      selected.push(apiKey);
      return { async complete() { return { message: { role: "assistant" as const, content: "ok", toolCalls: [] } }; } };
    };
    await createDesktopSession({ cwd, provider: "openai", desktopApiKey: "desktop-key", authFile, createClient });
    await createDesktopSession({ cwd, provider: "openai", desktopApiKey: "desktop-key", authFile, environment: { OPENAI_API_KEY: "environment-key" }, createClient });
    expect(selected).toEqual(["cli-auth-key", "environment-key"]);
  });

  it("sends the selected desktop compatible profile to a localhost fake Provider", async () => {
    const cwd = temporaryProject();
    let received: { authorization?: string; url?: string; model?: string; tools?: string[] } = {};
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body: { model: string; tools: { function: { name: string } }[] } = JSON.parse(raw);
      received = { authorization: request.headers.authorization, url: request.url, model: body.model,
        tools: body.tools.map(({ function: { name } }) => name).sort() };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "local-model", choices: [{ index: 0, delta: { role: "assistant", content: "local response" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "local-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fake Provider did not bind");
      const endpoint = `http://127.0.0.1:${address.port}/v1`;
      const result = await createDesktopSession({ cwd, provider: "openai-compatible", model: "desktop-model", desktopApiKey: "fake-desktop-key", baseURL: endpoint, environment: {}, authFile: join(cwd, "absent-auth.json") });
      await result.session.prompt("hello", { signal: new AbortController().signal });
      expect(received).toEqual({
        authorization: "Bearer fake-desktop-key", url: "/v1/chat/completions", model: "desktop-model",
        tools: ["list_files", "question", "read_file", "search_text", "update_plan"],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not forward an OpenAI startup key when switching to a compatible endpoint", async () => {
    const cwd = temporaryProject();
    const authFile = join(cwd, "auth.json");
    const environment = { OPENAI_API_KEY: "openai-only-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" };
    let selectedKey: string | undefined;
    const createClient = (config: { apiKey: string }) => {
      selectedKey = config.apiKey;
      return { async complete() { return { message: { role: "assistant" as const, content: "", toolCalls: [] } }; } };
    };
    const config = { cwd, provider: "openai-compatible", model: "fixture", environment, authFile, createClient };
    await expect(createDesktopSession(config)).rejects.toThrow("API key");
    expect(selectedKey).toBeUndefined();
    writeFileSync(authFile, JSON.stringify({ "openai-compatible": "compatible-only-key" }));
    await createDesktopSession(config);
    expect(selectedKey).toBe("compatible-only-key");
  });

  it("never forwards a compatible startup key to the OpenAI API after switching providers", async () => {
    const cwd = temporaryProject();
    const authFile = join(cwd, "auth.json");
    const environment = {
      CHIVGENT_PROVIDER: "openai-compatible",
      OPENAI_BASE_URL: "https://private.example.test/v1",
      OPENAI_API_KEY: "private-endpoint-key",
    };
    const keys: string[] = [];
    const createClient = ({ apiKey }: { apiKey: string }) => {
      keys.push(apiKey);
      return { async complete() { return { message: { role: "assistant" as const, content: "", toolCalls: [] } }; } };
    };
    const config = { cwd, provider: "openai", environment, authFile, createClient };
    await expect(createDesktopSession(config)).rejects.toThrow("API key");
    expect(keys).toEqual([]);
    writeFileSync(authFile, JSON.stringify({ openai: "openai-only-key" }));
    await createDesktopSession(config);
    expect(keys).toEqual(["openai-only-key"]);
    keys.length = 0;
    await createDesktopSession({ ...config, provider: "openai-compatible", model: "compatible-model" });
    expect(keys).toEqual(["private-endpoint-key"]);
  });

  it("passes a compacted conversation checkpoint into a replacement model session", async () => {
    const root = temporaryProject();
    const outbound: HostToMain[] = [];
    const handoffs: unknown[] = [];
    const checkpoint = { state: {
      summary: "important-compacted-decision", readFiles: ["facts.txt"],
      modifiedFiles: [], decisions: ["Do not overwrite."], pendingTasks: ["Explain the entry point."],
    }, splitIndex: 1 };
    const service = new HostService({
      send: (event) => outbound.push(event),
      createAgent: () => { throw new Error("real path only"); },
      createSession: async (...args) => {
        handoffs.push((args as unknown[])[4]);
        return { provider: "openai", model: String(args[2]), session: {
          messages: [{ role: "user" as const, content: "original user message" }],
          compactionCheckpoint: checkpoint,
          subscribe: () => () => {},
          prompt: async () => {},
        } };
      },
    });
    await select(service, outbound, root);
    service.handle({ type: "start", requestId: "first-model", prompt: "hello", model: "model-a" });
    await until(() => outbound.some((e) => e.type === "runtime-config" && e.model === "model-a"));
    await new Promise(setImmediate);
    service.handle({ type: "start", requestId: "second-model", prompt: "continue", model: "model-b" });
    await until(() => outbound.some((e) => e.type === "runtime-config" && e.model === "model-b"));
    expect(handoffs[1]).toEqual(checkpoint);
    await service.shutdown();

    // A real AgentSession/ContextManager should use the checkpoint rather than replay the discarded prose.
    const requests: LLMRequest[] = [];
    const config = { cwd: root, provider: "openai-compatible", model: "fixture",
      environment: { CHIVGENT_PROVIDER: "openai-compatible", OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
      authFile: join(root, "absent.json"),
      messages: [{ role: "user" as const, content: "discarded original prose" }, { role: "assistant" as const, content: "answer", toolCalls: [] }],
      compaction: checkpoint,
      createClient: () => ({ async complete(request: LLMRequest) {
        requests.push(request);
        return { message: { role: "assistant" as const, content: "done", toolCalls: [] } };
      } }),
    };
    const runtime = await createDesktopSession(config as unknown as Parameters<typeof createDesktopSession>[0]);
    await runtime.session.prompt("continue");
    expect(JSON.stringify(requests[0]?.messages)).toContain("important-compacted-decision");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("discarded original prose");
  });

  it("cancels initialization immediately and ignores a late factory result after switching projects", async () => {
    const first = temporaryProject();
    const second = temporaryProject();
    const messages: HostToMain[] = [];
    const resolvers: Array<(value: Awaited<ReturnType<NonNullable<HostServiceOptions["createSession"]>>>) => void> = [];
    const prompted: string[] = [];
    let lateClosed = 0;
    let shutdownLateClosed = 0;
    let attempts = 0;
    const service = new HostService({
      send: (message) => messages.push(message),
      createAgent: () => { throw new Error("No fallback"); },
      createSession: async () => {
        if (++attempts === 1) throw new Error("initialization failed");
        return new Promise((resolve) => resolvers.push(resolve));
      },
    });
    await select(service, messages, first);
    service.handle({ type: "start", requestId: "failed", prompt: "first" });
    await until(() => messages.some((item) => item.type === "error" && item.requestId === "failed"));
    await new Promise(setImmediate);
    service.handle({ type: "start", requestId: "cancel", prompt: "second" });
    const started = messages.find((item) => item.type === "started" && item.requestId === "cancel");
    expect(started?.type).toBe("started");
    if (started?.type !== "started") throw new Error("Initialization retry was rejected");
    service.handle({ type: "select-project", requestId: "busy-project", path: second });
    expect(messages.at(-1)).toMatchObject({ type: "error", code: "busy" });
    service.handle({ type: "interrupt", requestId: "stop", runId: started.runId });
    await until(() => messages.some((item) => item.type === "error" && item.requestId === "cancel" && item.code === "cancelled"));
    await new Promise(setImmediate);
    await select(service, messages, second, "after-stop-project");
    resolvers[0]!({ provider: "openai", model: "late", session: {
      messages: [], subscribe: () => () => {}, prompt: async (text) => { prompted.push(text); }, close: async () => { lateClosed += 1; },
    } });
    await new Promise(setImmediate);
    expect(lateClosed).toBe(1);
    expect(messages.some((item) => item.type === "runtime-config" && item.model === "late")).toBe(false);
    service.handle({ type: "start", requestId: "after", prompt: "new project" });
    expect(attempts).toBe(3);
    // This late factory is cancelled by shutdown below; neither factory may run a prompt.
    await service.shutdown();
    resolvers[1]!({ provider: "openai", model: "after-shutdown", session: {
      messages: [], subscribe: () => () => {}, prompt: async (text) => { prompted.push(text); }, close: async () => { shutdownLateClosed += 1; },
    } });
    await new Promise(setImmediate);
    expect(prompted).toEqual([]);
    expect(shutdownLateClosed).toBe(1);
  });
  it("exposes startup Provider and compatible endpoint before any prompt, without URL credentials", () => {
    const messages: HostToMain[] = [];
    const service = new HostService({
      send: (message) => messages.push(message),
      createAgent: () => { throw new Error("not used"); },
      defaultProvider: "openai-compatible",
      compatibleBaseURL: "https://user:password@proxy.example.test/v1?token=secret",
    });
    service.handle({ type: "initialize", requestId: "boot" });
    expect(messages[0]).toMatchObject({
      type: "initialized",
      defaultProvider: "openai-compatible",
      compatibleBaseURL: "https://proxy.example.test/v1",
    });
    expect(JSON.stringify(messages[0])).not.toContain("password");
    expect(JSON.stringify(messages[0])).not.toContain("secret");
  });

  it("continues accepting starts past 100 settled requests while rejecting reclaimed ids as expired", async () => {
    const first = temporaryProject();
    const messages: HostToMain[] = [];
    let sessionStarts = 0;
    const service = new HostService({
      send: (message) => messages.push(message),
      createAgent: () => { throw new Error("demo fallback"); },
      createSession: async () => {
        sessionStarts += 1;
        return {
          provider: "openai", model: "fixture",
          session: { messages: [], subscribe: () => () => {}, prompt: async () => {} },
        };
      },
    });
    await select(service, messages, first);
    for (let i = 0; i < 100; i++) {
      service.handle({ type: "start", requestId: `prompt-${i}`, prompt: "hello" });
      await new Promise(setImmediate);
    }
    service.handle({ type: "start", requestId: "request-101", prompt: "after reclamation" });
    await new Promise(setImmediate);
    expect(messages.some((item) => item.type === "started" && item.requestId === "request-101" && item.replayed === false)).toBe(true);
    expect(sessionStarts).toBe(101);
    const beforeReplay = messages.length;
    service.handle({ type: "start", requestId: "prompt-0", prompt: "hello" });
    expect(messages.at(-1)).toMatchObject({ type: "error", requestId: "prompt-0", code: "request_expired" });
    service.handle({ type: "start", requestId: "request-101", prompt: "after reclamation" });
    expect(messages.at(-1)).toMatchObject({ type: "started", requestId: "request-101", replayed: true });
    expect(sessionStarts).toBe(101);
    expect(messages.length).toBe(beforeReplay + 2);
    await service.shutdown();
  });

  it("gives desktop sessions the higher turn budget in read-only and policy modes instead of hardcoding 8", async () => {
    const root = temporaryProject();
    const runMaxTurns = async (permissionMode?: "read-only" | "ask-first" | "workspace"): Promise<number | undefined> => {
      const { session } = await createDesktopSession({
        cwd: root,
        provider: "openai-compatible",
        model: "fixture",
        ...(permissionMode === undefined ? {} : { permissionMode }),
        environment: { CHIVGENT_PROVIDER: "openai-compatible", OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
        authFile: join(root, "absent-auth.json"),
        createClient: () => ({ async complete() {
          return { message: { role: "assistant" as const, content: "ok", toolCalls: [] } };
        } }),
      });
      let seen: number | undefined;
      session.subscribe((event) => {
        if (event.type === "agent_start") seen = event.maxTurns;
      });
      await session.prompt("hello");
      return seen;
    };

    expect(await runMaxTurns("read-only")).toBe(DEFAULT_MAX_TURNS);
    expect(await runMaxTurns("ask-first")).toBe(DEFAULT_WRITE_MAX_TURNS);
    expect(await runMaxTurns("workspace")).toBe(DEFAULT_WRITE_MAX_TURNS);
  });

});

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected host event did not arrive.");
}

async function untilValue<T>(get: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const value = get();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected host value did not arrive.");
}

async function startUntilAccepted(service: HostService, messages: HostToMain[], request: StartRequest): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    service.handle(request);
    if (messages.some((message) => message.type === "started" && message.requestId === request.requestId)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Host did not accept the run.");
}
