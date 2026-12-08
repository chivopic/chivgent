import type { QueuedAgentEvent } from "./reduce.js";

export interface StreamBatcher {
  enqueue(event: QueuedAgentEvent): void;
  flush(): void;
  clear(): void;
  dispose(): void;
}

/**
 * Coalesces high-frequency `message_update` token events into at most one React
 * dispatch per animation frame, while flushing synchronously for all structural
 * or terminal events (`message_end`, `tool_execution_*`, `agent_end`, etc.) and
 * in non-browser environments where `requestAnimationFrame` is unavailable.
 */
export function createStreamBatcher(
  onFlush: (batch: readonly QueuedAgentEvent[]) => void,
  scheduleFrame?: (callback: () => void) => number,
  cancelFrame?: (handle: number) => void,
): StreamBatcher {
  let queue: QueuedAgentEvent[] = [];
  let frameHandle: number | null = null;
  let disposed = false;

  const schedule = scheduleFrame ?? (
    typeof globalThis.requestAnimationFrame === "function"
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : undefined
  );
  const cancel = cancelFrame ?? (
    typeof globalThis.cancelAnimationFrame === "function"
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : undefined
  );

  function flush(): void {
    if (frameHandle !== null) {
      cancel?.(frameHandle);
      frameHandle = null;
    }
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  }

  function enqueue(event: QueuedAgentEvent): void {
    if (disposed) return;
    const isStreamDelta = event.event.type === "message_update";
    if (!isStreamDelta || schedule === undefined) {
      queue.push(event);
      flush();
      return;
    }
    queue.push(event);
    if (frameHandle === null) {
      frameHandle = schedule(() => {
        frameHandle = null;
        flush();
      });
    }
  }

  function clear(): void {
    if (frameHandle !== null) {
      cancel?.(frameHandle);
      frameHandle = null;
    }
    queue = [];
  }

  function dispose(): void {
    disposed = true;
    clear();
  }

  return { enqueue, flush, clear, dispose };
}
