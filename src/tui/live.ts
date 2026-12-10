import { formatTokens } from "../providers/usage.js";
import { terminalText, fitLine } from "./text.js";
import type { AgentEvent, AgentEventListener } from "../events.js";
import type { OutputStream } from "../render.js";
import { ANIMATION_TICK_MS, styleLiveLine } from "./animation.js";
import { Painter } from "./paint.js";
import { EMPTY_STATE, reduce, type ViewState } from "./state.js";
import { layoutView, transcriptLines } from "./view.js";
import { colorizeActivity } from "./activity.js";
import { formatTerminalMarkdown, StreamingMarkdownFormatter } from "./markdown.js";

/** How often the region redraws on its own when animations are disabled. */
const STATIC_TICK_MS = 1000;
const DEFAULT_WIDTH = 80;

export interface LiveRegionOptions {
  readonly stream: OutputStream;
  /** Re-read on every paint: a resize changes it under us. */
  readonly width: () => number;
  readonly height?: () => number;
  /** Final answers can be redirected independently of terminal chrome. */
  readonly answerStream?: OutputStream;
  readonly now?: () => number;
  readonly tickMs?: number;
  /** Color applied only to already-sanitized tool records on a real terminal. */
  readonly color?: boolean;
  /** Animate spinners and status shimmer while a run is active. Defaults to true. */
  readonly animate?: boolean;
  /** Wrap frame updates in DEC Mode 2026 synchronized output sequences. */
  readonly synchronizedOutput?: boolean;
  /** Hide the terminal cursor while the live region is visible. */
  readonly hideCursor?: boolean;
  /** Frame the live status inside the docked rounded box. Defaults to true. */
  readonly framed?: boolean;
  /** Active provider and model shown in the docked footer below the box. */
  readonly footerIdentity?: () => string | undefined;
  /** Active mode label shown in the docked footer below the box. */
  readonly footerStatus?: () => string | undefined;
  /** Format interactive answers, never change piped or machine-readable output. */
  readonly markdown?: boolean;
}

export interface LiveRegion {
  readonly listener: AgentEventListener;
  /** Erases the region and stops the clock. Safe to call twice. */
  stop(): void;
  /** Drops the diff baseline and repaints, for a resize. */
  resized(): void;
  /** Clears run state when the active conversation changes. */
  reset(): void;
  /** Yield terminal ownership while a modal approval reads input. */
  pause(): void;
  /** Restore the live region without discarding accumulated progress. */
  resume(): void;
}

/**
 * Drives the live region from the event stream.
 *
 * The three pure pieces do the work — `reduce` holds the state, `view` turns it
 * into lines, `Painter` writes only what changed. This is the wiring between
 * them, and the only part that owns a timer or a stream.
 */
export function createLiveRegion(options: LiveRegionOptions): LiveRegion {
  const clock = options.now ?? (() => Date.now());
  const animate = options.animate ?? true;
  const framed = options.framed ?? true;
  const painter = new Painter({
    stream: options.stream,
    ...(options.synchronizedOutput === undefined ? {} : { synchronizedOutput: options.synchronizedOutput }),
    ...(options.hideCursor === undefined ? {} : { hideCursor: options.hideCursor }),
  });
  let state: ViewState = EMPTY_STATE;
  let timer: NodeJS.Timeout | undefined;
  let paused = false;
  const formatter = new StreamingMarkdownFormatter(options.width, options.color === true);
  let pendingStreamBuffer = "";
  let streamedInThisTurn = false;

  const paint = (): void => {
    if (paused) return;
    const now = clock();
    const viewState = (options.answerStream !== undefined && streamedInThisTurn)
      ? {
          ...state,
          run: state.run ? { ...state.run, text: pendingStreamBuffer } : undefined,
        }
      : state;
    const elapsedMs = viewState.run === undefined ? 0 : now - viewState.run.startedAt;
    const footerIdentity = options.footerIdentity?.();
    const footerStatus = options.footerStatus?.();
    const lines = layoutView(viewState, {
      // Leave one cell spare to avoid a terminal's pending autowrap state.
      width: Math.max(1, options.width() - 1),
      height: Math.max(1, (options.height?.() ?? 24) - 2),
      now,
      animate,
      framed,
      ...(footerIdentity === undefined ? {} : { footerIdentity }),
      ...(footerStatus === undefined ? {} : { footerStatus }),
    }).map(line => styleLiveLine(line, elapsedMs, options.color === true, animate));
    painter.render(lines);
  };
  const startClock = (): void => {
    if (timer !== undefined) {
      return;
    }
    const intervalMs = options.tickMs ?? (animate ? ANIMATION_TICK_MS : STATIC_TICK_MS);
    timer = setInterval(paint, intervalMs);
    // Never a reason to keep the process alive: the region describes work that
    // is happening elsewhere.
    timer.unref?.();
  };

  const stopClock = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const writeFormatted = (target: OutputStream, formatted: readonly string[]): void => {
    if (formatted.length > 0) {
      target.write(`${formatted.join("\n")}\n`);
    }
  };

  return {
    listener: (event: AgentEvent): void => {
      if (event.type === "plan_update") {
        painter.clear({ keepCursorHidden: true });
        const done = event.plan.filter(step => step.status === "completed").length;
        options.stream.write(`${fitLine(`Plan · ${done}/${event.plan.length} completed`, Math.max(1, options.width() - 1))}\n`);
        for (const item of event.plan) {
          const symbol = item.status === "completed" ? "✓" : item.status === "in_progress" ? "›" : "·";
          options.stream.write(`${fitLine(`  ${symbol} ${terminalText(item.step)}`, Math.max(1, options.width() - 1))}\n`);
        }
      }
      if (event.type === "message_update") {
        pendingStreamBuffer += event.delta;
        if (options.answerStream !== undefined && pendingStreamBuffer.includes("\n")) {
          const lastNewline = pendingStreamBuffer.lastIndexOf("\n");
          const completedChunk = pendingStreamBuffer.slice(0, lastNewline);
          pendingStreamBuffer = pendingStreamBuffer.slice(lastNewline + 1);
          painter.clear({ keepCursorHidden: true });
          const lines = completedChunk.split("\n");
          for (const line of lines) {
            if (options.markdown) {
              writeFormatted(options.answerStream, formatter.pushLine(line));
            } else {
              options.answerStream.write(`${line}\n`);
            }
          }
          streamedInThisTurn = true;
        }
      }
      if (event.type === "turn_end") {
        // The finished turn moves into the terminal's own scrollback: the
        // region is erased first so the transcript lands where it was, then
        // the region is drawn again below it.
        painter.clear({ keepCursorHidden: true });
        if (options.answerStream !== undefined && streamedInThisTurn) {
          if (pendingStreamBuffer.length > 0) {
            if (options.markdown) {
              writeFormatted(options.answerStream, formatter.pushLine(pendingStreamBuffer));
            } else {
              options.answerStream.write(`${pendingStreamBuffer}\n`);
            }
            pendingStreamBuffer = "";
          }
          if (options.markdown) {
            writeFormatted(options.answerStream, formatter.flush());
          }
        }
        const lines = transcriptLines(options.answerStream === undefined ? event : {
          ...event,
          message: { ...event.message, content: "" },
        }, Math.max(1, options.width() - 1));
        if (lines.length > 0) {
          options.stream.write(`${colorizeActivity(lines, options.color === true)}\n`);
        }
        if (options.answerStream !== undefined && !streamedInThisTurn && event.message.content.trim().length > 0) {
          options.answerStream.write(`${options.markdown ? formatTerminalMarkdown(event.message.content, options.width(), options.color === true) : event.message.content}\n`);
        }
        pendingStreamBuffer = "";
        streamedInThisTurn = false;
        formatter.reset();
      }

      const previous = state;
      state = reduce(state, event, clock());

      if (event.type === "agent_start") {
        pendingStreamBuffer = "";
        streamedInThisTurn = false;
        formatter.reset();
        startClock();
      }
      if (event.type === "agent_end") {
        stopClock();
        painter.clear();
        // Cancellation can end a streamed turn before turn_end arrives.
        if (streamedInThisTurn) {
          const target = options.answerStream ?? options.stream;
          if (pendingStreamBuffer.length > 0) {
            const partial = terminalText(pendingStreamBuffer);
            if (options.markdown) {
              writeFormatted(target, formatter.pushLine(partial));
            } else {
              target.write(`${partial}\n`);
            }
            pendingStreamBuffer = "";
          }
          if (options.markdown) {
            writeFormatted(target, formatter.flush());
          }
        } else if (previous.run?.text) {
          const partial = terminalText(previous.run.text);
          (options.answerStream ?? options.stream).write(`${options.markdown ? formatTerminalMarkdown(partial, options.width(), options.color === true) : partial}\n`);
        }
        pendingStreamBuffer = "";
        streamedInThisTurn = false;
        formatter.reset();
        const label = event.status === "completed" ? "Completed"
          : event.status === "aborted" ? "Stopped"
          : event.status === "max_turns" ? "Turn limit reached" : "Failed";
        const parts = [label, `${event.turnCount} turn(s)`];
        if (previous.run !== undefined) {
          parts.push(`${Math.max(0, Math.round((clock() - previous.run.startedAt) / 1000))}s`);
        }
        if (event.usage !== undefined) {
          parts.push(`${formatTokens(event.usage.usage.totalTokens)} tokens${event.usage.complete ? "" : "+"}`);
        }
        options.stream.write(`${fitLine(parts.join(" · "), options.width() - 1)}\n`);
        if (event.status === "max_turns") {
          options.stream.write(`${fitLine("Send a follow-up message to continue, or restart with --max-turns N.", Math.max(1, options.width() - 1))}\n`);
        }
        if (event.error !== undefined) {
          options.stream.write(`${terminalText(event.error)}\n`);
        }
        return;
      }
      paint();
    },

    pause: (): void => {
      if (paused) return;
      paused = true;
      stopClock();
      painter.clear();
    },

    resume: (): void => {
      if (!paused) return;
      paused = false;
      if (state.run !== undefined) {
        startClock();
        painter.invalidate();
        paint();
      }
    },

    stop: (): void => {
      stopClock();
      painter.clear();
      state = EMPTY_STATE;
      pendingStreamBuffer = "";
      streamedInThisTurn = false;
      formatter.reset();
    },

    resized: (): void => {
      if (state.run === undefined || paused) return;
      painter.invalidate(options.width(), options.height?.());
      paint();
    },

    reset: (): void => {
      stopClock();
      painter.clear();
      state = EMPTY_STATE;
      pendingStreamBuffer = "";
      streamedInThisTurn = false;
      formatter.reset();
    },
  };
}

/**
 * The usable width, or a sane default.
 *
 * `columns` is not merely absent off a terminal — it can be `0`, which `??`
 * lets through and which then collapses every line to the minimum. A width has
 * to be positive to mean anything.
 */
export function terminalWidth(stream: { columns?: number }): number {
  const columns = stream.columns;
  return columns !== undefined && columns > 0 ? columns : DEFAULT_WIDTH;
}
