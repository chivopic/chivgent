import type { GuestTarget } from "../consult.js";
import { ContextManager } from "../context/context-manager.js";
import type { CliOptions } from "../cli-options.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CredentialResolver } from "../auth/credentials.js";
import { EnvCredentialSource } from "../auth/env-credentials.js";
import {
  AuthFileError,
  defaultAuthFile,
  FileCredentialSource,
  maskSecret,
  readStoredApiKeys,
  removeApiKey,
  writeApiKey,
} from "../auth/file-credentials.js";
import { RuntimeCredentialSource } from "../auth/runtime-credentials.js";
import { removeOAuthCredential, signInOpenAI, signInXAI, revokeOAuthCredential, readOAuthCredentials } from "../auth/oauth.js";
import type {
  CredentialSubmitResult,
  ModelCatalogEntry,
  ProviderControl,
  ProviderCredentialStatus,
  ProviderSelection,
  SignIn,
} from "../repl.js";
import { createConfiguredClient } from "./client.js";
import { DeferredLLMClient } from "./deferred-client.js";
import { OAuthRefreshingLLMClient } from "./oauth-client.js";
import { defaultProviderRegistry, type ProviderRegistry } from "./registry.js";

interface Choice {
  readonly provider: string;
  readonly model?: string;
  readonly baseURL?: string;
}

function firstValue(environment: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = environment[name];
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function firstEnvKey(environment: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = environment[name];
    if (value !== undefined && value.length > 0) return name;
  }
  return undefined;
}

export function formatCredentialStatus(status: ProviderCredentialStatus): string {
  switch (status.source) {
    case "startup":
      return "--api-key";
    case "env":
      return `env (${status.detail ?? "ENV"})`;
    case "file":
      return status.detail ? `auth.json (${status.detail})` : "auth.json";
    case "oauth":
      return "OAuth subscription";
    case "unknown":
      return `auth.json error (${status.detail ?? "unreadable"})`;
    case "none":
      return "not configured";
  }
}

/** The active Provider is mutable; the Agent and compactor keep the same LLM proxy. */
export class InteractiveProvider implements SignIn, ProviderControl {
  readonly authFile: string;
  private active: Choice;
  private readonly choices = new Map<string, Choice>();
  private ignoreStartupKey = false;
  private readonly oauthModes = new Set<"openai" | "xai">();
  private activeAuthSummary?: string;

  constructor(
    private readonly options: CliOptions,
    private readonly llm: DeferredLLMClient,
    private readonly registry: ProviderRegistry = defaultProviderRegistry,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    authFile: string = defaultAuthFile(environment),
  ) {
    this.authFile = authFile;
    this.active = {
      provider: options.provider,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    };
    this.choices.set(options.provider, this.active);
    this.activeAuthSummary = this.initialSyncAuthSummary(options.provider);
  }

  get provider(): string { return this.active.provider; }
  get model(): string | undefined { return this.active.model; }
  get authSummary(): string | undefined { return this.activeAuthSummary; }
  ready(): boolean { return this.llm.ready; }
  providerIds(): readonly string[] { return this.registry.ids(); }

  get missingSetup(): readonly ("model" | "endpoint")[] {
    const fields: ("model" | "endpoint")[] = [];
    if (this.active.model === undefined) fields.push("model");
    if (this.registry.get(this.provider).requiresBaseURL && this.active.baseURL === undefined) fields.push("endpoint");
    return fields;
  }

  private get setupFile(): string { return path.join(path.dirname(this.authFile), "model-setup.json"); }

  private initialSyncAuthSummary(id: string): string | undefined {
    if (!this.registry.has(id)) return undefined;
    if (id === this.options.provider && !this.ignoreStartupKey && Boolean(this.options.apiKey)) {
      return "--api-key";
    }
    const envVar = this.activeEnvKey(id);
    if (envVar !== undefined) return `env (${envVar})`;
    return undefined;
  }

  private credentialEnvironment(id: string): NodeJS.ProcessEnv {
    // A switched compatible endpoint must not inherit OpenAI's own API key.
    return id === "openai-compatible" && this.options.provider !== id
      ? { ...this.environment, OPENAI_API_KEY: undefined }
      : this.environment;
  }

  private activeEnvKey(id: string): string | undefined {
    const definition = this.registry.get(id);
    return firstEnvKey(this.credentialEnvironment(id), definition.envKeys);
  }

  async refreshAuthSummary(): Promise<void> {
    const status = await this.credentialStatus(this.active.provider);
    this.activeAuthSummary = formatCredentialStatus(status);
  }

  async credentialStatus(providerId: string = this.active.provider): Promise<ProviderCredentialStatus> {
    const id = providerId;
    const supportsOAuth = id === "openai" || id === "xai";
    if (!this.registry.has(id)) {
      return {
        provider: id,
        source: "none",
        hasStoredApiKey: false,
        hasStoredOAuth: false,
        startupOverride: false,
        supportsOAuth: false,
      };
    }

    const startupOverride = id === this.options.provider && !this.ignoreStartupKey && Boolean(this.options.apiKey);
    const envOverride = this.activeEnvKey(id);

    let storedKey: string | undefined;
    let authFileError: string | undefined;
    try {
      const keys = await readStoredApiKeys(this.authFile);
      const value = keys[id];
      if (value !== undefined && value.length > 0) storedKey = value;
    } catch (error: unknown) {
      authFileError = error instanceof AuthFileError
        ? error.message
        : error instanceof Error ? error.message : String(error);
    }

    let hasStoredOAuth = false;
    if (supportsOAuth) {
      try {
        hasStoredOAuth = (await readOAuthCredentials(this.oauthFile)).some((item) => item.provider === id);
      } catch {
        hasStoredOAuth = false;
      }
    }

    const baseURL = this.choices.get(id)?.baseURL
      ?? firstValue(this.environment, this.registry.get(id).baseUrlEnvKeys)
      ?? this.registry.get(id).defaultBaseURL;
    const oauthUsable = hasStoredOAuth && (id !== "xai" || baseURL === undefined || baseURL === "https://api.x.ai/v1");

    let source: ProviderCredentialStatus["source"];
    let detail: string | undefined;
    if (supportsOAuth && this.oauthModes.has(id) && oauthUsable) {
      source = "oauth";
      detail = "OAuth subscription";
    } else if (startupOverride) {
      source = "startup";
      detail = "--api-key";
    } else if (envOverride !== undefined) {
      source = "env";
      detail = envOverride;
    } else if (storedKey !== undefined) {
      source = "file";
      detail = maskSecret(storedKey);
    } else if (authFileError !== undefined) {
      source = "unknown";
      detail = authFileError;
    } else if (oauthUsable) {
      source = "oauth";
      detail = "OAuth subscription";
    } else {
      source = "none";
    }

    return {
      provider: id,
      source,
      ...(detail === undefined ? {} : { detail }),
      hasStoredApiKey: storedKey !== undefined,
      hasStoredOAuth,
      ...(envOverride === undefined ? {} : { envOverride }),
      startupOverride,
      supportsOAuth,
    };
  }

  modelCatalog(): readonly ModelCatalogEntry[] {
    const entries: ModelCatalogEntry[] = [];
    for (const id of this.registry.ids()) {
      const definition = this.registry.get(id);
      const seen = new Set<string>();
      const addModel = (model: string | undefined): void => {
        if (model === undefined || model.length === 0 || seen.has(model)) return;
        seen.add(model);
        entries.push({ id: `${id}/${model}`, provider: id, model });
      };
      if (this.active.provider === id) addModel(this.active.model);
      addModel(this.choices.get(id)?.model);
      addModel(firstValue(this.environment, definition.modelEnvKeys));
      addModel(definition.defaultModel);
      for (const suggested of definition.suggestedModels ?? []) addModel(suggested);
      if (definition.requiresBaseURL) {
        entries.push({
          id: `${id}::__custom__`,
          provider: id,
          model: "",
          custom: true,
        });
      }
    }
    return entries;
  }

  async rememberSetup(): Promise<void> {
    const { provider, model, baseURL } = this.active;
    if (!this.ready() || model === undefined) return;
    const file = this.setupFile;
    const temp = `${file}.${randomUUID()}.tmp`;
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const endpoint = this.registry.get(provider).requiresBaseURL ? baseURL : undefined;
      await writeFile(temp, `${JSON.stringify({ provider, model, baseURL: endpoint }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async restoreStartupSetup(allowSwitch: boolean): Promise<void> {
    const file = this.setupFile;
    let contents: string;
    try {
      contents = await readFile(file, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`Could not read ${file}.`, { cause: error });
    }

    let saved: Partial<Choice> | undefined;
    try { saved = JSON.parse(contents) as Partial<Choice> | undefined; }
    catch (error: unknown) { throw new Error(`Invalid model setup in ${file}.`, { cause: error }); }
    if (typeof saved?.provider !== "string" || typeof saved.model !== "string" || !saved.model || /\s/.test(saved.model)
      || (saved.baseURL !== undefined && (typeof saved.baseURL !== "string" || !isHttpEndpoint(saved.baseURL)))) {
      throw new Error(`Invalid model setup in ${file}.`);
    }
    const id = saved.provider;
    if (!this.registry.has(id) || (!allowSwitch && this.provider !== id)) return;

    const definition = this.registry.get(id);
    const model = firstValue(this.environment, definition.modelEnvKeys) ?? saved.model;
    const baseURL = firstValue(this.environment, definition.baseUrlEnvKeys) ?? saved.baseURL ?? definition.defaultBaseURL;
    if (this.ready() && model === this.active.model && baseURL === this.active.baseURL) {
      await this.refreshAuthSummary();
      return;
    }
    if (definition.requiresBaseURL && baseURL === undefined) return;
    const selected = await this.configure(id, model, baseURL);
    if (!selected.ok) throw new Error(selected.message.trim());
  }

  /** Reuse an existing credential when the implicit startup Provider has none. */
  async useConfiguredFallback(startupProvider: string): Promise<void> {
    const candidates = this.registry.ids().filter((id) => id !== startupProvider);
    const savedOAuth = await readOAuthCredentials(this.oauthFile);
    for (const id of candidates) {
      const definition = this.registry.get(id);
      const model = firstValue(this.environment, definition.modelEnvKeys) ?? definition.defaultModel;
      const baseURL = firstValue(this.environment, definition.baseUrlEnvKeys) ?? definition.defaultBaseURL;
      if (model === undefined || (definition.requiresBaseURL && baseURL === undefined)) continue;

      const key = await this.credentialResolver(id).resolve(definition);
      if (key === undefined && !savedOAuth.some((item) => item.provider === id)) continue;
      const selected = await this.configure(id, model, baseURL);
      if (!selected.ok) throw new Error(selected.message.trim());
      if (this.ready()) return;
    }
  }

  async needsApiKey(): Promise<boolean> {
    if ((await this.credentialResolver(this.active.provider).resolve(this.registry.get(this.active.provider))) !== undefined) return false;
    if ((this.active.provider === "openai" || this.active.provider === "xai") && this.active.model !== undefined) {
      const saved = (await readOAuthCredentials(this.oauthFile)).find((item) => item.provider === this.active.provider);
      if (saved && (this.active.provider !== "xai" || this.active.baseURL === undefined || this.active.baseURL === "https://api.x.ai/v1")) return false;
    }
    return true;
  }

  async oauth(provider: "openai" | "xai", signal?: AbortSignal): Promise<string | undefined> {
    return this.oauthForProvider(provider, signal, { activate: true });
  }

  async oauthForProvider(
    provider: "openai" | "xai",
    signal?: AbortSignal,
    options?: { readonly activate?: boolean },
  ): Promise<string | undefined> {
    const activate = options?.activate ?? true;
    if (activate) {
      if (this.active.provider !== provider) return `Select ${provider} with /model or /provider ${provider} before signing in.\n`;
      if (this.active.model === undefined) return `Set a model first with /model MODEL before signing in to ${provider}.\n`;
      if (provider === "xai" && this.active.baseURL !== undefined && this.active.baseURL !== "https://api.x.ai/v1") {
        return "xAI subscription OAuth cannot be used with a custom endpoint.\n";
      }
    }
    try {
      if (provider === "openai") await signInOpenAI({ appName: "Chivgent", file: this.oauthFile, signal });
      else await signInXAI({ file: this.oauthFile, write: (text) => process.stderr.write(text), signal });
      signal?.throwIfAborted();
      if (!activate && this.active.provider !== provider) {
        return undefined;
      }
      let model = this.active.model;
      if (provider === "openai") {
        const credential = (await readOAuthCredentials(this.oauthFile)).find((item) => item.provider === provider);
        if (!credential) return "OAuth credential was not saved. Sign in again.\n";
        const timeout = AbortSignal.timeout(15_000);
        const response = await fetch("https://api.openai.com/v1/models", {
          headers: { authorization: `Bearer ${credential.accessToken}` },
          redirect: "error",
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        });
        if (!response.ok) throw new Error(`Could not load ChatGPT plan models (${response.status}).`);
        const body = await response.json() as { models?: Array<{ slug?: string; visibility?: string }> };
        const available = body.models?.filter((item) => item.visibility === "list" && typeof item.slug === "string").map((item) => item.slug as string) ?? [];
        if (!available.length) throw new Error("The signed-in ChatGPT account returned no available models.");
        if (!available.includes(model ?? "")) model = available[0]!;
        this.active = { ...this.active, model };
        this.choices.set(provider, this.active);
      }
      this.oauthModes.add(provider);
      this.llm.set(new OAuthRefreshingLLMClient(provider, model ?? "", this.oauthFile));
      this.activeAuthSummary = "OAuth subscription";
      return undefined;
    } catch (error: unknown) {
      return signal?.aborted ? "Subscription sign-in cancelled.\n" : `${error instanceof Error ? error.message : "OAuth sign-in failed."}\n`;
    }
  }

  async signOut(): Promise<string | undefined> {
    const provider = this.active.provider;
    if (provider !== "openai" && provider !== "xai") return `No OAuth subscription is active for ${provider}.`;
    return this.clearCredentials(provider, "oauth");
  }

  async clearCredentials(
    providerId: string,
    scope: "all" | "api-key" | "oauth" = "all",
  ): Promise<string> {
    const id = providerId.trim();
    if (!this.registry.has(id)) {
      return `Unknown Provider: ${id}.`;
    }
    let removedKey = false;
    let removedOAuth = false;
    let revoked = true;
    try {
      if (scope === "all" || scope === "api-key") {
        removedKey = await removeApiKey(id, this.authFile);
      }
      if ((scope === "all" || scope === "oauth") && (id === "openai" || id === "xai")) {
        const saved = (await readOAuthCredentials(this.oauthFile)).find((item) => item.provider === id);
        if (saved !== undefined) {
          revoked = await revokeOAuthCredential(saved);
          await removeOAuthCredential(id, this.oauthFile);
          removedOAuth = true;
        }
        this.oauthModes.delete(id);
      }
      if (id === this.active.provider) {
        const replacement = await createConfiguredClient(
          this.clientOptions(this.active),
          this.registry,
          this.credentialResolver(id),
          this.oauthFile,
        );
        if (typeof replacement !== "string") this.llm.set(replacement);
        else this.llm.clear(replacement);
        await this.refreshAuthSummary();
      }
    } catch (error: unknown) {
      return error instanceof Error ? error.message : "Could not clear credentials.";
    }

    const envVar = this.activeEnvKey(id);
    const envNote = envVar === undefined
      ? ""
      : ` Note: ${envVar} is still set in your environment.`;

    if (!removedKey && !removedOAuth) {
      if (scope === "oauth") {
        return `Signed out of ${id} subscription.`;
      }
      return envVar === undefined
        ? `No saved credentials found for ${id}.`
        : `No saved credentials for ${id} in auth.json. (${envVar} is set in your environment and cannot be cleared by /logout.)`;
    }
    const revokeNote = !removedOAuth || revoked
      ? ""
      : " Remote revocation was not confirmed; disconnect this app in the provider's account settings.";
    if (removedKey && removedOAuth) {
      return `Removed saved API key and signed out of ${id} subscription.${revokeNote}${envNote}`;
    }
    if (removedKey) {
      return `Removed saved API key for ${id}.${envNote}`;
    }
    return `Signed out of ${id} subscription.${revokeNote}${envNote}`;
  }

  private get oauthFile(): string { return path.join(path.dirname(this.authFile), "oauth.json"); }
  unavailableMessage(): string {
    const definition = this.registry.get(this.active.provider);
    const missing = [this.active.model === undefined ? "/model MODEL" : undefined,
      definition.requiresBaseURL && this.active.baseURL === undefined ? "/endpoint URL" : undefined]
      .filter(Boolean).join(" and ");
    return missing ? `Configure ${this.active.provider} with ${missing}.`
      : `No API key for ${this.active.provider}. Run /login or use /model to switch.`;
  }

  describe(): string {
    const current = `${this.active.provider} / ${this.active.model ?? "model needed"}`;
    const entries = this.registry.ids().map((id) => {
      const definition = this.registry.get(id);
      const model = this.choices.get(id)?.model ?? firstValue(this.environment, definition.modelEnvKeys)
        ?? definition.defaultModel ?? "model required";
      const configuredURL = this.choices.get(id)?.baseURL ?? firstValue(this.environment, definition.baseUrlEnvKeys)
        ?? definition.defaultBaseURL;
      const url = definition.requiresBaseURL && configuredURL === undefined ? ", base URL required" : "";
      return `  ${id === this.active.provider ? "●" : " "} ${id.padEnd(18)}${model}${url}`;
    });
    return `Current: ${current}${this.llm.ready ? " · ready" : " · setup needed"}\n${entries.join("\n")}\nUse /model PROVIDER/MODEL to switch, /endpoint URL for a custom endpoint, and /login for credentials.\n`;
  }

  async select(argument: string, mode?: "switch" | "setup"): Promise<ProviderSelection> {
    const id = argument.trim();
    if (!this.registry.has(id)) {
      return { ok: false, message: "Unknown Provider. Use /model to choose a provider and model.\n" };
    }
    return this.configure(id, undefined, undefined, mode);
  }

  async changeModel(model: string, mode?: "switch" | "setup"): Promise<ProviderSelection> {
    const value = model.trim();
    if (value.length === 0 || /\s/.test(value)) {
      return { ok: false, message: "Use /model MODEL or /model PROVIDER/MODEL.\n" };
    }
    return this.configure(this.active.provider, value, this.active.baseURL, mode);
  }

  async selectModel(spec: string, mode: "switch" | "setup" = "switch"): Promise<ProviderSelection> {
    const value = spec.trim();
    if (value.length === 0 || /\s/.test(value)) {
      return { ok: false, message: "Use /model MODEL or /model PROVIDER/MODEL.\n" };
    }
    const slashIndex = value.indexOf("/");
    if (slashIndex > 0) {
      const candidateProvider = value.slice(0, slashIndex);
      const candidateModel = value.slice(slashIndex + 1);
      if (this.registry.has(candidateProvider)) {
        if (candidateModel.length === 0) {
          return { ok: false, message: "Use /model PROVIDER/MODEL (model id cannot be empty).\n" };
        }
        return this.configure(candidateProvider, candidateModel, undefined, mode);
      }
    }
    return this.configure(this.active.provider, value, this.active.baseURL, mode);
  }

  async changeEndpoint(baseURL: string, mode?: "switch" | "setup"): Promise<ProviderSelection> {
    const value = baseURL.trim();
    if (!this.registry.get(this.active.provider).requiresBaseURL) {
      return { ok: false, message: "The current Provider has a built-in endpoint. Switch to openai-compatible first.\n" };
    }
    if (!isHttpEndpoint(value)) {
      return { ok: false, message: "Use /endpoint with an http:// or https:// URL.\n" };
    }
    return this.configure(this.active.provider, this.active.model, value, mode);
  }

  async submit(apiKey: string): Promise<string | undefined> {
    const result = await this.submitForProvider(this.active.provider, apiKey);
    return result.error;
  }

  async submitForProvider(providerId: string, apiKey: string): Promise<CredentialSubmitResult> {
    const id = providerId.trim();
    if (!this.registry.has(id)) {
      return { error: `Unknown Provider: ${id}.` };
    }
    const envVar = this.activeEnvKey(id);
    const warning = envVar === undefined
      ? undefined
      : `Note: ${envVar} is set in your environment and takes precedence over auth.json after restarts or model switches.`;

    if (id !== this.active.provider) {
      try {
        await writeApiKey(id, apiKey, this.authFile);
      } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
      if (id === "openai" || id === "xai") this.oauthModes.delete(id);
      return { ...(warning === undefined ? {} : { warning }) };
    }

    const definition = this.registry.get(id);
    if (this.active.model === undefined || (definition.requiresBaseURL && this.active.baseURL === undefined)) {
      try {
        await writeApiKey(id, apiKey, this.authFile);
      } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
      if (id === "openai" || id === "xai") this.oauthModes.delete(id);
      if (id === this.options.provider) this.ignoreStartupKey = true;
      this.llm.clear(`Configure ${id} before using its API key.`);
      this.activeAuthSummary = envVar === undefined
        ? `auth.json (${maskSecret(apiKey)})`
        : `env (${envVar})`;
      return { ...(warning === undefined ? {} : { warning }) };
    }

    const nextOptions = this.clientOptions(this.active, apiKey);
    let client;
    try {
      client = await createConfiguredClient(nextOptions, this.registry, new CredentialResolver([
        new RuntimeCredentialSource(apiKey),
      ]));
    } catch (error: unknown) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (typeof client === "string") return { error: client };
    try {
      await writeApiKey(id, apiKey, this.authFile);
    } catch (error: unknown) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (id === "openai" || id === "xai") this.oauthModes.delete(id);
    if (id === this.options.provider) this.ignoreStartupKey = true;
    this.llm.set(client);
    this.activeAuthSummary = `auth.json (${maskSecret(apiKey)})`;
    return { ...(warning === undefined ? {} : { warning }) };
  }

  private async configure(
    id: string,
    requestedModel?: string,
    requestedBaseURL?: string,
    mode: "switch" | "setup" = "switch",
  ): Promise<ProviderSelection> {
    const definition = this.registry.get(id);
    const previous = this.choices.get(id);
    const model = requestedModel ?? previous?.model ?? firstValue(this.environment, definition.modelEnvKeys)
      ?? definition.defaultModel;
    const baseURL = requestedBaseURL ?? previous?.baseURL ?? firstValue(this.environment, definition.baseUrlEnvKeys)
      ?? definition.defaultBaseURL;
    const choice: Choice = { provider: id, model, ...(baseURL === undefined ? {} : { baseURL }) };
    if (model === undefined || (definition.requiresBaseURL && baseURL === undefined)) {
      this.active = choice;
      this.choices.set(id, choice);
      const missing = [model === undefined ? "/model MODEL" : undefined,
        definition.requiresBaseURL && baseURL === undefined ? "/endpoint URL" : undefined].filter(Boolean).join(" and ");
      this.llm.clear(`Configure ${id} with ${missing}.`);
      await this.refreshAuthSummary();
      return { ok: true, message: mode === "setup" ? "" : `Selected ${id}. Set ${missing} to continue.\n` };
    }
    if ((id === "openai" || id === "xai") && this.oauthModes.has(id)) {
      if (id === "xai" && baseURL !== undefined && baseURL !== "https://api.x.ai/v1") {
        return { ok: false, message: "xAI subscription OAuth cannot be used with a custom endpoint.\n" };
      }
      this.active = choice;
      this.choices.set(id, choice);
      this.llm.set(new OAuthRefreshingLLMClient(id, model, this.oauthFile));
      this.activeAuthSummary = "OAuth subscription";
      return { ok: true, message: `Selected ${id} subscription / ${model}.\n` };
    }
    let client;
    try {
      client = await createConfiguredClient(this.clientOptions(choice), this.registry, this.credentialResolver(id), this.oauthFile);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Could not select ${id}: ${message}\n` };
    }
    const credentialError = typeof client === "string" && !client.startsWith(`No API key for ${id}.`)
      ? client.trim() : undefined;
    if (credentialError !== undefined && mode === "switch") {
      return { ok: false, message: `Could not select ${id}: ${credentialError}\n` };
    }
    this.active = choice;
    this.choices.set(id, choice);
    if (typeof client === "string") {
      const guidance = credentialError ?? `API key needed for ${id}.`;
      this.llm.clear(guidance);
      await this.refreshAuthSummary();
      if (mode === "setup") return { ok: true, message: credentialError === undefined ? "" : `${credentialError}\n` };
      return { ok: true, message: `Selected ${id} / ${model}. ${guidance}\n` };
    }
    this.llm.set(client);
    await this.refreshAuthSummary();
    return { ok: true, message: `Selected ${id} / ${model}. Ready for your next prompt.\n` };
  }

  mainTarget(): string | undefined {
    if (!this.model) return undefined;
    const base = this.active.baseURL ?? this.registry.get(this.provider).defaultBaseURL;
    if (!base) return undefined;
    const origin = this.provider === "openai" && process.env.OPENAI_BASE_URL && this.authSummary !== "OAuth subscription"
      ? new URL(process.env.OPENAI_BASE_URL).origin : new URL(base).origin;
    return this.provider + "/" + this.model + " (" + origin + ")";
  }

  /** Resolve locally. OAuth refresh and inference wait for approval. Never mutate the active proxy. */
  async guestTarget(id: string, model: string): Promise<GuestTarget | undefined> {
    const definition = this.registry.get(id);
    const baseURL = this.choices.get(id)?.baseURL ?? firstValue(this.environment, definition.baseUrlEnvKeys)
      ?? definition.defaultBaseURL;
    if (!baseURL || !isHttpEndpoint(baseURL)) return undefined;
    const origin = new URL(baseURL).origin;
    const budget = new ContextManager({ contextWindow: this.options.contextWindow }).budget;
    const subscription = id === "openai" || id === "xai";
    const credential = subscription && this.oauthModes.has(id)
      ? undefined : await this.credentialResolver(id).resolve(definition);
    if (credential) {
      // The OpenAI SDK otherwise silently picks up the compatible provider's endpoint.
      if (id === "openai" && process.env.OPENAI_BASE_URL && process.env.OPENAI_BASE_URL !== baseURL) return undefined;
      const client = definition.createClient({ model, baseURL, apiKey: credential.apiKey });
      return { origin, budget, client };
    }
    if (!subscription || baseURL !== definition.defaultBaseURL) return undefined;
    if (!(await readOAuthCredentials(this.oauthFile)).some(entry => entry.provider === id)) return undefined;
    return { origin, budget, client: new OAuthRefreshingLLMClient(id, model, this.oauthFile) };
  }

  private credentialResolver(id: string): CredentialResolver {
    const credentialEnvironment = this.credentialEnvironment(id);
    return new CredentialResolver([
      new RuntimeCredentialSource(id === this.options.provider && !this.ignoreStartupKey ? this.options.apiKey : undefined),
      new EnvCredentialSource(credentialEnvironment),
      new FileCredentialSource(this.authFile),
    ]);
  }

  private clientOptions(choice: Choice, apiKey?: string): CliOptions {
    const { apiKey: _startupKey, model: _startupModel, baseURL: _startupURL, ...rest } = this.options;
    return {
      ...rest,
      provider: choice.provider,
      ...(choice.model === undefined ? {} : { model: choice.model }),
      ...(choice.baseURL === undefined ? {} : { baseURL: choice.baseURL }),
      ...(apiKey === undefined ? {} : { apiKey }),
    };
  }
}

function isHttpEndpoint(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
