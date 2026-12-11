import { displayWidth, fitLine, fitLineTail, terminalText } from "./text.js";

export interface WelcomeOptions {
  readonly version: string;
  readonly provider: string;
  readonly model?: string;
  readonly cwd: string;
  readonly resumed: boolean;
  readonly signedOut: boolean;
  readonly setupIssue?: "model" | "base-url";
  readonly width: number;
  readonly color?: boolean;
  /** Emit 24-bit RGB escapes when color is enabled; false falls back to ANSI 256-color. */
  readonly trueColor?: boolean;
}

interface PixelTone {
  readonly rgb: readonly [number, number, number];
  readonly ansi256: number;
}

const RESET = "\u001b[0m";
const DIM = "\u001b[2m";
const YELLOW = "\u001b[33m";
const BOLD_CYAN = "\u001b[1;36m";
const TITLE_TRUECOLOR = "\u001b[1;38;2;228;134;84m";
const TITLE_ANSI256 = "\u001b[1;38;5;173m";

const SHORTCUT_HINT = "/model · /login · /status · /help";

// Warm autumn leaf tones sampled from docs/assets/chivgent-leaf-mark.png,
// with the walnut leaf slightly lifted so it stays legible on dark terminals.
const LEAF_PALETTE: Readonly<Record<string, PixelTone>> = {
  S: { rgb: [225, 190, 155], ansi256: 180 },
  s: { rgb: [219, 176, 133], ansi256: 180 },
  a: { rgb: [204, 159, 123], ansi256: 137 },
  O: { rgb: [211, 129, 85], ansi256: 173 },
  o: { rgb: [214, 136, 95], ansi256: 173 },
  R: { rgb: [199, 103, 57], ansi256: 166 },
  r: { rgb: [207, 117, 73], ansi256: 173 },
  W: { rgb: [126, 79, 52], ansi256: 94 },
  w: { rgb: [165, 108, 76], ansi256: 137 },
};

// 16×16 pixel grid rendered as 8 half-block rows (2 square-ish pixels per cell).
const LEAF_PIXELS = [
  "....SS...RRR....",
  "....SSS.RRRR....",
  "....SSSRRRrOOO..",
  "....SSSRRrOOOOOO",
  "ooooaSaRrOOOOOOO",
  ".ooooSaRo..OOOO.",
  ".ooooas.........",
  "..wooo..........",
  "WWWWWro.........",
  "WWWWWW..........",
  "..WWWWW.........",
  "...assa.........",
  "..sssssoRRRRRRR.",
  "...sssssRRRRRR..",
  "....ssssrRRRRr..",
  "......ssssO.....",
] as const;

const LOGO_WIDTH = LEAF_PIXELS[0].length;
const LEFT_MARGIN = "  ";
const COLUMN_GAP = "   ";
const RIGHT_COLUMN_OFFSET = LEFT_MARGIN.length + LOGO_WIDTH + COLUMN_GAP.length;
const MIN_WIDE_WIDTH = 42;
const MIN_RIGHT_COLUMN_WIDTH = 20;

function setupHint(options: WelcomeOptions): string | undefined {
  if (options.setupIssue === "model") return "Set a model with /model";
  if (options.setupIssue === "base-url") return "Set the API URL with /endpoint URL";
  if (options.signedOut) return "Connect a model with /login";
  return undefined;
}

function paint(value: string, code: string, color: boolean): string {
  return color && value.length > 0 ? `${code}${value}${RESET}` : value;
}

function fgCode(tone: PixelTone, trueColor: boolean): string {
  if (!trueColor) return `\u001b[38;5;${tone.ansi256}m`;
  const [r, g, b] = tone.rgb;
  return `\u001b[38;2;${r};${g};${b}m`;
}

function bgCode(tone: PixelTone, trueColor: boolean): string {
  if (!trueColor) return `\u001b[48;5;${tone.ansi256}m`;
  const [r, g, b] = tone.rgb;
  return `\u001b[48;2;${r};${g};${b}m`;
}

function renderLeafMark(color: boolean, trueColor: boolean): readonly string[] {
  const rows: string[] = [];
  for (let y = 0; y < LEAF_PIXELS.length; y += 2) {
    const topRow = LEAF_PIXELS[y]!;
    const bottomRow = LEAF_PIXELS[y + 1]!;
    let line = "";
    for (let x = 0; x < LOGO_WIDTH; x += 1) {
      const top = LEAF_PALETTE[topRow[x]!];
      const bottom = LEAF_PALETTE[bottomRow[x]!];
      if (top === undefined && bottom === undefined) {
        line += " ";
      } else if (!color) {
        line += top !== undefined && bottom !== undefined ? "█" : top !== undefined ? "▀" : "▄";
      } else if (top !== undefined && bottom !== undefined) {
        line += top === bottom
          ? `${fgCode(top, trueColor)}█${RESET}`
          : `${fgCode(top, trueColor)}${bgCode(bottom, trueColor)}▀${RESET}`;
      } else if (top !== undefined) {
        line += `${fgCode(top, trueColor)}▀${RESET}`;
      } else {
        line += `${fgCode(bottom!, trueColor)}▄${RESET}`;
      }
    }
    rows.push(line);
  }
  return rows;
}

/**
 * First-frame entry: wide terminals render the half-block chivgent leaf emblem
 * alongside a 3-line summary (version, workspace path, and setup hint or quick
 * slash commands); narrow terminals keep a compact 2-3 line header. Never
 * includes active provider, model, or session ID, and never takes the
 * alternate screen.
 */
export function welcome(options: WelcomeOptions): string {
  const usableWidth = Math.max(1, options.width - 1);
  const color = options.color === true;
  const trueColor = options.trueColor !== false;
  const cleanVersion = terminalText(options.version).replace(/\n/g, " ");
  const setup = setupHint(options);
  const titlePlain = `chivgent v${cleanVersion}${options.resumed ? " · resumed" : ""}`;
  const rightWidth = usableWidth - RIGHT_COLUMN_OFFSET;

  if (
    usableWidth >= MIN_WIDE_WIDTH &&
    rightWidth >= MIN_RIGHT_COLUMN_WIDTH &&
    displayWidth(titlePlain) <= rightWidth
  ) {
    const logoRows = renderLeafMark(color, trueColor);
    const titleCode = trueColor ? TITLE_TRUECOLOR : TITLE_ANSI256;
    const path = fitLineTail(options.cwd, rightWidth);
    const detail = setup === undefined
      ? paint(fitLine(SHORTCUT_HINT, rightWidth), DIM, color)
      : paint(fitLine(`→ ${setup}`, rightWidth), YELLOW, color);
    const rightLines = [
      paint(titlePlain, titleCode, color),
      path,
      detail,
    ];
    const startRow = Math.floor((logoRows.length - rightLines.length) / 2);
    const lines = logoRows.map((logoRow, index) => {
      const right = rightLines[index - startRow];
      return right === undefined
        ? `${LEFT_MARGIN}${logoRow}`
        : `${LEFT_MARGIN}${logoRow}${COLUMN_GAP}${right}`;
    });
    return `\n${lines.join("\n")}\n`;
  }

  // The path uses the whole line: the full path when it fits, the tail when
  // it does not. It is not shortened to ~.
  const title = fitLine(`◆ ${titlePlain}`, usableWidth);
  const path = fitLineTail(options.cwd, usableWidth);
  const hint = setup === undefined ? undefined : fitLine(setup, usableWidth);
  const lines = [
    paint(title, BOLD_CYAN, color),
    paint(path, DIM, color),
    ...(hint === undefined ? [] : [paint(hint, YELLOW, color)]),
  ];
  return `\n${lines.join("\n")}\n`;
}
