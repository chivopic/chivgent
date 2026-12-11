import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_MODEL_LIST_BYTES } from "../src/providers/model-list-contract.js";
import { fetchProviderModels } from "../src/providers/models.js";

const apiKey = "sk-local-fixture-key";
const servers: ReturnType<typeof createServer>[] = [];

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address.");
  return "http://127.0.0.1:" + address.port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).filter((server) => server.listening).map((server) => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  }));
});

describe("fetchProviderModels", () => {
  it.each([
    ["openai", "https://api.openai.com/v1/models", "gpt-fixture"],
    ["deepseek", "https://api.deepseek.com/models", "deepseek-fixture"],
    ["openrouter", "https://openrouter.ai/api/v1/models", "owner/model"],
    ["groq", "https://api.groq.com/openai/v1/models", "groq-fixture"],
    ["xai", "https://api.x.ai/v1/models", "grok-fixture"],
    ["moonshot", "https://api.moonshot.cn/v1/models", "kimi-fixture"],
  ])("uses the %s default endpoint and returns sorted, unique, valid IDs", async (provider, url, model) => {
    const requests: unknown[] = [];
    const baseURL = await listen((request, response) => {
      requests.push([request.method, request.url, request.headers.authorization]);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({
        object: "list",
        data: [
          { id: model, object: "model", owned_by: provider },
          { id: " alpha " }, { id: "alpha" }, { id: " " }, { id: "line\nbreak" },
          { id: "control\u0085char" }, { id: "trailing\t" },
          { id: "z".repeat(160) }, { id: "z".repeat(161) },
        ],
      }));
    });
    const localFetch: typeof fetch = (input, init) => {
      expect(String(input)).toBe(url);
      return fetch(baseURL + new URL(String(input)).pathname, init);
    };
    await expect(fetchProviderModels({ provider, apiKey }, localFetch)).resolves.toEqual(["alpha", model, "z".repeat(160)]);
    expect(requests).toEqual([["GET", new URL(url).pathname, "Bearer " + apiKey]]);
  });

  it("refuses a 302 without contacting its destination", async () => {
    const received: string[] = [];
    const destination = await listen((request, response) => {
      received.push(request.url ?? "");
      response.end('{"data":[{"id":"wrong-origin"}]}');
    });
    const baseURL = await listen((_request, response) => {
      response.writeHead(302, { Location: destination + "/models" });
      response.end();
    });
    await expect(fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL })).rejects.toThrow("redirects are refused");
    expect(received).toEqual([]);
  });

  it.each([401, 500])("reports HTTP %d without exposing the error response or key", async (status) => {
    const baseURL = await listen((_request, response) => {
      response.writeHead(status, "private upstream diagnostics");
      response.end("private response body " + apiKey);
    });
    await expect(fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL }))
      .rejects.toMatchObject({
        name: "ProviderModelsError",
        reason: "http",
        status,
        message: "The model list request failed (HTTP " + status + ").",
      });
  });

  it.each(["headers", "body"])("applies the 10-second deadline while waiting for %s", async (phase) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(250));
    const baseURL = await listen((_request, response) => {
      if (phase === "body") response.write('{"data":[');
      // Keep the socket open until fetch aborts.
    });
    await expect(fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL })).rejects.toMatchObject({ reason: "timeout" });
    expect(deadline).toHaveBeenCalledWith(10_000);
  });

  it.each(['{"data":', '{"data":{}}', '{"data":[{"id":"good"},{"id":42}]}', '{"data":[null]}'])(
    "fails without returning a partial list for malformed payload %s", async (body) => {
      const baseURL = await listen((_request, response) => response.end(body));
      await expect(fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL })).rejects.toMatchObject({ reason: "response" });
    },
  );

  it.each([0, 1])("enforces the streamed body limit at 512 KiB plus %d bytes", async (extra) => {
    const listing = '{"data":[]}';
    const baseURL = await listen((request, response) => {
      if (request.url !== "/relay/v1/models") {
        response.writeHead(404).end();
        return;
      }
      response.write(" ".repeat(MAX_MODEL_LIST_BYTES - listing.length + extra));
      response.end(listing);
    });
    const result = fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL: baseURL + "/relay/v1///" });
    if (extra === 0) await expect(result).resolves.toEqual([]);
    else await expect(result).rejects.toMatchObject({ reason: "size" });
  });

  it.each([undefined, "", "/v1", "https:example.test/v1", "https:///example.test/v1", "ftp://example.test/v1",
    "https://user:private@example.test/v1", "https://example.test/v1?key=private", "https://example.test/v1#private",
  ])("rejects invalid baseURL %s before opening a connection", async (baseURL) => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(fetchProviderModels({ provider: "openai-compatible", apiKey, baseURL }, fetcher))
      .rejects.toMatchObject({ reason: "endpoint" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
