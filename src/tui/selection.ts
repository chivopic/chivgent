/** Inputs that determine whether a local invocation gets the rich interface. */
export interface TuiSelection {
  readonly explicit: boolean;
  readonly simple: boolean;
  readonly interactive: boolean;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
  readonly stderrIsTTY: boolean;
  readonly json: boolean;
  readonly serve: boolean;
  readonly connect: boolean;
  readonly term?: string;
}

/**
 * Choose the rich UI only when all three terminal streams belong to a local
 * interactive terminal. Explicit --tui keeps its historical stdout-pipe use.
 */
export function useTui(selection: TuiSelection): boolean {
  if (selection.simple) return false;
  if (selection.explicit) return true;
  return selection.interactive && selection.stdinIsTTY &&
    selection.stdoutIsTTY && selection.stderrIsTTY &&
    !selection.json && !selection.serve && !selection.connect &&
    selection.term !== "dumb";
}

/** ANSI styling is unsafe when disabled by the user or unsupported by TERM. */
export function terminalColorEnabled(
  isTTY: boolean,
  environment: { readonly NO_COLOR?: string; readonly TERM?: string },
): boolean {
  return isTTY && environment.NO_COLOR === undefined && environment.TERM !== "dumb";
}

const TRUECOLOR_TERM_PROGRAMS = new Set([
  "iTerm.app",
  "WezTerm",
  "vscode",
  "ghostty",
  "Hyper",
  "Alacritty",
  "WarpTerminal",
]);

/** TrueColor (24-bit RGB) detection with safe fallback to ANSI 256-color. */
export function terminalTrueColorEnabled(
  isTTY: boolean,
  environment: {
    readonly NO_COLOR?: string;
    readonly TERM?: string;
    readonly COLORTERM?: string;
    readonly TERM_PROGRAM?: string;
    readonly WT_SESSION?: string;
  },
): boolean {
  if (!terminalColorEnabled(isTTY, environment)) return false;
  const colorTerm = environment.COLORTERM?.toLowerCase();
  if (colorTerm === "truecolor" || colorTerm === "24bit") return true;
  if (environment.WT_SESSION !== undefined && environment.WT_SESSION.length > 0) return true;
  if (environment.TERM_PROGRAM !== undefined && TRUECOLOR_TERM_PROGRAMS.has(environment.TERM_PROGRAM)) {
    return true;
  }
  const term = environment.TERM?.toLowerCase() ?? "";
  return term.includes("truecolor") || term.includes("24bit") ||
    term.includes("kitty") || term.includes("wezterm") || term.includes("ghostty");
}
