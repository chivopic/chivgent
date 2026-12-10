import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopSession } from "@chivgent/runtime/desktop-runtime.ts";
import type { LLMRequest } from "@chivgent/llm.ts";
import { DesktopHistory, defaultProjectSessionId } from "../src/host/history.js";
import { HostService } from "../src/host/service.js";
import type { HostToMain, SessionsUpdatedMessage } from "../src/protocol/messages.js";
import { SessionUiStateStore } from "../src/app/session-ui-state.js";

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chivgent-multisession-")));
  temporaryRoots.push(root);
  return root;
}

function createMultiSessionFixture(options?: {
  readonly historyDir?: string;
  readonly projectDir?: string;
  readonly onComplete?: (request: LLMRequest, index: number, signal?: AbortSignal) => Promise<{
    message: { role: "assistant"; content: string; toolCalls: [] };
  }>;
}) {
  const root = temporaryDirectory();
  const project = options?.projectDir ?? join(root, "project");
  const historyDir = options?.historyDir ?? join(root, "history");
  mkdirSync(project, { recursive: true });
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(join(project, "README.md"), "multi-session project\n");

  const messages: HostToMain[] = [];
  const requests: LLMRequest[] = [];
  let seq = 0;
  let call = 0;

  const service = new HostService({
    send: (message) => messages.push(message),
    createId: () => `id-${++seq}`,
    createAgent: () => { throw new Error("demo fallback must not run"); },
    historyDirectory: historyDir,
    createSession: async (cwd, provider, model, history, compaction) =>
      createDesktopSession({
        cwd,
        provider,
        model,
        messages: history,
        compaction,
        environment: {
          CHIVGENT_PROVIDER: "openai-compatible",
          OPENAI_API_KEY: "fixture-key",
          OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
        },
        authFile: join(root, "absent-auth.json"),
        createClient: () => ({
          async complete(request) {
            const index = ++call;
            requests.push({ ...request, messages: structuredClone(request.messages) });
            if (options?.onComplete !== undefined) {
              return options.onComplete(request, index, request.signal);
            }
            const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
            const text = lastUser?.role === "user" ? lastUser.content : "";
            return { message: { role: "assistant", content: `reply:${text}`, toolCalls: [] } };
          },
        }),
      }),
  });

  return { root, project, historyDir, messages, requests, service };
}

async function selectProject(service: HostService, messages: HostToMain[], path: string, requestId = "sel-1"): Promise<void> {
  service.handle({ type: "select-project", requestId, path });
  await until(() => messages.some((item) => item.type === "project-selected" && item.requestId === requestId));
}

async function runPrompt(service: HostService, messages: HostToMain[], requestId: string, prompt: string): Promise<void> {
  const before = messages.length;
  service.handle({ type: "start", requestId, prompt, provider: "openai-compatible", model: "fixture" });
  await until(() =>
    messages.slice(before).some((item) =>
      (item.type === "event" && item.event.type === "agent_end") ||
      (item.type === "error" && item.requestId === requestId),
    ),
  );
  await new Promise(setImmediate);
}

describe("desktop multi-session navigation (#69)", () => {
  it("preserves legacy single-session history non-destructively and isolates multiple sessions across switches and restarts", async () => {
    const root = temporaryDirectory();
    const project = join(root, "project");
    const historyDir = join(root, "history");
    mkdirSync(project, { recursive: true });
    mkdirSync(historyDir, { recursive: true });

    // Seed a legacy single-session journal with NO sessions-<hash>.json index.
    const legacy = DesktopHistory.open(historyDir, project);
    const legacySessionId = defaultProjectSessionId(project);
    expect(legacy.sessionId).toBe(legacySessionId);
    legacy.saveRun({ type: "run", runId: "legacy-run-1", prompt: "legacy prompt", status: "completed" });
    legacy.saveContext([
      { role: "user", content: "legacy prompt" },
      { role: "assistant", content: "legacy-fact-from-v1", toolCalls: [] },
    ]);
    legacy.close();

    const f = createMultiSessionFixture({ projectDir: project, historyDir });
    await selectProject(f.service, f.messages, project);
    f.service.handle({ type: "initialize", requestId: "boot-1" });
    const boot1 = f.messages.find((m): m is Extract<HostToMain, { type: "initialized" }> => m.type === "initialized" && m.requestId === "boot-1");
    expect(boot1?.sessions).toHaveLength(1);
    expect(boot1?.sessions?.[0]).toMatchObject({ sessionId: legacySessionId, title: "默认会话", archived: false });
    expect(boot1?.snapshot?.sessionId).toBe(legacySessionId);
    expect(boot1?.snapshot?.runs).toEqual([expect.objectContaining({ runId: "legacy-run-1", prompt: "legacy prompt" })]);

    // Create a second independent session inside the same project.
    f.service.handle({ type: "create-session", requestId: "create-1" });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "create-1"));
    const created = f.messages.find((m): m is SessionsUpdatedMessage => m.type === "sessions-updated" && m.requestId === "create-1")!;
    const secondSessionId = created.activeSessionId;
    expect(secondSessionId).not.toBe(legacySessionId);
    expect(created.sessions).toHaveLength(2);
    expect(created.snapshot?.sessionId).toBe(secondSessionId);
    expect(created.snapshot?.runs).toEqual([]);

    // Run a prompt in Session B: must NOT see legacy-fact-from-v1, and must auto-title Session B.
    await runPrompt(f.service, f.messages, "req-b1", "remember beta secret");
    expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("legacy-fact-from-v1");
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("remember beta secret");

    // Reusing the same requestId after switching back to Session A must fail with request_conflict.
    f.service.handle({ type: "switch-session", requestId: "sw-a", sessionId: legacySessionId });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "sw-a"));
    const switchedA = f.messages.find((m): m is SessionsUpdatedMessage => m.type === "sessions-updated" && m.requestId === "sw-a")!;
    expect(switchedA.activeSessionId).toBe(legacySessionId);
    expect(switchedA.snapshot?.sessionId).toBe(legacySessionId);
    expect(switchedA.snapshot?.runs).toEqual([expect.objectContaining({ runId: "legacy-run-1" })]);

    f.service.handle({ type: "start", requestId: "req-b1", prompt: "remember beta secret", provider: "openai-compatible", model: "fixture" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-b1", code: "request_conflict" });

    // Run a follow-up in Session A: sees legacy-fact-from-v1, never beta secret.
    await runPrompt(f.service, f.messages, "req-a2", "follow up on alpha");
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("legacy-fact-from-v1");
    expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("remember beta secret");

    // Rename Session B explicitly and verify a later prompt never overwrites the custom title.
    f.service.handle({ type: "rename-session", requestId: "ren-b", sessionId: secondSessionId, title: "自定义修复任务" });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "ren-b"));
    f.service.handle({ type: "switch-session", requestId: "sw-b", sessionId: secondSessionId });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "sw-b"));
    await runPrompt(f.service, f.messages, "req-b2", "another prompt should not overwrite custom title");

    await f.service.shutdown();

    // Restart a fresh HostService on the same history directory: restores active Session B and both sessions cleanly.
    const restarted = createMultiSessionFixture({ projectDir: project, historyDir });
    restarted.service.handle({ type: "initialize", requestId: "boot-after-restart" });
    const boot2 = restarted.messages.find((m): m is Extract<HostToMain, { type: "initialized" }> => m.type === "initialized" && m.requestId === "boot-after-restart");
    expect(boot2?.snapshot?.sessionId).toBe(secondSessionId);
    expect(boot2?.sessions).toHaveLength(2);
    expect(boot2?.sessions?.find((s) => s.sessionId === secondSessionId)?.title).toBe("自定义修复任务");
    expect(restarted.requests).toHaveLength(0);
    await restarted.service.shutdown();
  });

  it("enforces archive rules, refuses switching while running, and fails closed on corrupted session index", async () => {
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRun = resolve; });
    const f = createMultiSessionFixture({
      onComplete: async (request, _index, signal) => {
        const last = request.messages.at(-1);
        if (last?.role === "user" && last.content === "hold-open") {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
            void gate.then(resolve);
          });
        }
        return { message: { role: "assistant", content: "ok", toolCalls: [] } };
      },
    });
    await selectProject(f.service, f.messages, f.project);
    const firstId = defaultProjectSessionId(f.project);

    // Cannot archive the only unarchived session.
    f.service.handle({ type: "archive-session", requestId: "arch-only", sessionId: firstId, archived: true });
    await until(() => f.messages.some((m) => m.type === "error" && m.requestId === "arch-only"));
    expect(f.messages.at(-1)).toMatchObject({ type: "error", code: "session_failed", message: expect.stringContaining("至少保留一个未归档会话") });

    // Create a second session, start a run, and verify create/switch/archive-active are blocked with busy.
    f.service.handle({ type: "create-session", requestId: "create-2" });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "create-2"));
    const secondId = f.messages.find((m): m is SessionsUpdatedMessage => m.type === "sessions-updated" && m.requestId === "create-2")!.activeSessionId;

    f.service.handle({ type: "start", requestId: "hold-1", prompt: "hold-open", provider: "openai-compatible", model: "fixture" });
    await until(() => f.requests.length === 1);

    f.service.handle({ type: "create-session", requestId: "busy-create" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "busy-create", code: "busy" });
    f.service.handle({ type: "switch-session", requestId: "busy-switch", sessionId: firstId });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "busy-switch", code: "busy" });
    f.service.handle({ type: "archive-session", requestId: "busy-arch", sessionId: secondId, archived: true });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "busy-arch", code: "busy" });

    releaseRun();
    await until(() => f.messages.some((m) => m.type === "event" && m.event.type === "agent_end"));
    await new Promise(setImmediate);

    // Archiving active Session B automatically switches back to Session A and returns its snapshot.
    f.service.handle({ type: "archive-session", requestId: "arch-b", sessionId: secondId, archived: true });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "arch-b"));
    const afterArchive = f.messages.find((m): m is SessionsUpdatedMessage => m.type === "sessions-updated" && m.requestId === "arch-b")!;
    expect(afterArchive.activeSessionId).toBe(firstId);
    expect(afterArchive.snapshot?.sessionId).toBe(firstId);
    expect(afterArchive.sessions.find((s) => s.sessionId === secondId)?.archived).toBe(true);

    // Unarchive restores it cleanly.
    f.service.handle({ type: "archive-session", requestId: "unarch-b", sessionId: secondId, archived: false });
    await until(() => f.messages.some((m) => m.type === "sessions-updated" && m.requestId === "unarch-b"));
    const afterUnarchive = f.messages.find((m): m is SessionsUpdatedMessage => m.type === "sessions-updated" && m.requestId === "unarch-b")!;
    expect(afterUnarchive.sessions.find((s) => s.sessionId === secondId)?.archived).toBe(false);

    await f.service.shutdown();

    // Corrupt sessions index file and verify opening fails closed (never silently treats as empty).
    const hash = createHash("sha256").update(f.project).digest("hex").slice(0, 24);
    writeFileSync(join(f.historyDir, `sessions-${hash}.json`), "{corrupted json", "utf8");
    const broken = createMultiSessionFixture({ projectDir: f.project, historyDir: f.historyDir });
    broken.service.handle({ type: "select-project", requestId: "sel-broken", path: f.project });
    await until(() => broken.messages.some((m) => m.type === "error" && m.requestId === "sel-broken"));
    expect(broken.messages.at(-1)).toMatchObject({ type: "error", code: "invalid_project", message: expect.stringContaining("索引损坏") });
    await broken.service.shutdown();
  });

  it("isolates per-session draft, scrollTop, stuck flag, and expanded tool IDs in SessionUiStateStore", () => {
    const store = new SessionUiStateStore();
    store.save("session-a", { draft: "unsent draft A", scrollTop: 420, stuck: false, expanded: ["tool-1"] });
    store.save("session-b", { draft: "unsent draft B", scrollTop: 0, stuck: true, expanded: [] });

    expect(store.read("session-a")).toEqual({ draft: "unsent draft A", scrollTop: 420, stuck: false, expanded: ["tool-1"] });
    expect(store.read("session-b")).toEqual({ draft: "unsent draft B", scrollTop: 0, stuck: true, expanded: [] });
    expect(store.read("session-unknown")).toEqual({ draft: "", scrollTop: 0, stuck: true, expanded: [] });

    store.clearDraft("session-a");
    expect(store.read("session-a")).toEqual({ draft: "", scrollTop: 420, stuck: false, expanded: ["tool-1"] });
    expect(store.read("session-b").draft).toBe("unsent draft B");
  });
});

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected host event did not arrive.");
}
