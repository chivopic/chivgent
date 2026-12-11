const MODEL_LIST_PROVIDERS = ["openai", "deepseek", "openai-compatible", "openrouter", "groq", "xai", "moonshot"] as const;

export type ModelListProvider = (typeof MODEL_LIST_PROVIDERS)[number];
export const MAX_MODEL_ID_LENGTH = 160;
export const MAX_MODEL_LIST_BYTES = 512 * 1024;

export function isModelListProvider(value: unknown): value is ModelListProvider {
  return MODEL_LIST_PROVIDERS.some((provider) => provider === value);
}

export function normalizeModelId(value: string): string | undefined {
  const id = value.trim();
  return id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH && !/\p{Cc}/u.test(value) ? id : undefined;
}

export function modelListEndpoint(baseURL: string | undefined): string | undefined {
  const value = baseURL?.trim();
  if (value === undefined || !/^https?:\/\/[^/\\]/i.test(value) || /[\p{Cc}\\?#]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    return url.origin + url.pathname.replace(/\/+$/, "") + "/models";
  } catch {
    return undefined;
  }
}
