/**
 * Atomic private file I/O (`0600`), API key fingerprinting/masking, URL classification,
 * and lossless TOML / JSON / `.env` / YAML parsing helpers for `agent-config`.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

// ── Oh My Pi (`omp`) directory, SQLite credential inspection, & lossless YAML helpers ───────────────────────────

export interface OmpModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
}

export interface OmpProviderEntry {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  models: OmpModelEntry[];
}

export interface OmpConfigSummary {
  defaultModelRole?: string;
  defaultThinkingLevel?: string;
}

/**
 * Resolves the Oh My Pi (`omp`) agent directory matching `omp config path` precedence:
 * 1. Explicit test/runtime override (`overrideDir`)
 * 2. `$PI_CODING_AGENT_DIR`
 * 3. `$HOME/$PI_CONFIG_DIR/agent`
 * 4. `$HOME/.omp/agent`
 */
export function resolveOmpAgentDir(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  overrideDir?: string,
): string {
  const explicit = overrideDir?.trim();
  if (explicit) return explicit;
  const codingDir = env.PI_CODING_AGENT_DIR?.trim();
  if (codingDir) return codingDir;
  const configDir = env.PI_CONFIG_DIR?.trim();
  if (configDir) {
    return path.isAbsolute(configDir)
      ? path.join(configDir, "agent")
      : path.join(homeDir, configDir, "agent");
  }
  return path.join(homeDir, ".omp", "agent");
}

/**
 * Strictly read-only inspection of Oh My Pi's SQLite credential table (`agent.db` -> `auth_credentials`).
 * Never reads or returns decrypted tokens/secrets — only provider IDs and credential types where active.
 */
export function readOmpSqliteAuthProviders(
  dbPath: string,
): Array<{ provider: string; credentialType: string }> {
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT DISTINCT provider, credential_type FROM auth_credentials WHERE disabled_cause IS NULL AND provider != ''",
      )
      .all() as Array<{ provider?: unknown; credential_type?: unknown }>;
    const out: Array<{ provider: string; credentialType: string }> = [];
    for (const row of rows) {
      if (typeof row.provider === "string" && row.provider.trim()) {
        out.push({
          provider: row.provider.trim(),
          credentialType:
            typeof row.credential_type === "string" && row.credential_type.trim()
              ? row.credential_type.trim()
              : "oauth",
        });
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only handles
    }
  }
}

function yamlScalarValue(value: string): string {
  if (
    value === "" ||
    /^[\s]|[\s]$/u.test(value) ||
    /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/iu.test(value) ||
    /[:#{}[\],&*?|<>=!%@`"'\\\n\r]/u.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function yamlMapKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/u.test(key) ? key : JSON.stringify(key);
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    // Parse double-quoted string respecting escapes, ignoring any trailing `# comment`.
    let end = -1;
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const quoted = trimmed.slice(0, end + 1);
      try {
        return String(JSON.parse(quoted));
      } catch {
        return quoted.slice(1, -1);
      }
    }
  }
  if (trimmed.startsWith("'")) {
    let end = -1;
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i++;
          continue;
        }
        end = i;
        break;
      }
    }
    if (end > 0) {
      return trimmed.slice(1, end).replace(/''/gu, "'");
    }
  }
  // Unquoted scalar: strip trailing inline comment (` # ...`).
  const commentIdx = trimmed.search(/\s+#/u);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function unquoteYamlKey(raw: string): string {
  return unquoteYamlValue(raw);
}

interface YamlTopSection {
  key: string | null;
  lines: string[];
}

function splitYamlTopSections(text: string): YamlTopSection[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/u);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const blocks: YamlTopSection[] = [];
  let current: YamlTopSection | null = null;
  for (const line of rawLines) {
    const topMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+'):(?:\s*(.*))?$/u.exec(line);
    if (topMatch) {
      current = { key: unquoteYamlKey(topMatch[1]!), lines: [line] };
      blocks.push(current);
      continue;
    }
    if (current && (line === "" || /^\s+/u.test(line))) {
      current.lines.push(line);
    } else {
      current = { key: null, lines: [line] };
      blocks.push(current);
    }
  }
  return blocks;
}

function renderYamlTopSections(blocks: readonly YamlTopSection[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(...block.lines);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

/** Parses `providers:` entries from Oh My Pi's `models.yml` (pure TypeScript, zero external YAML deps). */
export function parseOmpModelsYaml(text: string): Record<string, OmpProviderEntry> {
  const out: Record<string, OmpProviderEntry> = {};
  if (!text.trim()) return out;
  const sections = splitYamlTopSections(text);
  const providersSection = sections.find((s) => s.key === "providers");
  if (!providersSection) return out;

  const body = providersSection.lines.slice(1);
  let providerIndent: number | null = null;
  let currentProvider: OmpProviderEntry | null = null;
  let currentSubSection: "headers" | "models" | null = null;
  let subSectionIndent = -1;
  let currentModel: OmpModelEntry | null = null;

  for (const rawLine of body) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = indentOf(rawLine);

    if (providerIndent === null) {
      if (indent > 0 && /^([^:\s][^:]*|"[^"]+"|'[^']+'):(?:\s*(.*))?$/u.test(trimmed)) {
        providerIndent = indent;
      } else {
        continue;
      }
    }

    if (indent === providerIndent) {
      const pMatch = /^([^:\s][^:]*|"[^"]+"|'[^']+'):(?:\s*(.*))?$/u.exec(trimmed);
      if (!pMatch) continue;
      const key = unquoteYamlKey(pMatch[1]!);
      currentProvider = { models: [] };
      out[key] = currentProvider;
      currentSubSection = null;
      subSectionIndent = -1;
      currentModel = null;
      continue;
    }

    if (!currentProvider || indent < providerIndent) continue;

    if (currentSubSection && indent <= subSectionIndent) {
      currentSubSection = null;
      subSectionIndent = -1;
      currentModel = null;
    }

    if (currentSubSection === "headers") {
      const hMatch = /^([^:\s][^:]*|"[^"]+"|'[^']+'):\s*(.*)$/u.exec(trimmed);
      if (hMatch) {
        const hKey = unquoteYamlKey(hMatch[1]!);
        const hVal = unquoteYamlValue(hMatch[2]!);
        currentProvider.headers ??= {};
        currentProvider.headers[hKey] = hVal;
      }
      continue;
    }

    if (currentSubSection === "models") {
      if (trimmed.startsWith("-")) {
        const afterDash = trimmed.slice(1).trim();
        currentModel = { id: "" };
        currentProvider.models.push(currentModel);
        if (afterDash) {
          const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/u.exec(afterDash);
          if (kv) {
            applyOmpModelField(currentModel, kv[1]!, kv[2]!);
          }
        }
        continue;
      }
      if (currentModel) {
        const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/u.exec(trimmed);
        if (kv) {
          applyOmpModelField(currentModel, kv[1]!, kv[2]!);
        }
      }
      continue;
    }

    const fieldMatch = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/u.exec(trimmed);
    if (!fieldMatch) continue;
    const field = fieldMatch[1]!;
    const rawVal = (fieldMatch[2] ?? "").trim();
    if (field === "headers") {
      currentSubSection = "headers";
      subSectionIndent = indent;
      continue;
    }
    if (field === "models") {
      currentSubSection = "models";
      subSectionIndent = indent;
      currentModel = null;
      continue;
    }
    const val = unquoteYamlValue(rawVal);
    if (field === "baseUrl") currentProvider.baseUrl = val;
    else if (field === "apiKey") currentProvider.apiKey = val;
    else if (field === "api") currentProvider.api = val;
  }

  for (const prov of Object.values(out)) {
    prov.models = prov.models.filter((m) => m.id.trim().length > 0);
  }
  return out;
}

function applyOmpModelField(model: OmpModelEntry, field: string, rawVal: string): void {
  const val = unquoteYamlValue(rawVal);
  if (field === "id") model.id = val;
  else if (field === "name" && val) model.name = val;
  else if (field === "api" && val) model.api = val;
  else if (field === "baseUrl" && val) model.baseUrl = val;
  else if (field === "reasoning") {
    if (val === "true") model.reasoning = true;
    else if (val === "false") model.reasoning = false;
  }
}

function renderOmpProviderYamlBlock(providerKey: string, entry: OmpProviderEntry): string[] {
  const lines: string[] = [`  ${yamlMapKey(providerKey)}:`];
  if (entry.baseUrl) lines.push(`    baseUrl: ${yamlScalarValue(entry.baseUrl)}`);
  if (entry.apiKey) lines.push(`    apiKey: ${yamlScalarValue(entry.apiKey)}`);
  if (entry.api) lines.push(`    api: ${yamlScalarValue(entry.api)}`);
  if (entry.models.length > 0) {
    lines.push("    models:");
    for (const m of entry.models) {
      if (!m.id.trim()) continue;
      lines.push(`      - id: ${yamlScalarValue(m.id.trim())}`);
      if (m.name && m.name.trim()) {
        lines.push(`        name: ${yamlScalarValue(m.name.trim())}`);
      }
      if (m.api && m.api.trim()) {
        lines.push(`        api: ${yamlScalarValue(m.api.trim())}`);
      }
      if (m.baseUrl && m.baseUrl.trim()) {
        lines.push(`        baseUrl: ${yamlScalarValue(m.baseUrl.trim())}`);
      }
      if (typeof m.reasoning === "boolean") {
        lines.push(`        reasoning: ${m.reasoning ? "true" : "false"}`);
      }
    }
  }
  return lines;
}

/**
 * Losslessly patches `providers:` in Oh My Pi's `models.yml`, preserving all unrelated top-level keys,
 * comments, and non-managed user providers while replacing/removing managed provider keys.
 */
export function patchOmpModelsYaml(
  existingText: string,
  options: {
    removeKeys: ReadonlySet<string>;
    setProviders?: Readonly<Record<string, OmpProviderEntry>>;
  },
): string {
  const blocks = splitYamlTopSections(existingText);
  const keysToDrop = new Set<string>(options.removeKeys);
  if (options.setProviders) {
    for (const k of Object.keys(options.setProviders)) keysToDrop.add(k);
  }

  const nextProviderLines: string[] = [];
  if (options.setProviders) {
    for (const [key, entry] of Object.entries(options.setProviders)) {
      nextProviderLines.push(...renderOmpProviderYamlBlock(key, entry));
    }
  }

  const idx = blocks.findIndex((b) => b.key === "providers");
  if (idx >= 0) {
    const existing = blocks[idx]!;
    const header = existing.lines[0] ?? "providers:";
    const body = existing.lines.slice(1);

    let childIndent: number | null = null;
    for (const line of body) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const ind = indentOf(line);
      if (ind > 0 && /^([^:\s][^:]*|"[^"]+"|'[^']+'):/u.test(trimmed)) {
        childIndent = ind;
        break;
      }
    }

    const kept: string[] = [];
    let skipping = false;
    for (const line of body) {
      const trimmed = line.trim();
      if (childIndent !== null && trimmed && !trimmed.startsWith("#") && indentOf(line) === childIndent) {
        const m = /^([^:\s][^:]*|"[^"]+"|'[^']+'):/u.exec(trimmed);
        if (m) {
          const childKey = unquoteYamlKey(m[1]!);
          skipping = keysToDrop.has(childKey);
          if (skipping) continue;
        }
      } else if (skipping) {
        if (!trimmed || indentOf(line) > (childIndent ?? 0)) {
          continue;
        }
        skipping = false;
      }
      kept.push(line);
    }

    while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
    if (nextProviderLines.length > 0) {
      kept.push(...nextProviderLines);
    }
    const hasChild = kept.some((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith("#");
    });
    if (hasChild) {
      blocks[idx] = { key: "providers", lines: [header, ...kept] };
    } else {
      blocks.splice(idx, 1);
    }
  } else if (nextProviderLines.length > 0) {
    blocks.push({ key: "providers", lines: ["providers:", ...nextProviderLines] });
  }

  return renderYamlTopSections(blocks);
}

function parseInlineYamlMap(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const out: Record<string, string> = {};
  for (const part of inner.split(",")) {
    const colonIdx = part.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = unquoteYamlKey(part.slice(0, colonIdx).trim());
    const val = unquoteYamlValue(part.slice(colonIdx + 1).trim());
    if (key) out[key] = val;
  }
  return out;
}

/** Reads `modelRoles.default` and `defaultThinkingLevel` from Oh My Pi's `config.yml`. */
export function parseOmpConfigYaml(text: string): OmpConfigSummary {
  const out: OmpConfigSummary = {};
  if (!text.trim()) return out;
  const blocks = splitYamlTopSections(text);
  for (const block of blocks) {
    if (block.key === "defaultThinkingLevel") {
      const m = /^[^:]+:\s*(.*)$/u.exec(block.lines[0] ?? "");
      const val = m ? unquoteYamlValue(m[1]!) : "";
      if (val) out.defaultThinkingLevel = val;
    } else if (block.key === "modelRoles") {
      const m = /^[^:]+:\s*(.*)$/u.exec(block.lines[0] ?? "");
      const inline = m ? parseInlineYamlMap(m[1]!) : null;
      if (inline && inline.default) {
        out.defaultModelRole = inline.default;
      } else {
        for (const line of block.lines.slice(1)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const sub = /^(?:default|"default"|'default'):\s*(.*)$/u.exec(trimmed);
          if (sub) {
            const val = unquoteYamlValue(sub[1]!);
            if (val) out.defaultModelRole = val;
            break;
          }
        }
      }
    }
  }
  return out;
}

/**
 * Losslessly patches `modelRoles.default` and `defaultThinkingLevel` in Oh My Pi's `config.yml`.
 * Pass `undefined` to leave a field untouched, `null` to delete it, or a string to set it.
 */
export function patchOmpConfigYaml(
  existingText: string,
  updates: {
    defaultModelRole?: string | null;
    defaultThinkingLevel?: string | null;
  },
): string {
  const blocks = splitYamlTopSections(existingText);

  if (updates.defaultModelRole !== undefined) {
    const idx = blocks.findIndex((b) => b.key === "modelRoles");
    if (idx >= 0) {
      const existing = blocks[idx]!;
      const m = /^[^:]+:\s*(.*)$/u.exec(existing.lines[0] ?? "");
      const inline = m ? parseInlineYamlMap(m[1]!) : null;
      if (inline) {
        if (updates.defaultModelRole === null) delete inline.default;
        else inline.default = updates.defaultModelRole;
        const entries = Object.entries(inline);
        if (entries.length === 0) {
          blocks.splice(idx, 1);
        } else {
          blocks[idx] = {
            key: "modelRoles",
            lines: [
              "modelRoles:",
              ...entries.map(([k, v]) => `  ${yamlMapKey(k)}: ${yamlScalarValue(v)}`),
            ],
          };
        }
      } else {
        const body = existing.lines.slice(1);
        const kept: string[] = [];
        let replaced = false;
        for (const line of body) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#") && /^(?:default|"default"|'default'):/u.test(trimmed)) {
            if (updates.defaultModelRole !== null && !replaced) {
              const pad = " ".repeat(Math.max(2, indentOf(line)));
              kept.push(`${pad}default: ${yamlScalarValue(updates.defaultModelRole)}`);
              replaced = true;
            }
            continue;
          }
          kept.push(line);
        }
        while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
        if (updates.defaultModelRole !== null && !replaced) {
          kept.push(`  default: ${yamlScalarValue(updates.defaultModelRole)}`);
        }
        const hasChild = kept.some((l) => {
          const t = l.trim();
          return t.length > 0 && !t.startsWith("#");
        });
        if (hasChild) {
          blocks[idx] = { key: "modelRoles", lines: [existing.lines[0] ?? "modelRoles:", ...kept] };
        } else {
          blocks.splice(idx, 1);
        }
      }
    } else if (updates.defaultModelRole !== null) {
      blocks.push({
        key: "modelRoles",
        lines: ["modelRoles:", `  default: ${yamlScalarValue(updates.defaultModelRole)}`],
      });
    }
  }

  if (updates.defaultThinkingLevel !== undefined) {
    const idx = blocks.findIndex((b) => b.key === "defaultThinkingLevel");
    if (updates.defaultThinkingLevel === null) {
      if (idx >= 0) blocks.splice(idx, 1);
    } else {
      const nextLine = `defaultThinkingLevel: ${yamlScalarValue(updates.defaultThinkingLevel)}`;
      if (idx >= 0) {
        blocks[idx] = { key: "defaultThinkingLevel", lines: [nextLine] };
      } else {
        blocks.push({ key: "defaultThinkingLevel", lines: [nextLine] });
      }
    }
  }

  return renderYamlTopSections(blocks);
}
