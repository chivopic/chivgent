import { createHash, randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import type { Agent } from "@chivgent/agent.ts";
import type { AgentEvent } from "@chivgent/events.ts";
import type { Message } from "@chivgent/messages.ts";
import type { AppliedCompaction } from "@chivgent/context/context-manager.ts";
import type { PermissionMode, PermissionApproval } from "@chivgent/permissions.ts";
import { ApprovalBroker } from "./approval-broker.js";
import {
  archiveProjectSessionEntry,
  createInitialProjectSessions,
  createProjectSessionEntry,
  defaultProjectSessionId,
  DesktopHistory,
  loadProjectSessions,
  readLastProject,
  renameProjectSessionEntry,
  saveLastProject,
  saveProjectSessions,
  selectProjectSessionEntry,
  toPublicSessionSummaries,
  touchProjectSessionEntry,
  type DesktopApprovalHistoryEvent,
  type HistoryEvent,
  type LoadedHistory,
  type ProjectSessionsIndex,
} from "./history.js";
import { readWorkspaceReview } from "./workspace-review.js";
import {
  acceptedRequestLimit,
  DESKTOP_PROTOCOL_VERSION,
  HOST_CAPABILITIES,
  requestReplayWindowMs,
  retiredRequestLimit,
  validateMainToHost,
  type ArchiveSessionRequest,
  type CreateSessionRequest,
  type HostToMain,
  type InitializedMessage,
  type ListModelsRequest,
  type RenameSessionRequest,
  type SaveProviderProfileRequest,
  type StartRequest,
  type SwitchSessionRequest,
  type ApprovalRespondRequest,
} from "../protocol/messages.js";
import { DesktopProviderConfig, type DesktopProviderProfile } from "./provider-config.js";
import { readProviderAvailability, validateDeepSeekKey } from "./providers.js";
import type { DeepSeekCredentialCodec } from "../protocol/credentials.js";
import { DesktopProviderNotConfigured, resolveDesktopProvider, resolveDesktopProviderConnection } from "@chivgent/runtime/desktop-runtime.ts";
import { modelListEndpoint } from "@chivgent/providers/model-list-contract.ts";
import { fetchProviderModels, ProviderModelsError } from "@chivgent/providers/models.ts";

export type AcceptedStartStatus = "running" | "completed" | "interrupted" | "unknown";

export interface AcceptedStart {
  readonly requestId: string;
  readonly runId: string;
  readonly prompt: string;
  readonly projectPath?: string;
  readonly sessionId: string;
  readonly provider?: string;
  readonly model?: string;
  readonly permissionMode?: "read-only" | "ask-first" | "workspace";
  readonly fingerprint: string;
  readonly acceptedAt: number;
  status: AcceptedStartStatus;
  finishedAt?: number;
}

export interface HostServiceOptions {
  readonly send: (message: HostToMain) => void;
  readonly createAgent: (onEvent: (event: AgentEvent) => void, projectPath?: string) => Agent;
  readonly defaultProvider?: string;
  readonly compatibleBaseURL?: string;
  readonly createSession?: SessionFactory;
  readonly createId?: () => string;
  readonly historyDirectory?: string;
  readonly providerConfigDirectory?: string;
  readonly deepSeekCredentialCodec?: DeepSeekCredentialCodec;
  readonly providerEnvironment?: NodeJS.ProcessEnv;
  readonly permissionMode?: "read-only" | "ask-first" | "workspace";
  readonly maxAcceptedRequests?: number;
  readonly maxRetiredRequests?: number;
  readonly requestReplayWindowMs?: number;
  readonly now?: () => number;
}

export interface RuntimeSession {
  readonly messages: readonly Message[];
  readonly compactionCheckpoint?: AppliedCompaction;
  prompt(text: string, options: { signal: AbortSignal }): Promise<unknown>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  close?(): Promise<void>;
}

export interface RuntimeSessionResult {
  readonly session: RuntimeSession;
  readonly provider: string;
  readonly model: string;
  readonly baseURL?: string;
  readonly webSearch?: boolean;
}

export type SessionFactory = (
  cwd: string,
  provider: string | undefined,
  model: string | undefined,
  messages: readonly Message[] | undefined,
  compaction: AppliedCompaction | undefined,
  permissionMode: PermissionMode | undefined,
  approval: PermissionApproval | undefined,
  profile?: DesktopProviderProfile,
) => Promise<RuntimeSessionResult>;

/**
 * Owns one active run and its current project session. The Agent is the only
 * thing that decides completion; this class correlates requestId, runId, and sequence.
 */
export class HostService {
  readonly instanceId: string;
  private readonly send: (message: HostToMain) => void;
  private readonly createAgent: HostServiceOptions["createAgent"];
  private readonly createSession: HostServiceOptions["createSession"];
  private readonly createId: () => string;
  private readonly defaultProvider: string;
  private readonly compatibleBaseURL: string | undefined;
  private readonly accepted = new Map<string, AcceptedStart>();
  private readonly retired = new Map<string, string>();
  private readonly maxAcceptedRequests: number;
  private readonly maxRetiredRequests: number;
  private readonly replayWindowMs: number;
  private readonly now: () => number;
  private active: ActiveRun | undefined;
  private sequence = 0;
  private closed = false;
  private projectPath: string | undefined;
  private session: RuntimeSessionResult | undefined;
  private sessionConfigKey: string | undefined;
  private cachedMessages: readonly Message[] | undefined;
  private cachedCompaction: AppliedCompaction | undefined;
  private readonly historyDirectory: string | undefined;
  private readonly providerConfig: DesktopProviderConfig | undefined;
  private readonly deepSeekSetupEnabled: boolean;
  private readonly providerEnvironment: NodeJS.ProcessEnv;
  private providerVersion = 0;
  private providerConnection: Promise<void> | undefined;
  private history: DesktopHistory | undefined;
  private loadedHistory: LoadedHistory | undefined;
  private projectSessions: ProjectSessionsIndex | undefined;
  private activeSessionId: string | undefined;
  private timelineEvents: HistoryEvent[] = [];
  private historyNotice: string | undefined;
  private approvalBroker: ApprovalBroker | undefined;
  private pendingApprovals = new Map<string, { runId: string; action: string; context: string }>();
  private journalFailed = false;
  private readonly permissionMode: "read-only" | "ask-first" | "workspace";

  constructor(options: HostServiceOptions) {
    this.send = options.send;
    this.createAgent = options.createAgent;
    this.createSession = options.createSession;
    this.createId = options.createId ?? (() => randomBytes(8).toString("hex"));
    this.historyDirectory = options.historyDirectory;
    this.providerConfig = options.providerConfigDirectory === undefined ? undefined : new DesktopProviderConfig(options.providerConfigDirectory, options.deepSeekCredentialCodec);
    this.deepSeekSetupEnabled = options.deepSeekCredentialCodec !== undefined;
    this.providerEnvironment = options.providerEnvironment ?? process.env;
    this.permissionMode = options.permissionMode ?? "read-only";
    this.defaultProvider = options.defaultProvider || "openai";
    this.compatibleBaseURL = safeEndpoint(options.compatibleBaseURL);
    this.maxAcceptedRequests = normalizePositiveInt(options.maxAcceptedRequests, acceptedRequestLimit());
    this.maxRetiredRequests = normalizeNonNegativeInt(options.maxRetiredRequests, retiredRequestLimit());
    this.replayWindowMs = normalizeNonNegativeInt(options.requestReplayWindowMs, requestReplayWindowMs());
    this.now = options.now ?? (() => Date.now());
    this.instanceId = `host-${this.createId()}`;
  }

  handle(value: unknown): void {
    if (this.closed) {
      return;
    }
    const request = validateMainToHost(value);
    if (typeof request === "string") {
      const requestId = readRequestId(value);
      this.send({
        type: "error",
        ...(requestId === undefined ? {} : { requestId }),
        code: "bad_request",
        message: request,
      });
      return;
    }
    switch (request.type) {
      case "initialize":
        this.restoreLastProject();
        if (this.providerConfig !== undefined && this.deepSeekSetupEnabled) {
          void this.initializeProviders(request.requestId, this.providerConfig);
        } else {
          this.sendInitialization(request.requestId);
        }
        return;
      case "connect-deepseek":
        this.connectDeepSeek(request.requestId, request.apiKey);
        return;
      case "start":
        this.start(request);
        return;
      case "select-project":
        void this.selectProject(request.requestId, request.path);
        return;
      case "create-session":
        void this.createSessionEntry(request);
        return;
      case "switch-session":
        void this.switchSessionEntry(request);
        return;
      case "rename-session":
        this.renameSessionEntry(request);
        return;
      case "archive-session":
        void this.archiveSessionEntry(request);
        return;
      case "save-provider-profile":
        void this.saveProviderProfile(request);
        return;
      case "list-models":
        void this.listModels(request);
        return;
      case "interrupt":
        this.interrupt(request.requestId, request.runId);
        return;
      case "approval-respond":
        this.respondApproval(request);
        return;
      case "workspace-review":
        void this.reviewWorkspace(request.requestId, request.projectPath);
        return;
      case "shutdown":
        void this.shutdown(request.requestId);
        return;
    }
  }

  private async initializeProviders(requestId: string, config: DesktopProviderConfig): Promise<void> {
    await this.providerConnection;
    const version = this.providerVersion;
    const status = await readProviderAvailability(config, this.providerEnvironment, this.defaultProvider);
    if (this.closed) return;
    if (version !== this.providerVersion || this.providerConnection !== undefined) {
      await this.initializeProviders(requestId, config);
      return;
    }
    this.sendInitialization(requestId, status);
  }

  private async listModels({ requestId, provider, apiKey, baseURL }: ListModelsRequest): Promise<void> {
    try {
      // A complete form can be tested even if its on-disk profile is unreadable.
      const needsProfile = apiKey === undefined || (provider === "openai-compatible" && baseURL === undefined);
      const profile = needsProfile ? await this.providerConfig?.readProvider(provider) : undefined;
      const connection = await resolveDesktopProviderConnection({
        provider, environment: this.providerEnvironment,
        baseURL: apiKey === undefined ? profile?.baseURL : baseURL ?? profile?.baseURL,
        desktopApiKey: profile?.apiKey,
        importedDeepSeekKey: profile?.encrypted ? profile.apiKey : undefined,
      }, apiKey);
      if (apiKey === undefined && baseURL !== undefined && modelListEndpoint(baseURL) !== modelListEndpoint(connection.baseURL)) {
        this.send({ type: "error", requestId, code: "endpoint_key_required", message: "请为新的 endpoint 输入 API key 后再获取模型。" });
        return;
      }
      const models = await fetchProviderModels({ provider, apiKey: connection.credential.apiKey, baseURL: baseURL ?? connection.baseURL });
      if (!this.closed) this.send({ type: "models-listed", requestId, provider, models });
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof ProviderModelsError || error instanceof DesktopProviderNotConfigured
        ? error.message
        : "无法读取 Provider 配置。请检查凭证或输入 API key 后重试。";
      this.send({ type: "error", requestId, code: "models_unavailable", message });
    }
  }

  private sendInitialization(requestId: string, status?: Awaited<ReturnType<typeof readProviderAvailability>>): void {
    const profiles = this.providerConfig?.statusSync();
    const notice = profiles?.notice ?? (status?.warning ? "部分模型配置无法读取，请检查本地凭证。" : undefined);
    const snapshot = this.snapshot();
    const message: InitializedMessage = {
      type: "initialized",
      requestId,
      protocolVersion: DESKTOP_PROTOCOL_VERSION,
      hostInstanceId: this.instanceId,
      capabilities: [...HOST_CAPABILITIES, this.createSession === undefined ? "demo-agent" : "real-agent"],
      defaultProvider: status?.defaultProvider ?? this.defaultProvider,
      ...(status === undefined ? {} : { readyProviders: status.readyProviders, webSearchProviders: status.webSearchProviders }),
      ...(this.compatibleBaseURL === undefined ? {} : { compatibleBaseURL: this.compatibleBaseURL }),
      ...(profiles === undefined ? {} : { providerProfiles: profiles.profiles }),
      ...(notice === undefined ? {} : { providerConfigNotice: notice }),
      ...(this.historyNotice === undefined ? {} : { historyNotice: this.historyNotice }),
      ...(this.projectSessions === undefined ? {} : { sessions: toPublicSessionSummaries(this.projectSessions) }),
      ...(snapshot === undefined ? {} : { snapshot }),
    };
    this.send(message);
  }

  private connectDeepSeek(requestId: string, apiKey: string): void {
    if (this.providerConfig === undefined || !this.deepSeekSetupEnabled) {
      this.send({ type: "error", requestId, code: "unsupported", message: "当前模式无法连接 DeepSeek。" });
      return;
    }
    if (this.active !== undefined || this.providerConnection !== undefined) {
      this.send({ type: "error", requestId, code: "busy", message: "请等待当前操作结束后再连接 DeepSeek。" });
      return;
    }
    const config = this.providerConfig;
    this.providerConnection = (async () => {
      const failure = await validateDeepSeekKey(apiKey);
      if (failure !== undefined) {
        this.send({ type: "error", requestId, code: failure.code, message: failure.message });
        return;
      }
      if (this.closed) return;
      const { model } = await resolveDesktopProvider({
        provider: "deepseek", environment: this.providerEnvironment, importedDeepSeekKey: apiKey,
      });
      const profile = await config.save({ type: "save-provider-profile", requestId, provider: "deepseek", model, apiKey });
      this.providerVersion += 1;
      this.send({ type: "provider-profile-saved", requestId, profile });
    })().catch(() => {
      this.send({ type: "error", requestId, code: "save_failed", message: "无法保存 DeepSeek API Key，请检查系统钥匙串和桌面应用的数据目录。" });
    }).finally(() => { this.providerConnection = undefined; });
  }

  async shutdown(requestId = "shutdown"): Promise<void> {
    this.closed = true;
    const active = this.active;
    if (active !== undefined) {
      this.cancelPendingApprovals();
      active.controller.abort();
      await Promise.race([
        active.done,
        wait(1_500),
      ]);
    }
    this.history?.close();
    await closeRuntimeSession(this.session);
    this.session = undefined;
    this.send({ type: "shutdown_ack", requestId });
  }

  private start(request: StartRequest): void {
    const now = this.now();
    const currentSessionId = this.sessionId();
    const fingerprint = requestFingerprint(request, this.projectPath, currentSessionId);
    const previous = this.accepted.get(request.requestId);
    if (previous !== undefined) {
      if (
        previous.fingerprint !== fingerprint ||
        previous.prompt !== request.prompt ||
        previous.projectPath !== this.projectPath ||
        previous.sessionId !== currentSessionId ||
        previous.provider !== request.provider ||
        previous.model !== request.model ||
        previous.permissionMode !== request.permissionMode
      ) {
        this.send({
          type: "error",
          requestId: request.requestId,
          code: "request_conflict",
          message: "This requestId was already accepted with a different prompt.",
        });
        return;
      }
      if (this.isReplayExpired(previous, now)) {
        if (this.retired.size < this.maxRetiredRequests) {
          this.retireAccepted(previous);
        }
        this.send({
          type: "error",
          requestId: request.requestId,
          code: "request_expired",
          message: "This requestId is outside the deduplication retry window. Check session status before submitting a new request.",
        });
        return;
      }
      this.send({
        type: "started",
        requestId: request.requestId,
        runId: previous.runId,
        replayed: true,
      });
      return;
    }
    const retiredFingerprint = this.retired.get(hashRequestId(request.requestId));
    if (retiredFingerprint !== undefined) {
      if (retiredFingerprint !== fingerprint) {
        this.send({
          type: "error",
          requestId: request.requestId,
          code: "request_conflict",
          message: "This requestId was already accepted with a different prompt.",
        });
        return;
      }
      this.send({
        type: "error",
        requestId: request.requestId,
        code: "request_expired",
        message: "This requestId is outside the deduplication retry window. Check session status before submitting a new request.",
      });
      return;
    }
    if (this.active !== undefined || this.providerConnection !== undefined) {
      this.send({
        type: "error",
        requestId: request.requestId,
        code: "busy",
        message: this.active === undefined ? "请等待模型连接完成后再发送。" : "A run is already in progress.",
      });
      return;
    }
    if (this.createSession !== undefined && this.projectPath === undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "project_required", message: "请先选择项目目录。" });
      return;
    }
    this.reclaimSettledRequests(now);
    if (this.accepted.size >= this.maxAcceptedRequests) {
      this.send({
        type: "error",
        requestId: request.requestId,
        code: "request_log_full",
        message: "The host cannot safely track another start request until it restarts.",
      });
      return;
    }

    const runId = `run-${this.createId()}`;
    const accepted: AcceptedStart = {
      requestId: request.requestId,
      runId,
      prompt: request.prompt,
      ...(this.projectPath === undefined ? {} : { projectPath: this.projectPath }),
      sessionId: currentSessionId,
      ...(request.provider === undefined ? {} : { provider: request.provider }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.permissionMode === undefined ? {} : { permissionMode: request.permissionMode }),
      fingerprint,
      acceptedAt: now,
      status: "running",
    };
    this.accepted.set(request.requestId, accepted);
    let touchedSessions: ProjectSessionsIndex | undefined;
    try {
      this.history?.saveRun({ type: "run", runId, prompt: request.prompt, status: "started" });
      if (this.projectSessions !== undefined && this.projectPath !== undefined) {
        const updatedIndex = touchProjectSessionEntry(this.projectSessions, currentSessionId, request.prompt, now);
        if (this.historyDirectory !== undefined) {
          saveProjectSessions(this.historyDirectory, updatedIndex);
        }
        this.projectSessions = updatedIndex;
        touchedSessions = updatedIndex;
      }
    } catch (error: unknown) {
      this.accepted.delete(request.requestId);
      this.send({ type: "error", requestId: request.requestId, runId, code: "history_write_failed", message: `历史保存失败，未开始运行：${error instanceof Error ? error.message : "未知错误"}` });
      return;
    }
    const controller = new AbortController();
    this.journalFailed = false;
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.active = { runId, requestId: request.requestId, prompt: request.prompt, controller, done };
    this.send({
      type: "started",
      requestId: request.requestId,
      runId,
      replayed: false,
    });
    if (touchedSessions !== undefined && this.projectPath !== undefined) {
      this.send({
        type: "sessions-updated",
        requestId: `session-touch-${runId}`,
        projectPath: this.projectPath,
        activeSessionId: touchedSessions.activeSessionId,
        sessions: toPublicSessionSummaries(touchedSessions),
      });
    }

    const onEvent = (event: AgentEvent): void => {
      this.sequence += 1;
      const stored: HistoryEvent = { type: "event", sequence: this.sequence, runId, event };
      this.recordTimelineEvent(stored);
      try {
        // Streaming text stays in host memory for refresh snapshots; terminal and tool state is journaled.
        if (event.type !== "message_update") this.history?.appendEvent(stored);
      } catch (error: unknown) {
        this.journalFailed = true;
        controller.abort();
        this.send({ type: "error", runId, code: "history_write_failed", message: `历史保存失败：${error instanceof Error ? error.message : "未知错误"}` });
      }
      this.send({
        type: "event",
        hostInstanceId: this.instanceId,
        sessionId: this.sessionId(),
        runId,
        sequence: this.sequence,
        event,
      });
    };

    let settledStatus: AcceptedStartStatus = "unknown";
    const run = async (): Promise<void> => {
      if (this.createSession !== undefined) {
        let profile: DesktopProviderProfile | undefined;
        if (this.providerConfig !== undefined) {
          const profileResult = await awaitWithAbort(
            this.providerConfig.readProvider(request.provider ?? this.defaultProvider),
            controller.signal,
          );
          if (profileResult.aborted) {
            settledStatus = "interrupted";
            this.send({ type: "error", requestId: request.requestId, runId, code: "cancelled", message: "运行已停止。" });
            return;
          }
          profile = profileResult.value;
        }
        const profileKeyFingerprint = profile === undefined ? null : createHash("sha256").update(profile.apiKey).digest("hex");
        const mode = request.permissionMode ?? this.permissionMode;
        // A new session binds approvals to this run's abort signal and broker.
        const configKey = JSON.stringify([request.provider ?? null, request.model ?? null, profile?.model ?? null, profile?.baseURL ?? null, profileKeyFingerprint, mode, runId]);
        if (this.session === undefined || this.sessionConfigKey !== configKey) {
          const previousSession = this.session;
          const messages = previousSession?.session.messages ?? this.cachedMessages ?? this.loadedHistory?.messages;
          const compaction = previousSession?.session.compactionCheckpoint ?? this.cachedCompaction ?? this.loadedHistory?.compaction;
          if (previousSession !== undefined) {
            this.session = undefined;
            await closeRuntimeSession(previousSession);
          }
          const approval = mode === "ask-first" ? this.createApprovalHandler(runId, controller.signal) : undefined;
          const pendingSession = this.createSession(this.projectPath!, request.provider, request.model ?? profile?.model, messages, compaction,
            mode === "read-only" ? undefined : mode, approval, profile);
          const initialized = await awaitWithAbort(pendingSession, controller.signal);
          if (initialized.aborted) {
            settledStatus = "interrupted";
            void pendingSession.then((late) => closeRuntimeSession(late)).catch(() => {});
            this.send({ type: "error", requestId: request.requestId, runId, code: "cancelled", message: "运行已停止。" });
            return;
          }
          if (this.active?.runId !== runId || controller.signal.aborted || this.closed) {
            settledStatus = "interrupted";
            await closeRuntimeSession(initialized.value);
            return;
          }
          this.session = initialized.value;
          this.sessionConfigKey = configKey;
          const baseURL = safeEndpoint(this.session.baseURL);
          this.send({ type: "runtime-config", provider: this.session.provider, model: this.session.model,
            ...(baseURL === undefined ? {} : { baseURL }),
            ...(this.session.webSearch ? { webSearch: true } : {}) });
        }
        if (controller.signal.aborted) {
          settledStatus = "interrupted";
          this.send({ type: "error", requestId: request.requestId, runId, code: "cancelled", message: "运行已取消。" });
          return;
        }
        const unsubscribe = this.session.session.subscribe(onEvent);
        try {
          await this.session.session.prompt(request.prompt, { signal: controller.signal });
          this.history?.saveContext(this.session.session.messages, this.session.session.compactionCheckpoint);
          this.cachedMessages = this.session.session.messages;
          this.cachedCompaction = this.session.session.compactionCheckpoint;
          this.loadedHistory = this.history?.snapshot() ?? this.loadedHistory;
          const terminal = findLastTerminalEvent(this.timelineEvents, runId);
          const status = terminal?.event.type === "agent_end" && terminal.event.status === "completed" ? "completed" : "interrupted";
          settledStatus = status;
          this.history?.saveRun({ type: "run", runId, prompt: request.prompt, status });
        } finally {
          unsubscribe();
          const current = this.session;
          this.session = undefined;
          await closeRuntimeSession(current);
        }
      } else {
        const result = await this.createAgent(onEvent, this.projectPath).run(request.prompt, { signal: controller.signal });
        settledStatus = result.status === "completed" ? "completed" : result.status === "aborted" ? "interrupted" : "unknown";
      }
    };
    void run()
      .catch((error: unknown) => {
        settledStatus = "unknown";
        try { this.history?.saveRun({ type: "run", runId, prompt: request.prompt, status: "unknown" }); } catch { /* The error message below keeps the failure visible. */ }
        this.send({
          type: "error",
          requestId: request.requestId,
          runId,
          code: "run_error",
          message: error instanceof Error ? error.message : "The run failed.",
        });
      })
      .finally(() => {
        accepted.status = settledStatus;
        accepted.finishedAt = this.now();
        this.cancelPendingApprovals();
        this.approvalBroker = undefined;
        if (this.active?.runId === runId) {
          this.active = undefined;
        }
        resolveDone();
      });
  }

  private isReplayExpired(entry: AcceptedStart, now: number): boolean {
    if (entry.status === "running" || entry.finishedAt === undefined) return false;
    return now - entry.finishedAt > this.replayWindowMs;
  }

  private retireAccepted(entry: AcceptedStart): void {
    this.accepted.delete(entry.requestId);
    this.retired.set(hashRequestId(entry.requestId), entry.fingerprint);
  }

  private reclaimSettledRequests(now: number): void {
    for (const entry of [...this.accepted.values()]) {
      if (this.retired.size >= this.maxRetiredRequests) return;
      if (this.isReplayExpired(entry, now)) {
        this.retireAccepted(entry);
      }
    }
    if (this.accepted.size < this.maxAcceptedRequests) return;
    const settled = [...this.accepted.values()]
      .filter((entry) => entry.status !== "running")
      .sort((a, b) => (a.finishedAt ?? a.acceptedAt) - (b.finishedAt ?? b.acceptedAt));
    for (const entry of settled) {
      if (this.accepted.size < this.maxAcceptedRequests || this.retired.size >= this.maxRetiredRequests) {
        return;
      }
      this.retireAccepted(entry);
    }
  }

  private async saveProviderProfile(request: SaveProviderProfileRequest): Promise<void> {
    try {
      if (this.providerConfig === undefined) throw new Error("桌面配置目录不可用。");
      const profile = await this.providerConfig.save(request);
      this.providerVersion += 1;
      this.send({ type: "provider-profile-saved", requestId: request.requestId, profile });
    } catch (error: unknown) {
      this.send({ type: "error", requestId: request.requestId, code: "provider_config_failed", message: error instanceof Error ? error.message : "无法保存 Provider 配置。" });
    }
  }

  private async selectProject(requestId: string, requestedPath: string): Promise<void> {
    if (this.active !== undefined) {
      this.send({ type: "error", requestId, code: "busy", message: "运行期间不能切换项目。" });
      return;
    }
    try {
      const canonical = await realpath(requestedPath);
      if (!(await stat(canonical)).isDirectory()) throw new Error("所选路径不是目录。");
      if (this.active !== undefined || this.closed) throw new Error("项目状态已改变，请重新选择目录。");
      if (canonical === this.projectPath) {
        this.send({ type: "project-selected", requestId, path: canonical });
        return;
      }
      const nextSessions = this.historyDirectory === undefined
        ? createInitialProjectSessions(canonical, this.now())
        : loadProjectSessions(this.historyDirectory, canonical, this.now());
      const nextHistory = this.historyDirectory === undefined
        ? undefined
        : DesktopHistory.open(this.historyDirectory, canonical, nextSessions.activeSessionId);
      try {
        if (this.historyDirectory !== undefined) saveLastProject(this.historyDirectory, canonical);
      } catch (error: unknown) {
        nextHistory?.close();
        throw error;
      }
      this.history?.close();
      await closeRuntimeSession(this.session);
      this.session = undefined;
      this.history = nextHistory;
      this.projectPath = canonical;
      this.projectSessions = nextSessions;
      this.activeSessionId = nextSessions.activeSessionId;
      this.historyNotice = undefined;
      this.loadedHistory = this.history?.snapshot();
      this.timelineEvents = [...(this.loadedHistory?.events ?? [])];
      this.sequence = maxEventSequence(this.sequence, this.timelineEvents);
      this.session = undefined;
      this.sessionConfigKey = undefined;
      this.cachedMessages = undefined;
      this.cachedCompaction = undefined;
      this.send({ type: "project-selected", requestId, path: canonical });
    } catch (error: unknown) {
      this.send({ type: "error", requestId, code: "invalid_project", message: error instanceof Error ? error.message : "无法打开项目目录。" });
    }
  }

  private async createSessionEntry(request: CreateSessionRequest): Promise<void> {
    if (this.projectPath === undefined || this.projectSessions === undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "project_required", message: "请先选择项目目录。" });
      return;
    }
    if (this.active !== undefined || this.providerConnection !== undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "busy", message: "运行期间不能新建会话。" });
      return;
    }
    const projectPath = this.projectPath;
    const nextSessionId = `session-${this.createId()}`;
    try {
      const nextIndex = createProjectSessionEntry(this.projectSessions, nextSessionId, request.title, this.now());
      const nextHistory = this.historyDirectory === undefined
        ? undefined
        : DesktopHistory.open(this.historyDirectory, projectPath, nextSessionId);
      try {
        if (this.historyDirectory !== undefined) {
          saveProjectSessions(this.historyDirectory, nextIndex);
        }
      } catch (error: unknown) {
        nextHistory?.close();
        throw error;
      }
      await this.activateLoadedSession(nextIndex, nextHistory);
      const snapshot = this.snapshot();
      this.send({
        type: "sessions-updated",
        requestId: request.requestId,
        projectPath,
        activeSessionId: nextIndex.activeSessionId,
        sessions: toPublicSessionSummaries(nextIndex),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
    } catch (error: unknown) {
      this.send({ type: "error", requestId: request.requestId, code: "session_failed", message: error instanceof Error ? error.message : "无法创建新会话。" });
    }
  }

  private async switchSessionEntry(request: SwitchSessionRequest): Promise<void> {
    if (this.projectPath === undefined || this.projectSessions === undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "project_required", message: "请先选择项目目录。" });
      return;
    }
    if (this.active !== undefined || this.providerConnection !== undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "busy", message: "运行期间不能切换会话。" });
      return;
    }
    const projectPath = this.projectPath;
    if (request.sessionId === this.activeSessionId) {
      const snapshot = this.snapshot();
      this.send({
        type: "sessions-updated",
        requestId: request.requestId,
        projectPath,
        activeSessionId: this.projectSessions.activeSessionId,
        sessions: toPublicSessionSummaries(this.projectSessions),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
      return;
    }
    try {
      const nextIndex = selectProjectSessionEntry(this.projectSessions, request.sessionId);
      const nextHistory = this.historyDirectory === undefined
        ? undefined
        : DesktopHistory.open(this.historyDirectory, projectPath, request.sessionId);
      try {
        if (this.historyDirectory !== undefined) {
          saveProjectSessions(this.historyDirectory, nextIndex);
        }
      } catch (error: unknown) {
        nextHistory?.close();
        throw error;
      }
      await this.activateLoadedSession(nextIndex, nextHistory);
      const snapshot = this.snapshot();
      this.send({
        type: "sessions-updated",
        requestId: request.requestId,
        projectPath,
        activeSessionId: nextIndex.activeSessionId,
        sessions: toPublicSessionSummaries(nextIndex),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
    } catch (error: unknown) {
      this.send({ type: "error", requestId: request.requestId, code: "session_failed", message: error instanceof Error ? error.message : "无法切换会话。" });
    }
  }

  private renameSessionEntry(request: RenameSessionRequest): void {
    if (this.projectPath === undefined || this.projectSessions === undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "project_required", message: "请先选择项目目录。" });
      return;
    }
    try {
      const nextIndex = renameProjectSessionEntry(this.projectSessions, request.sessionId, request.title, this.now());
      if (this.historyDirectory !== undefined) {
        saveProjectSessions(this.historyDirectory, nextIndex);
      }
      this.projectSessions = nextIndex;
      this.send({
        type: "sessions-updated",
        requestId: request.requestId,
        projectPath: this.projectPath,
        activeSessionId: nextIndex.activeSessionId,
        sessions: toPublicSessionSummaries(nextIndex),
      });
    } catch (error: unknown) {
      this.send({ type: "error", requestId: request.requestId, code: "session_failed", message: error instanceof Error ? error.message : "无法重命名会话。" });
    }
  }

  private async archiveSessionEntry(request: ArchiveSessionRequest): Promise<void> {
    if (this.projectPath === undefined || this.projectSessions === undefined) {
      this.send({ type: "error", requestId: request.requestId, code: "project_required", message: "请先选择项目目录。" });
      return;
    }
    const isActiveTarget = request.sessionId === this.activeSessionId;
    if (request.archived && isActiveTarget && (this.active !== undefined || this.providerConnection !== undefined)) {
      this.send({ type: "error", requestId: request.requestId, code: "busy", message: "运行期间不能归档当前会话。" });
      return;
    }
    const projectPath = this.projectPath;
    try {
      const { index: nextIndex, switchedActive } = archiveProjectSessionEntry(this.projectSessions, request.sessionId, request.archived, this.now());
      let nextHistory: DesktopHistory | undefined;
      if (switchedActive && this.historyDirectory !== undefined) {
        nextHistory = DesktopHistory.open(this.historyDirectory, projectPath, nextIndex.activeSessionId);
      }
      try {
        if (this.historyDirectory !== undefined) {
          saveProjectSessions(this.historyDirectory, nextIndex);
        }
      } catch (error: unknown) {
        nextHistory?.close();
        throw error;
      }
      if (switchedActive) {
        await this.activateLoadedSession(nextIndex, nextHistory);
      } else {
        this.projectSessions = nextIndex;
      }
      const snapshot = switchedActive ? this.snapshot() : undefined;
      this.send({
        type: "sessions-updated",
        requestId: request.requestId,
        projectPath,
        activeSessionId: nextIndex.activeSessionId,
        sessions: toPublicSessionSummaries(nextIndex),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
    } catch (error: unknown) {
      this.send({ type: "error", requestId: request.requestId, code: "session_failed", message: error instanceof Error ? error.message : "无法更新会话归档状态。" });
    }
  }

  private async activateLoadedSession(nextIndex: ProjectSessionsIndex, nextHistory: DesktopHistory | undefined): Promise<void> {
    this.history?.close();
    await closeRuntimeSession(this.session);
    this.session = undefined;
    this.sessionConfigKey = undefined;
    this.cachedMessages = undefined;
    this.cachedCompaction = undefined;
    this.history = nextHistory;
    this.projectSessions = nextIndex;
    this.activeSessionId = nextIndex.activeSessionId;
    this.historyNotice = undefined;
    this.loadedHistory = this.history?.snapshot();
    this.timelineEvents = [...(this.loadedHistory?.events ?? [])];
    this.sequence = maxEventSequence(this.sequence, this.timelineEvents);
  }

  private restoreLastProject(): void {
    if (this.historyDirectory === undefined || this.projectPath !== undefined || this.closed) return;
    try {
      const lastProject = readLastProject(this.historyDirectory);
      if (lastProject === undefined) return;
      const canonical = realpathSync(lastProject);
      if (!statSync(canonical).isDirectory()) return;
      const sessions = loadProjectSessions(this.historyDirectory, canonical, this.now());
      const history = DesktopHistory.open(this.historyDirectory, canonical, sessions.activeSessionId);
      this.history = history;
      this.projectPath = canonical;
      this.projectSessions = sessions;
      this.activeSessionId = sessions.activeSessionId;
      this.loadedHistory = history.snapshot();
      this.timelineEvents = [...this.loadedHistory.events];
      this.sequence = maxEventSequence(0, this.timelineEvents);
    } catch (error: unknown) {
      this.historyNotice = `无法恢复上次项目历史：${error instanceof Error ? error.message : "未知错误"}`;
    }
  }

  private snapshot() {
    if (this.projectPath === undefined) return undefined;
    const history = this.history?.snapshot() ?? this.loadedHistory;
    const sessionId = history?.sessionId ?? this.sessionId();
    const projectPath = history?.projectPath ?? this.projectPath;
    if (history === undefined && this.projectSessions === undefined) return undefined;
    const events = this.timelineEvents;
    const currentRun = this.active === undefined
      ? history?.activeRun
      : { runId: this.active.runId, prompt: this.active.prompt, status: "running" as const };
    const runs: Array<{ runId: string; prompt: string; status: "started" | "running" | "completed" | "interrupted" | "unknown" }> = (history?.runs ?? []).map(({ runId, prompt, status }) => ({ runId, prompt, status }));
    if (this.active !== undefined) {
      const previousIndex = runs.findIndex((run) => run.runId === this.active?.runId);
      const activeRun = { runId: this.active.runId, prompt: this.active.prompt, status: "running" as const };
      if (previousIndex === -1) runs.push(activeRun);
      else runs[previousIndex] = activeRun;
    }
    return {
      hostInstanceId: this.instanceId,
      sessionId,
      projectPath,
      sequence: this.sequence,
      events: events.map(({ sequence, runId, event }) => ({ sequence, runId, event })),
      ...(currentRun === undefined ? {} : { run: currentRun }),
      runs,
      pendingApprovals: [...this.pendingApprovals].map(([approvalId, approval]) => ({ type: "approval" as const, hostInstanceId: this.instanceId, sessionId, approvalId, ...approval })),
      incomplete: history?.incomplete ?? false,
      corruption: history?.corruption ?? null,
    };
  }

  private recordTimelineEvent(stored: HistoryEvent): void {
    // Coalesce consecutive streaming message_update chunks for the same (runId, turn)
    // in the in-memory snapshot buffer so long responses serialize as 1 event instead of thousands.
    if (stored.event.type === "message_update" && this.timelineEvents.length > 0) {
      const previous = this.timelineEvents[this.timelineEvents.length - 1]!;
      if (
        previous.runId === stored.runId &&
        previous.event.type === "message_update" &&
        previous.event.turn === stored.event.turn
      ) {
        this.timelineEvents[this.timelineEvents.length - 1] = {
          type: "event",
          sequence: stored.sequence,
          runId: stored.runId,
          event: {
            ...previous.event,
            delta: previous.event.delta + stored.event.delta,
          },
        };
        return;
      }
    }
    this.timelineEvents.push(stored);
  }

  private sessionId(): string {
    return this.history?.sessionId ?? this.activeSessionId ?? (this.projectPath === undefined ? `session-${createHash("sha256").update("no-project").digest("hex").slice(0, 24)}` : defaultProjectSessionId(this.projectPath));
  }

  private interrupt(requestId: string, runId: string): void {
    const active = this.active;
    const accepted = active !== undefined && active.runId === runId;
    if (accepted) {
      this.cancelPendingApprovals();
      active.controller.abort();
    }
    this.send({
      type: "interrupted",
      requestId,
      runId,
      accepted,
    });
  }

  private createApprovalHandler(runId: string, signal: AbortSignal): PermissionApproval {
    const broker = new ApprovalBroker((request) => {
      if (this.journalFailed || this.history === undefined || this.active?.runId !== runId || signal.aborted) throw new Error("No durable approval journal is available.");
      const sequence = ++this.sequence;
      const event: HistoryEvent = { type: "event", sequence, runId, event: { type: "approval_requested", approvalId: request.approvalId, action: request.action, context: request.context } satisfies DesktopApprovalHistoryEvent };
      try { this.history.appendEvent(event); }
      catch (error) {
        this.journalFailed = true;
        this.active?.controller.abort();
        throw error;
      }
      this.timelineEvents.push(event);
      this.pendingApprovals.set(request.approvalId, { runId, action: request.action, context: request.context });
      try { this.send({ type: "approval", hostInstanceId: this.instanceId, sessionId: this.sessionId(), runId, ...request }); }
      catch (error) { this.pendingApprovals.delete(request.approvalId); throw error; }
    });
    this.approvalBroker?.close();
    this.approvalBroker = broker;
    return (action, approvalSignal, context) => broker.request({
      approvalId: `approval-${this.createId()}`,
      action,
      context: `${context ?? "Workspace file change"} · ${this.projectPath ?? "项目目录不可用"}`,
      signal: approvalSignal,
    });
  }

  private cancelPendingApprovals(): void {
    for (const [approvalId, pending] of this.pendingApprovals) {
      try {
        const sequence = ++this.sequence;
        const event: HistoryEvent = { type: "event", sequence, runId: pending.runId, event: { type: "approval_decision", approvalId, approved: false, reason: "cancelled" } satisfies DesktopApprovalHistoryEvent };
        this.history?.appendEvent(event);
        this.timelineEvents.push(event);
      } catch {
        this.journalFailed = true;
      }
      this.pendingApprovals.delete(approvalId);
    }
    this.approvalBroker?.close();
  }

  private respondApproval(request: ApprovalRespondRequest): void {
    const item = this.pendingApprovals.get(request.approvalId);
    let accepted = item !== undefined && item.runId === request.runId && this.active?.runId === request.runId &&
      this.instanceId === request.hostInstanceId && this.sessionId() === request.sessionId && !this.closed && !this.journalFailed;
    if (accepted) {
      try {
        const sequence = ++this.sequence;
        const event: HistoryEvent = { type: "event", sequence, runId: request.runId, event: { type: "approval_decision", approvalId: request.approvalId, approved: request.approved } satisfies DesktopApprovalHistoryEvent };
        this.history?.appendEvent(event);
        this.timelineEvents.push(event);
        this.pendingApprovals.delete(request.approvalId);
        this.approvalBroker?.respond(request.approvalId, request.approved);
      } catch {
        accepted = false;
        this.journalFailed = true;
        this.active?.controller.abort();
        this.pendingApprovals.delete(request.approvalId);
        this.approvalBroker?.respond(request.approvalId, false);
      }
    }
    this.send({ type: "approval-responded", requestId: request.requestId, accepted });
  }

  private async reviewWorkspace(requestId: string, requestedPath: string): Promise<void> {
    const selected = this.projectPath;
    if (selected === undefined || requestedPath !== selected) {
      this.send({ type: "error", requestId, code: "project_mismatch", message: "项目已切换，请刷新工作区改动。" });
      return;
    }
    try {
      const review = await readWorkspaceReview(selected);
      this.send({ type: "workspace-review", requestId, projectPath: selected, review });
    } catch (error: unknown) {
      this.send({ type: "error", requestId, code: "workspace_review_failed", message: error instanceof Error ? error.message : "无法读取工作区改动。" });
    }
  }
}

interface ActiveRun {
  readonly runId: string;
  readonly requestId: string;
  readonly prompt: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

function findLastTerminalEvent(events: readonly HistoryEvent[], runId: string): HistoryEvent | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const item = events[i]!;
    if (item.runId === runId && item.event.type === "agent_end") return item;
  }
  return undefined;
}

function maxEventSequence(base: number, events: readonly HistoryEvent[]): number {
  let max = base;
  for (let i = 0; i < events.length; i += 1) {
    const seq = events[i]!.sequence;
    if (seq > max) max = seq;
  }
  return max;
}

function hashRequestId(requestId: string): string {
  return createHash("sha256").update(requestId).digest("hex").slice(0, 32);
}

function requestFingerprint(request: StartRequest, projectPath: string | undefined, sessionId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([
      request.prompt,
      projectPath ?? null,
      sessionId,
      request.provider ?? null,
      request.model ?? null,
      request.permissionMode ?? null,
    ]))
    .digest("hex");
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function readRequestId(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const requestId = (value as { requestId?: unknown }).requestId;
  return typeof requestId === "string" ? requestId : undefined;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function closeRuntimeSession(session: RuntimeSessionResult | undefined): Promise<void> {
  try { await session?.session.close?.(); } catch { /* Closing a failed or interrupted runtime is best effort. */ }
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return { aborted: true };
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve({ aborted: false, value }); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Display endpoint location, but never forward URL credentials, query tokens or fragments. */
function safeEndpoint(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}
