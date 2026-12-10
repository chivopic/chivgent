import type { PermissionMode } from "./permissions.js";

export const DEFAULT_MAX_TURNS = 20;
/**
 * Interactive, write, shell, and permission-mode sessions chain discovery,
 * edits, and verification across more steps than a read-only question, so
 * they use a higher default budget unless --max-turns says otherwise.
 */
export const DEFAULT_WRITE_MAX_TURNS = 40;
export const MAX_MAX_TURNS = 200;

export interface TurnLimitOptions {
  readonly maxTurns: number;
  readonly explicitMaxTurns?: boolean;
  readonly allowWrites: boolean;
  readonly allowShell: boolean;
  readonly permissionMode?: PermissionMode;
}

/** Resolves the turn limit once process-local permission policies are known. */
export function resolveEffectiveMaxTurns(
  options: TurnLimitOptions,
  effectivePermissionMode?: PermissionMode,
): number {
  if (options.explicitMaxTurns === true) return options.maxTurns;
  if (
    options.maxTurns === DEFAULT_MAX_TURNS &&
    (options.allowWrites || options.allowShell || options.permissionMode !== undefined || effectivePermissionMode !== undefined)
  ) {
    return DEFAULT_WRITE_MAX_TURNS;
  }
  return options.maxTurns;
}
