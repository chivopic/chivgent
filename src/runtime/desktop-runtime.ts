import type { CliOptions } from "../cli-options.js";
import { DEFAULT_MAX_TURNS } from "../turn-limits.js";
import { DEFAULT_CONTEXT_WINDOW, type AppliedCompaction } from "../context/context-manager.js";
import { createLocalSession } from "../cli-runtime.js";
import { CredentialResolver } from "../auth/credentials.js";
import { EnvCredentialSource } from "../auth/env-credentials.js";
import { FileCredentialSource, defaultAuthFile } from "../auth/file-credentials.js";
import { RetryingLLMClient } from "../retry.js";
import { createAutomaticWebSearchBackend } from "../providers/automatic-web-search.js";
import { defaultProviderRegistry } from "../providers/registry.js";
import { RuntimeCredentialSource } from "../auth/runtime-credentials.js";
import type { Message } from "../messages.js";
import { PermissionPolicy, type PermissionMode, type PermissionApproval } from "../permissions.js";

export interface DesktopRuntimeConfig {
  readonly cwd: string;
  readonly provider?: string;
  readonly model?: string;
  /** Desktop-local profile credential, lower priority than environment and auth.json. */
  readonly desktopApiKey?: string;
  readonly importedDeepSeekKey?: string;
  readonly baseURL?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly authFile?: string;
  readonly messages?: readonly Message[];
  readonly compaction?: AppliedCompaction;
  readonly permissionMode?: "read-only" | PermissionMode;
  readonly approval?: PermissionApproval;
  readonly createClient?: (config: { apiKey: string; model: string; baseURL?: string }) => import("../llm.js").LLMClient;
}

type DesktopProviderOptions = Pick<DesktopRuntimeConfig, "provider" | "model" | "desktopApiKey" | "importedDeepSeekKey" | "baseURL" | "environment" | "authFile">;

export class DesktopProviderNotConfigured extends Error {}

export async function resolveDesktopProvider(config: DesktopProviderOptions) {
  const environment = config.environment ?? process.env;
  const registry = defaultProviderRegistry;
  const provider = config.provider ?? environment.CHIVGENT_PROVIDER ?? "openai";
  const definition = registry.get(provider);
  const model = config.model ?? first(environment, definition.modelEnvKeys) ?? definition.defaultModel;
  if (model === undefined || model.length === 0) {
    throw new DesktopProviderNotConfigured(`需要为 ${provider} 配置模型名称。`);
  }
  return { ...await resolveDesktopProviderConnection({ ...config, provider }), model };
}

export async function resolveDesktopProviderConnection(config: Omit<DesktopProviderOptions, "model">, apiKey?: string) {
  const environment = config.environment ?? process.env;
  const provider = config.provider ?? environment.CHIVGENT_PROVIDER ?? "openai";
  const definition = defaultProviderRegistry.get(provider);
  const baseURL = first(environment, definition.baseUrlEnvKeys) ?? config.baseURL ?? definition.defaultBaseURL;
  if (definition.requiresBaseURL && baseURL === undefined) {
    throw new DesktopProviderNotConfigured(`${definition.baseUrlEnvKeys.join(" 或 ")} 需要配置。`);
  }
  const credentialEnvironment = { ...environment };
  // Both Providers declare OPENAI_API_KEY, but they can target different
  // origins. Use the shared environment key only for its startup Provider;
  // after switching, use the destination Provider's own auth.json entry.
  const startupProvider = environment.CHIVGENT_PROVIDER ?? "openai";
  if ((provider === "openai-compatible" || provider === "openai") && provider !== startupProvider) {
    delete credentialEnvironment.OPENAI_API_KEY;
  }
  const credential = await new CredentialResolver([
    new RuntimeCredentialSource(apiKey),
    new RuntimeCredentialSource(provider === "deepseek" ? config.importedDeepSeekKey : undefined),
    new EnvCredentialSource(credentialEnvironment),
    new FileCredentialSource(config.authFile ?? defaultAuthFile(environment)),
    new RuntimeCredentialSource(config.desktopApiKey),
  ]).resolve(definition);
  if (credential === undefined) {
    throw new DesktopProviderNotConfigured(`尚未配置 ${provider} API key。请设置 ${definition.envKeys.join(" 或 ")}，或在 CLI 的 auth.json 中配置。`);
  }
  return { provider, definition, credential, baseURL };
}

export async function createDesktopSession(config: DesktopRuntimeConfig) {
  const { provider, definition, credential, model, baseURL } = await resolveDesktopProvider(config);
  const webSearchBackend = createAutomaticWebSearchBackend(provider, baseURL, credential.apiKey);
  const llm = new RetryingLLMClient(config.createClient === undefined
    ? definition.createClient({ apiKey: credential.apiKey, model, ...(baseURL === undefined ? {} : { baseURL }) })
    : config.createClient({ apiKey: credential.apiKey, model, ...(baseURL === undefined ? {} : { baseURL }) }));
  const options = {
    provider, model, ...(baseURL === undefined ? {} : { baseURL }),
    maxTurns: DEFAULT_MAX_TURNS, stream: true, quiet: true, json: false, session: false,
    continueSession: false, listSessions: false, allowWrites: false, allowShell: false,
    approveAllShell: false, shellBackend: "auto", shellNetwork: false, tui: false, simple: false,
    extensions: false, listExtensions: false, forgetTrust: false, serve: false,
    listServers: false, contextWindow: DEFAULT_CONTEXT_WINDOW,
    compaction: true, help: false, version: false,
  } satisfies CliOptions;
  const session = createLocalSession({
    options, cwd: config.cwd, llm,
    ...(webSearchBackend === undefined ? {} : { automaticWebSearch: () => webSearchBackend }),
    ...(config.permissionMode === undefined || config.permissionMode === "read-only" ? {} : {
      permissionPolicy: new PermissionPolicy(config.permissionMode, config.approval),
      allowShellForPolicy: false,
    }),
    restored: { resumed: false, messages: config.messages,
      ...(config.compaction === undefined ? {} : { compaction: config.compaction }) },
  });
  return { session, provider, model, baseURL, webSearch: session.toolNames.includes("web_search") };
}

function first(environment: NodeJS.ProcessEnv, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = environment[key];
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}
