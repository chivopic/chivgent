import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Terminal content may contain cursor controls; only our painter owns those. */
export function terminalText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

export { stringWidth as displayWidth };

/** Fit terminal cells, preserving whole graphemes (including joined emoji). */
export function fitLine(text: string, columns: number): string {
  const width = Math.max(0, Math.floor(columns));
  const clean = terminalText(text).replace(/\n/g, " ");
  if (width === 0) return "";
  if (stringWidth(clean) <= width) return clean;
  let result = "";
  let used = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const size = stringWidth(segment);
    if (used + size > width - 1) break;
    result += segment;
    used += size;
  }
  return `${result}…`;
}

/** Show the newest part of a changing line, keeping whole terminal cells. */
export function fitLineTail(text: string, columns: number): string {
  const width = Math.max(0, Math.floor(columns));
  const clean = terminalText(text).replace(/\n/g, " ");
  if (width === 0) return "";
  if (stringWidth(clean) <= width) return clean;
  let result = "";
  let used = 0;
  for (const { segment } of [...graphemes.segment(clean)].reverse()) {
    const size = stringWidth(segment);
    if (used + size > width - 1) break;
    result = segment + result;
    used += size;
  }
  return `…${result}`;
}

export interface StyledSpan {
  readonly text: string;
  /** Optional SGR parameters without ESC[ and m, e.g. "1", "36", "1;36". */
  readonly sgr?: string;
}

export interface WrapStyledOptions {
  /** Preserve exact spaces (for code blocks); prose collapses wrap-edge spaces. */
  readonly preserveSpaces?: boolean;
  /** Available width on line 0 when hanging indentation differs from continuation lines. */
  readonly firstLineWidth?: number;
}

interface WrapAtom {
  readonly kind: "space" | "word" | "wide";
  readonly pieces: StyledSpan[];
  width: number;
}

function appendSpan(target: StyledSpan[], text: string, sgr: string | undefined): void {
  if (text.length === 0) return;
  const last = target.at(-1);
  if (last !== undefined && last.sgr === sgr) {
    target[target.length - 1] = sgr === undefined
      ? { text: last.text + text }
      : { text: last.text + text, sgr };
    return;
  }
  target.push(sgr === undefined ? { text } : { text, sgr });
}

export function styledSpanWidth(spans: readonly StyledSpan[]): number {
  let width = 0;
  for (const span of spans) {
    width += stringWidth(span.text);
  }
  return width;
}

export function renderStyledSpans(spans: readonly StyledSpan[], color: boolean): string {
  if (!color) {
    return spans.map(span => span.text).join("");
  }
  let out = "";
  for (const span of spans) {
    if (span.text.length === 0) continue;
    out += span.sgr === undefined || span.sgr.length === 0
      ? span.text
      : `\u001b[${span.sgr}m${span.text}\u001b[0m`;
  }
  return out;
}

function pushGraphemesWrapped(
  pieces: readonly StyledSpan[],
  lines: StyledSpan[][],
  currentLine: StyledSpan[],
  currentWidth: number,
  limitForLine: (index: number) => number,
): { line: StyledSpan[]; width: number } {
  let line = currentLine;
  let used = currentWidth;
  for (const piece of pieces) {
    for (const { segment } of graphemes.segment(piece.text)) {
      const size = stringWidth(segment);
      const limit = limitForLine(lines.length);
      if (used > 0 && used + size > limit) {
        lines.push(line);
        line = [];
        used = 0;
      }
      appendSpan(line, segment, piece.sgr);
      used += size;
    }
  }
  return { line, width: used };
}

/**
 * Wrap styled text by terminal display width without losing characters,
 * splitting joined emoji/graphemes, or corrupting ANSI SGR sequences.
 */
export function wrapStyledSpans(
  spans: readonly StyledSpan[],
  continuationWidth: number,
  options: WrapStyledOptions = {},
): readonly (readonly StyledSpan[])[] {
  const contWidth = Math.max(1, Math.floor(continuationWidth));
  const firstWidth = Math.max(1, Math.floor(options.firstLineWidth ?? contWidth));
  const limitForLine = (index: number): number => (index === 0 ? firstWidth : contWidth);

  if (options.preserveSpaces === true) {
    const lines: StyledSpan[][] = [];
    const { line } = pushGraphemesWrapped(spans, lines, [], 0, limitForLine);
    lines.push(line);
    return lines;
  }

  const atoms: WrapAtom[] = [];
  let currentWord: WrapAtom | undefined;
  const flushWord = (): void => {
    if (currentWord !== undefined) {
      atoms.push(currentWord);
      currentWord = undefined;
    }
  };

  for (const span of spans) {
    for (const { segment } of graphemes.segment(span.text)) {
      const size = stringWidth(segment);
      if (segment === " ") {
        flushWord();
        const prev = atoms.at(-1);
        if (prev !== undefined && prev.kind === "space") {
          appendSpan(prev.pieces, segment, span.sgr);
          prev.width += size;
        } else {
          atoms.push({
            kind: "space",
            pieces: [span.sgr === undefined ? { text: segment } : { text: segment, sgr: span.sgr }],
            width: size,
          });
        }
        continue;
      }
      if (size >= 2) {
        flushWord();
        atoms.push({
          kind: "wide",
          pieces: [span.sgr === undefined ? { text: segment } : { text: segment, sgr: span.sgr }],
          width: size,
        });
        continue;
      }
      if (currentWord === undefined) {
        currentWord = { kind: "word", pieces: [], width: 0 };
      }
      appendSpan(currentWord.pieces, segment, span.sgr);
      currentWord.width += size;
    }
  }
  flushWord();

  if (atoms.length === 0) {
    return [[]];
  }

  const lines: StyledSpan[][] = [];
  let line: StyledSpan[] = [];
  let used = 0;
  let pendingSpaces: WrapAtom[] = [];
  let pendingSpaceWidth = 0;
  let wrappedAtEdge = false;

  const commitPendingSpaces = (): void => {
    for (const space of pendingSpaces) {
      for (const piece of space.pieces) {
        appendSpan(line, piece.text, piece.sgr);
      }
    }
    used += pendingSpaceWidth;
    pendingSpaces = [];
    pendingSpaceWidth = 0;
  };

  for (const atom of atoms) {
    if (atom.kind === "space") {
      if (used === 0 && wrappedAtEdge) {
        continue;
      }
      if (used === 0 && !wrappedAtEdge) {
        // Preserve intentional leading spaces on line 0 when they fit.
        const limit = limitForLine(lines.length);
        if (atom.width <= limit) {
          for (const piece of atom.pieces) appendSpan(line, piece.text, piece.sgr);
          used += atom.width;
        }
        continue;
      }
      pendingSpaces.push(atom);
      pendingSpaceWidth += atom.width;
      continue;
    }

    const limit = limitForLine(lines.length);
    if (used > 0 && used + pendingSpaceWidth + atom.width <= limit) {
      commitPendingSpaces();
      for (const piece of atom.pieces) appendSpan(line, piece.text, piece.sgr);
      used += atom.width;
      continue;
    }

    if (used > 0) {
      lines.push(line);
      line = [];
      used = 0;
      pendingSpaces = [];
      pendingSpaceWidth = 0;
      wrappedAtEdge = true;
    }

    const nextLimit = limitForLine(lines.length);
    if (atom.width <= nextLimit) {
      for (const piece of atom.pieces) appendSpan(line, piece.text, piece.sgr);
      used += atom.width;
      continue;
    }

    const broken = pushGraphemesWrapped(atom.pieces, lines, line, used, limitForLine);
    line = broken.line;
    used = broken.width;
  }

  lines.push(line);
  return lines;
}
