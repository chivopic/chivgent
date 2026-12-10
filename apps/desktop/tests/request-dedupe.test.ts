import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopSession } from "@chivgent/runtime/desktop-runtime.ts";
import type { LLMRequest } from "@chivgent/llm.ts";
import { HostService, type HostServiceOptions } from "../src/host/service.js";
import type { HostToMain } from "../src/protocol/messages.js";

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryDirectory(prefix = "chivgent-dedupe-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporaryRoots.push(root);
  return root;
}

function createFakeProviderFixture(options?: {
  readonly maxAcceptedRequests?: number;
  readonly maxRetiredRequests?: number;
  readonly requestReplayWindowMs?: number;
  readonly now?: () => number;
  readonly historyDirectory?: string;
  readonly permissionMode?: "read-only" | "ask-first" | "workspace";
  readonly onComplete?: (request: LLMRequest, callIndex: number, signal?: AbortSignal) => Promise<{
    message: { role: "assistant"; content: string; toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] };
  }>;
}) {
  const root = temporaryDirectory();
  const project = join(root, "project");
  const secondProject = join(root, "second-project");
  const historyDir = options?.historyDirectory ?? join(root, "history");
  mkdirSync(project, { recursive: true });
  mkdirSync(secondProject, { recursive: true });
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(join(project, "note.txt"), "initial\n");
  writeFileSync(join(secondProject, "note.txt"), "second\n");

  const messages: HostToMain[] = [];
  const requests: LLMRequest[] = [];
  let callIndex = 0;

  const serviceOptions: HostServiceOptions = {
    send: (message) => messages.push(message),
    createAgent: () => { throw new Error("demo fallback must not be used"); },
    historyDirectory: historyDir,
    ...(options?.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options?.maxAcceptedRequests === undefined ? {} : { maxAcceptedRequests: options.maxAcceptedRequests }),
    ...(options?.maxRetiredRequests === undefined ? {} : { maxRetiredRequests: options.maxRetiredRequests }),
    ...(options?.requestReplayWindowMs === undefined ? {} : { requestReplayWindowMs: options.requestReplayWindowMs }),
    ...(options?.now === undefined ? {} : { now: options.now }),
    createSession: async (cwd, provider, model, history, compaction, permissionMode, approval) =>
      createDesktopSession({
        cwd,
        provider,
        model,
        messages: history,
        compaction,
        permissionMode,
        approval,
        environment: {
          CHIVGENT_PROVIDER: "openai-compatible",
          OPENAI_API_KEY: "fixture-key",
          OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
        },
        authFile: join(root, "absent-auth.json"),
        createClient: () => ({
          async complete(request) {
            const index = ++callIndex;
            requests.push({ ...request, messages: structuredClone(request.messages) });
            if (options?.onComplete !== undefined) {
              return options.onComplete(request, index, request.signal);
            }
            const last = request.messages.at(-1);
            if (last?.role === "tool") {
              return { message: { role: "assistant", content: `done:${last.content}`, toolCalls: [] } };
            }
            return { message: { role: "assistant", content: `ok-${index}`, toolCalls: [] } };
          },
        }),
      }),
  };

  const service = new HostService(serviceOptions);
  return { root, project, secondProject, historyDir, messages, requests, service };
}

async function selectProject(service: HostService, messages: HostToMain[], path: string, requestId = "select-1"): Promise<void> {
  service.handle({ type: "select-project", requestId, path });
  await until(() => messages.some((item) => item.type === "project-selected" && item.requestId === requestId));
}

async function runToCompletion(
  service: HostService,
  messages: HostToMain[],
  requestId: string,
  prompt: string,
  extra: Partial<{ provider: string; model: string; permissionMode: "read-only" | "ask-first" | "workspace" }> = {},
): Promise<string> {
  const before = messages.length;
  service.handle({
    type: "start",
    requestId,
    prompt,
    provider: extra.provider ?? "openai-compatible",
    model: extra.model ?? "fixture-model",
    ...(extra.permissionMode === undefined ? {} : { permissionMode: extra.permissionMode }),
  });
  await until(() =>
    messages.slice(before).some((item) =>
      (item.type === "event" && item.event.type === "agent_end") ||
      (item.type === "error" && item.requestId === requestId),
    ),
  );
  // Allow the finally handler in HostService to settle accepted.status and active.
  await new Promise(setImmediate);
  const started = messages.slice(before).find((item): item is Extract<HostToMain, { type: "started" }> => item.type === "started" && item.requestId === requestId);
  return started?.runId ?? "";
}

describe("host request deduplication lifecycle (#169)", () => {
  it("reclaims settled requests past capacity while blocking silent re-execution and catching conflicts", async () => {
    let clock = 1_000;
    const f = createFakeProviderFixture({
      maxAcceptedRequests: 3,
      maxRetiredRequests: 10,
      requestReplayWindowMs: 60_000,
      now: () => clock,
    });
    await selectProject(f.service, f.messages, f.project);

    for (let i = 0; i < 5; i += 1) {
      clock += 100;
      const runId = await runToCompletion(f.service, f.messages, `req-${i}`, `prompt-${i}`);
      expect(runId).toMatch(/^run-/);
    }
    const callsAfterFive = f.requests.length;
    expect(callsAfterFive).toBe(5);

    // Recent in-window request (req-4) still replays idempotently without executing again.
    f.service.handle({ type: "start", requestId: "req-4", prompt: "prompt-4", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", requestId: "req-4", replayed: true });
    expect(f.requests.length).toBe(callsAfterFive);

    // Reclaimed old request (req-0) with identical parameters must NOT re-execute and must NOT claim replayed: true.
    f.service.handle({ type: "start", requestId: "req-0", prompt: "prompt-0", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-0", code: "request_expired" });
    expect(f.requests.length).toBe(callsAfterFive);

    // Reclaimed old request (req-0) with different parameters must report request_conflict.
    f.service.handle({ type: "start", requestId: "req-0", prompt: "different-prompt", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-0", code: "request_conflict" });
    expect(f.requests.length).toBe(callsAfterFive);

    await f.service.shutdown();
  });

  it("expires settled requests after the replay window without re-running them", async () => {
    let clock = 10_000;
    const f = createFakeProviderFixture({
      maxAcceptedRequests: 3,
      maxRetiredRequests: 10,
      requestReplayWindowMs: 5_000,
      now: () => clock,
    });
    await selectProject(f.service, f.messages, f.project);

    await runToCompletion(f.service, f.messages, "req-ttl", "check ttl");
    const callsAfterRun = f.requests.length;

    // Inside window: safe idempotent replay.
    clock += 4_999;
    f.service.handle({ type: "start", requestId: "req-ttl", prompt: "check ttl", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", requestId: "req-ttl", replayed: true });
    expect(f.requests.length).toBe(callsAfterRun);

    // Past window: explicit request_expired, never re-runs and never pretends replayed: true.
    clock += 2;
    f.service.handle({ type: "start", requestId: "req-ttl", prompt: "check ttl", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-ttl", code: "request_expired" });
    expect(f.requests.length).toBe(callsAfterRun);

    // Conflict detection still holds after TTL expiry.
    f.service.handle({ type: "start", requestId: "req-ttl", prompt: "mutated", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-ttl", code: "request_conflict" });
    expect(f.requests.length).toBe(callsAfterRun);

    await f.service.shutdown();
  });

  it("never reclaims an actively running request and keeps in-flight replay and conflict checks intact", async () => {
    let clock = 1_000;
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRun = resolve; });
    const f = createFakeProviderFixture({
      maxAcceptedRequests: 1,
      maxRetiredRequests: 5,
      requestReplayWindowMs: 1_000,
      now: () => clock,
      onComplete: async (_req, index, signal) => {
        if (index === 1) {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
            void gate.then(resolve);
          });
        }
        return { message: { role: "assistant", content: `done-${index}`, toolCalls: [] } };
      },
    });
    await selectProject(f.service, f.messages, f.project);

    f.service.handle({ type: "start", requestId: "active-1", prompt: "long task", provider: "openai-compatible", model: "fixture-model" });
    await until(() => f.requests.length === 1);

    // Even if clock advances past replayWindowMs, an active run is NOT expired and NOT reclaimed.
    clock += 60_000;
    f.service.handle({ type: "start", requestId: "active-1", prompt: "long task", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", requestId: "active-1", replayed: true });
    expect(f.requests.length).toBe(1);

    f.service.handle({ type: "start", requestId: "active-1", prompt: "other", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "active-1", code: "request_conflict" });

    f.service.handle({ type: "start", requestId: "active-2", prompt: "second", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "active-2", code: "busy" });

    releaseRun();
    await until(() => f.messages.some((item) => item.type === "event" && item.event.type === "agent_end"));
    await new Promise(setImmediate);

    // Once settled, a new request safely reclaims active-1 even with maxAcceptedRequests = 1.
    const secondRun = await runToCompletion(f.service, f.messages, "active-2", "second");
    expect(secondRun).toMatch(/^run-/);
    expect(f.requests.length).toBe(2);

    // Replaying reclaimed active-1 fails safely as request_expired, never re-executing.
    f.service.handle({ type: "start", requestId: "active-1", prompt: "long task", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "active-1", code: "request_expired" });
    expect(f.requests.length).toBe(2);

    await f.service.shutdown();
  });

  it("handles interrupted and unknown side-effect runs without ever replaying writes after reclamation or restart", async () => {
    let clock = 1_000;
    let writeCount = 0;
    const f = createFakeProviderFixture({
      maxAcceptedRequests: 2,
      maxRetiredRequests: 5,
      requestReplayWindowMs: 60_000,
      now: () => clock,
      permissionMode: "ask-first",
      onComplete: async (request, index, signal) => {
        const last = request.messages.at(-1);
        const prompt = last?.role === "user" ? last.content : "";
        if (prompt === "write-then-fail") {
          writeCount += 1;
          return {
            message: {
              role: "assistant",
              content: "Writing file",
              toolCalls: [{ id: `write-${index}`, name: "write_file", arguments: { path: "side-effect.txt", contents: `written-${writeCount}` } }],
            },
          };
        }
        if (last?.role === "tool") {
          // Simulate provider failure AFTER an approved file write -> unknown run outcome.
          throw new Error("provider crashed after side effect");
        }
        if (prompt === "abort-me") {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { message: { role: "assistant", content: "aborted", toolCalls: [] } };
        }
        return { message: { role: "assistant", content: `plain-${index}`, toolCalls: [] } };
      },
    });
    await selectProject(f.service, f.messages, f.project);

    // 1. Unknown outcome after real approved file write.
    f.service.handle({ type: "start", requestId: "req-write", prompt: "write-then-fail", provider: "openai-compatible", model: "fixture-model", permissionMode: "ask-first" });
    await until(() => f.messages.some((item) => item.type === "approval"));
    const approval = f.messages.find((item): item is Extract<HostToMain, { type: "approval" }> => item.type === "approval")!;
    f.service.handle({
      type: "approval-respond",
      requestId: "approve-1",
      hostInstanceId: approval.hostInstanceId,
      sessionId: approval.sessionId,
      runId: approval.runId,
      approvalId: approval.approvalId,
      approved: true,
    });
    await until(() =>
      f.messages.some((item) =>
        (item.type === "event" && item.event.type === "agent_end" && item.event.status === "error") ||
        (item.type === "error" && item.requestId === "req-write" && item.code === "run_error"),
      ),
    );
    await new Promise(setImmediate);
    expect(readFileSync(join(f.project, "side-effect.txt"), "utf8")).toBe("written-1");

    // 2. Interrupted outcome.
    clock += 100;
    f.service.handle({ type: "start", requestId: "req-abort", prompt: "abort-me", provider: "openai-compatible", model: "fixture-model", permissionMode: "read-only" });
    await until(() => f.messages.some((item) => item.type === "started" && item.requestId === "req-abort"));
    const abortStart = f.messages.find((item): item is Extract<HostToMain, { type: "started" }> => item.type === "started" && item.requestId === "req-abort")!;
    await until(() => f.requests.some((req) => req.messages.some((m) => m.role === "user" && m.content === "abort-me")));
    f.service.handle({ type: "interrupt", requestId: "int-1", runId: abortStart.runId });
    await until(() => f.messages.some((item) => item.type === "event" && item.runId === abortStart.runId && item.event.type === "agent_end"));
    await new Promise(setImmediate);

    // 3. Third request reclaims req-write (settled unknown) safely.
    clock += 100;
    const thirdRun = await runToCompletion(f.service, f.messages, "req-third", "normal", { permissionMode: "read-only" });
    expect(thirdRun).toMatch(/^run-/);

    // Retrying req-write must fail as request_expired and MUST NOT write the file again.
    f.service.handle({ type: "start", requestId: "req-write", prompt: "write-then-fail", provider: "openai-compatible", model: "fixture-model", permissionMode: "ask-first" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "req-write", code: "request_expired" });
    expect(writeCount).toBe(1);
    expect(readFileSync(join(f.project, "side-effect.txt"), "utf8")).toBe("written-1");

    const oldHostId = f.service.instanceId;
    await f.service.shutdown();

    // 4. Host restart on the same history directory: new hostInstanceId, read-only restore, zero automatic replay.
    const restartedMessages: HostToMain[] = [];
    let restartedCalls = 0;
    const restarted = new HostService({
      send: (message) => restartedMessages.push(message),
      createAgent: () => { throw new Error("demo fallback must not be used"); },
      historyDirectory: f.historyDir,
      createSession: async () => {
        restartedCalls += 1;
        throw new Error("restart must not execute any session automatically");
      },
    });
    restarted.handle({ type: "initialize", requestId: "boot-after-restart" });
    const initialized = restartedMessages.find((item): item is Extract<HostToMain, { type: "initialized" }> => item.type === "initialized");
    expect(initialized).toBeDefined();
    expect(initialized?.hostInstanceId).not.toBe(oldHostId);
    expect(initialized?.snapshot?.projectPath).toBe(f.project);
    expect(restartedCalls).toBe(0);
    await restarted.shutdown();
  });

  it("fails closed with request_log_full once the retired safety tombstone ceiling is reached", async () => {
    let clock = 1_000;
    const f = createFakeProviderFixture({
      maxAcceptedRequests: 2,
      maxRetiredRequests: 2,
      requestReplayWindowMs: 60_000,
      now: () => clock,
    });
    await selectProject(f.service, f.messages, f.project);

    // 4 requests fill accepted (2) + retired (2).
    for (let i = 0; i < 4; i += 1) {
      clock += 100;
      const runId = await runToCompletion(f.service, f.messages, `cap-${i}`, `prompt-${i}`);
      expect(runId).toMatch(/^run-/);
    }
    const callsBeforeLimit = f.requests.length;

    // 5th request cannot retire any settled entry without dropping safety tracking -> fails closed.
    clock += 100;
    f.service.handle({ type: "start", requestId: "cap-4", prompt: "prompt-4", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "cap-4", code: "request_log_full" });
    expect(f.requests.length).toBe(callsBeforeLimit);

    // Already-retired cap-0 is still protected from silent re-execution.
    f.service.handle({ type: "start", requestId: "cap-0", prompt: "prompt-0", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "error", requestId: "cap-0", code: "request_expired" });
    expect(f.requests.length).toBe(callsBeforeLimit);

    // Still-active-window cap-3 replays safely.
    f.service.handle({ type: "start", requestId: "cap-3", prompt: "prompt-3", provider: "openai-compatible", model: "fixture-model" });
    expect(f.messages.at(-1)).toMatchObject({ type: "started", requestId: "cap-3", replayed: true });
    expect(f.requests.length).toBe(callsBeforeLimit);

    await f.service.shutdown();
  });
});

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected host event did not arrive.");
}
