export interface SlashSuggestion {
  readonly value: string;
  readonly label: string;
}

export type SlashArgumentProvider =
  | readonly SlashSuggestion[]
  | (() => readonly SlashSuggestion[]);

export type SlashArgumentProviders = Readonly<Record<string, SlashArgumentProvider>>;

/**
 * Pure, non-executable command and argument discovery for the in-place composer.
 * Never interpret arbitrary model text as a command; only the REPL dispatcher
 * can execute after the user explicitly submits a completed prompt.
 */
export function slashSuggestions(
  draft: string,
  cursor: number,
  commands: readonly SlashSuggestion[],
  argumentProviders?: SlashArgumentProviders,
): readonly SlashSuggestion[] {
  if (cursor !== draft.length) return [];
  if (/^\/[a-z0-9_-]*$/i.test(draft)) {
    const typed = draft.slice(1).toLowerCase();
    return commands.filter(command =>
      /^[a-z][a-z0-9_-]*$/i.test(command.value) &&
      command.value.toLowerCase().startsWith(typed),
    );
  }
  if (argumentProviders === undefined) return [];
  const match = /^\/([a-z][a-z0-9_-]*)\s+(\S*)$/i.exec(draft);
  if (match === null) return [];
  const commandName = (match[1] ?? "").toLowerCase();
  const argTyped = (match[2] ?? "").toLowerCase();
  const provider = argumentProviders[commandName];
  if (provider === undefined) return [];
  const candidates = typeof provider === "function" ? provider() : provider;
  const prefixMatches: SlashSuggestion[] = [];
  const substringMatches: SlashSuggestion[] = [];
  for (const candidate of candidates) {
    if (candidate.value.length === 0 || /\s/.test(candidate.value)) continue;
    const lower = candidate.value.toLowerCase();
    const labelSuffix = candidate.label ? `  ·  ${candidate.label}` : "";
    const entry: SlashSuggestion = {
      value: `${commandName} ${candidate.value}`,
      label: `/${commandName} ${candidate.value}${labelSuffix}`,
    };
    if (argTyped.length === 0 || lower.startsWith(argTyped)) {
      prefixMatches.push(entry);
    } else if (lower.includes(argTyped)) {
      substringMatches.push(entry);
    }
  }
  return [...prefixMatches, ...substringMatches];
}
