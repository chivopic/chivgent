import { contextBridge, ipcRenderer } from "electron";
import { IPC } from "../protocol/channels.js";
import { isHostToMain, type HostStatus, type IpcResult, type ApprovalRespondRequest, type ListModelsRequest, type ModelsListedMessage } from "../protocol/messages.js";

export interface DesktopApi {
  initialize(): Promise<IpcResult<unknown>>;
  selectProject(): Promise<IpcResult<unknown>>;
  createSession(payload: { requestId: string; title?: string }): Promise<IpcResult<unknown>>;
  switchSession(payload: { requestId: string; sessionId: string }): Promise<IpcResult<unknown>>;
  renameSession(payload: { requestId: string; sessionId: string; title: string }): Promise<IpcResult<unknown>>;
  archiveSession(payload: { requestId: string; sessionId: string; archived: boolean }): Promise<IpcResult<unknown>>;
  connectDeepSeek(apiKey: string): Promise<IpcResult<unknown>>;
  saveProviderProfile(payload: { requestId: string; provider: string; model: string; apiKey?: string; baseURL?: string }): Promise<IpcResult<unknown>>;
  listModels(payload: Omit<ListModelsRequest, "type">): Promise<IpcResult<ModelsListedMessage>>;
  start(payload: { requestId: string; prompt: string; provider?: string; model?: string; permissionMode?: "read-only" | "ask-first" | "workspace" }): Promise<IpcResult<unknown>>;
  interrupt(payload: { requestId: string; runId: string }): Promise<IpcResult<unknown>>;
  approvalRespond(payload: Omit<ApprovalRespondRequest, "type">): Promise<IpcResult<unknown>>;
  workspaceReview(payload: { requestId: string; projectPath: string }): Promise<IpcResult<unknown>>;
  openWorkspaceFile(payload: { projectPath: string; relativePath: string }): Promise<IpcResult<unknown>>;
  onEvent(listener: (message: unknown) => void): () => void;
  onHostStatus(listener: (status: HostStatus) => void): () => void;
}

const api: DesktopApi = {
  initialize: () => ipcRenderer.invoke(IPC.initialize),
  selectProject: () => ipcRenderer.invoke(IPC.selectProject),
  createSession: (payload) => ipcRenderer.invoke(IPC.createSession, payload),
  switchSession: (payload) => ipcRenderer.invoke(IPC.switchSession, payload),
  renameSession: (payload) => ipcRenderer.invoke(IPC.renameSession, payload),
  archiveSession: (payload) => ipcRenderer.invoke(IPC.archiveSession, payload),
  connectDeepSeek: (apiKey) => ipcRenderer.invoke(IPC.connectDeepSeek, apiKey),
  saveProviderProfile: (payload) => ipcRenderer.invoke(IPC.saveProviderProfile, payload),
  listModels: (payload) => ipcRenderer.invoke(IPC.listModels, payload),
  start: (payload) => ipcRenderer.invoke(IPC.start, payload),
  interrupt: (payload) => ipcRenderer.invoke(IPC.interrupt, payload),
  approvalRespond: (payload) => ipcRenderer.invoke(IPC.approvalRespond, payload),
  workspaceReview: (payload) => ipcRenderer.invoke(IPC.workspaceReview, payload),
  openWorkspaceFile: (payload) => ipcRenderer.invoke(IPC.openWorkspaceFile, payload),
  onEvent: (listener) => subscribe(IPC.event, listener, isHostToMain),
  onHostStatus: (listener) => subscribe(IPC.hostStatus, listener, isHostStatus),
};

contextBridge.exposeInMainWorld("chivgent", api);

function subscribe<T>(
  channel: string,
  listener: (payload: T) => void,
  accept: (value: unknown) => value is T,
): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
    if (accept(payload)) {
      listener(payload);
    }
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

function isHostStatus(value: unknown): value is HostStatus {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const phase = (value as { phase?: unknown }).phase;
  return phase === "starting" || phase === "ready" || phase === "failed" || phase === "exited";
}
