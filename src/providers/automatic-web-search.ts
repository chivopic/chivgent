import { DEEPSEEK_BASE_URL } from "./deepseek.js";
import { DeepSeekSearchBackend } from "../websearch/backend.js";

export function supportsAutomaticWebSearch(provider: string, baseURL?: string): boolean {
  return provider === "deepseek" && (baseURL ?? DEEPSEEK_BASE_URL).replace(/\/$/, "") === DEEPSEEK_BASE_URL;
}

export function createAutomaticWebSearchBackend(provider: string, baseURL: string | undefined, apiKey: string): DeepSeekSearchBackend | undefined {
  if (supportsAutomaticWebSearch(provider, baseURL)) return new DeepSeekSearchBackend({ apiKey });
}
