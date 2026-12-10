import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/events.js";
import { createLiveRegion } from "../src/tui/live.js";

const CLEAR_LINE = "\u001B[2K";

function recorder() {
  const chunks: string[] = [];
  return {
    chunks,
    stream: { write: (chunk: string) => void chunks.push(chunk) },
    written: () => chunks.join(""),
  };
}

function live(output: ReturnType<typeof recorder>, now = () => 1_000) {
  return createLiveRegion({ stream: output.stream, width: () => 80, now });
}

const start: AgentEvent = { type: "agent_start", prompt: "go", maxTurns: 8 };

const turnEnd: AgentEvent = {
  type: "turn_end",
  turn: 1,
  message: {
    role: "assistant",
    content: "the answer",
    toolCalls: [{ id: "1", name: "read_file", arguments: { path: "a.ts" } }],
  },
  toolResults: [
    { role: "tool", toolCallId: "1", toolName: "read_file", content: "x", isError: false },
  ],
};

describe("createLiveRegion", () => {
  it("does not move the readline cursor when resized between runs", () => {
    const output = recorder();
    const region = live(output);
    region.resized();
    expect(output.written()).toBe("");
    region.stop();
  });

  it("sends only the final answer to a separate answer stream", () => {
    const terminal = recorder();
    const answers = recorder();
    const region = createLiveRegion({ stream: terminal.stream, answerStream: answers.stream, width: () => 80 });
    region.listener(start);
    region.listener(turnEnd);
    region.listener({ type: "agent_end", status: "completed", turnCount: 1, messages: [] });
    expect(answers.written()).toBe("the answer\n");
    expect(terminal.written()).toContain("✓ Read a.ts");
    expect(terminal.written()).toContain("Completed");
    expect(terminal.written()).not.toContain("the answer");
  });

  it("progressively streams completed lines to answerStream during message_update", () => {
    const terminal = recorder();
    const answers = recorder();
    const region = createLiveRegion({ stream: terminal.stream, answerStream: answers.stream, width: () => 80, markdown: true });
    region.listener(start);
    region.listener({ type: "message_update", turn: 1, delta: "First line\nSecond line" });
    expect(answers.written()).toBe("First line\n");
    region.listener({ type: "message_update", turn: 1, delta: " completed\n" });
    expect(answers.written()).toBe("First line\nSecond line completed\n");
    region.listener({
      type: "turn_end",
      turn: 1,
      message: { role: "assistant", content: "First line\nSecond line completed\n", toolCalls: [] },
      toolResults: [],
    });
    expect(answers.written()).toBe("First line\nSecond line completed\n");
  });

  it("retains unfinished streamed text after cancellation and reports failures", () => {
    const output = recorder();
    const region = live(output);
    region.listener(start);
    region.listener({ type: "message_update", turn: 1, delta: "partial answer" });
    output.chunks.length = 0;
    region.listener({ type: "agent_end", status: "aborted", turnCount: 1, messages: [] });
    expect(output.written()).toContain("partial answer\n");
    expect(output.written()).toContain("Stopped");
    region.listener(start);
    region.listener({ type: "agent_end", status: "error", turnCount: 1, messages: [], error: "provider unavailable" });
    expect(output.written()).toContain("provider unavailable");
  });

  it("draws the region once a run begins", () => {
    const output = recorder();
    const region = live(output);

    region.listener(start);

    expect(output.written()).toContain("thinking");
    region.stop();
  });

  it("erases the region before flushing a finished turn to scrollback", () => {
    // Order matters: writing the transcript first would push it below a region
    // that is then erased from the wrong place, leaving both in the wrong spot.
    const output = recorder();
    const region = live(output);
    region.listener(start);
    output.chunks.length = 0;

    region.listener(turnEnd);

    const written = output.written();
    const erased = written.indexOf(CLEAR_LINE);
    const flushed = written.indexOf("  ✓ Read a.ts");
    expect(erased).toBeGreaterThanOrEqual(0);
    expect(flushed).toBeGreaterThan(erased);
    expect(written).toContain("the answer");
    region.stop();
  });

  it("leaves nothing on screen when the run ends", () => {
    const output = recorder();
    const region = live(output);
    region.listener(start);
    output.chunks.length = 0;

    region.listener({
      type: "agent_end",
      status: "completed",
      turnCount: 1,
      messages: [],
    });

    // Erased, and nothing drawn in its place.
    expect(output.written()).toContain(CLEAR_LINE);
    expect(output.written()).not.toContain("thinking");
  });

  it("clears the region when a run is cancelled, not only when it completes", () => {
    // Ctrl+C reports `aborted` rather than throwing; a region left behind
    // would read as output belonging to the shell.
    const output = recorder();
    const region = live(output);
    region.listener(start);
    output.chunks.length = 0;

    region.listener({
      type: "agent_end",
      status: "aborted",
      turnCount: 1,
      messages: [],
    });

    expect(output.written()).toContain(CLEAR_LINE);
    expect(output.written()).not.toContain("thinking");
  });

  it("advances elapsed time on its own, with no events arriving", async () => {
    let now = 1_000;
    const output = recorder();
    const region = createLiveRegion({
      stream: output.stream,
      width: () => 80,
      now: () => now,
      tickMs: 5,
    });
    region.listener(start);
    output.chunks.length = 0;

    now = 4_000;
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(output.written()).toContain("3s");
    region.stop();
  });

  it("stops the clock when the run does", async () => {
    let now = 1_000;
    const output = recorder();
    const region = createLiveRegion({
      stream: output.stream,
      width: () => 80,
      now: () => now,
      tickMs: 5,
    });
    region.listener(start);
    region.listener({
      type: "agent_end",
      status: "completed",
      turnCount: 1,
      messages: [],
    });
    output.chunks.length = 0;

    now = 9_000;
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(output.chunks).toEqual([]);
  });

  it("is safe to stop twice", () => {
    const output = recorder();
    const region = live(output);
    region.listener(start);
    region.stop();
    output.chunks.length = 0;

    region.stop();

    expect(output.chunks).toEqual([]);
  });

  it("ticks animation frames on its own and stops ticking when paused or ended", async () => {
    let now = 1_000;
    const output = recorder();
    const region = createLiveRegion({
      stream: output.stream,
      width: () => 80,
      now: () => now,
      tickMs: 5,
    });
    region.listener(start);
    output.chunks.length = 0;

    now = 1_100;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.written()).toContain("⠙ thinking");

    region.pause();
    output.chunks.length = 0;
    now = 1_300;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.chunks).toEqual([]);

    region.resume();
    expect(output.written()).toContain("⠸ thinking");

    region.listener({ type: "agent_end", status: "completed", turnCount: 1, messages: [] });
    output.chunks.length = 0;
    now = 1_600;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(output.chunks).toEqual([]);
  });

  it("never leaks spinner frames or ANSI styling into answerStream", () => {
    const terminal = recorder();
    const answers = recorder();
    let now = 1_000;
    const region = createLiveRegion({
      stream: terminal.stream,
      answerStream: answers.stream,
      width: () => 80,
      now: () => now,
      color: true,
    });
    region.listener(start);
    now = 1_100;
    region.listener({ type: "message_update", turn: 1, delta: "Hello\n" });
    region.listener({
      type: "turn_end",
      turn: 1,
      message: { role: "assistant", content: "Hello\n", toolCalls: [] },
      toolResults: [],
    });
    region.listener({ type: "agent_end", status: "completed", turnCount: 1, messages: [] });

    expect(answers.written()).toBe("Hello\n");
    expect(terminal.written()).toContain("\u001b[");
    expect(terminal.written()).toContain("⠋");
  });

  it("shows a continuation hint when a run hits max_turns", () => {
    const output = recorder();
    const region = live(output);
    region.listener(start);
    output.chunks.length = 0;

    region.listener({
      type: "agent_end",
      status: "max_turns",
      turnCount: 8,
      messages: [],
    });

    const rendered = output.written();
    expect(rendered).toContain("Turn limit reached · 8 turn(s)");
    expect(rendered).toContain("Send a follow-up message to continue");
    expect(rendered).toContain("--max-turns");
  });

  it("flushes streamed Markdown tables on turn_end and mid-table cancellation", () => {
    const terminal = recorder();
    const answers = recorder();
    const region = createLiveRegion({
      stream: terminal.stream,
      answerStream: answers.stream,
      width: () => 50,
      markdown: true,
      color: false,
    });

    region.listener(start);
    region.listener({
      type: "message_update",
      turn: 1,
      delta: "| 模块 | 作用 |\n|---|---|\n| `cli.ts` | 入口与参数解析 |\n",
    });
    region.listener({
      type: "turn_end",
      turn: 1,
      message: {
        role: "assistant",
        content: "| 模块 | 作用 |\n|---|---|\n| `cli.ts` | 入口与参数解析 |\n",
        toolCalls: [],
      },
      toolResults: [],
    });

    const completed = answers.written();
    expect(completed).toContain("┌");
    expect(completed).toContain("cli.ts");
    expect(completed).toContain("入口与参数解析");
    expect(completed).not.toContain("|---|");

    // Cancellation mid-table must still flush buffered rows so output is not lost.
    answers.chunks.length = 0;
    region.listener(start);
    region.listener({
      type: "message_update",
      turn: 1,
      delta: "| A | B |\n|---|---|\n| partial | row",
    });
    region.listener({ type: "agent_end", status: "aborted", turnCount: 1, messages: [] });

    expect(answers.written()).toContain("partial");
    expect(answers.written()).toContain("row");
    region.stop();
  });
});
