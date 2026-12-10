import { createServer, type RequestListener } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DesktopProviderConfig } from "../src/host/provider-config.js";
import { HostService } from "../src/host/service.js";
import type { HostToMain } from "../src/protocol/messages.js";
import { beginModelList, finishModelList, type SettingsModelState } from "../src/app/model-list.js";

async function withProvider(
  respond: RequestListener,
  run: (baseURL: string, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "chivgent-list-models-"));
  const server = createServer(respond);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP address.");
    await run(`http://127.0.0.1:${address.port}/v1`, root);
  } finally {
    if (server.listening) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}

function launchHost(root: string) {
  const messages: HostToMain[] = [];
  const service = new HostService({
    send: (message) => messages.push(message),
    createAgent: () => { throw new Error("Model discovery must not start an agent."); },
    providerConfigDirectory: root,
    providerEnvironment: { CHIVGENT_HOME: root },
  });
  return { service, messages };
}

it("lists models using the saved profile and an explicit key without echoing either key or saving changes", async () => {
  const requests: unknown[] = [];
  await withProvider((request, response) => {
    requests.push([request.method, request.url, request.headers.authorization]);
    response.end(JSON.stringify({ data: [
      { id: "relay/model" },
      { id: request.headers.authorization },
    ] }));
  }, async (baseURL, root) => {
    const config = new DesktopProviderConfig(root);
    await config.save({
      type: "save-provider-profile", requestId: "save", provider: "openai-compatible",
      baseURL, model: "typed-model", apiKey: "saved-fixture-secret",
    });
    const file = join(root, "provider-profiles.json");
    const before = await readFile(file, "utf8");
    const { service, messages } = launchHost(root);
    const provider = "openai-compatible";
    service.handle({ type: "list-models", requestId: "saved", provider });
    await vi.waitFor(() => expect(messages[0]).toEqual({
      type: "models-listed", requestId: "saved", provider, models: ["relay/model"],
    }));
    service.handle({ type: "list-models", requestId: "explicit", provider, baseURL, apiKey: "unsaved-fixture-secret" });
    await vi.waitFor(() => expect(messages[1]).toEqual({
      type: "models-listed", requestId: "explicit", provider, models: ["relay/model"],
    }));
    expect(requests).toEqual([
      ["GET", "/v1/models", "Bearer saved-fixture-secret"],
      ["GET", "/v1/models", "Bearer unsaved-fixture-secret"],
    ]);
    expect(JSON.stringify(messages)).not.toMatch(/(?:saved|unsaved)-fixture-secret/);
    expect(await readFile(file, "utf8")).toBe(before);
  });
});

it("preserves previously fetched models and user-typed model name when a refresh fails or arrives stale", () => {
  let state: SettingsModelState = { model: "my-custom-model", lists: {} };
  state = beginModelList(state, { provider: "deepseek", requestId: "req-1" });
  state = finishModelList(
    state,
    { provider: "deepseek", requestId: "req-1" },
    { ok: true, value: { type: "models-listed", requestId: "req-1", provider: "deepseek", models: ["deepseek-chat", "deepseek-reasoner"] } },
  );
  expect(state.model).toBe("my-custom-model");
  expect(state.lists.deepseek).toEqual({ models: ["deepseek-chat", "deepseek-reasoner"] });

  // A subsequent failed refresh must keep the previous list and never clear or overwrite the typed model.
  state = beginModelList(state, { provider: "deepseek", requestId: "req-2" });
  state = finishModelList(
    state,
    { provider: "deepseek", requestId: "req-2" },
    { ok: false, code: "model_list_failed", message: "The model list request failed (HTTP 500)." },
  );
  expect(state.model).toBe("my-custom-model");
  expect(state.lists.deepseek).toEqual({
    models: ["deepseek-chat", "deepseek-reasoner"],
    error: "The model list request failed (HTTP 500).",
  });

  // Stale responses for an older requestId must be ignored.
  state = beginModelList(state, { provider: "deepseek", requestId: "req-3" });
  const ignored = finishModelList(
    state,
    { provider: "deepseek", requestId: "req-2" },
    { ok: true, value: { type: "models-listed", requestId: "req-2", provider: "deepseek", models: ["stale-model"] } },
  );
  expect(ignored).toBe(state);
});
