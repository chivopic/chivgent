import { StringDecoder } from "node:string_decoder";
import { EditorPainter, type EditorFrame, type EditorOutput } from "./editor.js";
import { displayWidth, fitLine, terminalText } from "./text.js";

export interface ModelPickerItem {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly label: string;
  readonly badge?: string;
  readonly custom?: boolean;
}

export type ModelPickerResult =
  | { readonly kind: "item"; readonly item: ModelPickerItem }
  | { readonly kind: "custom-model"; readonly spec: string };

/**
 * Matches multi-token queries across provider, model, and display label.
 */
export function filterModelPickerItems(
  items: readonly ModelPickerItem[],
  query: string,
): readonly ModelPickerItem[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  return items.filter((item) => {
    const haystack = `${item.provider} ${item.model} ${item.id} ${item.label}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

interface VisibleEntry {
  readonly key: string;
  readonly text: string;
  readonly active: boolean;
  readonly result: ModelPickerResult;
}

function visibleEntries(
  items: readonly ModelPickerItem[],
  query: string,
  activeId: string,
): readonly VisibleEntry[] {
  const matched = filterModelPickerItems(items, query);
  const entries: VisibleEntry[] = matched.map((item) => ({
    key: item.id,
    text: `${item.label}${item.badge ? `  ·  ${item.badge}` : ""}`,
    active: item.id === activeId,
    result: { kind: "item", item },
  }));
  const trimmed = query.trim();
  if (trimmed.length > 0 && !/\s/.test(trimmed) && !matched.some((item) => item.id === trimmed || item.model === trimmed)) {
    entries.push({
      key: `__custom__:${trimmed}`,
      text: `Use custom model "${trimmed}"`,
      active: false,
      result: { kind: "custom-model", spec: trimmed },
    });
  }
  return entries;
}

export function modelPickerFrame(
  items: readonly ModelPickerItem[],
  query: string,
  selected: number,
  activeId: string,
  width: number,
  height: number,
  title = "Select a Model",
): EditorFrame {
  const cellWidth = Math.max(1, width - 1);
  const entries = visibleEntries(items, query, activeId);
  const limit = Math.max(1, Math.min(Math.max(1, entries.length), Math.max(1, height - 4)));
  const safeSelected = entries.length === 0 ? 0 : Math.max(0, Math.min(selected, entries.length - 1));
  const start = Math.max(0, Math.min(
    safeSelected - limit + 1,
    Math.max(0, entries.length - limit),
  ));
  const visible = entries.slice(start, start + limit);

  const filterPrefix = "│ Filter: ";
  const cleanQuery = terminalText(query).replace(/\n/g, " ");
  const filterLine = fitLine(`${filterPrefix}${cleanQuery}`, cellWidth);
  const lines = [
    fitLine(`┌─ ${terminalText(title)}`, cellWidth),
    filterLine,
  ];
  if (visible.length === 0) {
    lines.push(fitLine("│   No matching models. Type provider/model or a model ID.", cellWidth));
  } else {
    visible.forEach((entry, index) => {
      const itemIndex = start + index;
      const marker = itemIndex === safeSelected ? "❯" : " ";
      const current = entry.active ? "●" : "○";
      lines.push(fitLine(`│ ${marker} ${current} ${terminalText(entry.text)}`, cellWidth));
    });
  }
  lines.push(fitLine("└─ ↑/↓ choose · type to filter · Enter select · Esc cancel", cellWidth));

  return {
    lines,
    cursorRow: 1,
    cursorColumn: Math.min(cellWidth - 1, displayWidth(filterPrefix) + displayWidth(cleanQuery)),
  };
}

/**
 * Keyboard-only searchable inline model selector.
 */
export class ModelPickerController {
  private readonly decoder = new StringDecoder("utf8");
  private readonly painter: EditorPainter;
  private query = "";
  private selected: number;
  private completed = false;
  private pending = "";
  private escapeTimer?: NodeJS.Timeout;

  constructor(
    private readonly output: EditorOutput,
    private readonly items: readonly ModelPickerItem[],
    private readonly activeId: string,
    private readonly done: (result: ModelPickerResult | undefined) => void,
    private readonly title = "Select a Model",
  ) {
    this.painter = new EditorPainter(output);
    const current = items.findIndex((item) => item.id === activeId);
    this.selected = current < 0 ? 0 : current;
  }

  begin(): void {
    this.draw();
  }

  resized(): void {
    if (!this.completed) this.draw();
  }

  receive(chunk: Buffer): void {
    if (this.completed) return;
    if (this.escapeTimer !== undefined) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = undefined;
    }
    this.pending += this.decoder.write(chunk);

    while (this.pending.length > 0 && !this.completed) {
      if (this.pending.startsWith("\u001b[A") || this.pending.startsWith("\u001bOA")) {
        this.move(-1);
        this.pending = this.pending.slice(3);
      } else if (this.pending.startsWith("\u001b[B") || this.pending.startsWith("\u001bOB")) {
        this.move(1);
        this.pending = this.pending.slice(3);
      } else if (this.pending[0] === "\u001b") {
        if (this.pending === "\u001b" || this.pending === "\u001b[" || this.pending === "\u001bO") {
          this.escapeTimer = setTimeout(() => {
            if (this.pending === "\u001b") {
              this.finish(undefined);
            } else {
              this.pending = "";
              if (!this.completed) this.draw();
            }
          }, 40);
          break;
        }
        const end = this.pending.slice(1).search(/[A-Za-z~]/);
        this.pending = end < 0 ? "" : this.pending.slice(end + 2);
      } else {
        const key = this.pending[0] ?? "";
        this.pending = this.pending.slice(1);
        if (key === "\r" || key === "\n") {
          const entries = visibleEntries(this.items, this.query, this.activeId);
          const chosen = entries[Math.max(0, Math.min(this.selected, entries.length - 1))];
          this.finish(chosen?.result);
          return;
        }
        if (key === "\u0003" || key === "\u0004") {
          this.finish(undefined);
          return;
        }
        if (key === "\u0015") {
          this.query = "";
          this.selected = 0;
        } else if (key === "\u0008" || key === "\u007f") {
          if (this.query.length > 0) {
            this.query = this.query.slice(0, -1);
            this.selected = 0;
          }
        } else if (key >= " " && key !== "\u007f") {
          this.query += key;
          this.selected = 0;
        }
      }
    }
    if (!this.completed) this.draw();
  }

  cancel(): void {
    this.finish(undefined);
  }

  private move(delta: number): void {
    const count = visibleEntries(this.items, this.query, this.activeId).length;
    if (count === 0) return;
    this.selected = (this.selected + delta + count) % count;
  }

  private draw(): void {
    this.painter.render(modelPickerFrame(
      this.items,
      this.query,
      this.selected,
      this.activeId,
      Math.max(8, this.output.columns ?? 80),
      Math.max(6, this.output.rows ?? 24),
      this.title,
    ));
  }

  private finish(result: ModelPickerResult | undefined): void {
    if (this.completed) return;
    this.completed = true;
    if (this.escapeTimer !== undefined) clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    this.painter.finish();
    this.done(result);
  }
}
