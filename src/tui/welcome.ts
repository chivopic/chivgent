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

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const YELLOW = "\u001b[33m";

const CORAL_TRUECOLOR = "\u001b[38;2;235;126;82m";
const CORAL_ANSI256 = "\u001b[38;5;173m";
const CORAL_BOLD_TRUECOLOR = "\u001b[1;38;2;235;126;82m";
const CORAL_BOLD_ANSI256 = "\u001b[1;38;5;173m";
const APRICOT_TRUECOLOR = "\u001b[38;2;242;162;98m";
const APRICOT_ANSI256 = "\u001b[38;5;215m";
const GOLD_TRUECOLOR = "\u001b[38;2;246;198;124m";
const GOLD_ANSI256 = "\u001b[38;5;222m";
const SPARK_TRUECOLOR = "\u001b[38;2;252;222;148m";
const SPARK_ANSI256 = "\u001b[38;5;222m";
const STONE_TRUECOLOR = "\u001b[38;2;184;164;152m";
const STONE_ANSI256 = "\u001b[38;5;145m";

const SHORTCUT_HINT = "/model · /login · /status · /help";

const LOGO_WIDTH = 9;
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

function renderCommandBadge(color: boolean, trueColor: boolean): readonly string[] {
  if (!color) {
    return [
      "┏━━━━━━━┓",
      "┃ ❯_  ✦ ┃",
      "┗━━━━━━━┛",
    ];
  }
  const c1 = trueColor ? CORAL_TRUECOLOR : CORAL_ANSI256;
  const c1Bold = trueColor ? CORAL_BOLD_TRUECOLOR : CORAL_BOLD_ANSI256;
  const c2 = trueColor ? APRICOT_TRUECOLOR : APRICOT_ANSI256;
  const c3 = trueColor ? GOLD_TRUECOLOR : GOLD_ANSI256;
  const c4 = trueColor ? STONE_TRUECOLOR : STONE_ANSI256;
  const spark = trueColor ? SPARK_TRUECOLOR : SPARK_ANSI256;

  return [
    `${c1}┏━${c2}━━${c3}━━${c4}━━┓${RESET}`,
    `${c1}┃${RESET} ${c1Bold}❯${RESET}_  ${spark}✦${RESET} ${c4}┃${RESET}`,
    `${c1}┗━${c2}━━${c3}━━${c4}━━┛${RESET}`,
  ];
}

function formatWorkspacePath(fittedPath: string, color: boolean): string {
  if (!color || fittedPath.length === 0) return fittedPath;
  const sepIndex = Math.max(fittedPath.lastIndexOf("/"), fittedPath.lastIndexOf("\\"));
  if (sepIndex < 0 || sepIndex === fittedPath.length - 1) {
    return `${BOLD}${fittedPath}${RESET}`;
  }
  const parent = fittedPath.slice(0, sepIndex + 1);
  const base = fittedPath.slice(sepIndex + 1);
  return `${DIM}${parent}${RESET}${BOLD}${base}${RESET}`;
}

/**
 * First-frame entry: wide terminals render the 3-row heavy-box command emblem
 * alongside a 3-line summary (brand/version, workspace path, and setup hint or
 * quick slash commands); narrow terminals keep a compact 2-3 line header. Never
 * includes active provider, model, or session ID, and never takes the
 * alternate screen.
 */
export function welcome(options: WelcomeOptions): string {
  const usableWidth = Math.max(1, options.width - 1);
  const color = options.color === true;
  const trueColor = options.trueColor !== false;
  const cleanVersion = terminalText(options.version).replace(/\n/g, " ");
  const setup = setupHint(options);
  const versionSuffix = ` v${cleanVersion}${options.resumed ? " · resumed" : ""}`;
  const titlePlain = `chivgent${versionSuffix}`;
  const rightWidth = usableWidth - RIGHT_COLUMN_OFFSET;
  const titleCode = trueColor ? CORAL_BOLD_TRUECOLOR : CORAL_BOLD_ANSI256;

  if (
    usableWidth >= MIN_WIDE_WIDTH &&
    rightWidth >= MIN_RIGHT_COLUMN_WIDTH &&
    displayWidth(titlePlain) <= rightWidth
  ) {
    const logoRows = renderCommandBadge(color, trueColor);
    const title = color
      ? `${titleCode}chivgent${RESET}${DIM}${versionSuffix}${RESET}`
      : titlePlain;
    const path = formatWorkspacePath(fitLineTail(options.cwd, rightWidth), color);
    const detail = setup === undefined
      ? paint(fitLine(SHORTCUT_HINT, rightWidth), DIM, color)
      : paint(fitLine(`→ ${setup}`, rightWidth), YELLOW, color);
    const rightLines = [title, path, detail];
    const lines = logoRows.map((logoRow, index) => {
      const right = rightLines[index];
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
    paint(title, titleCode, color),
    paint(path, DIM, color),
    ...(hint === undefined ? [] : [paint(hint, YELLOW, color)]),
  ];
  return `\n${lines.join("\n")}\n`;
}
