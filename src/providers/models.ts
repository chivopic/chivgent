import { isModelListProvider, MAX_MODEL_LIST_BYTES, modelListEndpoint, normalizeModelId } from "./model-list-contract.js";
import { defaultProviderRegistry } from "./registry.js";

const MODEL_LIST_TIMEOUT_MS = 10_000;
const ERROR_MESSAGES = {
  provider: "This provider does not support model discovery.",
  endpoint: "The model list endpoint must be an absolute HTTP or HTTPS URL without credentials, a query, or a fragment.",
  key: "A valid provider API key is required.",
  network: "Could not reach the model list endpoint. Check the connection and endpoint (redirects are refused).",
  timeout: "The model list request timed out after 10 seconds.",
  size: "The model list response exceeds 512 KiB.",
  response: "The provider returned an invalid model list.",
} as const;

export class ProviderModelsError extends Error {
  constructor(
    readonly reason: keyof typeof ERROR_MESSAGES | "http",
    readonly status?: number,
  ) {
    super(reason === "http" ? "The model list request failed (HTTP " + status + ")." : ERROR_MESSAGES[reason]);
    this.name = "ProviderModelsError";
  }
}

export async function fetchProviderModels(
  { provider, apiKey, baseURL }: { readonly provider: string; readonly apiKey: string; readonly baseURL?: string },
  fetcher: typeof fetch = fetch,
): Promise<readonly string[]> {
  if (!isModelListProvider(provider)) throw new ProviderModelsError("provider");
  const endpoint = modelListEndpoint(baseURL ?? defaultProviderRegistry.get(provider).defaultBaseURL);
  if (endpoint === undefined) throw new ProviderModelsError("endpoint");
  const key = apiKey.trim();
  if (!/^[\x21-\x7e]+$/.test(key)) throw new ProviderModelsError("key");

  const signal = AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS);
  try {
    const response = await fetcher(endpoint, {
      method: "GET",
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new ProviderModelsError("http", response.status);
    }
    return parseModelList(await readModelListBody(response), key);
  } catch (error) {
    if (signal.aborted) throw new ProviderModelsError("timeout");
    if (error instanceof ProviderModelsError) throw error;
    throw new ProviderModelsError("network");
  }
}

async function readModelListBody(response: Response): Promise<string> {
  if (response.body === null) throw new ProviderModelsError("response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        parts.push(decode());
        return parts.join("");
      }
      bytes += value.byteLength;
      if (bytes > MAX_MODEL_LIST_BYTES) throw new ProviderModelsError("size");
      parts.push(decode(value));
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  function decode(chunk?: Uint8Array): string {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new ProviderModelsError("response");
    }
  }
}

function parseModelList(body: string, apiKey: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ProviderModelsError("response");
  }
  if (typeof parsed !== "object" || parsed === null || !("data" in parsed) || !Array.isArray(parsed.data)) {
    throw new ProviderModelsError("response");
  }
  const models = new Set<string>();
  for (const entry of parsed.data as unknown[]) {
    if (typeof entry !== "object" || entry === null || !("id" in entry) || typeof entry.id !== "string") {
      throw new ProviderModelsError("response");
    }
    const id = normalizeModelId(entry.id);
    // An endpoint can reflect the Authorization header in its payload.
    if (id !== undefined && !id.includes(apiKey)) models.add(id);
  }
  return [...models].sort();
}
