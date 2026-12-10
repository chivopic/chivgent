import type { LLMClient } from "../llm.js";
import { OpenAIClient } from "./openai.js";
import { OpenAICompatibleChatClient } from "./openai-compatible-chat.js";
import { DEEPSEEK_BASE_URL, DeepSeekChatClient } from "./deepseek.js";

export interface ProviderClientConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly baseURL?: string;
  readonly fetch?: typeof fetch;
}

export interface ProviderDefinition {
  readonly id: string;
  /** Environment variables searched in order for this Provider's API key. */
  readonly envKeys: readonly string[];
  /** Environment variables searched in order for a default model. */
  readonly modelEnvKeys: readonly string[];
  /** Used when neither --model nor an environment variable supplies one. */
  readonly defaultModel?: string;
  /** Curated models surfaced in the interactive /model picker and completions. */
  readonly suggestedModels?: readonly string[];
  /** Environment variables searched in order for a base URL override. */
  readonly baseUrlEnvKeys: readonly string[];
  readonly defaultBaseURL?: string;
  /** True when the Provider cannot be configured without an explicit model. */
  readonly requiresModel: boolean;
  /** True when the Provider cannot be configured without an explicit base URL. */
  readonly requiresBaseURL: boolean;
  createClient(config: ProviderClientConfig): LLMClient;
  createOAuthClient?(config: ProviderClientConfig): LLMClient;
}

/**
 * Most Providers speak OpenAI-compatible Chat Completions and differ only by
 * base URL, so they are declared rather than implemented.
 */
function compatibleProvider(definition: {
  readonly id: string;
  readonly envKeys: readonly string[];
  readonly modelEnvKeys: readonly string[];
  readonly defaultBaseURL: string;
  readonly defaultModel?: string;
  readonly suggestedModels?: readonly string[];
}): ProviderDefinition {
  return {
    id: definition.id,
    envKeys: definition.envKeys,
    modelEnvKeys: definition.modelEnvKeys,
    ...(definition.defaultModel === undefined
      ? {}
      : { defaultModel: definition.defaultModel }),
    ...(definition.suggestedModels === undefined
      ? {}
      : { suggestedModels: definition.suggestedModels }),
    baseUrlEnvKeys: [],
    defaultBaseURL: definition.defaultBaseURL,
    requiresModel: definition.defaultModel === undefined,
    requiresBaseURL: false,
    createClient: ({ apiKey, model, baseURL, fetch }) =>
      new OpenAICompatibleChatClient({
        apiKey,
        model,
        baseURL: baseURL ?? definition.defaultBaseURL,
        continuationTag: `${definition.id}-chat`,
        ...(fetch === undefined ? {} : { fetch }),
      }),
  };
}

export const BUILTIN_PROVIDERS: readonly ProviderDefinition[] = [
  {
    id: "openai",
    envKeys: ["OPENAI_API_KEY"],
    modelEnvKeys: ["OPENAI_MODEL"],
    defaultModel: "gpt-5.6",
    suggestedModels: ["gpt-5.6", "gpt-5.4", "gpt-5.4-mini", "gpt-4.1", "o3"],
    baseUrlEnvKeys: [],
    defaultBaseURL: "https://api.openai.com/v1",
    requiresModel: false,
    requiresBaseURL: false,
    createClient: ({ apiKey, model }) => new OpenAIClient({ apiKey, model }),
    createOAuthClient: ({ apiKey, model }) => new OpenAIClient({ apiKey, model, oauth: true }),
  },
  {
    id: "deepseek",
    envKeys: ["DEEPSEEK_API_KEY"],
    modelEnvKeys: ["DEEPSEEK_MODEL"],
    defaultModel: "deepseek-flash",
    suggestedModels: ["deepseek-flash", "deepseek-chat", "deepseek-reasoner"],
    baseUrlEnvKeys: [],
    defaultBaseURL: DEEPSEEK_BASE_URL,
    requiresModel: false,
    requiresBaseURL: false,
    createClient: ({ apiKey, model, baseURL }) =>
      new DeepSeekChatClient({
        apiKey,
        model,
        ...(baseURL === undefined ? {} : { baseURL }),
      }),
  },
  {
    id: "openai-compatible",
    envKeys: ["OPENAI_API_KEY"],
    modelEnvKeys: ["OPENAI_MODEL"],
    baseUrlEnvKeys: ["OPENAI_BASE_URL"],
    requiresModel: true,
    requiresBaseURL: true,
    createClient: ({ apiKey, model, baseURL }) => {
      if (baseURL === undefined) {
        throw new TypeError("OpenAI-compatible Provider requires a base URL.");
      }
      return new OpenAICompatibleChatClient({
        apiKey,
        model,
        baseURL,
        continuationTag: "openai-compatible-chat",
      });
    },
  },
  compatibleProvider({
    id: "openrouter",
    envKeys: ["OPENROUTER_API_KEY"],
    modelEnvKeys: ["OPENROUTER_MODEL"],
    defaultBaseURL: "https://openrouter.ai/api/v1",
    suggestedModels: ["anthropic/claude-sonnet-4", "openai/gpt-5.4", "deepseek/deepseek-chat", "google/gemini-2.5-pro"],
  }),
  compatibleProvider({
    id: "groq",
    envKeys: ["GROQ_API_KEY"],
    modelEnvKeys: ["GROQ_MODEL"],
    defaultBaseURL: "https://api.groq.com/openai/v1",
    suggestedModels: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "qwen/qwen3-32b"],
  }),
  compatibleProvider({
    id: "xai",
    envKeys: ["XAI_API_KEY"],
    modelEnvKeys: ["XAI_MODEL"],
    defaultBaseURL: "https://api.x.ai/v1",
    suggestedModels: ["grok-4", "grok-3", "grok-3-mini"],
  }),
  compatibleProvider({
    id: "moonshot",
    envKeys: ["MOONSHOT_API_KEY"],
    modelEnvKeys: ["MOONSHOT_MODEL"],
    defaultBaseURL: "https://api.moonshot.cn/v1",
    suggestedModels: ["kimi-k2.5", "kimi-k2-thinking", "moonshot-v1-128k"],
  }),
];
