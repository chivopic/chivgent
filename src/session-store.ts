import { appendFile, mkdir, open, readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentEvent } from "./events.js";
import type { Message } from "./messages.js";
import type { AppliedCompaction } from "./context/context-manager.js";
import type { UsageTotal } from "./providers/usage.js";
import { addUsage } from "./providers/usage.js";
import { transcriptHash } from "./transcript-hash.js";

export const SESSION_FORMAT_VERSION = 1;

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SESSIONS_DIRECTORY = "sessions";
const DEFAULT_LIST_LIMIT = 20;
const STAT_CONCURRENCY = 32;
const SUMMARY_CONCURRENCY = 8;
const HEADER_PROBE_BYTES = 4 * 1024;
const STREAM_CHUNK_BYTES = 512 * 1024;
const PREFIX_LOOKAHEAD_BYTES = 64;

const SUMMARY_RECORD_TYPES = new Set([
  "session",
  "session_rename",
  "session_plan_mode",
  "session_clear",
  "agent_start",
]);

const TRANSCRIPT_METADATA_TYPES = new Set([
  "session",
  "session_rename",
  "session_plan_mode",
  "session_clear",
  "agent_start",
]);

const TRANSCRIPT_STATE_TYPES = new Set([
  "agent_end",
  "session_usage",
  "session_compaction",
]);

export interface SessionHeader {
  readonly type: "session";
  readonly version: number;
  readonly id: string;
  readonly timestamp: string;
  readonly cwd: string;
}

/**
 * One JSONL line. The header comes first, then the run events. `message_update`
 * deltas are not persisted: they are reconstructible from `message_end`, and
 * keeping them would make a session file grow with every token.
 */
export interface SessionClearRecord {
  readonly type: "session_clear";
}

export type SessionMetadataRecord =
  | { readonly type: "session_rename"; readonly title: string }
  | { readonly type: "session_plan_mode"; readonly enabled: boolean }
  | { readonly type: "session_usage"; readonly usage: UsageTotal }
  | { readonly type: "session_compaction"; readonly compaction: AppliedCompaction; readonly transcriptHash: string; readonly usage?: UsageTotal };

export type SessionRecord = SessionHeader | AgentEvent | SessionClearRecord | SessionMetadataRecord;

export interface SessionTranscript {
  readonly header: SessionHeader;
  readonly messages: readonly Message[];
  readonly prompts: readonly string[];
  readonly compaction?: AppliedCompaction;
  readonly usage?: UsageTotal;
  readonly promptCount: number;
  readonly title?: string;
  readonly planMode: boolean;
}

export interface SessionSummary {
  readonly id: string;
  readonly cwd: string;
  readonly timestamp: string;
  readonly updatedAt: string;
  readonly promptCount: number;
  readonly title?: string;
  readonly planMode: boolean;
  readonly lastPrompt?: string;
}

export interface SessionListOptions {
  /** Keep only sessions recorded for this workspace. */
  readonly cwd?: string;
  readonly limit?: number;
}

export interface SessionStore {
  append(id: string, record: SessionRecord): Promise<void>;
  read(id: string): Promise<SessionTranscript | undefined>;
  list(options?: SessionListOptions): Promise<readonly SessionSummary[]>;
  location(id: string): string;
  /** Resolves once every queued append has settled. */
  flush?(): Promise<void>;
}

export function defaultSessionHome(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment.CHIVGENT_HOME;
  return configured !== undefined && configured.length > 0
    ? configured
    : path.join(os.homedir(), ".chivgent");
}

export function createSessionId(now: Date = new Date()): string {
  const stamp = now.toISOString().replaceAll(/[:.]/g, "-");
  return `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Appends session records as JSON lines under `<home>/sessions/<id>.jsonl`.
 * Writes are serialised per session so events keep their emission order.
 */
export class FileSessionStore implements SessionStore {
  private readonly directory: string;
  private pendingWrites: Promise<void> = Promise.resolve();

  constructor(home: string = defaultSessionHome()) {
    this.directory = path.join(home, SESSIONS_DIRECTORY);
  }

  location(id: string): string {
    return path.join(this.directory, `${assertSessionId(id)}.jsonl`);
  }

  append(id: string, record: SessionRecord): Promise<void> {
    const file = this.location(id);
    const line = `${JSON.stringify(record)}\n`;
    const write = this.pendingWrites.then(async () => {
      await mkdir(this.directory, { recursive: true });
      await appendFile(file, line, "utf8");
    });

    // Keep the queue usable after an individual write fails. The caller still
    // receives `write` and can observe that failure, while later appends are
    // chained from a recovered promise instead of a permanently rejected one.
    this.pendingWrites = write.catch(() => undefined);
    return write;
  }

  async flush(): Promise<void> {
    await this.pendingWrites;
  }

  async read(id: string): Promise<SessionTranscript | undefined> {
    let contents: string;
    try {
      contents = await readFile(this.location(id), "utf8");
    } catch (error: unknown) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
    return parseTranscript(contents);
  }

  async list(
    options: SessionListOptions = {},
  ): Promise<readonly SessionSummary[]> {
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (error: unknown) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }

    const jsonlFiles = files.filter((file) => file.endsWith(".jsonl"));
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (jsonlFiles.length === 0 || limit === 0) {
      return [];
    }

    const candidates = await statCandidates(this.directory, jsonlFiles);
    candidates.sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.index - right.index,
    );

    const summaries: SessionSummary[] = [];
    const scratchBuffers: Array<Buffer | undefined> = Array.from(
      { length: SUMMARY_CONCURRENCY },
      () => undefined,
    );
    let cursor = 0;
    while (cursor < candidates.length) {
      if (limit >= 0 && summaries.length >= limit) {
        break;
      }
      const batchSize =
        limit >= 0
          ? Math.min(limit - summaries.length, SUMMARY_CONCURRENCY, candidates.length - cursor)
          : Math.min(SUMMARY_CONCURRENCY, candidates.length - cursor);
      const batch = candidates.slice(cursor, cursor + batchSize);
      cursor += batchSize;

      const results = await Promise.all(
        batch.map((candidate, slot) =>
          this.summarise(candidate.file, candidate.updatedAt, candidate.size, options.cwd, slot, scratchBuffers),
        ),
      );
      for (const summary of results) {
        if (summary === undefined) {
          continue;
        }
        if (options.cwd !== undefined && summary.cwd !== options.cwd) {
          continue;
        }
        summaries.push(summary);
      }
    }

    return limit >= 0 ? summaries : summaries.slice(0, limit);
  }

  private async summarise(
    file: string,
    updatedAt: string,
    sizeHint: number,
    expectedCwd?: string,
    bufferSlot = 0,
    scratchBuffers?: Array<Buffer | undefined>,
  ): Promise<SessionSummary | undefined> {
    let header: SessionHeader | undefined;
    let headerSeen = false;
    let title: string | undefined;
    let planMode = false;
    let promptCount = 0;
    let lastPrompt: string | undefined;

    const applySummaryLine = (line: string): void => {
      if (line.trim().length === 0) {
        return;
      }
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      if (!isTypedRecord(record)) {
        return;
      }
      if (record.type === "session") {
        header = toHeader(record);
        headerSeen = header !== undefined;
      } else if (record.type === "session_rename" && isValidTitleRecord(record)) {
        title = record.title;
      } else if (
        record.type === "session_plan_mode" &&
        "enabled" in record &&
        typeof record.enabled === "boolean"
      ) {
        planMode = record.enabled;
      } else if (record.type === "session_clear") {
        promptCount = 0;
        lastPrompt = undefined;
      } else if (
        record.type === "agent_start" &&
        "prompt" in record &&
        typeof record.prompt === "string"
      ) {
        promptCount += 1;
        lastPrompt = record.prompt;
      }
    };

    try {
      const handle = await open(file, "r");
      try {
        let skippingRestOfLine = false;
        let decidedKeepLine = false;
        const pendingChunks: Buffer[] = [];
        let pendingLength = 0;

        const resetPending = (): void => {
          pendingChunks.length = 0;
          pendingLength = 0;
          decidedKeepLine = false;
        };

        const shouldAbortForCwd = (): boolean =>
          headerSeen && expectedCwd !== undefined && header?.cwd !== expectedCwd;

        const consumeChunk = (buf: Buffer): void => {
          let offset = 0;
          const length = buf.length;
          while (offset < length) {
            if (skippingRestOfLine) {
              const newline = buf.indexOf(0x0a, offset);
              if (newline === -1) {
                return;
              }
              skippingRestOfLine = false;
              offset = newline + 1;
              continue;
            }

            const newline = buf.indexOf(0x0a, offset);
            if (pendingLength > 0) {
              if (newline !== -1) {
                const tail = buf.subarray(offset, newline);
                if (!decidedKeepLine) {
                  const head = copyPrefixBytes(pendingChunks, pendingLength, tail, PREFIX_LOOKAHEAD_BYTES);
                  if (isSummaryIgnoredBytes(head, 0, head.length, pendingLength + tail.length <= head.length)) {
                    resetPending();
                    offset = newline + 1;
                    continue;
                  }
                }
                pendingChunks.push(tail);
                const full = Buffer.concat(pendingChunks, pendingLength + tail.length);
                resetPending();
                applySummaryLine(full.toString("utf8"));
                if (shouldAbortForCwd()) {
                  return;
                }
                offset = newline + 1;
                continue;
              }

              const tail = buf.subarray(offset);
              if (!decidedKeepLine && pendingLength + tail.length >= PREFIX_LOOKAHEAD_BYTES) {
                const head = copyPrefixBytes(pendingChunks, pendingLength, tail, PREFIX_LOOKAHEAD_BYTES);
                if (isSummaryIgnoredBytes(head, 0, head.length, false)) {
                  resetPending();
                  skippingRestOfLine = true;
                  return;
                }
                decidedKeepLine = true;
              }
              pendingChunks.push(Buffer.from(tail));
              pendingLength += tail.length;
              return;
            }

            if (newline !== -1) {
              if (!isSummaryIgnoredBytes(buf, offset, newline, true)) {
                applySummaryLine(buf.toString("utf8", offset, newline));
                if (shouldAbortForCwd()) {
                  return;
                }
              }
              offset = newline + 1;
              continue;
            }

            const remaining = length - offset;
            if (remaining >= PREFIX_LOOKAHEAD_BYTES) {
              if (isSummaryIgnoredBytes(buf, offset, length, false)) {
                skippingRestOfLine = true;
                return;
              }
              decidedKeepLine = true;
            }
            pendingChunks.push(Buffer.from(buf.subarray(offset)));
            pendingLength = remaining;
            return;
          }
        };

        let chunkBuffer = scratchBuffers?.[bufferSlot];
        let firstRead = true;
        while (true) {
          const targetBytes =
            firstRead && expectedCwd !== undefined && sizeHint > HEADER_PROBE_BYTES
              ? HEADER_PROBE_BYTES
              : Math.min(STREAM_CHUNK_BYTES, Math.max(HEADER_PROBE_BYTES, sizeHint + 64));
          if (chunkBuffer === undefined || chunkBuffer.length < targetBytes) {
            chunkBuffer = Buffer.allocUnsafe(targetBytes);
            if (scratchBuffers !== undefined) {
              scratchBuffers[bufferSlot] = chunkBuffer;
            }
          }
          const { bytesRead } = await handle.read(chunkBuffer, 0, targetBytes, null);
          firstRead = false;
          if (bytesRead === 0) {
            break;
          }
          consumeChunk(chunkBuffer.subarray(0, bytesRead));
          if (headerSeen && expectedCwd !== undefined && header?.cwd !== expectedCwd) {
            return undefined;
          }
        }

        if (!skippingRestOfLine && pendingLength > 0) {
          const full =
            pendingChunks.length === 1
              ? pendingChunks[0]!
              : Buffer.concat(pendingChunks, pendingLength);
          if (decidedKeepLine || !isSummaryIgnoredBytes(full, 0, full.length, true)) {
            applySummaryLine(full.toString("utf8"));
          }
        }
      } finally {
        await handle.close();
      }
    } catch (error: unknown) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }

    if (header === undefined) {
      return undefined;
    }

    return {
      id: header.id,
      cwd: header.cwd,
      timestamp: header.timestamp,
      updatedAt,
      promptCount,
      planMode,
      ...(title === undefined ? {} : { title }),
      ...(lastPrompt === undefined ? {} : { lastPrompt }),
    };
  }
}

interface SessionFileCandidate {
  readonly file: string;
  readonly updatedAt: string;
  readonly size: number;
  readonly index: number;
}

async function statCandidates(
  directory: string,
  files: readonly string[],
): Promise<SessionFileCandidate[]> {
  const candidates: SessionFileCandidate[] = [];
  let cursor = 0;
  const workerCount = Math.min(STAT_CONCURRENCY, files.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < files.length) {
      const index = cursor;
      cursor += 1;
      const name = files[index];
      if (name === undefined) {
        continue;
      }
      const fullPath = path.join(directory, name);
      try {
        const stats = await stat(fullPath);
        candidates.push({
          file: fullPath,
          updatedAt: stats.mtime.toISOString(),
          size: stats.size,
          index,
        });
      } catch (error: unknown) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }
  });
  await Promise.all(workers);
  return candidates;
}

function copyPrefixBytes(
  chunks: readonly Buffer[],
  chunksLength: number,
  tail: Buffer,
  maxBytes: number,
): Buffer {
  const total = Math.min(maxBytes, chunksLength + tail.length);
  const out = Buffer.allocUnsafe(total);
  let written = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, total - written);
    if (take <= 0) break;
    chunk.copy(out, written, 0, take);
    written += take;
  }
  if (written < total) {
    tail.copy(out, written, 0, Math.min(tail.length, total - written));
  }
  return out;
}

function isSummaryIgnoredBytes(
  buf: Buffer,
  start: number,
  end: number,
  completeLine: boolean,
): boolean {
  const leadingType = peekLeadingRecordTypeBytes(buf, start, end, completeLine);
  if (leadingType === "") {
    return true;
  }
  return leadingType !== undefined && !SUMMARY_RECORD_TYPES.has(leadingType);
}

/**
 * Rebuilds a transcript from a session file. The authoritative message list is
 * the one carried by the last `agent_end`, so a partially written file degrades
 * to the last completed run instead of failing to load. A session_clear record
 * resets that snapshot even if there is no subsequent run.
 */
export function parseTranscript(
  contents: string,
): SessionTranscript | undefined {
  let header: SessionHeader | undefined;
  const prompts: string[] = [];
  let title: string | undefined;
  let planMode = false;
  const stateEntries: TranscriptStateEntry[] = [];

  const applyMetadataRecord = (record: Record<string, unknown> & { readonly type: unknown }): boolean => {
    if (record.type === "session") {
      header = toHeader(record);
      return true;
    }
    if (record.type === "session_rename") {
      if (isValidTitleRecord(record)) {
        title = record.title;
      }
      return true;
    }
    if (record.type === "session_plan_mode") {
      if ("enabled" in record && typeof record.enabled === "boolean") {
        planMode = record.enabled;
      }
      return true;
    }
    if (record.type === "session_clear") {
      prompts.length = 0;
      stateEntries.length = 0;
      return true;
    }
    if (record.type === "agent_start") {
      if ("prompt" in record && typeof record.prompt === "string") {
        prompts.push(record.prompt);
      }
      return true;
    }
    return false;
  };

  let cursor = 0;
  const totalLength = contents.length;
  while (cursor < totalLength) {
    const newline = contents.indexOf("\n", cursor);
    let start = cursor;
    let end = newline === -1 ? totalLength : newline;
    cursor = newline === -1 ? totalLength : newline + 1;

    while (start < end && isAsciiWhitespaceCode(contents.charCodeAt(start))) {
      start += 1;
    }
    while (end > start && isAsciiWhitespaceCode(contents.charCodeAt(end - 1))) {
      end -= 1;
    }
    if (start >= end) {
      continue;
    }

    const leadingType = peekLeadingRecordTypeString(contents, start, end);
    if (leadingType !== undefined) {
      if (TRANSCRIPT_METADATA_TYPES.has(leadingType)) {
        const record = parseTypedJsonRecord(contents.slice(start, end));
        if (record !== undefined) {
          applyMetadataRecord(record);
        }
      } else if (TRANSCRIPT_STATE_TYPES.has(leadingType)) {
        stateEntries.push({ kind: "deferred", leadingType, start, end });
      }
      continue;
    }

    const slice = contents.slice(start, end);
    if (slice.trim().length === 0) {
      continue;
    }
    const record = parseTypedJsonRecord(slice);
    if (record === undefined) {
      continue;
    }
    if (!applyMetadataRecord(record) && typeof record.type === "string" && TRANSCRIPT_STATE_TYPES.has(record.type)) {
      stateEntries.push({ kind: "parsed", record });
    }
  }

  if (header === undefined) {
    return undefined;
  }

  const resolved = resolveTranscriptState(contents, stateEntries);
  const promptCount = Math.max(resolved.promptCount, prompts.length);
  return {
    header,
    messages: resolved.messages,
    prompts,
    promptCount,
    planMode,
    ...(title === undefined ? {} : { title }),
    ...(resolved.compaction === undefined ? {} : { compaction: resolved.compaction }),
    ...(resolved.usage === undefined ? {} : { usage: resolved.usage }),
  };
}

type TypedRecord = Record<string, unknown> & { readonly type: unknown };

const INVALID_ENTRY = Symbol("invalid_entry");

type TranscriptStateEntry =
  | {
      readonly kind: "deferred";
      readonly leadingType: string;
      readonly start: number;
      readonly end: number;
      cached?: TypedRecord | typeof INVALID_ENTRY;
    }
  | {
      readonly kind: "parsed";
      readonly record: TypedRecord;
    };

function resolveTranscriptState(
  contents: string,
  stateEntries: readonly TranscriptStateEntry[],
): {
  readonly messages: readonly Message[];
  readonly compaction?: AppliedCompaction;
  readonly usage?: UsageTotal;
  readonly promptCount: number;
} {
  const materialize = (entry: TranscriptStateEntry): TypedRecord | undefined => {
    if (entry.kind === "parsed") {
      return entry.record;
    }
    if (entry.cached !== undefined) {
      return entry.cached === INVALID_ENTRY ? undefined : entry.cached;
    }
    const parsed = parseTypedJsonRecord(contents.slice(entry.start, entry.end));
    entry.cached = parsed ?? INVALID_ENTRY;
    return parsed;
  };

  let lastAgentEndIndex = -1;
  let lastAgentEnd: TypedRecord | undefined;
  let messages: readonly Message[] = [];

  for (let index = stateEntries.length - 1; index >= 0; index -= 1) {
    const entry = stateEntries[index]!;
    if (
      (entry.kind === "deferred" && entry.leadingType !== "agent_end") ||
      (entry.kind === "parsed" && entry.record.type !== "agent_end")
    ) {
      continue;
    }
    const record = materialize(entry);
    if (record !== undefined && record.type === "agent_end" && "messages" in record && Array.isArray(record.messages)) {
      lastAgentEndIndex = index;
      lastAgentEnd = record;
      messages = record.messages as readonly Message[];
      break;
    }
  }

  let promptCount = 0;
  for (let index = lastAgentEndIndex; index >= 0; index -= 1) {
    const entry = stateEntries[index]!;
    if (
      (entry.kind === "deferred" && entry.leadingType !== "agent_end") ||
      (entry.kind === "parsed" && entry.record.type !== "agent_end")
    ) {
      continue;
    }
    const record = materialize(entry);
    if (
      record !== undefined &&
      record.type === "agent_end" &&
      "messages" in record &&
      Array.isArray(record.messages) &&
      typeof record.promptCount === "number" &&
      Number.isSafeInteger(record.promptCount)
    ) {
      promptCount = record.promptCount;
      break;
    }
  }

  let usage: UsageTotal | undefined;
  if (lastAgentEndIndex >= 0) {
    const incrementalRuns: Array<UsageTotal | undefined> = [];
    for (let index = lastAgentEndIndex; index >= 0; index -= 1) {
      const record = materialize(stateEntries[index]!);
      if (record === undefined) {
        continue;
      }
      if (record.type === "agent_end" && "messages" in record && Array.isArray(record.messages)) {
        const savedUsage = validUsage(record.sessionUsage);
        if (savedUsage !== undefined) {
          usage = savedUsage;
          break;
        }
        incrementalRuns.push(validUsage(record.usage));
      } else if (record.type === "session_usage" && "usage" in record) {
        const savedUsage = validUsage(record.usage);
        if (savedUsage !== undefined) {
          usage = savedUsage;
          break;
        }
      } else if (record.type === "session_compaction" && "compaction" in record && "transcriptHash" in record) {
        const savedUsage = validUsage(record.usage);
        if (savedUsage !== undefined) {
          usage = savedUsage;
          break;
        }
      }
    }
    for (let index = incrementalRuns.length - 1; index >= 0; index -= 1) {
      const runUsage = incrementalRuns[index];
      usage = addUsage(usage, runUsage?.usage);
      if (runUsage?.complete === false) {
        usage = { usage: usage.usage, complete: false };
      }
    }
  }

  let computedHash: string | undefined;
  const getMessagesHash = (): string => (computedHash ??= transcriptHash(messages));
  let compaction: AppliedCompaction | undefined;

  if (lastAgentEnd !== undefined) {
    compaction =
      typeof lastAgentEnd.compactionTranscriptHash === "string" &&
      lastAgentEnd.compaction !== undefined &&
      lastAgentEnd.compactionTranscriptHash === getMessagesHash()
        ? validCompaction(lastAgentEnd.compaction, messages)
        : undefined;
  }

  for (let index = lastAgentEndIndex + 1; index < stateEntries.length; index += 1) {
    const record = materialize(stateEntries[index]!);
    if (record === undefined) {
      continue;
    }
    if (record.type === "session_usage" && "usage" in record) {
      const savedUsage = validUsage(record.usage);
      if (savedUsage !== undefined) {
        usage = savedUsage;
      }
    } else if (record.type === "session_compaction" && "compaction" in record && "transcriptHash" in record) {
      if (typeof record.transcriptHash === "string" && record.transcriptHash === getMessagesHash()) {
        compaction = validCompaction(record.compaction, messages);
      }
      const savedUsage = validUsage(record.usage);
      if (savedUsage !== undefined) {
        usage = savedUsage;
      }
    }
  }

  return {
    messages,
    promptCount,
    ...(compaction === undefined ? {} : { compaction }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function parseTypedJsonRecord(line: string): TypedRecord | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line); // A truncated final line must not discard the session.
  } catch {
    return undefined;
  }
  return isTypedRecord(record) ? record : undefined;
}

function isTypedRecord(value: unknown): value is TypedRecord {
  return typeof value === "object" && value !== null && "type" in value;
}

function isValidTitleRecord(record: TypedRecord): record is TypedRecord & { readonly title: string } {
  return (
    "title" in record &&
    typeof record.title === "string" &&
    record.title.trim().length > 0 &&
    record.title.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(record.title)
  );
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0d;
}

function isLowerTypeCode(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function peekLeadingRecordTypeBytes(
  buf: Buffer,
  start: number,
  end: number,
  completeLine: boolean,
): string | undefined {
  let cursor = start;
  while (cursor < end && isAsciiWhitespaceCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= end) {
    return completeLine ? "" : undefined;
  }
  if (buf[cursor] !== 0x7b) {
    return undefined;
  }
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (
    cursor + 6 > end ||
    buf[cursor] !== 0x22 ||
    buf[cursor + 1] !== 0x74 ||
    buf[cursor + 2] !== 0x79 ||
    buf[cursor + 3] !== 0x70 ||
    buf[cursor + 4] !== 0x65 ||
    buf[cursor + 5] !== 0x22
  ) {
    return undefined;
  }
  cursor += 6;
  while (cursor < end && isAsciiWhitespaceCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= end || buf[cursor] !== 0x3a) {
    return undefined;
  }
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= end || buf[cursor] !== 0x22) {
    return undefined;
  }
  cursor += 1;
  const typeStart = cursor;
  while (cursor < end && isLowerTypeCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (cursor === typeStart || cursor >= end || buf[cursor] !== 0x22) {
    return undefined;
  }
  const typeEnd = cursor;
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(buf[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= end) {
    return undefined;
  }
  const delimiter = buf[cursor]!;
  if (delimiter !== 0x2c && delimiter !== 0x7d) {
    return undefined;
  }
  return buf.toString("latin1", typeStart, typeEnd);
}

function peekLeadingRecordTypeString(
  text: string,
  start: number,
  end: number,
): string | undefined {
  let cursor = start;
  if (cursor >= end || text.charCodeAt(cursor) !== 0x7b) {
    return undefined;
  }
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (
    cursor + 6 > end ||
    text.charCodeAt(cursor) !== 0x22 ||
    text.charCodeAt(cursor + 1) !== 0x74 ||
    text.charCodeAt(cursor + 2) !== 0x79 ||
    text.charCodeAt(cursor + 3) !== 0x70 ||
    text.charCodeAt(cursor + 4) !== 0x65 ||
    text.charCodeAt(cursor + 5) !== 0x22
  ) {
    return undefined;
  }
  cursor += 6;
  while (cursor < end && isAsciiWhitespaceCode(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= end || text.charCodeAt(cursor) !== 0x3a) {
    return undefined;
  }
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= end || text.charCodeAt(cursor) !== 0x22) {
    return undefined;
  }
  cursor += 1;
  const typeStart = cursor;
  while (cursor < end && isLowerTypeCode(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === typeStart || cursor >= end || text.charCodeAt(cursor) !== 0x22) {
    return undefined;
  }
  const typeEnd = cursor;
  cursor += 1;
  while (cursor < end && isAsciiWhitespaceCode(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= end) {
    return undefined;
  }
  const delimiter = text.charCodeAt(cursor);
  if (delimiter !== 0x2c && delimiter !== 0x7d) {
    return undefined;
  }
  return text.slice(typeStart, typeEnd);
}

function validCompaction(value: unknown, messages: readonly Message[]): AppliedCompaction | undefined {
  if (typeof value !== "object" || value === null || !("splitIndex" in value) || !("state" in value)) return undefined;
  const c = value as { splitIndex: unknown; anchorIndex?: unknown; manualTranscriptLength?: unknown; state: unknown };
  if (!Number.isSafeInteger(c.splitIndex) || (c.splitIndex as number) < 0 || (c.splitIndex as number) > messages.length || messages[c.splitIndex as number]?.role === "tool") return undefined;
  if ("anchorIndex" in value && c.anchorIndex !== undefined) {
    if (!Number.isSafeInteger(c.anchorIndex) || (c.anchorIndex as number) < 0 ||
      (c.anchorIndex as number) >= (c.splitIndex as number) || messages[c.anchorIndex as number]?.role !== "user") return undefined;
  }
  if ("manualTranscriptLength" in value && c.manualTranscriptLength !== undefined &&
    (!Number.isSafeInteger(c.manualTranscriptLength) || (c.manualTranscriptLength as number) < 0 || (c.manualTranscriptLength as number) > messages.length)) return undefined;
  if (typeof c.state !== "object" || c.state === null || !("summary" in c.state) ||
    typeof c.state.summary !== "string" || !("readFiles" in c.state) || !Array.isArray(c.state.readFiles) ||
    !("modifiedFiles" in c.state) || !Array.isArray(c.state.modifiedFiles) || !("decisions" in c.state) ||
    !Array.isArray(c.state.decisions) || !("pendingTasks" in c.state) || !Array.isArray(c.state.pendingTasks) ||
    ![...c.state.readFiles, ...c.state.modifiedFiles, ...c.state.decisions, ...c.state.pendingTasks].every((item) => typeof item === "string")) return undefined;
  return value as AppliedCompaction;
}

function validUsage(value: unknown): UsageTotal | undefined {
  if (typeof value !== "object" || value === null || !("usage" in value) || !("complete" in value)) return undefined;
  const u = value as UsageTotal;
  const validToken = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (typeof u.usage !== "object" || u.usage === null ||
    !validToken(u.usage.inputTokens) || !validToken(u.usage.outputTokens) || !validToken(u.usage.totalTokens) ||
    (u.usage.cachedInputTokens !== undefined && !validToken(u.usage.cachedInputTokens)) ||
    (u.usage.reasoningTokens !== undefined && !validToken(u.usage.reasoningTokens)) ||
    typeof u.complete !== "boolean") return undefined;
  return u;
}

function toHeader(record: object): SessionHeader | undefined {
  const candidate = record as Partial<SessionHeader>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.cwd !== "string" ||
    typeof candidate.timestamp !== "string" ||
    typeof candidate.version !== "number"
  ) {
    return undefined;
  }
  return {
    type: "session",
    version: candidate.version,
    id: candidate.id,
    timestamp: candidate.timestamp,
    cwd: candidate.cwd,
  };
}

function assertSessionId(id: string): string {
  if (!SESSION_ID_PATTERN.test(id)) {
    throw new TypeError(`Invalid session id: ${id}`);
  }
  return id;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
