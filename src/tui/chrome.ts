import type { PermissionMode } from "../permissions.js";
import { displayWidth, fitLine, terminalText } from "./text.js";

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const CYAN = "\u001b[36m";
const BOLD_CYAN = "\u001b[1;36m";
const MIN_PROMPT_BOX_WIDTH = 10;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface FooterLayout {
  readonly identity: string;
  readonly gap: string;
  readonly status: string;
  readonly plain: string;
}

export function boxRule(left: string, right: string, width: number): string {
  return `${left}${"─".repeat(Math.max(0, width - displayWidth(left) - displayWidth(right)))}${right}`;
}

export function closeBox(left: string, inner: string, innerWidth: number, right: string): string {
  return `${left}${inner}${" ".repeat(Math.max(0, innerWidth - displayWidth(inner)))}${right}`;
}

/**
 * Provider and model sit on the left while the mode hint aligns to the right.
 * When the line is tight, the mode hint stays whole and the model name shrinks.
 */
export function layoutFooter(
  identity: string | undefined,
  status: string | undefined,
  columns: number,
): FooterLayout {
  const width = Math.max(0, Math.floor(columns));
  if (width === 0) return { identity: "", gap: "", status: "", plain: "" };
  const cleanStatus = status === undefined ? "" : terminalText(status).replace(/\n/g, " ");
  const cleanIdentity = identity === undefined ? "" : terminalText(identity).replace(/\n/g, " ");
  if (cleanIdentity.length === 0) {
    const fitted = fitLine(cleanStatus, width);
    return { identity: "", gap: "", status: fitted, plain: fitted };
  }
  if (cleanStatus.length === 0) {
    const fitted = fitLine(cleanIdentity, width);
    return { identity: fitted, gap: "", status: "", plain: fitted };
  }
  const statusWidth = displayWidth(cleanStatus);
  if (statusWidth >= width) {
    const fitted = fitLine(cleanStatus, width);
    return { identity: "", gap: "", status: fitted, plain: fitted };
  }
  const identityWidth = displayWidth(cleanIdentity);
  const minGap = 2;
  if (identityWidth + minGap + statusWidth <= width) {
    const gap = " ".repeat(width - identityWidth - statusWidth);
    return {
      identity: cleanIdentity,
      gap,
      status: cleanStatus,
      plain: `${cleanIdentity}${gap}${cleanStatus}`,
    };
  }
  const room = width - statusWidth - minGap;
  if (room < 2) {
    return { identity: "", gap: "", status: cleanStatus, plain: cleanStatus };
  }
  const fittedIdentity = fitLine(cleanIdentity, room);
  const gap = " ".repeat(minGap);
  return {
    identity: fittedIdentity,
    gap,
    status: cleanStatus,
    plain: `${fittedIdentity}${gap}${cleanStatus}`,
  };
}

export function formatFooterIdentity(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
    return undefined;
  }
  return `${provider} · ${model}`;
}

export function permissionModeLabel(planMode: boolean, mode: PermissionMode): string {
  if (planMode) return "Plan";
  if (mode === "workspace") return "Auto mode";
  if (mode === "unrestricted") return "Unrestricted";
  return "Ask for me";
}

export function idlePermissionHint(planMode: boolean, mode: PermissionMode): string {
  if (planMode) return "Plan · Shift+Tab Auto mode · /help";
  if (mode === "workspace") return "Auto mode · Shift+Tab Ask for me · /help";
  if (mode === "unrestricted") return "Unrestricted · Shift+Tab Plan · /help";
  return "Ask for me · Shift+Tab Plan · /help";
}

function wrapGraphemes(value: string, maxWidth: number): readonly string[] {
  const lines: string[] = [];
  let line = "";
  let cells = 0;
  for (const { segment } of graphemes.segment(value)) {
    const size = displayWidth(segment);
    if (line.length > 0 && cells + size > maxWidth) {
      lines.push(line);
      line = "";
      cells = 0;
    }
    line += segment;
    cells += size;
  }
  lines.push(line);
  return lines;
}

/**
 * Formats a submitted user prompt for terminal scrollback inside a compact
 * cyan-accented rounded box sized to its content (bounded to terminal width).
 * Falls back to a styled inline `›` line on very narrow terminals.
 */
export function formatUserPrompt(text: string, width: number, color: boolean): string {
  const usableWidth = Math.max(1, Math.floor(width) - 1);
  const sourceLines = text.split("\n").map((line) => terminalText(line));

  if (usableWidth < MIN_PROMPT_BOX_WIDTH) {
    const prefix = color ? `${BOLD_CYAN}›${RESET} ` : "› ";
    return sourceLines
      .map((line, index) => {
        const body = color && line.length > 0 ? `${BOLD}${line}${RESET}` : line;
        return `${index === 0 ? prefix : "  "}${body}`;
      })
      .join("\n");
  }

  const maxTextWidth = usableWidth - 6;
  const wrapped = sourceLines.flatMap((line) => wrapGraphemes(line, maxTextWidth));
  const contentWidth = Math.min(
    maxTextWidth,
    Math.max(1, ...wrapped.map((line) => displayWidth(line))),
  );
  const boxWidth = contentWidth + 6;
  const topPlain = boxRule("╭", "╮", boxWidth);
  const bottomPlain = boxRule("╰", "╯", boxWidth);
  const top = color ? `${CYAN}${topPlain}${RESET}` : topPlain;
  const bottom = color ? `${CYAN}${bottomPlain}${RESET}` : bottomPlain;
  const left = color ? `${CYAN}│${RESET} ` : "│ ";
  const right = color ? ` ${CYAN}│${RESET}` : " │";

  const rows = wrapped.map((line, index) => {
    const marker = index === 0
      ? (color ? `${BOLD_CYAN}›${RESET} ` : "› ")
      : "  ";
    const pad = " ".repeat(Math.max(0, contentWidth - displayWidth(line)));
    const body = color && line.length > 0 ? `${BOLD}${line}${RESET}` : line;
    return `${left}${marker}${body}${pad}${right}`;
  });

  return [top, ...rows, bottom].join("\n");
}
