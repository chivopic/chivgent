import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { styleLiveLine } from "../src/tui/animation.js";
import { formatUserPrompt } from "../src/tui/chrome.js";
import { EditorDocument, editorFrame } from "../src/tui/editor.js";
import { createLiveRegion } from "../src/tui/live.js";
import { Painter } from "../src/tui/paint.js";
import { EMPTY_STATE, reduce, type ViewState } from "../src/tui/state.js";
import { displayWidth } from "../src/tui/text.js";
import { layoutView, view } from "../src/tui/view.js";
import { terminalHarness } from "./helpers/terminal.js";

const NOW = 100_000;
const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";

function recorder() {
  const chunks: string[] = [];
  return {
    chunks,
    stream: { write: (chunk: string) => void chunks.push(chunk) },
    written: () => chunks.join(""),
  };
}

function runState(overrides: Partial<NonNullable<ViewState["run"]>> = {}): ViewState {
  return {
    run: {
      turn: 3,
      maxTurns: 8,
      startedAt: NOW - 4_000,
      text: "",
      running: [],
      status: "thinking",
      usage: { usage: { inputTokens: 40_000, outputTokens: 1_200, totalTokens: 41_200 }, complete: true },
      ...overrides,
    },
  };
}

describe("framed working live view", () => {
  it("frames the active status in a rounded box matching the idle composer width and footer", () => {
    const idle = editorFrame(new EditorDocument(), 80, 24, {
      footerIdentity: "deepseek · deepseek-chat",
      footerStatus: "Ask for me · Shift+Tab Plan · /help",
    });
    const working = view(runState(), {
      width: 79,
      height: 22,
      now: NOW,
      framed: true,
      footerIdentity: "deepseek · deepseek-chat",
      footerStatus: "Ask for me",
    });

    expect(working[0]).toBe("");
    expect(working[1]).toBe(idle.lines[0]);
    expect(working[2]).toMatch(/^│ ⠋ thinking\s+·\s+turn 3\/8\s+·\s+4s\s+·\s+41\.2k tokens\s+ctrl\+c to stop │$/);
    expect(working[3]).toBe(idle.lines[2]);
    expect(working[4]?.startsWith("deepseek · deepseek-chat")).toBe(true);
    expect(working[4]?.endsWith("Ask for me")).toBe(true);
    expect(working.every((line) => displayWidth(line) <= 79)).toBe(true);
    expect(displayWidth(working[1]!)).toBe(79);
    expect(displayWidth(working[2]!)).toBe(79);
    expect(displayWidth(working[3]!)).toBe(79);
    expect(displayWidth(working[4]!)).toBe(79);
  });

  it("keeps live activity above the rounded status box and sanitizes colorized output", () => {
    let state = reduce(EMPTY_STATE, { type: "agent_start", prompt: "go", maxTurns: 8 }, NOW - 2_000);
    state = reduce(state, {
      type: "plan_update",
      turn: 1,
      plan: [{ step: "Inspect \u001b[2Jlayout", status: "in_progress" }],
    }, NOW - 1_500);
    state = reduce(state, {
      type: "tool_execution_start",
      turn: 1,
      toolCallId: "t1",
      toolName: "read_file",
      arguments: { path: "src/tui/view.ts" },
    }, NOW - 1_000);

    for (const width of [18, 24, 31, 60, 79]) {
      const layout = layoutView(state, {
        width,
        height: 16,
        now: NOW,
        framed: true,
        footerIdentity: "deepseek · \u001b[2Jdeepseek-chat",
        footerStatus: "Ask for me",
      });
      const borderLines = layout.filter((line) => line.kind === "border");
      expect(borderLines).toHaveLength(2);
      expect(borderLines[0]?.plain).toMatch(/^╭─*╮$/);
      expect(borderLines[1]?.plain).toMatch(/^╰─*╯$/);

      const statusIndex = layout.findIndex((line) => line.kind === "status");
      const toolIndex = layout.findIndex((line) => line.kind === "tool");
      expect(toolIndex).toBeGreaterThanOrEqual(0);
      expect(toolIndex).toBeLessThan(statusIndex);

      for (const line of layout) {
        expect(styleLiveLine(line, 2_000, false)).toBe(line.plain);
        expect(styleLiveLine(line, 2_000, false)).not.toContain("\u001b[");

        const colored = styleLiveLine(line, 2_000, true);
        expect(stripVTControlCharacters(colored)).toBe(line.plain);
        expect(displayWidth(colored)).toBeLessThanOrEqual(width);
        expect(colored).not.toContain("\u001b[2J");
        expect(colored).not.toContain("\u001b[97m");
        expect(colored).not.toContain("\u001b[30m");
      }
    }
  });

  it("collapses gracefully on ultra-narrow or ultra-short terminals without breaking borders", () => {
    const narrow = view(runState(), {
      width: 17,
      height: 10,
      now: NOW,
      framed: true,
      footerIdentity: "deepseek · deepseek-chat",
      footerStatus: "Ask for me",
    });
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).not.toContain("╭");
    expect(narrow[0]).toMatch(/\^C/);

    const shortThree = view(runState(), {
      width: 60,
      height: 3,
      now: NOW,
      framed: true,
      footerIdentity: "deepseek · deepseek-chat",
      footerStatus: "Ask for me",
    });
    expect(shortThree).toHaveLength(3);
    expect(shortThree[0]).toMatch(/^╭─+╮$/);
    expect(shortThree[1]).toContain("thinking");
    expect(shortThree[2]).toMatch(/^╰─+╯$/);

    const shortTwo = view(runState(), {
      width: 60,
      height: 2,
      now: NOW,
      framed: true,
      footerIdentity: "deepseek · deepseek-chat",
      footerStatus: "Ask for me",
    });
    expect(shortTwo).toHaveLength(1);
    expect(shortTwo[0]).not.toContain("╭");
    expect(shortTwo[0]).toContain("thinking");
  });
});

describe("Painter cursor hiding", () => {
  it("hides the cursor while painted, preserves it across mid-run flushes, and restores on clear", () => {
    const out = recorder();
    const painter = new Painter({ stream: out.stream, hideCursor: true });

    painter.render(["╭───╮", "│ a │", "╰───╯"]);
    expect(out.written()).toContain(HIDE_CURSOR);
    expect(out.written()).not.toContain(SHOW_CURSOR);

    out.chunks.length = 0;
    painter.clear({ keepCursorHidden: true });
    expect(out.written()).not.toContain(SHOW_CURSOR);

    out.chunks.length = 0;
    painter.render(["╭───╮", "│ b │", "╰───╯"]);
    expect(out.written()).not.toContain(HIDE_CURSOR);
    expect(out.written()).not.toContain(SHOW_CURSOR);

    out.chunks.length = 0;
    painter.clear();
    expect(out.written()).toContain(SHOW_CURSOR);

    out.chunks.length = 0;
    painter.clear();
    expect(out.chunks).toEqual([]);
  });

  it("restores the cursor even when cleared after a keepCursorHidden flush left zero rows", () => {
    const out = recorder();
    const painter = new Painter({ stream: out.stream, hideCursor: true });
    painter.render(["line"]);
    painter.clear({ keepCursorHidden: true });
    out.chunks.length = 0;

    painter.clear();
    expect(out.written()).toBe(SHOW_CURSOR);
  });
});

describe("framed live region in xterm", () => {
  it("keeps the rounded box and footer visible during work, resizes cleanly, and restores cursor on end", async () => {
    const screen = terminalHarness(80, 24);
    const answers = recorder();
    let now = NOW;
    let mode = "Ask for me";
    const region = createLiveRegion({
      stream: screen.output,
      answerStream: answers.stream,
      width: () => screen.output.columns,
      height: () => screen.output.rows,
      now: () => now,
      color: true,
      synchronizedOutput: true,
      hideCursor: true,
      footerIdentity: () => "deepseek · deepseek-chat",
      footerStatus: () => mode,
    });
    screen.output.on("resize", region.resized);
    try {
      region.listener({ type: "agent_start", prompt: "compare", maxTurns: 8 });
      await screen.flush();

      const initial = screen.visible().join("\n");
      expect(initial).toContain("╭");
      expect(initial).toContain("╰");
      expect(initial).toContain("thinking");
      expect(initial).toContain("ctrl+c to stop");
      expect(initial).toContain("deepseek · deepseek-chat");
      expect(initial).toContain("Ask for me");
      expect(screen.bytes()).toContain(HIDE_CURSOR);

      now += 1_000;
      region.listener({
        type: "tool_execution_start",
        turn: 1,
        toolCallId: "t1",
        toolName: "read_file",
        arguments: { path: "src/tui/view.ts" },
      });
      await screen.flush();
      const running = screen.visible().join("\n");
      expect(running).toContain("read_file src/tui/view.ts");
      expect(running).toContain("running tools");
      expect(running).toContain("╭");

      region.pause();
      await screen.flush();
      expect(screen.bytes().lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(screen.bytes().lastIndexOf(HIDE_CURSOR));
      expect(screen.visible().join("\n")).not.toContain("╭");

      mode = "Auto mode";
      region.resume();
      await screen.flush();
      expect(screen.visible().join("\n")).toContain("Auto mode");
      expect(screen.visible().join("\n")).toContain("╭");

      screen.resize(16, 5);
      await screen.flush();
      expect(screen.visible().join("\n")).not.toContain("╭");
      expect(screen.visible().join("\n")).toContain("tools");

      screen.resize(80, 24);
      await screen.flush();
      expect(screen.visible().join("\n")).toContain("╭");
      expect(screen.visible().join("\n")).toContain("running tools");

      region.listener({ type: "message_update", turn: 1, delta: "Final line\n" });
      region.listener({
        type: "turn_end",
        turn: 1,
        message: { role: "assistant", content: "Final line\n", toolCalls: [] },
        toolResults: [],
      });
      region.listener({ type: "agent_end", status: "completed", turnCount: 1, messages: [] });
      await screen.flush();

      expect(answers.written()).toBe("Final line\n");
      expect(screen.visible().join("\n")).not.toContain("╭");
      expect(screen.visible().join("\n")).not.toContain("deepseek · deepseek-chat");
      expect(screen.visible().join("\n")).toContain("Completed");
      expect(screen.bytes().lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(screen.bytes().lastIndexOf(HIDE_CURSOR));
    } finally {
      screen.output.off("resize", region.resized);
      region.stop();
      screen.dispose();
    }
  });
});

describe("submitted user prompt box", () => {
  it("frames short, CJK, and multiline prompts in a cyan-accented rounded box sized to content", () => {
    const plain = formatUserPrompt("hi", 80, false);
    expect(plain).toBe([
      "╭──────╮",
      "│ › hi │",
      "╰──────╯",
    ].join("\n"));
    expect(plain).not.toContain("\u001b[");

    const colored = formatUserPrompt("hi", 80, true);
    expect(stripVTControlCharacters(colored)).toBe(plain);
    expect(colored).toContain("\u001b[36m╭──────╮\u001b[0m");
    expect(colored).toContain("\u001b[1;36m›\u001b[0m ");
    expect(colored).toContain("\u001b[1mhi\u001b[0m");
    expect(colored).not.toContain("\u001b[97m");
    expect(colored).not.toContain("\u001b[30m");

    const multi = formatUserPrompt("这个和codex比呢\n第二行👩‍💻", 80, false).split("\n");
    expect(multi).toHaveLength(4);
    expect(multi[0]).toMatch(/^╭─+╮$/);
    expect(multi[1]).toBe("│ › 这个和codex比呢 │");
    expect(multi[2]).toBe("│   第二行👩‍💻        │");
    expect(multi[3]).toMatch(/^╰─+╯$/);
    const expectedWidth = displayWidth(multi[0]!);
    expect(multi.every((line) => displayWidth(line) === expectedWidth)).toBe(true);
  });

  it("wraps long lines inside terminal width, strips escapes, and falls back on ultra-narrow screens", () => {
    const longText = "prefix \u001b[2J" + "中文测试".repeat(8);
    const boxed = formatUserPrompt(longText, 24, true);
    expect(boxed).not.toContain("\u001b[2J");
    const lines = stripVTControlCharacters(boxed).split("\n");
    expect(lines.length).toBeGreaterThan(3);
    const width = displayWidth(lines[0]!);
    expect(width).toBeLessThanOrEqual(23);
    expect(lines.every((line) => displayWidth(line) === width)).toBe(true);
    expect(lines[1]).toMatch(/^│ › /);
    expect(lines[2]).toMatch(/^│   /);

    const narrow = formatUserPrompt("hi", 10, false);
    expect(narrow).toBe("› hi");
    expect(narrow).not.toContain("╭");
  });
});
