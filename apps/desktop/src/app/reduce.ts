import type { AgentEventPayload, HostStatus, SessionSnapshot } from "../protocol/messages.js";

export type RunPhase = "idle" | "running" | "completed" | "stopped" | "error";

export interface UserItem {
  readonly kind: "user";
  readonly id: string;
  readonly text: string;
}

export interface AssistantItem {
  readonly kind: "assistant";
  readonly id: string;
  readonly runId: string;
  readonly turn: number;
  readonly text: string;
  readonly streaming: boolean;
}

export interface ToolItem {
  readonly kind: "tool";
  readonly id: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly argsText: string;
  readonly output: string;
  readonly status: "running" | "done" | "error" | "unknown";
}

export type TimelineItem = UserItem | AssistantItem | ToolItem;

export interface DeskState {
  readonly host: HostStatus;
  readonly phase: RunPhase;
  readonly runId: string | null;
  readonly notice: string | null;
  readonly items: readonly TimelineItem[];
  readonly lastSequence: number;
  readonly sequenceGap: boolean;
  readonly hostInstanceId: string | null;
  readonly sessionId: string | null;
}

export interface QueuedAgentEvent {
  readonly hostInstanceId?: string;
  readonly sessionId?: string;
  readonly runId: string;
  readonly sequence: number;
  readonly event: AgentEventPayload;
}

export type DeskAction =
  | { readonly type: "host"; readonly status: HostStatus }
  | { readonly type: "submit"; readonly text: string }
  | { readonly type: "reject-submit"; readonly text: string; readonly message: string }
  | { readonly type: "started"; readonly runId: string }
  | { readonly type: "agent"; readonly hostInstanceId?: string; readonly sessionId?: string; readonly runId: string; readonly sequence: number; readonly event: AgentEventPayload }
  | { readonly type: "agent-batch"; readonly events: readonly QueuedAgentEvent[] }
  | { readonly type: "run-error"; readonly runId: string; readonly message: string; readonly cancelled?: boolean }
  | { readonly type: "fail"; readonly message: string }
  | { readonly type: "cancelled" }
  | { readonly type: "hydrate"; readonly snapshot: SessionSnapshot }
  | { readonly type: "reset" };

export const initialDeskState: DeskState = {
  host: { phase: "starting", message: "正在连接 Agent host。" },
  phase: "idle",
  runId: null,
  notice: null,
  items: [],
  lastSequence: 0,
  sequenceGap: false,
  hostInstanceId: null,
  sessionId: null,
};

export function reduceDesk(state: DeskState, action: DeskAction): DeskState {
  switch (action.type) {
    case "host":
      return applyHost(state, action.status);
    case "reset":
      return { ...initialDeskState, host: state.host };
    case "hydrate":
      return hydrateSnapshot(state, action.snapshot);
    case "submit":
      return {
        ...state,
        phase: "running",
        runId: null,
        notice: null,
        items: [...state.items, { kind: "user", id: `user-${state.items.length}`, text: action.text }],
      };
    case "reject-submit": {
      if (state.phase !== "running" || state.runId !== null) return state;
      let rejectedIndex = -1;
      for (let index = state.items.length - 1; index >= 0; index -= 1) {
        const item = state.items[index];
        if (item?.kind === "user" && item.text === action.text) {
          rejectedIndex = index;
          break;
        }
      }
      return {
        ...state,
        phase: "error",
        runId: null,
        notice: action.message,
        items: rejectedIndex < 0 ? state.items : state.items.filter((_, index) => index !== rejectedIndex),
      };
    }
    case "started":
      // An asynchronous ACK must not resurrect an already completed run.
      if (state.phase !== "running" || (state.runId !== null && state.runId !== action.runId)) return state;
      return { ...state, runId: action.runId, notice: null };
    case "run-error":
      if (state.phase !== "running" || state.runId !== action.runId) return state;
      {
        const items = settleInterrupted(state.items, action.runId);
        const hasUnknownTool = containsUnknownTool(items, action.runId);
        return action.cancelled
          ? { ...state, items, phase: "stopped", runId: null, notice: hasUnknownTool ? "运行已停止；未完成工具的执行结果未知，请检查工作区。" : "运行已停止。" }
          : { ...state, items, phase: "error", notice: action.message };
      }
    case "fail":
      return { ...state, items: settleInterrupted(state.items, state.runId ?? undefined), phase: "error", notice: action.message };
    case "cancelled":
      {
        const items = settleInterrupted(state.items, state.runId ?? undefined);
        return {
          ...state,
          items,
          phase: "stopped",
          runId: null,
          notice: state.runId !== null && containsUnknownTool(items, state.runId)
            ? "运行已停止；未完成工具的执行结果未知，请检查工作区。"
            : "运行已停止。",
        };
      }
    case "agent":
      return applyEvent(state, action.runId, action.sequence, action.event, action.hostInstanceId, action.sessionId);
    case "agent-batch":
      return applyEventBatch(state, action.events);
  }
}

function hydrateSnapshot(state: DeskState, snapshot: SessionSnapshot): DeskState {
  const runs = snapshot.runs ?? (snapshot.run === undefined ? [] : [snapshot.run]);
  if (runs.length === 0) {
    let notice: string | null = null;
    if (snapshot.incomplete) {
      const reason = snapshot.corruption === "uncertain" ? "保存结果未确认" : snapshot.corruption === "tail" ? "尾部损坏" : snapshot.corruption === "middle" ? "中间损坏" : "原因未知";
      notice = `历史记录不完整（${reason}）。`;
    }
    return {
      ...initialDeskState,
      host: state.host,
      hostInstanceId: snapshot.hostInstanceId,
      sessionId: snapshot.sessionId,
      lastSequence: snapshot.sequence,
      notice,
    };
  }

  // Group events by runId in a single O(E) pass instead of O(R * E) filtering.
  const eventsByRun = new Map<string, Array<SessionSnapshot["events"][number]>>();
  for (let i = 0; i < snapshot.events.length; i += 1) {
    const item = snapshot.events[i]!;
    let bucket = eventsByRun.get(item.runId);
    if (bucket === undefined) {
      bucket = [];
      eventsByRun.set(item.runId, bucket);
    }
    bucket.push(item);
  }

  // Single-pass mutable builder with O(1) index maps for assistants and tools.
  const items: TimelineItem[] = [];
  const assistantIndex = new Map<string, number>();
  const assistantChunks = new Map<number, string[]>();
  const toolIndex = new Map<string, number>();
  let phase: RunPhase = "idle";
  let runId: string | null = null;
  let notice: string | null = null;

  const flushAssistantText = (idx: number): AssistantItem => {
    const current = items[idx] as AssistantItem;
    const chunks = assistantChunks.get(idx);
    if (chunks !== undefined && chunks.length > 0) {
      const merged = current.text + chunks.join("");
      chunks.length = 0;
      const updated: AssistantItem = { ...current, text: merged };
      items[idx] = updated;
      return updated;
    }
    return current;
  };

  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r]!;
    items.push({ kind: "user", id: `user-${items.length}`, text: run.prompt });
    phase = "running";
    runId = run.runId;
    notice = null;

    const runEvents = eventsByRun.get(run.runId);
    if (runEvents !== undefined) {
      for (let e = 0; e < runEvents.length; e += 1) {
        if (phase !== "running" || runId !== run.runId) break;
        const event = runEvents[e]!.event;
        switch (event.type) {
          case "message_update": {
            const turn = event.turn ?? 0;
            const delta = event.delta ?? "";
            const key = `${run.runId}:${turn}`;
            const existingIdx = assistantIndex.get(key);
            if (existingIdx === undefined) {
              const idx = items.length;
              assistantIndex.set(key, idx);
              items.push({ kind: "assistant", id: `assistant-${run.runId}-${turn}`, runId: run.runId, turn, text: delta, streaming: true });
            } else {
              let chunks = assistantChunks.get(existingIdx);
              if (chunks === undefined) {
                chunks = [];
                assistantChunks.set(existingIdx, chunks);
              }
              chunks.push(delta);
              const current = items[existingIdx] as AssistantItem;
              if (!current.streaming) {
                items[existingIdx] = { ...current, streaming: true };
              }
            }
            break;
          }
          case "message_end": {
            const turn = event.turn ?? 0;
            const text = event.message?.content ?? "";
            const key = `${run.runId}:${turn}`;
            const existingIdx = assistantIndex.get(key);
            if (existingIdx === undefined) {
              assistantIndex.set(key, items.length);
              items.push({ kind: "assistant", id: `assistant-${run.runId}-${turn}`, runId: run.runId, turn, text, streaming: false });
            } else {
              assistantChunks.delete(existingIdx);
              const current = items[existingIdx] as AssistantItem;
              items[existingIdx] = { ...current, text, streaming: false };
            }
            break;
          }
          case "tool_execution_start": {
            const toolCallId = event.toolCallId ?? "";
            const key = `${run.runId}:${toolCallId}`;
            const tool: ToolItem = {
              kind: "tool",
              id: `${run.runId}-${event.toolCallId ?? `tool-${items.length}`}`,
              runId: run.runId,
              toolCallId,
              name: event.toolName ?? "tool",
              argsText: formatArgs(event.arguments),
              output: "",
              status: "running",
            };
            const existingIdx = toolIndex.get(key);
            if (existingIdx === undefined) {
              toolIndex.set(key, items.length);
              items.push(tool);
            } else {
              items[existingIdx] = tool;
            }
            break;
          }
          case "tool_execution_update": {
            if (event.toolCallId !== undefined) {
              const existingIdx = toolIndex.get(`${run.runId}:${event.toolCallId}`);
              if (existingIdx !== undefined) {
                const current = items[existingIdx] as ToolItem;
                items[existingIdx] = { ...current, output: event.content ?? "" };
              }
            }
            break;
          }
          case "tool_execution_end": {
            if (event.toolCallId !== undefined) {
              const existingIdx = toolIndex.get(`${run.runId}:${event.toolCallId}`);
              if (existingIdx !== undefined) {
                const current = items[existingIdx] as ToolItem;
                items[existingIdx] = {
                  ...current,
                  output: event.content ?? "",
                  status: event.isError === true ? "error" : "done",
                };
              }
            }
            break;
          }
          case "agent_end": {
            phase = phaseFromAgent(event.status);
            for (const idx of assistantChunks.keys()) flushAssistantText(idx);
            settleInterruptedInPlace(items, run.runId);
            if (event.status === "error") {
              notice = event.error ?? "运行失败。";
            }
            break;
          }
        }
      }
    }

    if (run.status === "interrupted" || run.status === "unknown" || run.status === "started") {
      phase = "error";
      for (const idx of assistantChunks.keys()) flushAssistantText(idx);
      settleInterruptedInPlace(items, run.runId);
      runId = null;
      notice = "运行中断，结果未知；请检查工作区。没有自动重放工具。";
    }
  }

  for (const idx of assistantChunks.keys()) flushAssistantText(idx);

  if (snapshot.incomplete) {
    const reason = snapshot.corruption === "uncertain" ? "保存结果未确认" : snapshot.corruption === "tail" ? "尾部损坏" : snapshot.corruption === "middle" ? "中间损坏" : "原因未知";
    notice = `${notice ? `${notice} ` : ""}历史记录不完整（${reason}）。`;
  }

  return {
    host: state.host,
    phase,
    runId,
    notice,
    items,
    lastSequence: snapshot.sequence,
    sequenceGap: false,
    hostInstanceId: snapshot.hostInstanceId,
    sessionId: snapshot.sessionId,
  };
}

function applyEventBatch(state: DeskState, events: readonly QueuedAgentEvent[]): DeskState {
  if (events.length === 0) return state;
  if (events.length === 1) {
    const first = events[0]!;
    return applyEvent(state, first.runId, first.sequence, first.event, first.hostInstanceId, first.sessionId);
  }
  let items: TimelineItem[] | null = null;
  let phase = state.phase;
  let lastSequence = state.lastSequence;
  let sequenceGap = state.sequenceGap;
  let notice = state.notice;
  let changed = false;

  const ensureMutableItems = (): TimelineItem[] => {
    if (items === null) items = state.items.slice();
    return items;
  };

  for (let i = 0; i < events.length; i += 1) {
    const entry = events[i]!;
    if (entry.sequence <= lastSequence) continue;
    if (state.hostInstanceId !== null && entry.hostInstanceId !== undefined && state.hostInstanceId !== entry.hostInstanceId) continue;
    if (state.sessionId !== null && entry.sessionId !== undefined && state.sessionId !== entry.sessionId) continue;
    if (phase !== "running" || state.runId !== entry.runId) continue;

    const gap = lastSequence !== 0 && entry.sequence !== lastSequence + 1;
    lastSequence = Math.max(lastSequence, entry.sequence);
    if (gap) {
      sequenceGap = true;
      notice = "事件序列不连续，时间线可能不完整。";
    }
    changed = true;

    const event = entry.event;
    switch (event.type) {
      case "message_update": {
        const turn = event.turn ?? 0;
        let combinedDelta = event.delta ?? "";
        // Coalesce consecutive message_update events for the same (runId, turn) in this batch.
        while (i + 1 < events.length) {
          const nextEntry = events[i + 1]!;
          if (
            nextEntry.event.type !== "message_update" ||
            nextEntry.runId !== entry.runId ||
            (nextEntry.event.turn ?? 0) !== turn ||
            nextEntry.sequence <= lastSequence ||
            (state.hostInstanceId !== null && nextEntry.hostInstanceId !== undefined && state.hostInstanceId !== nextEntry.hostInstanceId) ||
            (state.sessionId !== null && nextEntry.sessionId !== undefined && state.sessionId !== nextEntry.sessionId)
          ) {
            break;
          }
          const nextGap = lastSequence !== 0 && nextEntry.sequence !== lastSequence + 1;
          lastSequence = Math.max(lastSequence, nextEntry.sequence);
          if (nextGap) {
            sequenceGap = true;
            notice = "事件序列不连续，时间线可能不完整。";
          }
          combinedDelta += nextEntry.event.delta ?? "";
          i += 1;
        }
        const list = ensureMutableItems();
        const index = findAssistant(list, entry.runId, turn);
        if (index === -1) {
          list.push({ kind: "assistant", id: `assistant-${entry.runId}-${turn}`, runId: entry.runId, turn, text: combinedDelta, streaming: true });
        } else {
          const current = list[index];
          if (current !== undefined && current.kind === "assistant") {
            list[index] = { ...current, text: current.text + combinedDelta, streaming: true };
          }
        }
        break;
      }
      case "message_end": {
        const turn = event.turn ?? 0;
        const text = event.message?.content ?? "";
        const list = ensureMutableItems();
        const index = findAssistant(list, entry.runId, turn);
        if (index === -1) {
          list.push({ kind: "assistant", id: `assistant-${entry.runId}-${turn}`, runId: entry.runId, turn, text, streaming: false });
        } else {
          const current = list[index];
          if (current !== undefined && current.kind === "assistant") {
            list[index] = { ...current, text, streaming: false };
          }
        }
        break;
      }
      case "tool_execution_start": {
        const list = ensureMutableItems();
        const toolCallId = event.toolCallId ?? "";
        const tool: ToolItem = {
          kind: "tool",
          id: `${entry.runId}-${event.toolCallId ?? `tool-${list.length}`}`,
          runId: entry.runId,
          toolCallId,
          name: event.toolName ?? "tool",
          argsText: formatArgs(event.arguments),
          output: "",
          status: "running",
        };
        const index = findTool(list, entry.runId, toolCallId);
        if (index === -1) list.push(tool);
        else list[index] = tool;
        break;
      }
      case "tool_execution_update": {
        if (event.toolCallId !== undefined) {
          const list = ensureMutableItems();
          const index = findTool(list, entry.runId, event.toolCallId);
          const current = index === -1 ? undefined : list[index];
          if (current !== undefined && current.kind === "tool") {
            list[index] = { ...current, output: event.content ?? "" };
          }
        }
        break;
      }
      case "tool_execution_end": {
        if (event.toolCallId !== undefined) {
          const list = ensureMutableItems();
          const index = findTool(list, entry.runId, event.toolCallId);
          const current = index === -1 ? undefined : list[index];
          if (current !== undefined && current.kind === "tool") {
            list[index] = { ...current, output: event.content ?? "", status: event.isError === true ? "error" : "done" };
          }
        }
        break;
      }
      case "agent_end": {
        phase = phaseFromAgent(event.status);
        const list = ensureMutableItems();
        settleInterruptedInPlace(list, entry.runId);
        if (event.status === "error") {
          notice = event.error ?? "运行失败。";
        }
        break;
      }
    }
  }

  if (!changed) return state;
  return {
    ...state,
    phase,
    lastSequence,
    sequenceGap,
    notice,
    items: items ?? state.items,
  };
}

export function phaseLabel(phase: RunPhase, host: HostStatus): string {
  if (host.phase === "failed" || host.phase === "exited") {
    return host.phase === "failed" ? "Host 启动失败" : "Host 已退出";
  }
  if (host.phase === "starting") {
    return "正在连接";
  }
  switch (phase) {
    case "idle":
      return "就绪";
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "stopped":
      return "已停止";
    case "error":
      return "出错";
  }
}

function applyHost(state: DeskState, status: HostStatus): DeskState {
  if (status.phase === "exited" && state.phase === "running") {
    return {
      ...state,
      host: status,
      phase: "error",
      items: settleInterrupted(state.items, state.runId ?? undefined),
      notice: status.message ?? "Agent host 已退出。进行中的运行结果未知。",
    };
  }
  if (status.phase === "failed") {
    return {
      ...state,
      host: status,
      phase: state.phase === "running" ? "error" : state.phase,
      items: state.phase === "running" ? settleInterrupted(state.items, state.runId ?? undefined) : state.items,
      notice: status.message ?? "Agent host 启动失败。",
    };
  }
  return { ...state, host: status };
}

function applyEvent(
  state: DeskState,
  runId: string,
  sequence: number,
  event: AgentEventPayload,
  hostInstanceId?: string,
  sessionId?: string,
): DeskState {
  if (sequence <= state.lastSequence) return state;
  if (state.hostInstanceId !== null && hostInstanceId !== undefined && state.hostInstanceId !== hostInstanceId) return state;
  if (state.sessionId !== null && sessionId !== undefined && state.sessionId !== sessionId) return state;
  // Only the active run may modify the visible timeline or terminal status.
  if (state.phase !== "running" || state.runId !== runId) return state;
  const gap = state.lastSequence !== 0 && sequence !== state.lastSequence + 1;
  const next: DeskState = {
    ...state,
    lastSequence: Math.max(state.lastSequence, sequence),
    sequenceGap: state.sequenceGap || gap,
    notice: gap
      ? "事件序列不连续，时间线可能不完整。"
      : state.notice,
  };
  switch (event.type) {
    case "message_update":
      return appendDelta(next, runId, event.turn ?? 0, event.delta ?? "");
    case "message_end":
      return settleAssistant(next, runId, event.turn ?? 0, event.message?.content ?? "");
    case "tool_execution_start":
      return upsertTool(next, {
        kind: "tool",
        id: `${runId}-${event.toolCallId ?? `tool-${next.items.length}`}`,
        runId,
        toolCallId: event.toolCallId ?? "",
        name: event.toolName ?? "tool",
        argsText: formatArgs(event.arguments),
        output: "",
        status: "running",
      });
    case "tool_execution_update":
      return patchTool(next, runId, event.toolCallId, { output: event.content ?? "" });
    case "tool_execution_end":
      return patchTool(next, runId, event.toolCallId, {
        output: event.content ?? "",
        status: event.isError === true ? "error" : "done",
      });
    case "agent_end":
      return {
        ...next,
        phase: phaseFromAgent(event.status),
        items: settleInterrupted(next.items, runId),
        notice: event.status === "error"
          ? event.error ?? "运行失败。"
          : next.notice,
      };
    default:
      return next;
  }
}

function settleInterrupted(items: readonly TimelineItem[], runId?: string): readonly TimelineItem[] {
  let changed = false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (
      (item.kind === "assistant" && item.streaming && (runId === undefined || item.runId === runId)) ||
      (item.kind === "tool" && item.status === "running" && runId !== undefined && item.runId === runId)
    ) {
      changed = true;
      break;
    }
  }
  if (!changed) return items;
  const next = items.slice();
  settleInterruptedInPlace(next, runId);
  return next;
}

function settleInterruptedInPlace(items: TimelineItem[], runId?: string): void {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind === "assistant" && item.streaming && (runId === undefined || item.runId === runId)) {
      items[i] = { ...item, streaming: false };
    } else if (item.kind === "tool" && item.status === "running" && runId !== undefined && item.runId === runId) {
      const unknown = "执行结果未知，需要检查工作区。";
      items[i] = {
        ...item,
        status: "unknown",
        output: item.output.length > 0 ? `${item.output}\n${unknown}` : unknown,
      };
    }
  }
}

function containsUnknownTool(items: readonly TimelineItem[], runId: string): boolean {
  return items.some((item) => item.kind === "tool" && item.runId === runId && item.status === "unknown");
}

function appendDelta(state: DeskState, runId: string, turn: number, delta: string): DeskState {
  const index = findAssistant(state.items, runId, turn);
  if (index === -1) {
    return {
      ...state,
      items: [
        ...state.items,
        { kind: "assistant", id: `assistant-${runId}-${turn}`, runId, turn, text: delta, streaming: true },
      ],
    };
  }
  const current = state.items[index];
  if (current === undefined || current.kind !== "assistant") {
    return state;
  }
  const items = state.items.slice();
  items[index] = { ...current, text: current.text + delta, streaming: true };
  return { ...state, items };
}

function settleAssistant(state: DeskState, runId: string, turn: number, text: string): DeskState {
  const index = findAssistant(state.items, runId, turn);
  if (index === -1) {
    return {
      ...state,
      items: [
        ...state.items,
        { kind: "assistant", id: `assistant-${runId}-${turn}`, runId, turn, text, streaming: false },
      ],
    };
  }
  const current = state.items[index];
  if (current === undefined || current.kind !== "assistant") {
    return state;
  }
  const items = state.items.slice();
  items[index] = { ...current, text, streaming: false };
  return { ...state, items };
}

function upsertTool(state: DeskState, tool: ToolItem): DeskState {
  const index = findTool(state.items, tool.runId, tool.toolCallId);
  if (index === -1) {
    return { ...state, items: [...state.items, tool] };
  }
  const items = state.items.slice();
  items[index] = tool;
  return { ...state, items };
}

function patchTool(
  state: DeskState,
  runId: string,
  toolCallId: string | undefined,
  patch: Partial<Pick<ToolItem, "output" | "status">>,
): DeskState {
  if (toolCallId === undefined) {
    return state;
  }
  const index = findTool(state.items, runId, toolCallId);
  const current = index === -1 ? undefined : state.items[index];
  if (current === undefined || current.kind !== "tool") {
    return state;
  }
  const items = state.items.slice();
  items[index] = { ...current, ...patch };
  return { ...state, items };
}

function findAssistant(items: readonly TimelineItem[], runId: string, turn: number): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === "assistant" && item.runId === runId && item.turn === turn) {
      return i;
    }
  }
  return -1;
}

function findTool(items: readonly TimelineItem[], runId: string, toolCallId: string): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === "tool" && item.runId === runId && item.toolCallId === toolCallId) {
      return i;
    }
  }
  return -1;
}

function phaseFromAgent(status: string | undefined): RunPhase {
  switch (status) {
    case "completed":
      return "completed";
    case "aborted":
      return "stopped";
    case "error":
    case "max_turns":
      return "error";
    default:
      return "error";
  }
}

function formatArgs(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}
