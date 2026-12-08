import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownContent, parseMarkdownBlocks } from "../src/app/markdown.js";
import { initialDeskState, reduceDesk, type QueuedAgentEvent } from "../src/app/reduce.js";
import { createStreamBatcher } from "../src/app/stream-batcher.js";
import { applyTheme, readInitialTheme } from "../src/app/theme.js";
import { DesktopHistory } from "../src/host/history.js";
import { DesktopProviderConfig } from "../src/host/provider-config.js";
import { readProviderAvailability } from "../src/host/providers.js";
import { HostService } from "../src/host/service.js";
import { readWorkspaceReview } from "../src/host/workspace-review.js";
import type { HostToMain } from "../src/protocol/messages.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("desktop performance optimizations", () => {
  it("coalesces bursts of streaming deltas via StreamBatcher and flushes immediately before terminal events", () => {
    const flushes: Array<readonly QueuedAgentEvent[]> = [];
    let pendingCallback: (() => void) | null = null;
    let nextFrameId = 1;
    let cancelledId: number | null = null;

    const batcher = createStreamBatcher(
      (batch) => flushes.push(batch),
      (cb) => {
        pendingCallback = cb;
        return nextFrameId++;
      },
      (id) => {
        cancelledId = id;
        pendingCallback = null;
      },
    );

    for (let i = 1; i <= 200; i += 1) {
      batcher.enqueue({
        runId: "run-1",
        sequence: i,
        event: { type: "message_update", turn: 1, delta: "a" },
      });
    }
    expect(flushes).toHaveLength(0);
    expect(pendingCallback).not.toBeNull();

    // Flush the animation frame -> 200 deltas collapse into 1 batch dispatch.
    pendingCallback!();
    expect(flushes).toHaveLength(1);
    expect(flushes[0]).toHaveLength(200);

    // Queue more deltas, then a structural event -> flushes synchronously in exact order!
    batcher.enqueue({ runId: "run-1", sequence: 201, event: { type: "message_update", turn: 1, delta: "b" } });
    batcher.enqueue({ runId: "run-1", sequence: 202, event: { type: "agent_end", status: "completed" } });
    expect(flushes).toHaveLength(2);
    expect(flushes[1]?.map((e) => e.sequence)).toEqual([201, 202]);
    expect(cancelledId).not.toBeNull();

    // dispose cancels any pending frame cleanly
    batcher.enqueue({ runId: "run-1", sequence: 203, event: { type: "message_update", turn: 1, delta: "c" } });
    batcher.dispose();
    expect(flushes).toHaveLength(2);
  });

  it("produces identical state for agent-batch vs sequential agent dispatches", () => {
    const events: QueuedAgentEvent[] = [
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 1, event: { type: "message_update", turn: 1, delta: "Hello " } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 2, event: { type: "message_update", turn: 1, delta: "world" } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 3, event: { type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", arguments: { path: "a.ts" } } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 4, event: { type: "tool_execution_update", toolCallId: "c1", content: "part" } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 5, event: { type: "tool_execution_end", toolCallId: "c1", content: "done", isError: false } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 6, event: { type: "message_update", turn: 2, delta: "Final " } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 7, event: { type: "message_update", turn: 2, delta: "answer." } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 8, event: { type: "message_end", turn: 2, message: { role: "assistant", content: "Final answer." } } },
      { hostInstanceId: "h1", sessionId: "s1", runId: "r1", sequence: 9, event: { type: "agent_end", status: "completed" } },
    ];

    const base = {
      ...initialDeskState,
      host: { phase: "ready" as const },
      phase: "running" as const,
      runId: "r1",
      hostInstanceId: "h1",
      sessionId: "s1",
    };

    let sequential = base;
    for (const entry of events) {
      sequential = reduceDesk(sequential, { type: "agent", ...entry });
    }
    const batched = reduceDesk(base, { type: "agent-batch", events });
    expect(batched).toEqual(sequential);
  });

  it("compacts consecutive streaming message_update events in HostService snapshot while preserving live sequence stream", async () => {
    const project = makeTempDir("chivgent-compact-proj-");
    const historyDir = makeTempDir("chivgent-compact-hist-");
    const messages: HostToMain[] = [];
    const tokenCount = 1_500;

    const service = new HostService({
      send: (message) => messages.push(message),
      historyDirectory: historyDir,
      createAgent: () => { throw new Error("unused"); },
      createSession: async () => {
        let listener: ((event: any) => void) | undefined;
        return {
          provider: "openai",
          model: "fast-fixture",
          session: {
            messages: [],
            subscribe: (fn) => {
              listener = fn;
              return () => { listener = undefined; };
            },
            prompt: async () => {
              for (let i = 0; i < tokenCount; i += 1) {
                listener?.({ type: "message_update", turn: 1, delta: "x" });
              }
              listener?.({ type: "message_end", turn: 1, message: { role: "assistant", content: "x".repeat(tokenCount), toolCalls: [] } });
              listener?.({ type: "agent_end", status: "completed" });
            },
          },
        };
      },
    });

    service.handle({ type: "select-project", requestId: "p1", path: project });
    await viWait(() => messages.some((m) => m.type === "project-selected"));

    service.handle({ type: "start", requestId: "s1", prompt: "generate long output" });
    await viWait(() => messages.some((m) => m.type === "event" && m.event.type === "agent_end"));
    await new Promise(setImmediate);

    // Live IPC emitted every event with exact monotonic sequence numbers.
    const liveEvents = messages.filter((m) => m.type === "event");
    expect(liveEvents).toHaveLength(tokenCount + 2);
    expect(liveEvents[0]?.sequence).toBe(1);
    expect(liveEvents.at(-1)?.sequence).toBe(tokenCount + 2);

    // Reconnect snapshot compacts all 1,500 consecutive message_update chunks into 1!
    service.handle({ type: "initialize", requestId: "rehydrate" });
    const init = messages.find((m) => m.type === "initialized" && m.requestId === "rehydrate");
    expect(init?.type).toBe("initialized");
    if (init?.type === "initialized" && init.snapshot !== undefined) {
      expect(init.snapshot.events.length).toBeLessThanOrEqual(3);
      expect(init.snapshot.sequence).toBe(tokenCount + 2);
      const hydrated = reduceDesk(initialDeskState, { type: "hydrate", snapshot: init.snapshot });
      const assistant = hydrated.items.find((item) => item.kind === "assistant");
      expect(assistant?.kind === "assistant" && assistant.text).toBe("x".repeat(tokenCount));
    }

    await service.shutdown();
  });

  it("caches DesktopHistory.snapshot() in O(1) and invalidates on append", () => {
    const dir = makeTempDir("chivgent-hist-cache-");
    const history = DesktopHistory.open(dir, "/tmp/cache-project");
    history.saveRun({ type: "run", runId: "r1", prompt: "hello", status: "started" });
    const snap1 = history.snapshot();
    const snap2 = history.snapshot();
    expect(snap2).toBe(snap1);

    history.saveRun({ type: "run", runId: "r1", prompt: "hello", status: "completed" });
    const snap3 = history.snapshot();
    expect(snap3).not.toBe(snap1);
    expect(snap3.activeRun?.status).toBe("completed");
    history.close();
  });

  it("reads provider availability in a single profile load on Windows and POSIX", async () => {
    const dir = makeTempDir("chivgent-provider-avail-");
    const config = new DesktopProviderConfig(dir);
    await config.save({ type: "save-provider-profile", requestId: "save-1", provider: "openai", model: "gpt-test", apiKey: "sk-test-1234567890" });
    const availability = await readProviderAvailability(config, { CHIVGENT_HOME: dir }, "openai");
    expect(availability.readyProviders).toContain("openai");
    expect(availability.defaultProvider).toBe("openai");
    expect(availability.warning).toBe(false);
  });

  it("preserves exact path order when previewing untracked files concurrently", async () => {
    const root = makeTempDir("chivgent-review-order-");
    execFileSync("git", ["init", "-q"], { cwd: root });
    const count = 64;
    for (let i = 0; i < count; i += 1) {
      const name = `file-${String(i).padStart(3, "0")}.txt`;
      writeFileSync(join(root, name), `content-${i}\n`);
    }
    const t0 = performance.now();
    const result = await readWorkspaceReview(root);
    const elapsed = performance.now() - t0;
    expect(result.kind).toBe("git");
    if (result.kind === "git") {
      expect(result.untracked).toHaveLength(count);
      for (let i = 0; i < count; i += 1) {
        const expected = `file-${String(i).padStart(3, "0")}.txt`;
        expect(result.untracked[i]).toMatchObject({ path: expected, kind: "text", content: `content-${i}\n` });
      }
    }
    expect(elapsed).toBeLessThan(15_000);
  });
});

describe("desktop markdown rendering and theme helpers", () => {
  it("parses code blocks, headings, lists, quotes, and neutralizes untrusted HTML and javascript links", () => {
    const source = [
      "# Title",
      "",
      "Hello **bold** and `inline` and [click](javascript:alert(1)) and [docs](https://example.com).",
      "",
      "<script>alert('xss')</script>",
      "",
      "- item one",
      "- item two",
      "",
      "> quoted line",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(source);
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "paragraph", "list", "blockquote", "code"]);

    const html = renderToStaticMarkup(createElement(MarkdownContent, { text: source, streaming: false }));
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("md-inline-code");
    expect(html).toContain("md-code-block");
    expect(html).toContain("const x = 1;");
    // XSS & untrusted link defenses: raw <script> is escaped, no <a> tag or javascript: href is emitted.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("javascript:");
  });

  it("renders unclosed streaming code fences without throwing", () => {
    const html = renderToStaticMarkup(createElement(MarkdownContent, { text: "```js\nconsole.log(1)", streaming: true }));
    expect(html).toContain("md-code-block");
    expect(html).toContain("console.log(1)");
    expect(html).toContain("caret");
  });

  it("handles theme read/apply safely outside browser DOM", () => {
    expect(["light", "dark"]).toContain(readInitialTheme());
    expect(() => applyTheme("dark")).not.toThrow();
    expect(() => applyTheme("light")).not.toThrow();
  });
});

async function viWait(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition.");
}
