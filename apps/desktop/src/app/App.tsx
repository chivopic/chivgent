import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type JSX } from "react";
import { nextRequestId, shouldSubmitOnEnter } from "./input.js";
import { MarkdownContent } from "./markdown.js";
import { initialDeskState, phaseLabel, reduceDesk, type TimelineItem } from "./reduce.js";
import { isNearBottom } from "./scroll.js";
import { SessionUiStateStore } from "./session-ui-state.js";
import { createStreamBatcher, type StreamBatcher } from "./stream-batcher.js";
import { applyTheme, readInitialTheme, type ThemeMode } from "./theme.js";
import { beginModelList, finishModelList, type SettingsModelState } from "./model-list.js";
import { isModelListProvider } from "../../../../src/providers/model-list-contract.js";
import { MAX_API_KEY_LENGTH, MAX_MODEL_LENGTH, MAX_PROMPT_LENGTH, MAX_SESSION_TITLE_LENGTH, type ApprovalMessage, type HostStatus, type HostToMain, type IpcResult, type ListModelsRequest, type ModelsListedMessage, type RuntimeConfigMessage, type SessionSnapshot, type SessionSummary } from "../protocol/messages.js";
import leafMark from "./assets/chivgent-leaf-mark.png";

interface DesktopApi {
  initialize(): Promise<IpcResult<HostToMain>>;
  selectProject(): Promise<IpcResult<HostToMain>>;
  createSession?(payload: { requestId: string; title?: string }): Promise<IpcResult<HostToMain>>;
  switchSession?(payload: { requestId: string; sessionId: string }): Promise<IpcResult<HostToMain>>;
  renameSession?(payload: { requestId: string; sessionId: string; title: string }): Promise<IpcResult<HostToMain>>;
  archiveSession?(payload: { requestId: string; sessionId: string; archived: boolean }): Promise<IpcResult<HostToMain>>;
  connectDeepSeek(apiKey: string): Promise<IpcResult<HostToMain>>;
  saveProviderProfile(payload: { requestId: string; provider: string; model: string; apiKey?: string; baseURL?: string }): Promise<IpcResult<HostToMain>>;
  listModels(payload: Omit<ListModelsRequest, "type">): Promise<IpcResult<ModelsListedMessage>>;
  start(payload: { requestId: string; prompt: string; provider?: string; model?: string; permissionMode?: "read-only" | "ask-first" | "workspace" }): Promise<IpcResult<HostToMain>>;
  interrupt(payload: { requestId: string; runId: string }): Promise<IpcResult<HostToMain>>;
  approvalRespond(payload: { requestId: string; hostInstanceId: string; sessionId: string; runId: string; approvalId: string; approved: boolean }): Promise<IpcResult<HostToMain>>;
  workspaceReview(payload: { requestId: string; projectPath: string }): Promise<IpcResult<HostToMain>>;
  openWorkspaceFile(payload: { projectPath: string; relativePath: string }): Promise<IpcResult<{ opened: boolean }>>;
  onEvent(listener: (message: HostToMain) => void): () => void;
  onHostStatus(listener: (status: HostStatus) => void): () => void;
}

declare global {
  interface Window {
    chivgent?: DesktopApi;
  }
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  "openai-compatible": "OpenAI Compatible",
  openrouter: "OpenRouter",
  groq: "Groq",
  xai: "xAI",
  moonshot: "Moonshot",
};

const PERMISSION_LABELS: Readonly<Record<"read-only" | "ask-first" | "workspace", string>> = {
  "read-only": "只读",
  "ask-first": "逐项审批",
  workspace: "工作区写入",
};

export function App(): JSX.Element {
  const [state, dispatch] = useReducer(reduceDesk, initialDeskState);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [stuck, setStuck] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [projectPath, setProjectPath] = useState("");
  const [projectError, setProjectError] = useState("");
  const [sessions, setSessions] = useState<readonly SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfigMessage | null>(null);
  const [compatibleEndpoint, setCompatibleEndpoint] = useState("");
  const [demoMode, setDemoMode] = useState(false);
  const [provider, setProvider] = useState("openai");
  const [settingsModels, setSettingsModels] = useState<SettingsModelState>({ model: "", lists: {} });
  const { model } = settingsModels;
  const modelList = isModelListProvider(provider) ? settingsModels.lists[provider] : undefined;
  const setModel = useCallback((value: string) => setSettingsModels((current) => ({ ...current, model: value })), []);
  const [readyProviders, setReadyProviders] = useState<readonly string[] | undefined>();
  const [webSearchProviders, setWebSearchProviders] = useState<readonly string[]>([]);
  const [setupProvider, setSetupProvider] = useState("");
  const [setupApiKey, setSetupApiKey] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [setupError, setSetupError] = useState("");
  const connectPendingRef = useRef(false);
  const providerApiKeyRef = useRef<HTMLInputElement>(null);
  const [hasProviderApiKey, setHasProviderApiKey] = useState(false);
  const [profileStatus, setProfileStatus] = useState("");
  const [providerConfigNotice, setProviderConfigNotice] = useState("");
  const [providerProfiles, setProviderProfiles] = useState<NonNullable<Extract<HostToMain, { type: "initialized" }>["providerProfiles"]>>([]);
  const [permissionMode, setPermissionMode] = useState<"read-only" | "ask-first" | "workspace">("read-only");
  const [pendingApprovals, setPendingApprovals] = useState<readonly ApprovalMessage[]>([]);
  const [detailPanel, setDetailPanel] = useState<"project" | "settings" | "status" | null>(null);
  const [copyPathFeedback, setCopyPathFeedback] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [workspaceReview, setWorkspaceReview] = useState<Extract<HostToMain, { type: "workspace-review" }> | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [reviewLoading, setReviewLoading] = useState(false);
  const reviewGenerationRef = useRef(0);
  const detailsDialogRef = useRef<HTMLDialogElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const ignoreEnter = useRef(false);
  const runIdRef = useRef<string | null>(null);
  const pendingStartRef = useRef<string | null>(null);
  const acceptedStartRef = useRef<string | null>(null);
  const draftRevisionRef = useRef(0);
  const startDraftRevisionRef = useRef(0);
  const eventCursorRef = useRef({ hostInstanceId: "", sessionId: "", sequence: 0, refreshing: false });
  const providerDefaultAppliedRef = useRef(false);
  const compatibleBaseURLRef = useRef("");
  const stuckRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const lastComposerHeightRef = useRef<number>(0);
  const batcherRef = useRef<StreamBatcher | null>(null);
  const sessionUiStoreRef = useRef(new SessionUiStateStore());
  const activeSessionIdRef = useRef("");
  const draftRef = useRef("");
  const expandedRef = useRef<ReadonlySet<string>>(new Set());
  const pendingScrollTopRef = useRef<number | null>(null);
  runIdRef.current = state.runId;
  stuckRef.current = stuck;
  activeSessionIdRef.current = activeSessionId;
  draftRef.current = draft;
  expandedRef.current = expanded;

  const swapSessionUi = useCallback((nextSessionId: string) => {
    const previousId = activeSessionIdRef.current;
    if (previousId && previousId !== nextSessionId) {
      sessionUiStoreRef.current.save(previousId, {
        draft: draftRef.current,
        scrollTop: timelineRef.current?.scrollTop ?? 0,
        stuck: stuckRef.current,
        expanded: [...expandedRef.current],
      });
    }
    if (nextSessionId !== previousId) {
      const restored = sessionUiStoreRef.current.read(nextSessionId);
      draftRevisionRef.current += 1;
      setDraft(restored.draft);
      setStuck(restored.stuck);
      setExpanded(new Set(restored.expanded));
      pendingScrollTopRef.current = restored.stuck ? null : restored.scrollTop;
      setActiveSessionId(nextSessionId);
      activeSessionIdRef.current = nextSessionId;
    }
  }, []);

  const hydrateFromSnapshot = useCallback((snapshot: SessionSnapshot) => {
    swapSessionUi(snapshot.sessionId);
    setProjectPath(snapshot.projectPath);
    eventCursorRef.current = {
      hostInstanceId: snapshot.hostInstanceId,
      sessionId: snapshot.sessionId,
      sequence: snapshot.sequence,
      refreshing: false,
    };
    dispatch({ type: "hydrate", snapshot });
    setPendingApprovals(snapshot.pendingApprovals ?? []);
  }, [swapSessionUi]);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    const api = window.chivgent;
    if (api === undefined) {
      dispatch({
        type: "host",
        status: { phase: "failed", message: "预加载接口不可用。桌面桥没有暴露给页面。" },
      });
      return;
    }
    const batcher = createStreamBatcher((events) => {
      if (events.length === 1) {
        const only = events[0]!;
        dispatch({ type: "agent", ...only });
      } else {
        dispatch({ type: "agent-batch", events });
      }
    });
    batcherRef.current = batcher;

    const stopEvents = api.onEvent((message) => {
      if (message.type === "initialized") {
        batcher.clear();
        const firstInitialization = !providerDefaultAppliedRef.current;
        if (firstInitialization) {
          setProvider(message.defaultProvider);
          providerDefaultAppliedRef.current = true;
        }
        compatibleBaseURLRef.current = message.compatibleBaseURL ?? "";
        setReadyProviders(message.readyProviders);
        setWebSearchProviders(message.webSearchProviders ?? []);
        setProviderProfiles(message.providerProfiles ?? []);
        setProviderConfigNotice(message.providerConfigNotice ?? "");
        if (firstInitialization) {
          setCompatibleEndpoint(message.compatibleBaseURL ?? "");
          const savedDefault = message.providerProfiles?.find((item) => item.provider === message.defaultProvider);
          if (savedDefault !== undefined) { setModel(savedDefault.model); setCompatibleEndpoint(savedDefault.baseURL ?? message.compatibleBaseURL ?? ""); }
        }
        setDemoMode(message.capabilities.includes("demo-agent"));
        if (message.historyNotice !== undefined) {
          setProjectError(message.historyNotice);
          dispatch({ type: "fail", message: message.historyNotice });
        }
        if (message.sessions !== undefined) {
          setSessions(message.sessions);
        }
        if (message.snapshot !== undefined) {
          const cursor = eventCursorRef.current;
          if (cursor.hostInstanceId === message.snapshot.hostInstanceId && cursor.sessionId === message.snapshot.sessionId && message.snapshot.sequence < cursor.sequence) return;
          hydrateFromSnapshot(message.snapshot);
        }
      } else if (message.type === "sessions-updated") {
        setSessions(message.sessions);
        if (message.snapshot !== undefined) {
          batcher.clear();
          pendingStartRef.current = null;
          acceptedStartRef.current = null;
          hydrateFromSnapshot(message.snapshot);
        } else if (message.activeSessionId) {
          setActiveSessionId(message.activeSessionId);
        }
      } else if (message.type === "runtime-config") {
        setRuntimeConfig(message);
      } else if (message.type === "started") {
        // Broadcast can arrive before the invoke ACK; claim this run only
        // when it belongs to the currently pending request.
        if (message.requestId === pendingStartRef.current) {
          acceptedStartRef.current = message.requestId;
          if (draftRevisionRef.current === startDraftRevisionRef.current) setDraft("");
          dispatch({ type: "started", runId: message.runId });
        }
      } else if (message.type === "approval") {
        batcher.flush();
        setPendingApprovals((current) => current.some((item) => item.approvalId === message.approvalId) ? current : [...current, message]);
      } else if (message.type === "event") {
        if (message.event.type === "agent_end") setPendingApprovals((current) => current.filter((approval) => approval.runId !== message.runId));
        const cursor = eventCursorRef.current;
        if (cursor.hostInstanceId !== "" && (message.hostInstanceId !== cursor.hostInstanceId || message.sessionId !== cursor.sessionId)) {
          if (!cursor.refreshing) {
            cursor.refreshing = true;
            void api.initialize().then((result) => {
              if (!result.ok) dispatch({ type: "fail", message: `无法重新同步会话：${result.message}` });
            }).finally(() => { eventCursorRef.current.refreshing = false; });
          }
          return;
        }
        if (message.sequence <= cursor.sequence) return;
        if (cursor.sequence > 0 && message.sequence !== cursor.sequence + 1) {
          if (!cursor.refreshing) {
            cursor.refreshing = true;
            void api.initialize().then((result) => {
              if (!result.ok) dispatch({ type: "fail", message: `事件缺口后无法重新同步：${result.message}` });
            }).finally(() => { eventCursorRef.current.refreshing = false; });
          }
          return;
        }
        eventCursorRef.current = { ...cursor, sequence: message.sequence };
        batcher.enqueue({
          hostInstanceId: message.hostInstanceId,
          sessionId: message.sessionId,
          runId: message.runId,
          sequence: message.sequence,
          event: message.event,
        });
      } else if (message.type === "error" && message.runId !== undefined) {
        batcher.flush();
        setPendingApprovals((current) => current.filter((approval) => approval.runId !== message.runId));
        // Correlate terminal errors with their run; picker errors have no runId.
        dispatch({ type: "run-error", runId: message.runId, message: message.message,
          cancelled: message.code === "cancelled" });
      }
    });
    const stopStatus = api.onHostStatus((status) => {
      batcher.flush();
      dispatch({ type: "host", status });
    });
    void api.initialize().then((result) => {
      if (!result.ok) {
        dispatch({ type: "fail", message: result.message });
      }
    });
    return () => {
      batcher.dispose();
      batcherRef.current = null;
      stopEvents();
      stopStatus();
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
      if (autoScrollRafRef.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(autoScrollRafRef.current);
    };
  }, []);

  useEffect(() => {
    const dialog = detailsDialogRef.current;
    if (detailPanel !== null && dialog !== null && !dialog.open) dialog.showModal();
  }, [detailPanel]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "b" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setSidebarOpen((open) => !open);
      } else if (key === "," && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setDetailPanel((current) => current === "settings" ? null : "settings");
      } else if (key === "g" && event.shiftKey && !event.altKey) {
        if (projectPath.length > 0) {
          event.preventDefault();
          setReviewOpen((open) => {
            if (!open) void refreshWorkspaceReview();
            return !open;
          });
        }
      }
    };
    window.addEventListener?.("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [projectPath]);

  useEffect(() => {
    const node = composerRef.current;
    if (node === null) {
      return;
    }
    if (draft.length === 0) {
      if (lastComposerHeightRef.current !== 0) {
        node.style.height = "";
        lastComposerHeightRef.current = 0;
      }
      return;
    }
    node.style.height = "auto";
    const nextHeight = Math.min(node.scrollHeight, 180);
    node.style.height = `${nextHeight}px`;
    lastComposerHeightRef.current = nextHeight;
  }, [draft]);

  useLayoutEffect(() => {
    const node = timelineRef.current;
    if (node === null) return;
    if (pendingScrollTopRef.current !== null) {
      node.scrollTop = pendingScrollTopRef.current;
      pendingScrollTopRef.current = null;
      return;
    }
    if (!stuck) return;
    if (typeof requestAnimationFrame === "function") {
      if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = requestAnimationFrame(() => {
        autoScrollRafRef.current = null;
        if (timelineRef.current !== null && stuckRef.current) {
          timelineRef.current.scrollTop = timelineRef.current.scrollHeight;
        }
      });
    } else {
      node.scrollTop = node.scrollHeight;
    }
  }, [state.items, stuck, activeSessionId]);

  useEffect(() => {
    const node = composerRef.current;
    if (node === null) {
      return;
    }
    const start = (): void => {
      ignoreEnter.current = true;
    };
    const end = (): void => {
      ignoreEnter.current = true;
      window.setTimeout(() => {
        ignoreEnter.current = false;
      }, 0);
    };
    node.addEventListener("compositionstart", start);
    node.addEventListener("compositionend", end);
    return () => {
      node.removeEventListener("compositionstart", start);
      node.removeEventListener("compositionend", end);
    };
  }, []);

  const handleTimelineScroll = useCallback((): void => {
    if (typeof requestAnimationFrame !== "function") {
      const node = timelineRef.current;
      if (node !== null) {
        const nextStuck = isNearBottom(node);
        if (nextStuck !== stuckRef.current) setStuck(nextStuck);
      }
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const node = timelineRef.current;
      if (node !== null) {
        const nextStuck = isNearBottom(node);
        if (nextStuck !== stuckRef.current) setStuck(nextStuck);
      }
    });
  }, []);

  const toggleExpanded = useCallback((id: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  async function submit(): Promise<void> {
    const text = draft;
    const draftRevision = draftRevisionRef.current;
    const api = window.chivgent;
    if (api === undefined || projectPath.length === 0 || text.trim().length === 0 || state.phase === "running" || pendingStartRef.current !== null) {
      return;
    }
    if (state.host.phase !== "ready" || showSetup || connectPendingRef.current) {
      return;
    }
    if (text.length > MAX_PROMPT_LENGTH || model.trim().length > MAX_MODEL_LENGTH) return;
    const requestId = nextRequestId();
    pendingStartRef.current = requestId;
    acceptedStartRef.current = null;
    startDraftRevisionRef.current = draftRevision;
    setStuck(true);
    dispatch({ type: "submit", text });
    let result: IpcResult<HostToMain>;
    try {
      result = await api.start({ requestId, prompt: text, provider, ...(model.trim() ? { model: model.trim() } : {}), permissionMode });
    } catch (error: unknown) {
      if (pendingStartRef.current === requestId) {
        pendingStartRef.current = null;
        if (acceptedStartRef.current === requestId) return;
        const detail = error instanceof Error ? error.message : "Agent host 没有回应。";
        dispatch({ type: "fail", message: `启动结果未知。请先检查会话状态，再决定是否手动重试。${detail}` });
      }
      return;
    }
    if (pendingStartRef.current !== requestId) return;
    pendingStartRef.current = null;
    if (acceptedStartRef.current === requestId && !result.ok) return;
    if (!result.ok) {
      if (result.code === "cancelled" || result.code === "run_error") {
        // These replies are sent after the host has accepted the run. Do not
        // restore it as an unaccepted draft (for example, missing credentials).
        if (draftRevisionRef.current === draftRevision) setDraft("");
        if (result.code === "cancelled") dispatch({ type: "cancelled" });
        else dispatch({ type: "fail", message: result.message });
      } else if (isDefinitiveStartRejection(result.code)) {
        dispatch({ type: "reject-submit", text, message: result.message });
      } else {
        const message = result.code === "host_unavailable"
          ? `启动结果未知。请先检查会话状态，再决定是否手动重试。${result.message}`
          : result.message;
        dispatch({ type: "fail", message });
      }
      return;
    }
    if (result.value.type === "started") {
      if (draftRevisionRef.current === draftRevision) setDraft("");
      dispatch({ type: "started", runId: result.value.runId });
    }
  }

  async function chooseProject(): Promise<void> {
    const api = window.chivgent;
    if (api === undefined || running) return;
    const result = await api.selectProject();
    if (!result.ok) {
      if (result.code !== "cancelled") setProjectError(result.message);
      return;
    }
    if (result.value.type === "project-selected") {
      batcherRef.current?.clear();
      reviewGenerationRef.current += 1;
      setWorkspaceReview(null);
      setReviewError("");
      setReviewLoading(false);
      pendingStartRef.current = null;
      acceptedStartRef.current = null;
      setProjectPath(result.value.path);
      eventCursorRef.current = { hostInstanceId: "", sessionId: "", sequence: 0, refreshing: false };
      setRuntimeConfig(null);
      setProjectError("");
      setSessions([]);
      setActiveSessionId("");
      activeSessionIdRef.current = "";
      setRenamingSessionId(null);
      dispatch({ type: "reset" });
      void api.initialize();
    }
  }

  async function createNewSession(): Promise<void> {
    const api = window.chivgent;
    if (api?.createSession === undefined || running || !projectPath) return;
    setProjectError("");
    const result = await api.createSession({ requestId: nextRequestId() });
    if (!result.ok) {
      setProjectError(result.message);
    }
  }

  async function selectSession(sessionId: string): Promise<void> {
    const api = window.chivgent;
    if (api?.switchSession === undefined || running || sessionId === activeSessionId) return;
    setProjectError("");
    setRenamingSessionId(null);
    const result = await api.switchSession({ requestId: nextRequestId(), sessionId });
    if (!result.ok) {
      setProjectError(result.message);
    }
  }

  async function commitRenameSession(sessionId: string): Promise<void> {
    const api = window.chivgent;
    const trimmed = renameDraft.trim();
    setRenamingSessionId(null);
    if (api?.renameSession === undefined || trimmed.length === 0) return;
    setProjectError("");
    const result = await api.renameSession({ requestId: nextRequestId(), sessionId, title: trimmed });
    if (!result.ok) {
      setProjectError(result.message);
    }
  }

  async function toggleArchiveSession(sessionId: string, archived: boolean): Promise<void> {
    const api = window.chivgent;
    if (api?.archiveSession === undefined) return;
    setProjectError("");
    const result = await api.archiveSession({ requestId: nextRequestId(), sessionId, archived });
    if (!result.ok) {
      setProjectError(result.message);
    }
  }

  async function saveProviderProfile(): Promise<void> {
    const api = window.chivgent;
    if (api === undefined) return;
    const keyInput = providerApiKeyRef.current;
    const apiKey = keyInput?.value ?? "";
    try {
      const result = await api.saveProviderProfile({ requestId: nextRequestId(), provider, model, ...(apiKey.trim() ? { apiKey } : {}),
        ...(provider === "openai-compatible" ? { baseURL: compatibleEndpoint } : {}) });
      if (!result.ok) { setProfileStatus(result.message); return; }
      if (result.value.type !== "provider-profile-saved") { setProfileStatus("保存响应无效。"); return; }
      const savedProfile = result.value.profile;
      setProviderProfiles((current) => [...current.filter((item) => item.provider !== provider), savedProfile]);
      if (keyInput !== null && keyInput === providerApiKeyRef.current && keyInput.value === apiKey) {
        keyInput.value = "";
        setHasProviderApiKey(false);
      }
      setProviderConfigNotice("");
      if (readyProviders !== undefined) void api.initialize();
      setProfileStatus(savedProfile.recovered
        ? "已创建恢复配置。原损坏文件已保留；其中其他 Provider 需要重新录入。"
        : "配置已保存。API key 已从输入框清除。");
    } catch (error: unknown) {
      setProfileStatus(error instanceof Error ? error.message : "无法保存 Provider 配置。");
    }
  }

  async function listProviderModels(): Promise<void> {
    const api = window.chivgent;
    if (api === undefined || !isModelListProvider(provider) || modelList?.requestId !== undefined) return;
    const request = { requestId: nextRequestId(), provider };
    const apiKey = providerApiKeyRef.current?.value.trim();
    const baseURL = provider === "openai-compatible" ? compatibleEndpoint.trim() : "";
    setSettingsModels((current) => beginModelList(current, request));
    let result: IpcResult<ModelsListedMessage>;
    try {
      result = await api.listModels({ ...request, ...(apiKey ? { apiKey } : {}), ...(baseURL ? { baseURL } : {}) });
    } catch {
      result = { ok: false, code: "host_unavailable", message: "无法获取模型列表。请检查连接后重试。" };
    }
    setSettingsModels((current) => finishModelList(current, request, result));
  }

  async function refreshWorkspaceReview(): Promise<void> {
    const api = window.chivgent;
    const requestedPath = projectPath;
    if (api === undefined || requestedPath.length === 0) return;
    const generation = ++reviewGenerationRef.current;
    setReviewLoading(true);
    setReviewError("");
    try {
      const result = await api.workspaceReview({ requestId: nextRequestId(), projectPath: requestedPath });
      if (generation !== reviewGenerationRef.current || projectPath !== requestedPath) return;
      if (!result.ok) { setReviewError(result.message); return; }
      if (result.value.type === "workspace-review" && result.value.projectPath === requestedPath) setWorkspaceReview(result.value);
      else setReviewError("工作区响应与当前项目不匹配，请重新载入。");
    } catch (error: unknown) {
      if (generation === reviewGenerationRef.current) setReviewError(error instanceof Error ? error.message : "读取工作区改动失败。");
    } finally {
      if (generation === reviewGenerationRef.current) setReviewLoading(false);
    }
  }

  async function stop(): Promise<void> {
    const api = window.chivgent;
    const runId = runIdRef.current;
    if (api === undefined || runId === null) {
      return;
    }
    const result = await api.interrupt({ requestId: nextRequestId(), runId });
    if (!result.ok) {
      dispatch({ type: "fail", message: result.message });
    } else if (result.value.type === "interrupted" && result.value.accepted) {
      const interruptedRunId = result.value.runId;
      setPendingApprovals((current) => current.filter((approval) => approval.runId !== interruptedRunId));
    }
  }

  async function respondApproval(approval: ApprovalMessage, approved: boolean): Promise<void> {
    const api = window.chivgent;
    if (api === undefined) return;
    const result = await api.approvalRespond({ requestId: nextRequestId(), hostInstanceId: approval.hostInstanceId, sessionId: approval.sessionId, runId: approval.runId, approvalId: approval.approvalId, approved });
    if (!result.ok) {
      setProjectError(`审批未发送：${result.message}`);
      return;
    }
    if (result.value.type === "approval-responded") {
      setPendingApprovals((current) => current.filter((item) => item.approvalId !== approval.approvalId));
      if (!result.value.accepted) setProjectError("审批已失效或无法保存，动作没有获批。");
    }
  }

  async function recoverHost(): Promise<void> {
    const api = window.chivgent;
    if (api === undefined || state.host.phase === "starting") return;
    try {
      const result = await api.initialize();
      if (!result.ok) dispatch({ type: "fail", message: `无法重新连接并恢复会话：${result.message}` });
    } catch (error: unknown) {
      dispatch({ type: "fail", message: `无法重新连接并恢复会话：${error instanceof Error ? error.message : "Agent host 没有回应。"}` });
    }
  }

  async function connectDeepSeek(): Promise<void> {
    const api = window.chivgent;
    const key = setupApiKey.trim();
    if (api === undefined || setupProvider !== "deepseek" || key.length === 0 || connectPendingRef.current || running) return;
    connectPendingRef.current = true;
    setConnecting(true);
    setSetupError("");
    try {
      const result = await api.connectDeepSeek(key);
      if (!result.ok) {
        setSetupError(result.message);
      } else if (result.value.type === "provider-profile-saved") {
        setReadyProviders((current) => current?.includes("deepseek") ? current : [...(current ?? []), "deepseek"]);
        setProvider("deepseek");
        const profile = result.value.profile;
        setProviderProfiles((current) => [...current.filter((item) => item.provider !== profile.provider), profile]);
        setModel(profile.model);
        setSetupApiKey("");
        setSetupProvider("");
        await api.initialize();
      } else {
        setSetupError("无法确认 DeepSeek 是否已连接，请重试。");
      }
    } catch {
      setSetupError("无法连接 DeepSeek，请重试。");
    } finally {
      connectPendingRef.current = false;
      setConnecting(false);
    }
  }

  const running = state.phase === "running";
  const webSearchActive = state.host.phase === "ready" && (running && runtimeConfig?.provider === provider
    ? runtimeConfig.webSearch === true
    : webSearchProviders.includes(provider));
  const label = phaseLabel(state.phase, state.host);
  const showSetup = !demoMode && readyProviders !== undefined && (
    provider === "deepseek" ? !readyProviders.includes(provider) : readyProviders.length === 0 && model.trim().length === 0
  );

  // Show a smooth thinking indicator while a run is active and waiting for the next response/tool.
  const showThinking = useMemo(() => {
    if (!running || pendingApprovals.length > 0) return false;
    const last = state.items[state.items.length - 1];
    if (last === undefined) return false;
    if (last.kind === "assistant" && last.streaming) return false;
    if (last.kind === "tool" && last.status === "running") return false;
    return true;
  }, [running, pendingApprovals.length, state.items]);

  const activeProviderDisplay = PROVIDER_LABELS[provider] ?? provider;
  const activeModelDisplay = model.trim() || "默认模型";
  const permissionDisplay = PERMISSION_LABELS[permissionMode];
  const visibleSessions = useMemo(() => sessions.filter((item) => !item.archived), [sessions]);
  const archivedSessions = useMemo(() => sessions.filter((item) => item.archived), [sessions]);
  const currentSessionSummary = useMemo(
    () => sessions.find((item) => item.sessionId === activeSessionId),
    [sessions, activeSessionId],
  );
  const currentSessionTitle = currentSessionSummary?.title ?? "当前会话";

  const setupForm = showSetup ? (
    <form className="model-setup settings-form" data-testid="provider-setup" aria-labelledby="model-setup-title" onSubmit={(event) => {
      event.preventDefault();
      void connectDeepSeek();
    }}>
      <div className="model-setup-heading">
        <Mark />
        <div><h2 id="model-setup-title">连接模型</h2><p>选择供应商，导入 API Key 后即可发送消息。</p></div>
      </div>
      <label>模型供应商
        <select aria-label="模型供应商" value={setupProvider} disabled={connecting} onChange={(event) => setSetupProvider(event.target.value)}>
          <option value="" disabled>选择供应商</option>
          <option value="deepseek">DeepSeek</option>
        </select>
      </label>
      {setupProvider === "deepseek" && (
        <label>DeepSeek API Key
          <input aria-label="DeepSeek API Key" type="password" value={setupApiKey} placeholder="sk-…" maxLength={MAX_API_KEY_LENGTH}
            autoComplete="off" spellCheck={false} disabled={connecting} onChange={(event) => setSetupApiKey(event.target.value)} />
        </label>
      )}
      {providerConfigNotice && <p className="model-setup-error" role="alert">{providerConfigNotice}</p>}
      {setupError && <p className="model-setup-error" data-testid="provider-setup-error" role="alert">{setupError}</p>}
      <div className="model-setup-actions">
        <button type="button" className="secondary-action" onClick={() => setDetailPanel("settings")}>配置其他供应商…</button>
        <button className="connect-action" type="submit" disabled={state.host.phase !== "ready" || running || connecting || setupApiKey.trim().length === 0}>
          {connecting ? "正在验证…" : "连接并保存"}
        </button>
      </div>
    </form>
  ) : null;

  return (
    <div className={`desk ${state.items.length === 0 ? "desk-home" : "desk-chat"} ${sidebarOpen ? "sidebar-open" : "sidebar-closed"}`}>
      <aside className="sidebar" inert={!sidebarOpen}>
        <div className="brand">
          <Mark />
          <div>
            <div className="wordmark">chivgent</div>
          </div>
          <button className="sidebar-toggle" type="button" aria-label="折叠侧栏" title="折叠侧栏 (Ctrl+B)" onClick={() => setSidebarOpen(false)}>‹</button>
        </div>
        <button className="new-task" type="button" onClick={() => void chooseProject()} disabled={running}><span>＋</span> {projectPath ? "切换项目目录" : "选择项目目录"}</button>
        {projectPath && <div className="project-path" title={projectPath}>{projectName(projectPath)}</div>}
        <section className="side-block grow">
          <div className="side-block-head">
            <h2>最近任务</h2>
            {projectPath && (
              <button
                type="button"
                className="new-session-btn"
                data-testid="new-session"
                disabled={running}
                title="在当前项目新建会话"
                onClick={() => void createNewSession()}
              >
                ＋ 新建
              </button>
            )}
          </div>
          {sessions.length === 0 ? (
            <div className="task current" data-testid="task-row" title="当前会话">
              <span className={`dot ${statusTone(state)}`} />
              <span className="task-copy"><span className="task-title">当前会话</span><span className="task-phase" data-testid="run-status">{label}</span></span>
            </div>
          ) : (
            <div className="session-list" role="list">
              {visibleSessions.map((item) => {
                const isActive = item.sessionId === activeSessionId;
                const isRenaming = renamingSessionId === item.sessionId;
                return (
                  <div
                    key={item.sessionId}
                    role="listitem"
                    className={`task session-item ${isActive ? "current" : ""}`}
                    data-testid={isActive ? "task-row" : `session-row-${item.sessionId}`}
                    title={item.title}
                  >
                    <span className={`dot ${isActive ? statusTone(state) : ""}`} />
                    {isRenaming ? (
                      <form
                        className="session-rename-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void commitRenameSession(item.sessionId);
                        }}
                      >
                        <input
                          className="session-rename-input"
                          aria-label="重命名会话"
                          value={renameDraft}
                          maxLength={MAX_SESSION_TITLE_LENGTH}
                          autoFocus
                          onChange={(event) => setRenameDraft(event.target.value)}
                          onBlur={() => void commitRenameSession(item.sessionId)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.preventDefault();
                              setRenamingSessionId(null);
                            }
                          }}
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="task-copy session-select-btn"
                        disabled={running && !isActive}
                        onClick={() => void selectSession(item.sessionId)}
                      >
                        <span className="task-title">{item.title}</span>
                        {isActive && <span className="task-phase" data-testid="run-status">{label}</span>}
                      </button>
                    )}
                    {!isRenaming && (
                      <div className="session-actions">
                        <button
                          type="button"
                          className="session-icon-btn"
                          aria-label={`重命名 ${item.title}`}
                          title="重命名"
                          onClick={() => {
                            setRenamingSessionId(item.sessionId);
                            setRenameDraft(item.title);
                          }}
                        >
                          ✎
                        </button>
                        {visibleSessions.length > 1 && (
                          <button
                            type="button"
                            className="session-icon-btn"
                            aria-label={`归档 ${item.title}`}
                            title="归档"
                            disabled={running && isActive}
                            onClick={() => void toggleArchiveSession(item.sessionId, true)}
                          >
                            ⊟
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {archivedSessions.length > 0 && (
                <div className="archived-section">
                  <button
                    type="button"
                    className="archived-toggle"
                    aria-expanded={showArchived}
                    onClick={() => setShowArchived((open) => !open)}
                  >
                    <span>{showArchived ? "▾" : "▸"}</span> 已归档 ({archivedSessions.length})
                  </button>
                  {showArchived && archivedSessions.map((item) => {
                    const isActive = item.sessionId === activeSessionId;
                    return (
                      <div
                        key={item.sessionId}
                        role="listitem"
                        className={`task session-item archived ${isActive ? "current" : ""}`}
                        data-testid={isActive ? "task-row" : `session-row-${item.sessionId}`}
                        title={item.title}
                      >
                        <span className={`dot ${isActive ? statusTone(state) : ""}`} />
                        <button
                          type="button"
                          className="task-copy session-select-btn"
                          disabled={running && !isActive}
                          onClick={() => void selectSession(item.sessionId)}
                        >
                          <span className="task-title">{item.title}</span>
                          {isActive && <span className="task-phase" data-testid="run-status">{label}</span>}
                        </button>
                        <div className="session-actions">
                          <button
                            type="button"
                            className="session-icon-btn"
                            aria-label={`取消归档 ${item.title}`}
                            title="取消归档"
                            onClick={() => void toggleArchiveSession(item.sessionId, false)}
                          >
                            ↺
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
        <div className="sidebar-foot">
          <button
            type="button"
            className="theme-toggle"
            aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}
          >
            <span className="theme-icon" aria-hidden="true">{theme === "dark" ? "☀" : "☾"}</span>
            <span>{theme === "dark" ? "浅色外观" : "深色外观"}</span>
          </button>
        </div>
      </aside>
      <main className="stage">
        {!sidebarOpen && <button className="reopen-sidebar" type="button" aria-label="展开侧栏" title="展开侧栏 (Ctrl+B)" onClick={() => setSidebarOpen(true)}>☰</button>}
        <header className="stage-head">
          <div>
            <h1>{currentSessionTitle}</h1>
            {projectPath ? <button className="project-identity" type="button" onClick={() => { setCopyPathFeedback(""); setDetailPanel("project"); }}>
              {projectName(projectPath)} <span aria-hidden="true">⌄</span>
            </button> : <p>先选择项目目录</p>}
          </div>
          <div className="head-actions">
            <button className={`quiet-action ${reviewOpen ? "active" : ""}`} type="button" disabled={!projectPath} onClick={() => { setReviewOpen((open) => !open); if (!reviewOpen) void refreshWorkspaceReview(); }}>工作区改动</button>
            <button className="quiet-action" type="button" onClick={() => setDetailPanel("settings")}>设置</button>
            <button className="status-action" type="button" data-testid="status-action" aria-label={`连接状态详情：${hostLabel(state.host)}`} title="连接状态详情" onClick={() => setDetailPanel("status")}>
              <span className={`dot ${state.host.phase === "ready" ? "ready" : state.host.phase === "starting" ? "run" : "bad"}`} />
            </button>
            {!sidebarOpen && <span className={`pill ${statusTone(state)}`} data-testid="phase-pill">{label}</span>}
          </div>
        </header>
        {demoMode && <div className="banner" data-testid="demo-notice" role="status">离线演示：此模式不会读取所选项目文件，也不会连接真实 Provider。</div>}
        {state.notice !== null && (
          <div className="banner" role="status" data-testid="notice">{state.notice}</div>
        )}
        {(state.host.phase === "exited" || state.host.phase === "failed") && (
          <div className="banner banner-recovery" role="alert" data-testid="host-recovery">
            <span>Agent host 已中断。恢复会重新启动 host 并读取已保存会话，不会重新提交运行。</span>
            <button type="button" className="secondary-action" aria-label="重新连接并恢复会话" onClick={() => void recoverHost()}>重新连接并恢复</button>
          </div>
        )}
        {projectError && <div className="banner" role="alert">{projectError}</div>}
        {pendingApprovals.map((approval) => <section className="banner approval-card" key={approval.approvalId} data-testid="approval-card" aria-label="等待审批">
          <strong>请求文件修改</strong><p>{approval.action}</p><p>{approval.context}</p>
          <div className="approval-actions">
            <button type="button" className="secondary-action" onClick={() => void respondApproval(approval, false)}>拒绝</button>
            <button type="button" className="connect-action" onClick={() => void respondApproval(approval, true)}>本次允许</button>
          </div>
        </section>)}
        {reviewOpen && <section className="workspace-review" aria-label="工作区改动">
          <header>
            <strong>工作区改动</strong>
            <button type="button" className={reviewLoading ? "is-loading" : ""} onClick={() => void refreshWorkspaceReview()} disabled={reviewLoading}>
              <span className="refresh-glyph" aria-hidden="true">↻</span> {reviewLoading ? "读取中…" : "刷新"}
            </button>
            <button type="button" aria-label="关闭工作区改动" onClick={() => setReviewOpen(false)}>×</button>
          </header>
          {reviewError && <p role="alert">{reviewError}</p>}
          {workspaceReview?.review.kind === "not-git" && <p>此目录不是 Git 项目。</p>}
          {workspaceReview?.review.kind === "git" && <>
            <ReviewDiff title="未暂存" value={workspaceReview.review.unstaged} />
            <ReviewDiff title="已暂存" value={workspaceReview.review.staged} />
            <section><h3>未跟踪文件</h3>{workspaceReview.review.untracked.length === 0 ? <p>没有未跟踪文件。</p> : workspaceReview.review.untracked.map((file) => <details key={file.path}><summary>{file.path} · {file.kind === "text" ? "文本" : file.kind === "binary" ? "二进制文件" : file.kind === "too-large" ? "文件过大，无法预览" : file.kind === "unsafe" ? "路径不安全" : "无法读取"}</summary>{file.kind === "text" && <><pre>{file.content}</pre><button type="button" onClick={() => { void window.chivgent?.openWorkspaceFile({ projectPath: workspaceReview.projectPath, relativePath: file.path }).then((result) => { if (!result?.ok) setReviewError(result?.message ?? "无法在文件管理器中显示文件。"); }); }}>在文件管理器中显示</button></>}</details>)}</section>
            {workspaceReview.review.truncated && <p role="status">未跟踪文件过多，仅显示前 500 个。</p>}
          </>}
        </section>}
        <dialog className="details-dialog" ref={detailsDialogRef} aria-labelledby="details-title" onClose={() => { setDetailPanel(null); setHasProviderApiKey(false); }}>
          {detailPanel === "project" && <>
            <div className="dialog-head"><div><h2 id="details-title">项目详情</h2><p>当前项目目录</p></div><button type="button" className="dialog-close" aria-label="关闭详情" onClick={() => detailsDialogRef.current?.close()}>×</button></div>
            <div className="detail-block"><span className="detail-label">项目名称</span><strong>{projectName(projectPath)}</strong></div>
            <div className="detail-block"><span className="detail-label">完整路径</span><code className="path-value">{projectPath}</code></div>
            <button type="button" className="secondary-action" onClick={() => {
              void navigator.clipboard.writeText(projectPath).then(() => setCopyPathFeedback("已复制完整路径。"), () => setCopyPathFeedback("复制失败，请手动选择上方路径。"));
            }}>复制完整路径</button>
            {copyPathFeedback && <p className="copy-feedback" role={copyPathFeedback.startsWith("复制失败") ? "alert" : "status"}>{copyPathFeedback}</p>}
          </>}
          {detailPanel === "settings" && <>
            <div className="dialog-head"><div><h2 id="details-title">会话设置</h2><p>Provider 和模型的更改仅用于下一轮运行。</p></div><button type="button" className="dialog-close" aria-label="关闭设置" onClick={() => detailsDialogRef.current?.close()}>×</button></div>
            <div className="settings-form">
              <label>Provider <select aria-label="Provider" data-testid="provider-select" value={provider} disabled={running || connecting} onChange={(event) => { const next = event.target.value; const profile = providerProfiles.find((item) => item.provider === next); setProvider(next); setModel(profile?.model ?? ""); setCompatibleEndpoint(profile?.baseURL ?? (next === "openai-compatible" ? compatibleBaseURLRef.current : "")); setHasProviderApiKey(false); setProfileStatus(""); setSetupApiKey(""); setSetupProvider(""); setSetupError(""); }}>
                <option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option><option value="openai-compatible">OpenAI compatible</option><option value="openrouter">OpenRouter</option><option value="groq">Groq</option><option value="xai">xAI</option><option value="moonshot">Moonshot</option>
              </select></label>
              <div className="model-input-row">
                <label>Model <input aria-label="Model" data-testid="model-input" value={model} placeholder="填写 Provider 模型名称" disabled={running} onChange={(event) => setModel(event.target.value)} /></label>
                <button type="button" className="secondary-action" data-testid="fetch-models" disabled={demoMode || running || connecting || modelList?.requestId !== undefined} onClick={() => void listProviderModels()}>
                  {modelList?.requestId !== undefined ? "获取中…" : "获取模型"}
                </button>
              </div>
              {modelList?.error && <p className="model-list-feedback" role="alert">{modelList.error}{modelList.models !== undefined ? " 已保留上次获取的列表。" : ""}</p>}
              {modelList?.models?.length === 0 && !modelList.error && <p className="model-list-feedback" role="status">Provider 未返回可选模型。</p>}
              {modelList?.models !== undefined && modelList.models.length > 0 &&
                <ModelChoices models={modelList.models} disabled={running} onPick={setModel} />}
              <label>权限模式 <select aria-label="权限模式" data-testid="permission-mode" value={permissionMode} disabled={running} onChange={(event) => setPermissionMode(event.target.value as typeof permissionMode)}>
                <option value="read-only">只读</option><option value="ask-first">逐项审批</option><option value="workspace">工作区自动写入</option>
              </select></label>
              {provider === "openai-compatible" && <label>兼容 endpoint <input aria-label="兼容 endpoint" data-testid="compatible-endpoint" value={compatibleEndpoint} placeholder="https://example.com/v1" disabled={running || modelList?.requestId !== undefined} onChange={(event) => setCompatibleEndpoint(event.target.value)} /></label>}
              <label>API key <input key={provider} ref={providerApiKeyRef} aria-label="API key" data-testid="provider-api-key" type="password" autoComplete="new-password" placeholder={providerProfiles.some((item) => item.provider === provider) ? "已保存；留空保持当前密钥" : "输入 API key"} disabled={running} onChange={(event) => setHasProviderApiKey(event.target.value.trim().length > 0)} /></label>
              <button type="button" className="secondary-action" disabled={running || connecting || (!hasProviderApiKey && !providerProfiles.some((item) => item.provider === provider))} onClick={() => void saveProviderProfile()}>保存 Provider 配置</button>
              {providerConfigNotice && <p role="alert" data-testid="provider-config-notice">{providerConfigNotice}</p>}
              {profileStatus && <p role="status" data-testid="provider-config-status">{profileStatus}</p>}
              {runtimeConfig && <div className="detail-block" data-testid="runtime-config"><span className="detail-label">{running ? "当前运行的有效配置" : "最近一次运行的有效配置"}</span><code className="path-value">{runtimeConfig.provider} · {runtimeConfig.model}{runtimeConfig.baseURL ? ` · ${runtimeConfig.baseURL}` : ""}</code></div>}
            </div>
            <div className="dialog-actions"><button type="button" className="secondary-action" onClick={() => detailsDialogRef.current?.close()}>完成</button></div>
          </>}
          {detailPanel === "status" && <>
            <div className="dialog-head"><div><h2 id="details-title">连接状态</h2><p>{hostLabel(state.host)}</p></div><button type="button" className="dialog-close" aria-label="关闭状态详情" onClick={() => detailsDialogRef.current?.close()}>×</button></div>
            <div className="detail-block" data-testid="host-status"><span className="detail-label">Agent host</span><strong>{hostLabel(state.host)}</strong></div>
            {state.host.message && <div className="detail-block"><span className="detail-label">诊断信息</span><code className="path-value">{state.host.message}</code></div>}
          </>}
        </dialog>
        {state.items.length > 0 && setupForm}
        <div
          className="timeline"
          ref={timelineRef}
          data-testid="timeline"
          onScroll={handleTimelineScroll}
        >
          {state.items.length === 0 ? (
            setupForm ?? <Empty hasProject={projectPath.length > 0} onChooseProject={() => void chooseProject()} disabled={running} />
          ) : (
            <>
              {state.items.map((item) => (
                <ItemView
                  key={item.id}
                  item={item}
                  open={expanded.has(item.id)}
                  onToggle={toggleExpanded}
                />
              ))}
              {showThinking && <ThinkingRow />}
            </>
          )}
        </div>
        {!stuck && state.items.length > 0 && (
          <button
            type="button"
            className="jump"
            data-testid="jump-latest"
            onClick={() => {
              const node = timelineRef.current;
              if (node !== null) {
                if (typeof node.scrollTo === "function") {
                  node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
                } else {
                  node.scrollTop = node.scrollHeight;
                }
              }
              setStuck(true);
            }}
          >
            ↓ 回到最新
          </button>
        )}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <textarea
            ref={composerRef}
            data-testid="composer"
            aria-label="撰写消息"
            aria-description="Enter 发送，Shift+Enter 换行。"
            title="Enter 发送，Shift+Enter 换行"
            rows={2}
            value={draft}
            placeholder={showSetup ? "请先连接模型" : !projectPath ? "请先选择项目目录" : "描述你想让 chivgent 做的事"}
            disabled={state.host.phase !== "ready" || !projectPath || showSetup || connecting}
            onChange={(event) => {
              draftRevisionRef.current += 1;
              setDraft(event.target.value);
            }}
            onCompositionStart={() => {
              ignoreEnter.current = true;
            }}
            onCompositionEnd={() => {
              ignoreEnter.current = true;
              window.setTimeout(() => {
                ignoreEnter.current = false;
              }, 0);
            }}
            onKeyDown={(event) => {
              if (
                shouldSubmitOnEnter({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                  ignoreEnter: ignoreEnter.current,
                })
              ) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          {(draft.length > MAX_PROMPT_LENGTH || model.trim().length > MAX_MODEL_LENGTH) && (
            <div className="composer-limit" data-testid="composer-limit" role="alert">
              {draft.length > MAX_PROMPT_LENGTH
                ? `当前草稿 ${draft.length} / ${MAX_PROMPT_LENGTH} 个字符，请删减后再发送。`
                : `模型名称超过 ${MAX_MODEL_LENGTH} 个字符，请在会话设置中修改。`}
            </div>
          )}
          <div className="composer-bar">
            <div className="composer-meta">
              <button
                type="button"
                className="meta-chip"
                aria-label="当前模型与权限"
                title="点击修改模型与权限 (Ctrl+,)"
                onClick={() => setDetailPanel("settings")}
              >
                <span className="meta-provider">{activeProviderDisplay}</span>
                <span className="meta-sep" aria-hidden="true">·</span>
                <span className="meta-model">{activeModelDisplay}</span>
              </button>
              <span className={`meta-perm perm-${permissionMode}`} title="当前运行权限模式">{permissionDisplay}</span>
              {webSearchActive && <span className="meta-web-search" title="当前模型可自动使用 DeepSeek Search">联网搜索</span>}
              {draft.length > 24_000 && draft.length <= MAX_PROMPT_LENGTH && (
                <span className="meta-count">{draft.length.toLocaleString()} / {MAX_PROMPT_LENGTH.toLocaleString()}</span>
              )}
            </div>
            {running ? (
              <button type="button" className="send stop" data-testid="stop" aria-label="停止当前运行" onClick={() => void stop()}>
                <span className="stop-icon" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                className="send"
                data-testid="send"
                aria-label="发送消息"
                disabled={state.host.phase !== "ready" || !projectPath || showSetup || connecting || draft.trim().length === 0 || draft.length > MAX_PROMPT_LENGTH || model.trim().length > MAX_MODEL_LENGTH || pendingStartRef.current !== null}
              >
                <span aria-hidden="true">↑</span>
              </button>
            )}
          </div>
        </form>
      </main>
    </div>
  );
}

function isDefinitiveStartRejection(code: string): boolean {
  return ["bad_request", "busy", "history_write_failed", "project_required", "request_conflict", "request_expired", "request_log_full"].includes(code);
}

const ReviewDiff = memo(function ReviewDiffImpl({ title, value }: { title: string; value: string }): JSX.Element {
  const lines = useMemo(() => (value.length === 0 ? [] : value.split("\n")), [value]);
  return (
    <section>
      <h3>{title}</h3>
      {lines.length > 0 ? (
        <pre className="diff-pre">
          {lines.map((line, index) => {
            const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")
              ? "diff-meta"
              : line.startsWith("@@")
                ? "diff-hunk"
                : line.startsWith("+")
                  ? "diff-add"
                  : line.startsWith("-")
                    ? "diff-del"
                    : "diff-ctx";
            return <span key={index} className={`diff-line ${cls}`}>{line}{"\n"}</span>;
          })}
        </pre>
      ) : (
        <p>没有{title}改动。</p>
      )}
    </section>
  );
});

const ItemView = memo(function ItemViewImpl(props: {
  item: TimelineItem;
  open: boolean;
  onToggle: (id: string) => void;
}): JSX.Element {
  const { item } = props;
  const [copied, setCopied] = useState(false);

  if (item.kind === "user") {
    return (
      <div className="row user">
        <div className="bubble" data-testid="user-message">{item.text}</div>
      </div>
    );
  }
  if (item.kind === "assistant") {
    return (
      <div className={`row agent ${item.streaming ? "is-streaming" : ""}`}>
        <Mark small />
        <div className="answer-wrap">
          <div className="answer" data-testid="assistant-message">
            <MarkdownContent text={item.text} streaming={item.streaming} />
          </div>
          {!item.streaming && item.text.length > 0 && (
            <div className="answer-actions">
              <button
                type="button"
                className={`copy-answer ${copied ? "copied" : ""}`}
                aria-label="复制回答"
                onClick={() => {
                  void navigator.clipboard?.writeText(item.text).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1600);
                  }, () => {});
                }}
              >
                {copied ? "✓ 已复制" : "复制"}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }
  const status = item.status === "running" ? "进行中" : item.status === "unknown" ? "结果未知" : item.status === "error" ? "出错" : "完成";
  return (
    <article className="tool" data-status={item.status} data-testid="tool-activity">
      <button type="button" className="tool-head" onClick={() => props.onToggle(item.id)} aria-expanded={props.open}>
        <span className="tool-left">
          <span className={`tool-chevron ${props.open ? "open" : ""}`} aria-hidden="true">›</span>
          <span className="tool-name">{item.name}</span>
        </span>
        <span className={`tool-status ${item.status}`}>{status}</span>
      </button>
      {props.open && (
        <div className="tool-body">
          {item.argsText.length > 0 && <pre>{item.argsText}</pre>}
          <pre>{item.output.length > 0 ? item.output : "还没有输出。"}</pre>
        </div>
      )}
    </article>
  );
});

function ThinkingRow(): JSX.Element {
  return (
    <div className="row agent thinking-row" aria-live="polite" aria-label="正在思考">
      <Mark small />
      <div className="thinking-dots">
        <span /><span /><span />
      </div>
    </div>
  );
}

const ModelChoices = memo(function ModelChoicesImpl(props: {
  models: readonly string[];
  disabled: boolean;
  onPick: (model: string) => void;
}): JSX.Element {
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const visible = useMemo(
    () => (needle.length === 0 ? props.models : props.models.filter((id) => id.toLowerCase().includes(needle))),
    [props.models, needle],
  );
  return (
    <div className="model-choices" data-testid="model-choices">
      {props.models.length > 12 && (
        <input
          type="search"
          className="model-choices-filter"
          aria-label="筛选模型"
          placeholder={`筛选 ${props.models.length} 个模型…`}
          value={filter}
          disabled={props.disabled}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      <div className="model-choices-list" role="listbox" aria-label="可用模型列表">
        {visible.length === 0 ? (
          <span className="model-choices-empty">没有匹配的模型。</span>
        ) : visible.map((id) => (
          <button
            key={id}
            type="button"
            className="model-choice-chip"
            disabled={props.disabled}
            onClick={() => props.onPick(id)}
          >
            {id}
          </button>
        ))}
      </div>
    </div>
  );
});

function Empty(props: { hasProject: boolean; onChooseProject: () => void; disabled: boolean }): JSX.Element {
  return (
    <div className="empty">
      <Mark small />
      <h2>你想构建什么？</h2>
      {!props.hasProject && (
        <p className="empty-sub">选择一个本地项目目录开始对话与受控代码编辑。</p>
      )}
    </div>
  );
}

function projectName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function Mark(props: { small?: boolean }): JSX.Element {
  const size = props.small ? 22 : 28;
  return (
    <span className="mark" style={{ width: size, height: size }} aria-hidden="true">
      <img className="mark-image" src={leafMark} alt="" />
    </span>
  );
}

function hostLabel(status: HostStatus): string {
  if (status.phase === "ready") {
    return "Agent host 已连接";
  }
  if (status.message !== undefined && status.message.length > 0) {
    return status.message;
  }
  if (status.phase === "starting") {
    return "正在连接 Agent host";
  }
  return status.phase === "failed" ? "Agent host 启动失败" : "Agent host 已退出";
}

function statusTone(state: { phase: string; host: HostStatus }): string {
  if (state.host.phase === "failed" || state.host.phase === "exited" || state.phase === "error") {
    return "bad";
  }
  if (state.phase === "running" || state.host.phase === "starting") {
    return "run";
  }
  if (state.phase === "stopped") {
    return "stop";
  }
  return "ready";
}
