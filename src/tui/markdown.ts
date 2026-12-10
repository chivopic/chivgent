import {
  displayWidth,
  fitLine,
  renderStyledSpans,
  styledSpanWidth,
  terminalText,
  wrapStyledSpans,
  type StyledSpan,
} from "./text.js";
import { highlightCodeLine } from "./syntax.js";

interface InlineStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly dim?: boolean;
  readonly strike?: boolean;
  readonly code?: boolean;
  readonly link?: boolean;
  readonly color?: string;
}

type TableAlign = "left" | "center" | "right";

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
  readonly lang: string;
}

interface ActiveTable {
  readonly header: readonly string[];
  readonly alignments: readonly TableAlign[];
  readonly rows: (readonly string[])[];
}

const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const ASCII_ALNUM = /^[A-Za-z0-9]$/;
const MAX_BUFFERED_TABLE_ROWS = 500;

function styleToSgr(style: InlineStyle): string | undefined {
  const codes: string[] = [];
  if (style.bold) codes.push("1");
  if (style.dim && !style.bold && !style.code && !style.link) codes.push("2");
  if (style.italic) codes.push("3");
  if (style.link) codes.push("4");
  if (style.strike) codes.push("9");
  if (style.code || style.link) {
    codes.push("36");
  } else if (style.color !== undefined) {
    codes.push(style.color);
  }
  return codes.length === 0 ? undefined : codes.join(";");
}

function pushTextSpan(target: StyledSpan[], text: string, style: InlineStyle): void {
  if (text.length === 0) return;
  const sgr = styleToSgr(style);
  const last = target.at(-1);
  if (last !== undefined && last.sgr === sgr) {
    target[target.length - 1] = sgr === undefined
      ? { text: last.text + text }
      : { text: last.text + text, sgr };
    return;
  }
  target.push(sgr === undefined ? { text } : { text, sgr });
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function countRun(text: string, start: number, ch: string): number {
  let end = start;
  while (end < text.length && text[end] === ch) end += 1;
  return end - start;
}

function findClosingBackticks(text: string, from: number, count: number): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === "`") {
      const run = countRun(text, index, "`");
      if (run === count) return index;
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

function findLinkEnd(text: string, openBracket: number): { labelEnd: number; urlStart: number; urlEnd: number } | undefined {
  let depth = 0;
  let index = openBracket;
  let labelEnd = -1;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === "\\" && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (ch === "`") {
      const run = countRun(text, index, "`");
      const close = findClosingBackticks(text, index + run, run);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        labelEnd = index;
        break;
      }
    }
    index += 1;
  }
  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return undefined;

  const urlStart = labelEnd + 2;
  let parenDepth = 0;
  index = urlStart;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === "\\" && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        return { labelEnd, urlStart, urlEnd: index };
      }
      parenDepth -= 1;
    }
    index += 1;
  }
  return undefined;
}

function findClosingDelimiter(text: string, from: number, marker: string): number {
  const ch = marker[0]!;
  const len = marker.length;
  let index = from;
  while (index <= text.length - len) {
    const cur = text[index]!;
    if (cur === "\\" && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (cur === "`") {
      const run = countRun(text, index, "`");
      const close = findClosingBackticks(text, index + run, run);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (cur === ch) {
      const run = countRun(text, index, ch);
      const afterIndex = index + len;
      const validClose =
        !isWhitespace(text[index - 1]) &&
        (ch !== "_" || !ASCII_ALNUM.test(text[afterIndex] ?? ""));

      if (run === len && validClose) {
        return index;
      }
      // Allow closing ** inside *** or single * at the tail of ***.
      if (run > len && (ch === "*" || ch === "_") && run === 3 && !isWhitespace(text[index - 1])) {
        const tailStart = index + (run - len);
        if (ch !== "_" || !ASCII_ALNUM.test(text[tailStart + len] ?? "")) {
          return tailStart;
        }
      }
      index += run;
      continue;
    }
    index += 1;
  }
  return -1;
}

function parseInlineMarkdown(text: string, baseStyle: InlineStyle = {}): StyledSpan[] {
  const spans: StyledSpan[] = [];
  let plainBuffer = "";
  const flushPlain = (): void => {
    if (plainBuffer.length > 0) {
      pushTextSpan(spans, plainBuffer, baseStyle);
      plainBuffer = "";
    }
  };

  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;

    // Backslash escape for ASCII punctuation.
    if (ch === "\\" && index + 1 < text.length && ASCII_PUNCTUATION.test(text[index + 1]!)) {
      plainBuffer += text[index + 1]!;
      index += 2;
      continue;
    }

    // Inline code span (never parses Markdown inside).
    if (ch === "`") {
      const run = countRun(text, index, "`");
      const close = findClosingBackticks(text, index + run, run);
      if (close !== -1) {
        flushPlain();
        let code = text.slice(index + run, close);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        pushTextSpan(spans, code, { ...baseStyle, code: true });
        index = close + run;
        continue;
      }
      plainBuffer += text.slice(index, index + run);
      index += run;
      continue;
    }

    // Image ![alt](url) or Link [label](url).
    const isImage = ch === "!" && text[index + 1] === "[";
    if (isImage || ch === "[") {
      const bracketStart = isImage ? index + 1 : index;
      const found = findLinkEnd(text, bracketStart);
      if (found !== undefined) {
        flushPlain();
        const rawLabel = text.slice(bracketStart + 1, found.labelEnd);
        const rawUrl = text.slice(found.urlStart, found.urlEnd).trim().replace(/^<(.+)>$/, "$1");
        const labelSpans = parseInlineMarkdown(
          rawLabel.length > 0 ? rawLabel : (rawUrl.length > 0 ? rawUrl : "image"),
          { ...baseStyle, link: !isImage },
        );
        for (const span of labelSpans) spans.push(span);
        const plainLabel = labelSpans.map(span => span.text).join("").trim();
        if (rawUrl.length > 0 && rawUrl !== plainLabel) {
          pushTextSpan(spans, " ", baseStyle);
          pushTextSpan(spans, `(${rawUrl})`, { ...baseStyle, dim: true });
        }
        index = found.urlEnd + 1;
        continue;
      }
    }

    // Emphasis / bold / strikethrough delimiters.
    if (ch === "*" || ch === "_" || ch === "~") {
      const run = countRun(text, index, ch);
      const candidates: readonly { marker: string; style: InlineStyle }[] =
        ch === "~"
          ? run >= 2 ? [{ marker: "~~", style: { strike: true } }] : []
          : run >= 3
            ? [
                { marker: ch.repeat(3), style: { bold: true, italic: true } },
                { marker: ch.repeat(2), style: { bold: true } },
                { marker: ch, style: { italic: true } },
              ]
            : run === 2
              ? [{ marker: ch.repeat(2), style: { bold: true } }]
              : [{ marker: ch, style: { italic: true } }];

      let matched = false;
      for (const candidate of candidates) {
        const markerLen = candidate.marker.length;
        const canOpen =
          !isWhitespace(text[index + markerLen]) &&
          (ch !== "_" || !ASCII_ALNUM.test(text[index - 1] ?? ""));
        if (!canOpen) continue;
        const close = findClosingDelimiter(text, index + markerLen, candidate.marker);
        if (close === -1 || close === index + markerLen) continue;

        flushPlain();
        const inner = text.slice(index + markerLen, close);
        const innerSpans = parseInlineMarkdown(inner, { ...baseStyle, ...candidate.style });
        for (const span of innerSpans) spans.push(span);
        index = close + markerLen;
        matched = true;
        break;
      }
      if (matched) continue;
      plainBuffer += text.slice(index, index + run);
      index += run;
      continue;
    }

    plainBuffer += ch;
    index += 1;
  }

  flushPlain();
  return spans;
}

/** Convert safe SGR escape sequences produced by syntax.ts into StyledSpans. */
function ansiToStyledSpans(highlighted: string): StyledSpan[] {
  const spans: StyledSpan[] = [];
  const pattern = /\u001b\[([0-9;]*)m/g;
  let activeSgr: string | undefined;
  let offset = 0;
  for (const match of highlighted.matchAll(pattern)) {
    const index = match.index;
    if (index === undefined) continue;
    if (index > offset) {
      const chunk = highlighted.slice(offset, index);
      spans.push(activeSgr === undefined ? { text: chunk } : { text: chunk, sgr: activeSgr });
    }
    const code = match[1] ?? "";
    activeSgr = code === "" || code === "0" ? undefined : code;
    offset = index + match[0].length;
  }
  if (offset < highlighted.length) {
    const chunk = highlighted.slice(offset);
    spans.push(activeSgr === undefined ? { text: chunk } : { text: chunk, sgr: activeSgr });
  }
  return spans;
}

function splitTableRow(line: string): readonly string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return undefined;

  const cells: string[] = [];
  let current = "";
  let index = 0;
  let foundPipe = false;
  while (index < trimmed.length) {
    const ch = trimmed[index]!;
    if (ch === "\\" && trimmed[index + 1] === "|") {
      current += "|";
      index += 2;
      continue;
    }
    if (ch === "`") {
      const run = countRun(trimmed, index, "`");
      const close = findClosingBackticks(trimmed, index + run, run);
      if (close !== -1) {
        current += trimmed.slice(index, close + run);
        index = close + run;
        continue;
      }
      current += trimmed.slice(index, index + run);
      index += run;
      continue;
    }
    if (ch === "|") {
      foundPipe = true;
      cells.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  if (!foundPipe) return undefined;
  cells.push(current.trim());

  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells.length === 0 ? undefined : cells;
}

function parseTableSeparator(line: string, expectedColumns: number): readonly TableAlign[] | undefined {
  const cells = splitTableRow(line);
  if (cells === undefined || cells.length !== expectedColumns) return undefined;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return undefined;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : "left");
  }
  return alignments;
}

function isPotentialTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !trimmed.includes("|")) return false;
  if (/^(#{1,6}\s|>|```|~~~)/.test(trimmed)) return false;
  return splitTableRow(trimmed) !== undefined;
}

function allocateColumnWidths(naturalWidths: readonly number[], available: number): number[] {
  const count = naturalWidths.length;
  const totalNatural = naturalWidths.reduce((sum, w) => sum + w, 0);
  if (totalNatural <= available) {
    return [...naturalWidths];
  }

  const widths = new Array<number>(count).fill(0);
  const order = naturalWidths
    .map((width, index) => ({ width, index }))
    .sort((a, b) => a.width - b.width);

  let remaining = available;
  let remainingCount = count;
  const wide: { width: number; index: number }[] = [];

  for (const item of order) {
    const share = Math.floor(remaining / remainingCount);
    if (item.width <= share) {
      widths[item.index] = Math.max(1, item.width);
      remaining -= widths[item.index]!;
      remainingCount -= 1;
    } else {
      wide.push(item);
    }
  }

  if (wide.length > 0) {
    const wideNaturalSum = wide.reduce((sum, item) => sum + item.width, 0);
    let assigned = 0;
    for (const item of wide) {
      const proportional = Math.max(1, Math.floor((remaining * item.width) / wideNaturalSum));
      widths[item.index] = proportional;
      assigned += proportional;
    }
    let leftover = remaining - assigned;
    let cursor = 0;
    while (leftover > 0) {
      const target = wide[cursor % wide.length]!;
      widths[target.index] = (widths[target.index] ?? 1) + 1;
      leftover -= 1;
      cursor += 1;
    }
    while (leftover < 0) {
      const shrinkable = wide.find(item => (widths[item.index] ?? 1) > 1);
      if (shrinkable === undefined) break;
      widths[shrinkable.index] = (widths[shrinkable.index] ?? 1) - 1;
      leftover += 1;
    }
  }

  return widths;
}

function alignCell(rendered: string, visibleWidth: number, targetWidth: number, align: TableAlign): string {
  const pad = Math.max(0, targetWidth - visibleWidth);
  if (pad === 0) return rendered;
  if (align === "right") return `${" ".repeat(pad)}${rendered}`;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return `${" ".repeat(left)}${rendered}${" ".repeat(pad - left)}`;
  }
  return `${rendered}${" ".repeat(pad)}`;
}

/**
 * Terminal-focused Markdown renderer. No HTML execution, no remote resource
 * fetching, no untrusted ANSI pass-through, and no inline Markdown mutation
 * inside fenced code blocks.
 */
export class StreamingMarkdownFormatter {
  private fenced?: FenceState;
  private pendingTableHeader?: { readonly raw: string; readonly cells: readonly string[] };
  private activeTable?: ActiveTable;

  constructor(
    private readonly columns: () => number,
    private readonly color = false,
  ) {}

  private currentWidth(): number {
    return Math.max(1, Math.floor(this.columns()) - 1);
  }

  private dim(text: string): string {
    return this.color ? `\u001b[2m${text}\u001b[0m` : text;
  }

  private formatPrefixed(
    firstPrefixPlain: string,
    firstPrefixRendered: string,
    contPrefixPlain: string,
    contPrefixRendered: string,
    spans: readonly StyledSpan[],
    width: number,
  ): string[] {
    const firstPrefixWidth = displayWidth(firstPrefixPlain);
    const contPrefixWidth = displayWidth(contPrefixPlain);
    const usePrefixes = firstPrefixWidth < width && contPrefixWidth < width;

    if (!usePrefixes) {
      const fallbackSpans: StyledSpan[] = [
        ...(firstPrefixPlain.length > 0 ? [{ text: firstPrefixPlain }] : []),
        ...spans,
      ];
      return wrapStyledSpans(fallbackSpans, width).map(line => renderStyledSpans(line, this.color));
    }

    const wrapped = wrapStyledSpans(spans, width - contPrefixWidth, {
      firstLineWidth: width - firstPrefixWidth,
    });
    return wrapped.map((line, index) => {
      const prefix = index === 0 ? firstPrefixRendered : contPrefixRendered;
      return `${prefix}${renderStyledSpans(line, this.color)}`;
    });
  }

  private renderTable(table: ActiveTable, width: number): string[] {
    const colCount = table.header.length;
    const headerSpans = table.header.map(cell => parseInlineMarkdown(cell, { bold: true }));
    const bodySpans = table.rows.map(row =>
      Array.from({ length: colCount }, (_, c) => parseInlineMarkdown(row[c] ?? "", {})),
    );

    const chromeWidth = 3 * colCount + 1;
    const available = width - chromeWidth;

    // Very narrow terminals: fall back to a stacked layout so every line still fits.
    if (available < colCount) {
      const lines: string[] = [];
      const divider = this.dim("─".repeat(Math.max(1, width)));
      if (bodySpans.length === 0) {
        const joined = table.header.join(" · ");
        return wrapStyledSpans(parseInlineMarkdown(joined, { bold: true }), width)
          .map(line => renderStyledSpans(line, this.color));
      }
      for (let r = 0; r < bodySpans.length; r += 1) {
        if (r > 0) lines.push(divider);
        const row = bodySpans[r]!;
        for (let c = 0; c < colCount; c += 1) {
          const combined: StyledSpan[] = [
            ...headerSpans[c]!,
            { text: ": ", sgr: "2" },
            ...row[c]!,
          ];
          for (const line of wrapStyledSpans(combined, width)) {
            lines.push(renderStyledSpans(line, this.color));
          }
        }
      }
      return lines;
    }

    const naturalWidths = Array.from({ length: colCount }, (_, c) => {
      let maxW = Math.max(1, styledSpanWidth(headerSpans[c]!));
      for (const row of bodySpans) {
        maxW = Math.max(maxW, styledSpanWidth(row[c]!));
      }
      return maxW;
    });
    const colWidths = allocateColumnWidths(naturalWidths, available);

    const border = (left: string, mid: string, right: string): string => {
      const inner = colWidths.map(w => "─".repeat(w + 2)).join(mid);
      return this.dim(`${left}${inner}${right}`);
    };
    const bar = this.dim("│");

    const renderRow = (cells: readonly (readonly StyledSpan[])[]): string[] => {
      const wrappedCells = cells.map((cell, c) => wrapStyledSpans(cell, colWidths[c]!));
      const rowHeight = Math.max(1, ...wrappedCells.map(lines => lines.length));
      const output: string[] = [];
      for (let lineIndex = 0; lineIndex < rowHeight; lineIndex += 1) {
        const parts: string[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const cellLine = wrappedCells[c]![lineIndex] ?? [];
          const rendered = renderStyledSpans(cellLine, this.color);
          const aligned = alignCell(rendered, styledSpanWidth(cellLine), colWidths[c]!, table.alignments[c]!);
          parts.push(` ${aligned} `);
        }
        output.push(`${bar}${parts.join(bar)}${bar}`);
      }
      return output;
    };

    const output: string[] = [
      border("┌", "┬", "┐"),
      ...renderRow(headerSpans),
      border("├", "┼", "┤"),
    ];
    for (const row of bodySpans) {
      output.push(...renderRow(row));
    }
    output.push(border("└", "┴", "┘"));
    return output;
  }

  private flushBufferedTable(width: number): string[] {
    if (this.activeTable !== undefined) {
      const table = this.activeTable;
      this.activeTable = undefined;
      return this.renderTable(table, width);
    }
    if (this.pendingTableHeader !== undefined) {
      const pending = this.pendingTableHeader;
      this.pendingTableHeader = undefined;
      return this.formatSingleLine(pending.raw, width);
    }
    return [];
  }

  private formatSingleLine(line: string, width: number): string[] {
    const fence = /^\s*(`{3,}|~{3,})([^\s`]*)\s*$/.exec(line);
    if (fence !== null) {
      const marker = fence[1]!;
      const fenceChar = marker[0] as "`" | "~";
      const lang = fence[2] ?? "";
      if (this.fenced === undefined) {
        this.fenced = { char: fenceChar, length: marker.length, lang };
        const header = fitLine(`  ┌─ ${lang || "code"}`, width);
        return [this.dim(header)];
      }
      if (this.fenced.char === fenceChar && marker.length >= this.fenced.length && lang.length === 0) {
        this.fenced = undefined;
        const footer = fitLine("  └─", width);
        return [this.dim(footer)];
      }
    }

    if (this.fenced !== undefined) {
      const spans = this.color
        ? ansiToStyledSpans(highlightCodeLine(line, this.fenced.lang))
        : [{ text: line }];
      const prefixPlain = "  │ ";
      if (width <= displayWidth(prefixPlain)) {
        return wrapStyledSpans(spans, width, { preserveSpaces: true })
          .map(wrapped => renderStyledSpans(wrapped, this.color));
      }
      const prefix = this.color ? "\u001b[36m  │ \u001b[0m" : prefixPlain;
      const codeWidth = Math.max(1, width - displayWidth(prefixPlain));
      return wrapStyledSpans(spans, codeWidth, { preserveSpaces: true })
        .map(wrapped => `${prefix}${renderStyledSpans(wrapped, this.color)}`);
    }

    if (line.length === 0) {
      return [""];
    }

    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      return [this.dim("─".repeat(Math.max(1, width)))];
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading !== null) {
      const level = heading[1]!.length;
      const indent = " ".repeat(Math.min(Math.max(0, level - 1), 3));
      const baseStyle: InlineStyle = level === 1 ? { bold: true, color: "36" } : { bold: true };
      const spans = parseInlineMarkdown(heading[2]!, baseStyle);
      return this.formatPrefixed(indent, indent, indent, indent, spans, width);
    }

    const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bullet !== null) {
      const indent = bullet[1]!;
      const body = bullet[2]!;
      const unchecked = /^\[ \]\s+(.*)$/.exec(body);
      const checked = /^\[[xX]\]\s+(.*)$/.exec(body);
      if (unchecked !== null) {
        const prefixPlain = `${indent}☐ `;
        const contIndent = " ".repeat(displayWidth(prefixPlain));
        return this.formatPrefixed(prefixPlain, prefixPlain, contIndent, contIndent, parseInlineMarkdown(unchecked[1]!), width);
      }
      if (checked !== null) {
        const prefixPlain = `${indent}☑ `;
        const prefixRendered = this.color ? `${indent}\u001b[32m☑\u001b[0m ` : prefixPlain;
        const contIndent = " ".repeat(displayWidth(prefixPlain));
        return this.formatPrefixed(prefixPlain, prefixRendered, contIndent, contIndent, parseInlineMarkdown(checked[1]!), width);
      }
      const prefixPlain = `${indent}• `;
      const contIndent = " ".repeat(displayWidth(prefixPlain));
      return this.formatPrefixed(prefixPlain, prefixPlain, contIndent, contIndent, parseInlineMarkdown(body), width);
    }

    const ordered = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
    if (ordered !== null) {
      const prefixPlain = `${ordered[1]}${ordered[2]}. `;
      const contIndent = " ".repeat(displayWidth(prefixPlain));
      return this.formatPrefixed(prefixPlain, prefixPlain, contIndent, contIndent, parseInlineMarkdown(ordered[3]!), width);
    }

    const quote = /^(\s*)>\s?(.*)$/.exec(line);
    if (quote !== null) {
      const prefixPlain = `${quote[1]}┃ `;
      const prefixRendered = this.dim(prefixPlain);
      const spans = parseInlineMarkdown(quote[2]!, { dim: true });
      return this.formatPrefixed(prefixPlain, prefixRendered, prefixPlain, prefixRendered, spans, width);
    }

    const spans = parseInlineMarkdown(line);
    return wrapStyledSpans(spans, width).map(wrapped => renderStyledSpans(wrapped, this.color));
  }

  /**
   * Feed one logical line of Markdown in streaming order.
   * Returns zero or more terminal lines ready to write immediately.
   */
  pushLine(rawLine: string): readonly string[] {
    const width = this.currentWidth();
    const line = terminalText(rawLine);

    if (this.fenced !== undefined) {
      return this.formatSingleLine(line, width);
    }

    if (this.activeTable !== undefined) {
      if (isPotentialTableRow(line) && this.activeTable.rows.length < MAX_BUFFERED_TABLE_ROWS) {
        const cells = splitTableRow(line);
        if (cells !== undefined) {
          this.activeTable.rows.push(cells);
          return [];
        }
      }
      const flushed = this.flushBufferedTable(width);
      return [...flushed, ...this.pushLine(line)];
    }

    if (this.pendingTableHeader !== undefined) {
      const alignments = parseTableSeparator(line, this.pendingTableHeader.cells.length);
      if (alignments !== undefined) {
        this.activeTable = {
          header: this.pendingTableHeader.cells,
          alignments,
          rows: [],
        };
        this.pendingTableHeader = undefined;
        return [];
      }
      const flushed = this.flushBufferedTable(width);
      return [...flushed, ...this.pushLine(line)];
    }

    if (isPotentialTableRow(line)) {
      const cells = splitTableRow(line);
      if (cells !== undefined) {
        this.pendingTableHeader = { raw: line, cells };
        return [];
      }
    }

    return this.formatSingleLine(line, width);
  }

  /** Flush any buffered multi-line construct (such as a table) at turn end or abort. */
  flush(): readonly string[] {
    return this.flushBufferedTable(this.currentWidth());
  }

  /** Format one standalone line immediately (flushing any prior buffered block first). */
  formatLine(rawLine: string): string {
    const width = this.currentWidth();
    const prefix = this.flushBufferedTable(width);
    const lines = [...prefix, ...this.formatSingleLine(terminalText(rawLine), width)];
    return lines.join("\n");
  }

  reset(): void {
    this.fenced = undefined;
    this.pendingTableHeader = undefined;
    this.activeTable = undefined;
  }
}

/**
 * Terminal-focused Markdown renderer. No HTML execution, no remote resource
 * fetching, no untrusted ANSI pass-through, and no inline Markdown mutation
 * inside fenced code blocks.
 */
export function formatTerminalMarkdown(markdown: string, columns = 80, color = false): string {
  const formatter = new StreamingMarkdownFormatter(() => columns, color);
  const output: string[] = [];
  for (const line of terminalText(markdown).split("\n")) {
    output.push(...formatter.pushLine(line));
  }
  output.push(...formatter.flush());
  return output.join("\n");
}
