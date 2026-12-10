import type { HostToMain } from "../protocol/messages.js";

export interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean;
  on(event: "second-instance", listener: () => void): void;
  quit(): void;
}

export interface DesktopNotificationPayload {
  readonly title: string;
  readonly body: string;
}

const MAX_NOTIFICATION_BODY_LENGTH = 160;

export function acquireSingleInstance(app: SingleInstanceApp, onSecondInstance: () => void): boolean {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on("second-instance", onSecondInstance);
  return true;
}

export function focusExistingWindow<T extends FocusableWindow>(
  current: T | undefined,
  create: () => T,
): T {
  if (current === undefined || current.isDestroyed()) {
    return create();
  }
  if (current.isMinimized()) {
    current.restore();
  }
  current.show();
  current.focus();
  return current;
}

export function selectBackgroundNotification(
  message: HostToMain,
  options: { readonly windowFocused: boolean; readonly notificationsEnabled: boolean },
): DesktopNotificationPayload | undefined {
  if (!options.notificationsEnabled || options.windowFocused) {
    return undefined;
  }
  if (message.type === "approval") {
    return {
      title: "chivgent 需要审批",
      body: truncateNotification(message.action || "有待确认的工作区操作，点击查看。"),
    };
  }
  if (message.type === "event" && message.event.type === "agent_end") {
    if (message.event.status === "completed") {
      return {
        title: "chivgent 任务已完成",
        body: "当前运行已结束，点击查看结果。",
      };
    }
    if (message.event.status === "error") {
      return {
        title: "chivgent 任务失败",
        body: truncateNotification(message.event.error || "运行发生错误，点击检查会话状态。"),
      };
    }
    return undefined;
  }
  if (message.type === "error" && message.runId !== undefined && message.code !== "cancelled") {
    return {
      title: "chivgent 运行出错",
      body: truncateNotification(message.message || "运行发生错误，点击检查会话状态。"),
    };
  }
  return undefined;
}

function truncateNotification(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_NOTIFICATION_BODY_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_NOTIFICATION_BODY_LENGTH - 1)}…`;
}
