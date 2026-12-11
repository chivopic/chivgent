import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, shell } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import { normalizeRelativePath, rejectExplicitDirectorySymlink, resolveExistingPath } from "../../../../src/workspace/paths.js";
import { isForbiddenDesktopReviewPath } from "../workspace-policy.js";
import { activeWorkspaceAfterHostReply } from "./workspace-selection.js";
import { randomUUID } from "node:crypto";
import { IPC } from "../protocol/channels.js";
import {
  validateMainToHost,
  type HostStatus,
  type HostToMain,
  type IpcResult,
} from "../protocol/messages.js";
import { createHostBridge, type HostBridge } from "./host-bridge.js";
import { deepSeekCredentialCodec } from "./deepseek-credentials.js";
import { routeApproval } from "./approval-routing.js";
import { acquireSingleInstance, focusExistingWindow, selectBackgroundNotification } from "./app-lifecycle.js";
import { RendererLifecycle } from "./renderer-lifecycle.js";

let mainWindow: BrowserWindow | undefined;
let quitting = false;
let activeWorkspacePath: string | undefined;
const bridge: HostBridge = createHostBridge(deepSeekCredentialCodec);
const pendingApprovals = new Map<string, Extract<HostToMain, { type: "approval" }>>();
const rendererLifecycle = new RendererLifecycle();

function windowIconPath(): string | undefined {
  if (process.platform === "darwin") return undefined;
  const filename = process.platform === "win32" ? "icon.ico" : "icon.png";
  const candidates = [
    join(process.resourcesPath, filename),
    join(app.getAppPath(), "resources", filename),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function createWindow(): BrowserWindow {
  rendererLifecycle.markGone();
  const icon = windowIconPath();
  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 880,
    minHeight: 600,
    show: false,
    title: "chivgent",
    backgroundColor: "#faf9f5",
    autoHideMenuBar: process.platform !== "darwin",
    ...(icon === undefined ? {} : { icon }),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  window.once("ready-to-show", () => {
    window.show();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("render-process-gone", () => {
    rendererLifecycle.markGone();
    for (const approval of pendingApprovals.values()) {
      void bridge.request({ type: "approval-respond", requestId: `renderer-gone-${randomUUID()}`, hostInstanceId: approval.hostInstanceId, sessionId: approval.sessionId, runId: approval.runId, approvalId: approval.approvalId, approved: false }).catch(() => {});
    }
    pendingApprovals.clear();
  });
  window.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  window.on("close", (event) => {
    if (quitting || process.platform !== "darwin") {
      return;
    }
    event.preventDefault();
    window.hide();
  });
  if (process.env["ELECTRON_RENDERER_URL"] !== undefined) {
    void window.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }
  return window;
}

function sendToRenderer(channel: string, payload: unknown): void {
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isDestroyed()) {
    return;
  }
  contents.send(channel, payload);
}

function assertSender(sender: Electron.WebContents): void {
  if (mainWindow === undefined || sender !== mainWindow.webContents) {
    throw new Error("Rejected renderer sender.");
  }
}

function installIpc(): void {
  ipcMain.handle(IPC.initialize, async (event) => {
    assertSender(event.sender);
    rendererLifecycle.markReady();
    return callHost({ type: "initialize", requestId: `boot-${randomUUID()}` });
  });
  ipcMain.handle(IPC.selectProject, async (event) => {
    assertSender(event.sender);
    const choice = await dialog.showOpenDialog(mainWindow!, { properties: ["openDirectory", "createDirectory"] });
    if (choice.canceled || choice.filePaths[0] === undefined) return failure("cancelled", "未选择项目目录。");
    return callHost({ type: "select-project", requestId: `project-${randomUUID()}`, path: choice.filePaths[0] });
  });
  ipcMain.handle(IPC.createSession, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "create-session" });
    if (typeof request === "string" || request.type !== "create-session") return failure("bad_request", typeof request === "string" ? request : "Invalid create-session.");
    return callHost(request);
  });
  ipcMain.handle(IPC.switchSession, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "switch-session" });
    if (typeof request === "string" || request.type !== "switch-session") return failure("bad_request", typeof request === "string" ? request : "Invalid switch-session.");
    return callHost(request);
  });
  ipcMain.handle(IPC.renameSession, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "rename-session" });
    if (typeof request === "string" || request.type !== "rename-session") return failure("bad_request", typeof request === "string" ? request : "Invalid rename-session.");
    return callHost(request);
  });
  ipcMain.handle(IPC.archiveSession, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "archive-session" });
    if (typeof request === "string" || request.type !== "archive-session") return failure("bad_request", typeof request === "string" ? request : "Invalid archive-session.");
    return callHost(request);
  });
  ipcMain.handle(IPC.connectDeepSeek, async (event, apiKey: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ type: "connect-deepseek", requestId: `connect-${randomUUID()}`, apiKey });
    if (typeof request === "string") return failure("bad_request", request);
    return callHost(request);
  });
  ipcMain.handle(IPC.saveProviderProfile, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "save-provider-profile" });
    if (typeof request === "string" || request.type !== "save-provider-profile") return failure("bad_request", typeof request === "string" ? request : "Invalid Provider profile.");
    return callHost(request);
  });
  ipcMain.handle(IPC.listModels, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "list-models" });
    if (typeof request === "string") return failure("bad_request", request);
    if (request.type !== "list-models") return failure("bad_request", "模型列表请求无效。");
    const result = await callHost(request);
    if (!result.ok) return result;
    if (result.value.type !== "models-listed" || result.value.provider !== request.provider) {
      return failure("bad_response", "模型列表响应无效。");
    }
    return result;
  });
  ipcMain.handle(IPC.start, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({
      ...(typeof payload === "object" && payload !== null ? payload : {}),
      type: "start",
    });
    if (typeof request === "string" || request.type !== "start") {
      return failure("bad_request", typeof request === "string" ? request : "Invalid start.");
    }
    return callHost(request);
  });
  ipcMain.handle(IPC.interrupt, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({
      ...(typeof payload === "object" && payload !== null ? payload : {}),
      type: "interrupt",
    });
    if (typeof request === "string" || request.type !== "interrupt") {
      return failure(
        "bad_request",
        typeof request === "string" ? request : "Invalid interrupt.",
      );
    }
    return callHost(request);
  });
  ipcMain.handle(IPC.approvalRespond, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "approval-respond" });
    if (typeof request === "string" || request.type !== "approval-respond") return failure("bad_request", typeof request === "string" ? request : "Invalid approval response.");
    const result = await callHost(request);
    if (result.ok && result.value.type === "approval-responded") pendingApprovals.delete(request.approvalId);
    return result;
  });
  ipcMain.handle(IPC.workspaceReview, async (event, payload: unknown) => {
    assertSender(event.sender);
    const request = validateMainToHost({ ...(typeof payload === "object" && payload !== null ? payload : {}), type: "workspace-review" });
    if (typeof request === "string" || request.type !== "workspace-review") return failure("bad_request", typeof request === "string" ? request : "Invalid workspace review.");
    return callHost(request);
  });
  ipcMain.handle(IPC.openWorkspaceFile, async (event, payload: unknown) => {
    assertSender(event.sender);
    if (typeof payload !== "object" || payload === null) return failure("bad_request", "Invalid workspace file.");
    const data = payload as { projectPath?: unknown; relativePath?: unknown };
    if (typeof activeWorkspacePath !== "string" || data.projectPath !== activeWorkspacePath || typeof data.relativePath !== "string" || data.relativePath.length === 0) return failure("bad_request", "Invalid workspace file path.");
    try {
      if (isForbiddenDesktopReviewPath(data.relativePath)) return failure("unsafe_path", "此路径属于受保护的工作区内容。");
      normalizeRelativePath(activeWorkspacePath, data.relativePath);
      const resolved = await resolveExistingPath(activeWorkspacePath, data.relativePath);
      await rejectExplicitDirectorySymlink(activeWorkspacePath, resolved, data.relativePath);
      const target = resolved.realTarget;
      if (!(await stat(target)).isFile()) return failure("unsafe_path", "目标文件不在当前项目内，或不是普通文件。");
      shell.showItemInFolder(target);
      return { ok: true, value: { opened: true } };
    } catch (error: unknown) { return failure("open_failed", error instanceof Error ? error.message : "无法在文件管理器中显示文件。"); }
  });
}

async function callHost(message: Parameters<HostBridge["request"]>[0]): Promise<IpcResult<HostToMain>> {
  try {
    const value = await bridge.request(message);
    activeWorkspacePath = activeWorkspaceAfterHostReply(activeWorkspacePath, value);
    if (value.type === "error") {
      return failure(value.code, value.message);
    }
    return { ok: true, value };
  } catch (error: unknown) {
    return failure(
      "host_unavailable",
      message.type !== "list-models" && error instanceof Error ? error.message : "Agent host 没有回应。",
    );
  }
}

function failure(code: string, message: string): IpcResult<never> {
  return { ok: false, code, message };
}

function installMenu(): void {
  app.setName("chivgent");
  const editMenu: Electron.MenuItemConstructorOptions = {
    label: "编辑",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  };
  const template: Electron.MenuItemConstructorOptions[] = process.platform === "darwin"
    ? [
      {
        label: "chivgent",
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: "退出 chivgent" },
        ],
      },
      editMenu,
    ]
    : [
      {
        label: "文件",
        submenu: [{ role: "quit", label: "退出 chivgent" }],
      },
      editMenu,
    ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function maybeNotifyBackground(message: HostToMain): void {
  const notificationsEnabled = process.env["CHIVGENT_E2E_XVFB"] !== "1" && Notification.isSupported();
  const windowFocused = mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused();
  const payload = selectBackgroundNotification(message, { windowFocused, notificationsEnabled });
  if (payload === undefined) return;
  const icon = windowIconPath();
  const notification = new Notification({
    title: payload.title,
    body: payload.body,
    ...(icon === undefined ? {} : { icon }),
  });
  notification.on("click", () => {
    if (!app.isReady()) return;
    mainWindow = focusExistingWindow(mainWindow, createWindow);
  });
  notification.show();
}

const hasSingleInstanceLock = acquireSingleInstance(app, () => {
  if (!app.isReady()) return;
  mainWindow = focusExistingWindow(mainWindow, createWindow);
});

app.setAboutPanelOptions({
  applicationName: "chivgent",
  applicationVersion: app.getVersion(),
  copyright: "chivgent Desktop",
});

if (hasSingleInstanceLock) {
  app.whenReady().then(() => {
    if (process.platform === "win32") {
      app.setAppUserModelId("com.chivopic.chivgent.desktop");
    }
    if (!app.isPackaged && process.platform === "darwin") {
      app.dock?.setIcon(join(app.getAppPath(), "resources", "icon.png"));
    }
    installMenu();
    installIpc();
    process.env["CHIVGENT_DESKTOP_HISTORY_DIR"] ??= join(app.getPath("userData"), "desktop-history-v1");
    process.env["CHIVGENT_DESKTOP_CONFIG_DIR"] ??= join(app.getPath("userData"), "desktop-config-v1");
    bridge.onEvent((message) => {
      if (message.type === "models-listed") return;
      if (message.type === "approval") {
        routeApproval(
          message,
          () => rendererLifecycle.isAlive() && mainWindow !== undefined && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed(),
          (approval) => pendingApprovals.set(approval.approvalId, approval),
          (approval) => {
            void bridge.request({ type: "approval-respond", requestId: `renderer-unavailable-${randomUUID()}`, hostInstanceId: approval.hostInstanceId, sessionId: approval.sessionId, runId: approval.runId, approvalId: approval.approvalId, approved: false }).catch(() => {});
          },
          (approval) => {
            sendToRenderer(IPC.event, approval);
            maybeNotifyBackground(approval);
          },
        );
        return;
      }
      if (message.type === "interrupted" && message.accepted) {
        for (const [approvalId, approval] of pendingApprovals) if (approval.runId === message.runId) pendingApprovals.delete(approvalId);
      }
      sendToRenderer(IPC.event, message);
      maybeNotifyBackground(message);
    });
    bridge.onStatus((status: HostStatus) => {
      sendToRenderer(IPC.hostStatus, status);
    });
    // Boot the Agent host in parallel with BrowserWindow creation to cut cold startup latency.
    bridge.start();
    mainWindow = createWindow();
    app.on("activate", () => {
      mainWindow = focusExistingWindow(mainWindow, createWindow);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("before-quit", (event) => {
    if (quitting) {
      return;
    }
    event.preventDefault();
    quitting = true;
    void bridge.shutdown().catch((error: unknown) => {
      console.error("Agent host shutdown failed; continuing application exit after reporting the cleanup error.", error);
    }).finally(() => {
      app.quit();
    });
  });
}

