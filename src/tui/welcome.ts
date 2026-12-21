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
}

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const YELLOW = "\u001b[33m";

function setupHint(options: WelcomeOptions): string | undefined {
  if (options.setupIssue === "model") return "Set a model with /model";
  if (options.setupIssue === "base-url") return "Set the API URL with /endpoint URL";
  if (options.signedOut) return "Connect a model with /login";
  return undefined;
}

function paint(value: string, code: string, color: boolean): string {
  return color && value.length > 0 ? `${code}${value}${RESET}` : value;
}

export function welcome(options: WelcomeOptions): string {
  const width = Math.max(1, options.width - 1);
  const color = options.color === true;
  const dim = (value: string) => paint(value, DIM, color);
  const version = terminalText(options.version).replace(/\n/g, " ");
  const suffix = ` (v${version})${options.resumed ? " · resumed" : ""}`;
  const title = `>_ chivgent${suffix}`;
  const setup = setupHint(options);
  const lines: string[] = [];

  // Two borders and a space on each side. Align the path under the name.
  const inner = width - 4;
  if (width >= 32 && displayWidth(title) <= inner) {
    const path = "   " + fitLineTail(options.cwd, inner - 3);
    const contentWidth = Math.max(28, displayWidth(title), displayWidth(path));
    const rule = "─".repeat(contentWidth + 2);
    const edge = dim("│");
    const row = (value: string) =>
      `${edge} ${value}${" ".repeat(contentWidth - displayWidth(value))} ${edge}`;
    lines.push(
      dim(`╭${rule}╮`),
      row(`>_ ${paint("chivgent", BOLD, color)}${dim(suffix)}`),
      row(path),
      dim(`╰${rule}╯`),
    );
  } else {
    lines.push(paint(fitLine(title, width), BOLD, color), dim(fitLineTail(options.cwd, width)));
  }

  if (setup) {
    const indent = width >= 32 ? "  " : "";
    const hint = displayWidth(indent + setup) <= width ? setup : setup.slice(setup.indexOf("/"));
    lines.push(indent + paint(fitLine(hint, width - indent.length), YELLOW, color));
  }
  return `\n${lines.join("\n")}\n`;
}
