export type ThemeMode = "light" | "dark";

const STORAGE_KEY = "chivgent.desktop.theme";

function getStorage(): Storage | undefined {
  if (typeof globalThis.document === "undefined") return undefined;
  try {
    const storage = globalThis.localStorage;
    return typeof storage?.getItem === "function" ? storage : undefined;
  } catch {
    return undefined;
  }
}

export function readInitialTheme(): ThemeMode {
  try {
    const saved = getStorage()?.getItem(STORAGE_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  try {
    if (typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  } catch {
    // Ignore matchMedia errors in non-browser test runners.
  }
  return "light";
}

export function applyTheme(theme: ThemeMode): void {
  try {
    globalThis.document?.documentElement?.setAttribute("data-theme", theme);
  } catch {
    // Ignore in SSR / non-DOM environments.
  }
  try {
    getStorage()?.setItem(STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota / restriction errors.
  }
}
