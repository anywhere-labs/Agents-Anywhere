/**
 * Optional read-only local enrichment from WorkBuddy's local session JSONL files
 * (`~/.workbuddy/projects/<encoded-cwd>/<sessionId>.jsonl`).
 *
 * WorkBuddy's remote `edge-sync` projection strips `rawInput` / `input` / `content` / `rawOutput` from tool records.
 * When Connector runs on the same machine as WorkBuddy, reading the corresponding local JSONL file restores full
 * `input` and `output` for tool calls. When running against a remote device or if the file is unavailable, callers
 * fall back seamlessly to the remote summary without errors.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const MAX_TOOL_TEXT_CHARS = 32_768;
const MAX_JSONL_BYTES = 16 * 1024 * 1024;
const INDEX_TTL_MS = 15_000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_.-]{1,160}$/u;

export interface LocalToolDetail {
  callId: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  status?: string;
}

interface CachedSessionTools {
  filePath: string;
  mtimeMs: number;
  size: number;
  tools: Map<string, LocalToolDetail>;
}

function truncateString(value: string, maxChars: number = MAX_TOOL_TEXT_CHARS): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n… [truncated ${value.length - maxChars} chars]`;
}

function normalizeJsonOrText(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const serialized = JSON.stringify(parsed);
        if (serialized.length <= MAX_TOOL_TEXT_CHARS) return parsed;
      } catch {
        // fall through to plain string
      }
    }
    return truncateString(raw);
  }
  try {
    const serialized = JSON.stringify(raw);
    if (serialized.length <= MAX_TOOL_TEXT_CHARS) return raw;
    return truncateString(serialized);
  } catch {
    return truncateString(String(raw));
  }
}

export function parseWorkBuddyJsonlTools(content: string): Map<string, LocalToolDetail> {
  const result = new Map<string, LocalToolDetail>();
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof rec.type === "string" ? rec.type : "";
    const callId = typeof rec.callId === "string" ? rec.callId.trim() : "";
    if (!callId) continue;

    if (type === "function_call") {
      const existing = result.get(callId) ?? { callId };
      if (typeof rec.name === "string" && rec.name.trim()) existing.name = rec.name.trim();
      const input = normalizeJsonOrText(rec.arguments);
      if (input !== undefined) existing.input = input;
      result.set(callId, existing);
    } else if (type === "function_call_result") {
      const existing = result.get(callId) ?? { callId };
      if (typeof rec.name === "string" && rec.name.trim() && !existing.name) existing.name = rec.name.trim();
      const output = normalizeJsonOrText(rec.output);
      if (output !== undefined) existing.output = output;
      if (typeof rec.status === "string" && rec.status.trim()) existing.status = rec.status.trim();
      result.set(callId, existing);
    }
  }
  return result;
}

export class LocalWorkBuddyJsonlStore {
  private readonly configDir: string;
  private readonly enabled: boolean;
  private readonly sessionCache = new Map<string, CachedSessionTools>();
  private fileIndex = new Map<string, string>();
  private indexBuiltAt = 0;

  constructor(configDir: string, enabled: boolean) {
    this.configDir = configDir;
    this.enabled = enabled;
  }

  async readToolDetails(sessionId: string): Promise<Map<string, LocalToolDetail>> {
    if (!this.enabled || !SAFE_SESSION_ID_RE.test(sessionId)) {
      return new Map();
    }
    const filePath = await this.resolveSessionFile(sessionId);
    if (!filePath) return new Map();

    let fileStat: { mtimeMs: number; size: number };
    try {
      const st = await stat(filePath);
      if (!st.isFile() || st.size > MAX_JSONL_BYTES) return new Map();
      fileStat = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      this.sessionCache.delete(sessionId);
      this.fileIndex.delete(sessionId);
      return new Map();
    }

    const cached = this.sessionCache.get(sessionId);
    if (cached && cached.filePath === filePath && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached.tools;
    }

    try {
      const text = await readFile(filePath, "utf8");
      const tools = parseWorkBuddyJsonlTools(text);
      this.sessionCache.set(sessionId, { filePath, mtimeMs: fileStat.mtimeMs, size: fileStat.size, tools });
      if (this.sessionCache.size > 64) {
        const oldest = this.sessionCache.keys().next().value;
        if (oldest !== undefined) this.sessionCache.delete(oldest);
      }
      return tools;
    } catch {
      return new Map();
    }
  }

  evict(sessionId: string): void {
    this.sessionCache.delete(sessionId);
  }

  clear(): void {
    this.sessionCache.clear();
    this.fileIndex.clear();
    this.indexBuiltAt = 0;
  }

  private async resolveSessionFile(sessionId: string): Promise<string | undefined> {
    const existing = this.fileIndex.get(sessionId);
    if (existing) return existing;
    if (Date.now() - this.indexBuiltAt < INDEX_TTL_MS && this.fileIndex.size > 0) {
      return undefined;
    }
    await this.rebuildIndex();
    return this.fileIndex.get(sessionId);
  }

  private async rebuildIndex(): Promise<void> {
    this.indexBuiltAt = Date.now();
    const projectsDir = path.join(this.configDir, "projects");
    const next = new Map<string, string>();
    let dirs: string[];
    try {
      dirs = await readdir(projectsDir);
    } catch {
      this.fileIndex = next;
      return;
    }
    await Promise.all(
      dirs.map(async (dirName) => {
        const dirPath = path.join(projectsDir, dirName);
        let files: string[];
        try {
          files = await readdir(dirPath);
        } catch {
          return;
        }
        for (const file of files) {
          if (!file.endsWith(".jsonl")) continue;
          const sid = file.slice(0, -".jsonl".length);
          if (SAFE_SESSION_ID_RE.test(sid)) {
            next.set(sid, path.join(dirPath, file));
          }
        }
      }),
    );
    this.fileIndex = next;
  }
}
