/**
 * Atomic private file I/O (`0600`), API key fingerprinting/masking, URL classification,
 * and lossless TOML / JSON / `.env` / YAML parsing helpers for `agent-config`.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const IS_POSIX = process.platform !== "win32";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

/**
 * Returns true when `rawUrl` points at a local loopback proxy (`127.0.0.1`, `localhost`, `::1`, `0.0.0.0`),
 * such as a leftover Magpie `:3425` or CC Switch local proxy.
 */
export function isLocalhostProxyUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
  } catch {
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/iu.test(rawUrl.trim());
  }
}

export function isOfficialAnthropicUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) return true;
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    return host === "api.anthropic.com";
  } catch {
    return false;
  }
}

/** First 8 hex chars of SHA-256 of the API key (safe to expose over RPC / CLI). */
export function keyFingerprint(apiKey: string | null | undefined): string | null {
  const clean = apiKey?.trim();
  if (!clean) return null;
  return createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 8);
}

/** Masked preview (`sk-ab…1234`) safe to display in UI / CLI without leaking secrets. */
export function maskApiKey(apiKey: string | null | undefined): string | null {
  const clean = apiKey?.trim();
  if (!clean) return null;
  if (clean.length <= 8) return "••••";
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

export function writePrivateAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.aa-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (IS_POSIX) chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    if (IS_POSIX) chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export function removeFileQuiet(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function readTextIfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function readJsonObjectOrEmpty(filePath: string): Record<string, unknown> {
  const raw = readTextIfExists(filePath);
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readJsonObjectOrNull(filePath: string): Record<string, unknown> | null {
  const raw = readTextIfExists(filePath);
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(trimmed);
    if (!match) continue;
    const key = match[1]!;
    let rawVal = match[2]!.trim();
    if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      try {
        rawVal = String(JSON.parse(rawVal));
      } catch {
        rawVal = rawVal.slice(1, -1);
      }
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'")) {
      rawVal = rawVal.slice(1, -1);
    }
    out[key] = rawVal;
  }
  return out;
}

export function patchDotEnvKeys(
  existingText: string,
  updates: Record<string, string | undefined>,
): string {
  const lines = existingText ? existingText.split(/\r?\n/u) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const keys = Object.keys(updates);
  const filtered = lines.filter((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(line);
    return !match || !keys.includes(match[1]!);
  });
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined) {
      filtered.push(`${k}=${JSON.stringify(v)}`);
    }
  }
  while (filtered.length > 0 && filtered[filtered.length - 1]!.trim() === "") filtered.pop();
  return filtered.length > 0 ? `${filtered.join("\n")}\n` : "";
}

// ── Lossless TOML document helpers ───────────────────────────────────────────────────────────────────────────────

export interface TomlSection {
  name: string;
  headerLine: string;
  bodyLines: string[];
}

export interface TomlDocument {
  topLines: string[];
  sections: TomlSection[];
}

const TOML_HEADER_RE = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/u;
const TOML_ASSIGN_RE = /^\s*([A-Za-z0-9_\-."]+?)\s*=\s*(.*?)\s*$/u;

function unquoteTomlPart(part: string): string {
  const trimmed = part.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseTomlTableName(raw: string): string {
  const parts: string[] = [];
  let buf = "";
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
    } else if (ch === "." && !inDouble && !inSingle) {
      parts.push(unquoteTomlPart(buf));
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) parts.push(unquoteTomlPart(buf));
  return parts.join(".");
}

export function unquoteTomlScalar(raw: string): string | undefined {
  const trimmed = raw.trim();
  const dbl = /^"((?:[^"\\]|\\.)*)"/u.exec(trimmed);
  if (dbl) {
    try {
      return JSON.parse(`"${dbl[1]}"`) as string;
    } catch {
      return dbl[1];
    }
  }
  const sgl = /^'([^']*)'/u.exec(trimmed);
  if (sgl) return sgl[1];
  const bare = /^([^\s#]+)/u.exec(trimmed);
  return bare ? bare[1] : undefined;
}

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function splitTomlDocument(text: string): TomlDocument {
  if (!text) return { topLines: [], sections: [] };
  const rawLines = text.split(/\r?\n/u);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const topLines: string[] = [];
  const sections: TomlSection[] = [];
  let current: TomlSection | null = null;
  for (const line of rawLines) {
    const trimmed = line.trim();
    const header = TOML_HEADER_RE.exec(line);
    if (header && !trimmed.startsWith("[[")) {
      current = { name: parseTomlTableName(header[1]!), headerLine: line, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.bodyLines.push(line);
    else topLines.push(line);
  }
  return { topLines, sections };
}

export function extractTomlKeyValues(lines: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = TOML_ASSIGN_RE.exec(line);
    if (!match) continue;
    const key = unquoteTomlPart(match[1]!);
    const val = unquoteTomlScalar(match[2]!);
    if (val !== undefined) out[key] = val;
  }
  return out;
}

export function filterTomlLines(
  lines: readonly string[],
  keep: (key: string, rawValue: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }
    const match = TOML_ASSIGN_RE.exec(line);
    if (!match) {
      out.push(line);
      continue;
    }
    const key = unquoteTomlPart(match[1]!);
    if (keep(key, match[2]!)) out.push(line);
  }
  return out;
}

export function renderTomlDocument(doc: TomlDocument): string {
  const trimTrailing = (arr: readonly string[]) => {
    const out = [...arr];
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
    return out;
  };
  const blocks: string[] = [];
  const top = trimTrailing(doc.topLines);
  if (top.length > 0) blocks.push(top.join("\n"));
  for (const sec of doc.sections) {
    const body = trimTrailing(sec.bodyLines);
    blocks.push(body.length > 0 ? `${sec.headerLine}\n${body.join("\n")}` : sec.headerLine);
  }
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}
