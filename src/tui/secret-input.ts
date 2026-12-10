import { StringDecoder } from "node:string_decoder";
import { EditorPainter, type EditorFrame, type EditorOutput } from "./editor.js";
import { displayWidth, fitLine, terminalText } from "./text.js";

export type SecretInputOutcome =
  | { readonly status: "submit"; readonly value: string }
  | { readonly status: "cancel" }
  | { readonly status: "interrupt" }
  | { readonly status: "eof" };

export interface SecretInputOptions {
  readonly title: string;
  readonly hint?: string;
}

/**
 * Pure layout for the masked inline secret prompt. Never renders any character
 * from the secret itself; only displays bullet masks and a character count.
 */
export function secretInputFrame(
  length: number,
  width: number,
  options: SecretInputOptions,
): EditorFrame {
  const cellWidth = Math.max(1, width - 1);
  const title = fitLine(`┌─ ${terminalText(options.title)}`, cellWidth);
  const countSuffix = length > 0 ? ` (${length} chars)` : "";
  const prefix = "│ › ";
  const maxMaskCells = Math.max(0, cellWidth - displayWidth(prefix) - displayWidth(countSuffix));
  const mask = length === 0
    ? ""
    : length <= maxMaskCells
      ? "•".repeat(length)
      : maxMaskCells > 1
        ? `…${"•".repeat(maxMaskCells - 1)}`
        : "•".repeat(maxMaskCells);
  const inputBody = length === 0 ? "Paste or type API key" : `${mask}${countSuffix}`;
  const inputLine = fitLine(`${prefix}${inputBody}`, cellWidth);
  const footer = fitLine(
    `└─ ${terminalText(options.hint ?? "Enter save · Ctrl+U clear · Esc cancel")}`,
    cellWidth,
  );
  const cursorColumn = length === 0
    ? Math.min(cellWidth - 1, displayWidth(prefix))
    : Math.min(cellWidth - 1, displayWidth(prefix) + displayWidth(mask));
  return {
    lines: [title, inputLine, footer],
    cursorRow: 1,
    cursorColumn,
  };
}

/**
 * Keyboard-only inline masked secret input.
 * - Never echoes the secret to the terminal.
 * - Esc cancels back to the REPL composer.
 * - Ctrl+C reports interrupt (exit 130) without saving.
 * - Ctrl+D on empty input (or stream close) reports eof (exit 0).
 */
export class SecretInputController {
  private readonly decoder = new StringDecoder("utf8");
  private readonly painter: EditorPainter;
  private value = "";
  private pending = "";
  private pasting = false;
  private completed = false;
  private escapeTimer?: NodeJS.Timeout;

  constructor(
    private readonly output: EditorOutput,
    private readonly done: (outcome: SecretInputOutcome) => void,
    private readonly options: SecretInputOptions,
  ) {
    this.painter = new EditorPainter(output);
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
    const changed = this.parse();
    if (!this.completed && changed) this.draw();
  }

  cancel(status: "cancel" | "eof" | "interrupt" = "cancel"): void {
    this.finish({ status });
  }

  private parse(): boolean {
    let changed = false;
    const startPaste = "\u001b[200~";
    const endPaste = "\u001b[201~";

    while (this.pending.length > 0 && !this.completed) {
      if (this.pasting) {
        const index = this.pending.indexOf(endPaste);
        if (index !== -1) {
          this.appendSecret(this.pending.slice(0, index));
          this.pending = this.pending.slice(index + endPaste.length);
          this.pasting = false;
          changed = true;
          continue;
        }
        const safe = Math.max(0, this.pending.length - endPaste.length);
        if (safe > 0) {
          this.appendSecret(this.pending.slice(0, safe));
          this.pending = this.pending.slice(safe);
          changed = true;
        }
        break;
      }

      if (this.pending.startsWith(startPaste)) {
        this.pasting = true;
        this.pending = this.pending.slice(startPaste.length);
        changed = true;
        continue;
      }

      if (this.pending[0] === "\u001b") {
        if (this.pending === "\u001b" || this.pending.startsWith("\u001b[") ||
            this.pending.startsWith("\u001bO") || startPaste.startsWith(this.pending)) {
          if (this.pending.length < 16) {
            const end = this.pending.length > 1 ? this.pending.slice(1).search(/[A-Za-z~]/) : -1;
            if (end >= 0 && !startPaste.startsWith(this.pending)) {
              this.pending = this.pending.slice(end + 2);
              changed = true;
              continue;
            }
            this.escapeTimer = setTimeout(() => {
              if (this.pending === "\u001b") {
                this.finish({ status: "cancel" });
              } else {
                this.pending = "";
                if (!this.completed) this.draw();
              }
            }, 40);
            break;
          }
        }
        const end = this.pending.slice(1).search(/[A-Za-z~]/);
        this.pending = end < 0 ? "" : this.pending.slice(end + 2);
        changed = true;
        continue;
      }

      const char = this.pending[0] ?? "";
      this.pending = this.pending.slice(1);
      changed = true;

      switch (char) {
        case "\r":
        case "\n":
          this.finish({ status: "submit", value: this.value });
          return changed;
        case "\u0003": // Ctrl+C
          this.finish({ status: "interrupt" });
          return changed;
        case "\u0004": // Ctrl+D
          if (this.value.length === 0) {
            this.finish({ status: "eof" });
            return changed;
          }
          break;
        case "\u0015": // Ctrl+U clears the current secret
          this.value = "";
          break;
        case "\u0008":
        case "\u007f":
          if (this.value.length > 0) {
            this.value = this.value.slice(0, -1);
          }
          break;
        default:
          if (char >= " " && char !== "\u007f") {
            this.value += char;
          }
      }
    }

    return changed;
  }

  private appendSecret(text: string): void {
    // Strip control characters and newlines from pasted keys.
    const cleaned = text.replace(/[\x00-\x1f\x7f]/g, "");
    if (cleaned.length > 0) {
      this.value += cleaned;
    }
  }

  private draw(): void {
    this.painter.render(secretInputFrame(
      this.value.length,
      Math.max(8, this.output.columns ?? 80),
      this.options,
    ));
  }

  private finish(outcome: SecretInputOutcome): void {
    if (this.completed) return;
    this.completed = true;
    if (this.escapeTimer !== undefined) clearTimeout(this.escapeTimer);
    this.escapeTimer = undefined;
    this.value = "";
    this.painter.finish();
    this.done(outcome);
  }
}
