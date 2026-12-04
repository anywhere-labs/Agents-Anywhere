import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

import { ensureSecureDirSync, setSecureFileModeSync } from "../common/paths.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEntry {
  seq: number;
  ts: string;
  level: LogLevel;
  source: string;
  message: string;
  fields?: Record<string, unknown>;
}

export interface LogListOptions {
  limit?: number;
  before_seq?: number;
  min_level?: LogLevel;
  source?: string;
}

export interface LogListResult {
  entries: LogEntry[];
  has_more: boolean;
}

export interface LogWatchOptions {
  tail?: number;
  after_seq?: number;
  min_level?: LogLevel;
  source?: string;
}

export interface LogStoreOptions {
  maxSegmentBytes?: number;
  maxSegments?: number;
  maxEntryBytes?: number;
  ringBufferSize?: number;
  /** Echo logs to stderr only in CLI foreground mode when not `--quiet`; NEVER true in `--rpc`. */
  stderrEcho?: boolean;
}

const DEFAULT_MAX_SEGMENT_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_SEGMENTS = 5; // 5 * 2 MiB = 10 MiB strict cap
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024; // 8 KiB
const DEFAULT_RING_BUFFER_SIZE = 500;

const SEGMENT_RE = /^connector-(\d{6})\.ndjson$/;
const SENSITIVE_KEY_RE =
  /^(?:.*(?:token|secret|password|passwd|api_?key|private_?key|authorization|cookie)|env)$/i;
const SENSITIVE_VALUE_RE = /(?:mt_[A-Za-z0-9._-]+|mtun_[A-Za-z0-9._-]+|Bearer\s+[^\s"',;]+)/gi;

export function redactString(input: string): string {
  return input.replace(SENSITIVE_VALUE_RE, "[REDACTED]");
}

export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactValue(v, seen);
    }
  }
  return out;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const suffix = "…[truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return buf.subarray(0, Math.max(0, maxBytes)).toString("utf8");
  }
  let end = maxBytes - suffixBytes;
  // Avoid splitting a multi-byte UTF-8 character in the middle.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8") + suffix;
}

function formatSegmentName(index: number): string {
  return `connector-${String(index).padStart(6, "0")}.ndjson`;
}

function listSegmentFiles(logsDir: string): Array<{ index: number; filePath: string }> {
  if (!existsSync(logsDir)) return [];
  const entries = readdirSync(logsDir);
  const segments: Array<{ index: number; filePath: string }> = [];
  for (const name of entries) {
    const match = SEGMENT_RE.exec(name);
    if (!match) continue;
    segments.push({
      index: Number(match[1]),
      filePath: path.join(logsDir, name),
    });
  }
  segments.sort((a, b) => a.index - b.index);
  return segments;
}

function parseNdjsonFile(filePath: string): LogEntry[] {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<LogEntry>;
      if (
        typeof parsed.seq === "number" &&
        typeof parsed.ts === "string" &&
        typeof parsed.level === "string" &&
        typeof parsed.source === "string" &&
        typeof parsed.message === "string"
      ) {
        out.push(parsed as LogEntry);
      }
    } catch {
      // skip malformed line
    }
  }
  return out;
}

function matchesFilter(
  entry: LogEntry,
  filter: { min_level?: LogLevel; source?: string },
): boolean {
  if (filter.min_level && LEVEL_RANK[entry.level] < LEVEL_RANK[filter.min_level]) {
    return false;
  }
  if (filter.source && !entry.source.toLowerCase().includes(filter.source.toLowerCase())) {
    return false;
  }
  return true;
}

interface Subscriber {
  filter: { min_level?: LogLevel; source?: string };
  listener: (entry: LogEntry) => void;
}

export class LogStore {
  readonly logsDir: string;
  private readonly maxSegmentBytes: number;
  private readonly maxSegments: number;
  private readonly maxEntryBytes: number;
  private readonly ringBufferSize: number;
  private readonly stderrEcho: boolean;

  private nextSeq = 1;
  private currentSegmentIndex = 1;
  private currentSegmentSize = 0;
  private readonly ring: LogEntry[] = [];
  private readonly subscribers = new Set<Subscriber>();

  constructor(dataDir: string, options: LogStoreOptions = {}) {
    this.logsDir = path.join(dataDir, "logs");
    ensureSecureDirSync(this.logsDir);
    this.maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    this.maxSegments = options.maxSegments ?? DEFAULT_MAX_SEGMENTS;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.ringBufferSize = options.ringBufferSize ?? DEFAULT_RING_BUFFER_SIZE;
    this.stderrEcho = options.stderrEcho ?? false;

    this.restoreFromDisk();
  }

  private restoreFromDisk(): void {
    const segments = listSegmentFiles(this.logsDir);
    if (segments.length === 0) {
      this.currentSegmentIndex = 1;
      this.currentSegmentSize = 0;
      this.nextSeq = 1;
      return;
    }

    // Enforce retention cap on startup as well.
    while (segments.length > this.maxSegments) {
      const oldest = segments.shift()!;
      try {
        unlinkSync(oldest.filePath);
      } catch {
        // ignore
      }
    }

    const latest = segments[segments.length - 1]!;
    this.currentSegmentIndex = latest.index;
    try {
      this.currentSegmentSize = statSync(latest.filePath).size;
    } catch {
      this.currentSegmentSize = 0;
    }

    // Seed ring buffer and nextSeq from tail segments.
    const loaded: LogEntry[] = [];
    for (let i = segments.length - 1; i >= 0 && loaded.length < this.ringBufferSize; i -= 1) {
      const entries = parseNdjsonFile(segments[i]!.filePath);
      for (let j = entries.length - 1; j >= 0 && loaded.length < this.ringBufferSize; j -= 1) {
        loaded.push(entries[j]!);
      }
    }
    loaded.reverse();
    for (const entry of loaded) {
      this.ring.push(entry);
      if (entry.seq >= this.nextSeq) {
        this.nextSeq = entry.seq + 1;
      }
    }
  }

  private sanitizeAndBoundEntry(
    seq: number,
    level: LogLevel,
    source: string,
    message: string,
    fields?: Record<string, unknown>,
  ): { entry: LogEntry; line: string } {
    const ts = new Date().toISOString();
    const cleanMessage = redactString(message);
    const cleanFields =
      fields !== undefined ? (redactValue(fields) as Record<string, unknown>) : undefined;

    let entry: LogEntry = {
      seq,
      ts,
      level,
      source,
      message: cleanMessage,
      ...(cleanFields && Object.keys(cleanFields).length > 0 ? { fields: cleanFields } : {}),
    };
    let line = `${JSON.stringify(entry)}\n`;
    if (Buffer.byteLength(line, "utf8") <= this.maxEntryBytes) {
      return { entry, line };
    }

    // Drop bulky fields first and mark truncated.
    entry = {
      seq,
      ts,
      level,
      source,
      message: cleanMessage,
      ...(cleanFields ? { fields: { truncated: true } } : {}),
    };
    line = `${JSON.stringify(entry)}\n`;
    if (Buffer.byteLength(line, "utf8") <= this.maxEntryBytes) {
      return { entry, line };
    }

    // Binary search / shrink message to guarantee final JSON line <= maxEntryBytes.
    const emptyLineBytes = Buffer.byteLength(
      `${JSON.stringify({ ...entry, message: "" })}\n`,
      "utf8",
    );
    let budget = Math.max(0, this.maxEntryBytes - emptyLineBytes);
    let boundedMessage = truncateUtf8(cleanMessage, budget);
    entry = { ...entry, message: boundedMessage };
    line = `${JSON.stringify(entry)}\n`;
    while (Buffer.byteLength(line, "utf8") > this.maxEntryBytes && budget > 0) {
      budget = Math.max(0, budget - Math.max(16, Buffer.byteLength(line, "utf8") - this.maxEntryBytes));
      boundedMessage = truncateUtf8(cleanMessage, budget);
      entry = { ...entry, message: boundedMessage };
      line = `${JSON.stringify(entry)}\n`;
    }
    return { entry, line };
  }

  log(level: LogLevel, source: string, message: string, fields?: Record<string, unknown>): LogEntry {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    const { entry, line } = this.sanitizeAndBoundEntry(seq, level, source, message, fields);
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (this.currentSegmentSize > 0 && this.currentSegmentSize + lineBytes > this.maxSegmentBytes) {
      this.currentSegmentIndex += 1;
      this.currentSegmentSize = 0;
    }

    const segmentPath = path.join(this.logsDir, formatSegmentName(this.currentSegmentIndex));
    const isNew = !existsSync(segmentPath);
    appendFileSync(segmentPath, line, { encoding: "utf8", mode: 0o600 });
    if (isNew) {
      setSecureFileModeSync(segmentPath, 0o600);
      this.pruneOldSegments();
    }
    this.currentSegmentSize += lineBytes;

    this.ring.push(entry);
    if (this.ring.length > this.ringBufferSize) {
      this.ring.shift();
    }

    if (this.stderrEcho) {
      process.stderr.write(`[${entry.ts}] ${entry.level.toUpperCase()} [${entry.source}] ${entry.message}\n`);
    }

    for (const sub of this.subscribers) {
      if (matchesFilter(entry, sub.filter)) {
        try {
          sub.listener(entry);
        } catch {
          // isolate subscriber failures
        }
      }
    }

    return entry;
  }

  private pruneOldSegments(): void {
    const segments = listSegmentFiles(this.logsDir);
    while (segments.length > this.maxSegments) {
      const oldest = segments.shift()!;
      try {
        unlinkSync(oldest.filePath);
      } catch {
        // ignore
      }
    }
  }

  debug(source: string, message: string, fields?: Record<string, unknown>): LogEntry {
    return this.log("debug", source, message, fields);
  }

  info(source: string, message: string, fields?: Record<string, unknown>): LogEntry {
    return this.log("info", source, message, fields);
  }

  warn(source: string, message: string, fields?: Record<string, unknown>): LogEntry {
    return this.log("warn", source, message, fields);
  }

  error(source: string, message: string, fields?: Record<string, unknown>): LogEntry {
    return this.log("error", source, message, fields);
  }

  list(options: LogListOptions = {}): LogListResult {
    return LogStore.readFromDir(this.logsDir, options);
  }

  subscribe(options: LogWatchOptions, listener: (entry: LogEntry) => void): () => void {
    const filter = {
      min_level: options.min_level,
      source: options.source,
    };

    if (options.after_seq !== undefined) {
      const allMatching = LogStore.readAllMatchingAfter(this.logsDir, options.after_seq, filter);
      for (const item of allMatching) {
        listener(item);
      }
    } else if (options.tail !== undefined && options.tail > 0) {
      const recent = this.list({
        limit: options.tail,
        min_level: options.min_level,
        source: options.source,
      }).entries;
      for (const item of recent) {
        listener(item);
      }
    }

    const sub: Subscriber = { filter, listener };
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  static readOffline(dataDir: string, options: LogListOptions = {}): LogListResult {
    return LogStore.readFromDir(path.join(dataDir, "logs"), options);
  }

  private static readFromDir(logsDir: string, options: LogListOptions): LogListResult {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
    const segments = listSegmentFiles(logsDir);
    const collected: LogEntry[] = [];
    let hasMore = false;

    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const entries = parseNdjsonFile(segments[i]!.filePath);
      for (let j = entries.length - 1; j >= 0; j -= 1) {
        const entry = entries[j]!;
        if (options.before_seq !== undefined && entry.seq >= options.before_seq) {
          continue;
        }
        if (!matchesFilter(entry, options)) {
          continue;
        }
        if (collected.length < limit) {
          collected.push(entry);
        } else {
          hasMore = true;
          break;
        }
      }
      if (hasMore) break;
    }

    collected.reverse();
    return { entries: collected, has_more: hasMore };
  }

  private static readAllMatchingAfter(
    logsDir: string,
    afterSeq: number,
    filter: { min_level?: LogLevel; source?: string },
  ): LogEntry[] {
    const segments = listSegmentFiles(logsDir);
    const out: LogEntry[] = [];
    for (const seg of segments) {
      for (const entry of parseNdjsonFile(seg.filePath)) {
        if (entry.seq > afterSeq && matchesFilter(entry, filter)) {
          out.push(entry);
        }
      }
    }
    return out;
  }
}
