import { describe, expect, it, vi } from "vitest";
import {
  acquireSingleInstance,
  focusExistingWindow,
  selectBackgroundNotification,
  type FocusableWindow,
  type SingleInstanceApp,
} from "../src/main/app-lifecycle.js";

function makeWindow(overrides: Partial<FocusableWindow> = {}): FocusableWindow {
  return {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    ...overrides,
  };
}

describe("desktop main lifecycle", () => {
  it("quits secondary instances and binds foreground restore on the primary instance", () => {
    let listener: (() => void) | undefined;
    const quit = vi.fn();
    const primaryApp: SingleInstanceApp = {
      requestSingleInstanceLock: () => true,
      on: (_event, cb) => { listener = cb; },
      quit,
    };
    const onSecond = vi.fn();
    expect(acquireSingleInstance(primaryApp, onSecond)).toBe(true);
    expect(quit).not.toHaveBeenCalled();
    expect(listener).toBe(onSecond);
    listener?.();
    expect(onSecond).toHaveBeenCalledTimes(1);

    const secondaryQuit = vi.fn();
    const secondaryOn = vi.fn();
    const secondaryApp: SingleInstanceApp = {
      requestSingleInstanceLock: () => false,
      on: secondaryOn,
      quit: secondaryQuit,
    };
    expect(acquireSingleInstance(secondaryApp, onSecond)).toBe(false);
    expect(secondaryQuit).toHaveBeenCalledTimes(1);
    expect(secondaryOn).not.toHaveBeenCalled();
  });

  it("restores and focuses a minimized existing window or creates one when missing/destroyed", () => {
    const minimized = makeWindow({ isMinimized: () => true });
    const create = vi.fn(() => makeWindow());
    expect(focusExistingWindow(minimized, create)).toBe(minimized);
    expect(minimized.restore).toHaveBeenCalledTimes(1);
    expect(minimized.show).toHaveBeenCalledTimes(1);
    expect(minimized.focus).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();

    const destroyed = makeWindow({ isDestroyed: () => true });
    const replacement = makeWindow();
    const createReplacement = vi.fn(() => replacement);
    expect(focusExistingWindow(destroyed, createReplacement)).toBe(replacement);
    expect(createReplacement).toHaveBeenCalledTimes(1);
    expect(focusExistingWindow(undefined, createReplacement)).toBe(replacement);
    expect(createReplacement).toHaveBeenCalledTimes(2);
  });

  it("notifies only when unfocused and enabled, and only for approvals, completion, or errors", () => {
    const bg = { windowFocused: false, notificationsEnabled: true };
    const fg = { windowFocused: true, notificationsEnabled: true };
    const disabled = { windowFocused: false, notificationsEnabled: false };

    const approval = {
      type: "approval" as const,
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      approvalId: "app-1",
      action: "write_file src/app.ts",
      context: "Workspace file change",
    };
    expect(selectBackgroundNotification(approval, bg)).toEqual({
      title: "chivgent 需要审批",
      body: "write_file src/app.ts",
    });
    expect(selectBackgroundNotification(approval, fg)).toBeUndefined();
    expect(selectBackgroundNotification(approval, disabled)).toBeUndefined();

    // Streaming deltas and tool progress must never trigger desktop notifications.
    expect(selectBackgroundNotification({
      type: "event",
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      sequence: 1,
      event: { type: "message_update", delta: "hello" },
    }, bg)).toBeUndefined();
    expect(selectBackgroundNotification({
      type: "event",
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      sequence: 2,
      event: { type: "tool_execution_start", toolName: "read_file" },
    }, bg)).toBeUndefined();

    // Completed and error terminal events notify in background; user-initiated aborts stay quiet.
    expect(selectBackgroundNotification({
      type: "event",
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      sequence: 3,
      event: { type: "agent_end", status: "completed" },
    }, bg)).toEqual({
      title: "chivgent 任务已完成",
      body: "当前运行已结束，点击查看结果。",
    });
    expect(selectBackgroundNotification({
      type: "event",
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      sequence: 4,
      event: { type: "agent_end", status: "error", error: "Provider 500" },
    }, bg)).toEqual({
      title: "chivgent 任务失败",
      body: "Provider 500",
    });
    expect(selectBackgroundNotification({
      type: "event",
      hostInstanceId: "host-1",
      sessionId: "session-1",
      runId: "run-1",
      sequence: 5,
      event: { type: "agent_end", status: "aborted" },
    }, bg)).toBeUndefined();

    // Run-scoped errors notify in background; cancelled or non-run errors do not.
    expect(selectBackgroundNotification({
      type: "error",
      runId: "run-1",
      code: "run_error",
      message: "Network timeout",
    }, bg)).toEqual({
      title: "chivgent 运行出错",
      body: "Network timeout",
    });
    expect(selectBackgroundNotification({
      type: "error",
      runId: "run-1",
      code: "cancelled",
      message: "运行已停止。",
    }, bg)).toBeUndefined();
    expect(selectBackgroundNotification({
      type: "error",
      code: "bad_request",
      message: "Invalid prompt",
    }, bg)).toBeUndefined();
  });
});
