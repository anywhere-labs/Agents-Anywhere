/**
 * Human-friendly, TTY/NO_COLOR-aware formatters, fuzzy command suggestions, and shell completions
 * for Orches CLI.
 *
 * Strictly pure formatting: zero network/filesystem I/O. Never emits ANSI escapes when piped or
 * when `NO_COLOR` is set.
 */

import type { McpToolInfo, OrchesStatusSnapshot } from "./orches-client.js";
import type { OrchesSkillInstallResult, OrchesSkillTargetStatus } from "./orches-skill.js";

export interface FormatStyle {
  color: boolean;
}

export function resolveFormatStyle(isTTY: boolean, env: NodeJS.ProcessEnv): FormatStyle {
  if (!isTTY) return { color: false };
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return { color: false };
  if (env.TERM === "dumb") return { color: false };
  return { color: true };
}

function ansi(code: string, text: string, style: FormatStyle): string {
  return style.color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const paint = {
  bold: (s: string, st: FormatStyle) => ansi("1", s, st),
  dim: (s: string, st: FormatStyle) => ansi("2", s, st),
  red: (s: string, st: FormatStyle) => ansi("31", s, st),
  green: (s: string, st: FormatStyle) => ansi("32", s, st),
  yellow: (s: string, st: FormatStyle) => ansi("33", s, st),
  cyan: (s: string, st: FormatStyle) => ansi("36", s, st),
};

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/gu, "");
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 1) return text.slice(0, maxLen);
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function padRight(text: string, width: number): string {
  const visible = stripAnsi(text).length;
  return visible >= width ? text : `${text}${" ".repeat(width - visible)}`;
}

export function formatTable(headers: readonly string[], rows: readonly (readonly string[])[], style: FormatStyle): string {
  if (rows.length === 0) return "";
  const widths = headers.map((h, i) => {
    let max = stripAnsi(h).length;
    for (const row of rows) {
      const len = stripAnsi(row[i] ?? "").length;
      if (len > max) max = len;
    }
    return max;
  });
  const headerLine = headers
    .map((h, i) => paint.dim(padRight(h, widths[i]!), style))
    .join("  ");
  const bodyLines = rows.map((row) =>
    row.map((cell, i) => (i === row.length - 1 ? cell : padRight(cell ?? "", widths[i]!))).join("  "),
  );
  return `${headerLine}\n${bodyLines.join("\n")}\n`;
}

function encodeNavSegment(raw: string): string | null {
  if (/[\u0000-\u001F\u007F]/u.test(raw)) return null;
  const s = raw.replace(/^ +| +$/gu, "");
  if (!s || s === "." || s === ".." || [...s].length > 256) return null;
  if (/[\s/\\]/u.test(s)) return null;
  // Markdown-safe strict RFC 3986 percent-encoding: leaves only `A-Z a-z 0-9 - .` unescaped (plus
  // encodes trailing `.` as `%2E`) so `_`, `~`, `!`, `'`, `(`, `)`, `*`, and trailing dots never collide
  // with CommonMark/GFM emphasis, strikethrough, link delimiters, or sentence punctuation.
  return encodeURIComponent(s)
    .replace(/[!'()*_~]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\.+$/u, (dots) => "%2E".repeat(dots.length));
}

/** Canonical clickable `aa://sessions/<dev>/<sid>` URL, or null when IDs are missing/unsafe. */
export function sessionNavLink(deviceId: string, sessionId: string): string | null {
  const devEnc = encodeNavSegment(deviceId);
  const sidEnc = encodeNavSegment(sessionId);
  if (!devEnc || !sidEnc) return null;
  return `aa://sessions/${devEnc}/${sidEnc}`;
}

/** Canonical clickable `aa://devices/<dev>` URL, or null when deviceId is missing/unsafe. */
export function deviceNavLink(deviceId: string): string | null {
  const devEnc = encodeNavSegment(deviceId);
  if (!devEnc) return null;
  return `aa://devices/${devEnc}`;
}

/** Canonical clickable `aa://groups/<room_id>` URL, or null when roomId is missing/unsafe. */
export function groupNavLink(roomId: string): string | null {
  const trimmed = roomId.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\s/\\]/u.test(trimmed) || trimmed === "." || trimmed === "..") {
    return null;
  }
  // Canonical room IDs (`rm_<hex>`) contain a single underscore and are safe & readable unencoded.
  if (/^[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)?$/u.test(trimmed) && trimmed.length <= 256) {
    return `aa://groups/${trimmed}`;
  }
  const enc = encodeNavSegment(trimmed);
  return enc ? `aa://groups/${enc}` : null;
}

export function shortId(id: string): string {
  return id.length <= 12 ? id : id.slice(0, 8);
}

export function shortSessionId(id: string): string {
  const idx = id.indexOf(":");
  if (idx >= 0) {
    const rest = id.slice(idx + 1);
    return rest.length <= 12 ? id : `${id.slice(0, idx + 1)}${rest.slice(0, 8)}`;
  }
  return shortId(id);
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatShortTime(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "-";
  const ms = typeof raw === "number" ? raw : Date.parse(raw);
  if (!Number.isFinite(ms)) return String(raw);
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 0) return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86_400) return `${Math.floor(diffSec / 86_400)}d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

function statusBadge(state: string, style: FormatStyle): string {
  const s = state.toLowerCase();
  if (s === "online" || s === "ready" || s === "idle" || s === "cloud" || s === "installed" || s === "up_to_date") {
    return paint.green(state, style);
  }
  if (s === "running" || s === "waiting" || s === "local" || s === "updated" || s === "outdated") {
    return paint.yellow(state, style);
  }
  if (s === "error" || s === "offline" || s === "unconfigured" || s === "failed") {
    return paint.red(state, style);
  }
  return paint.dim(state, style);
}

// ── Fuzzy command suggestion ("Did you mean ...") ────────────────────────────────────────────────────────────────

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[m]![n]!;
}

export function suggestCommand(input: string, candidates: readonly string[]): string | null {
  const target = input.toLowerCase();
  let best: string | null = null;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const c = cand.toLowerCase();
    if (c.startsWith(target) && target.length >= 2) return cand;
    const dist = levenshtein(target, c);
    const maxDist = Math.max(2, Math.floor(c.length / 2));
    if (dist <= maxDist && dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

// ── Resource formatters ──────────────────────────────────────────────────────────────────────────────────────────

function asObj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function formatStatus(
  snap: OrchesStatusSnapshot,
  defaultDevice: string | undefined,
  style: FormatStyle,
): string {
  const lines: string[] = [];
  const stateText = snap.ready ? statusBadge(snap.mode, style) : statusBadge(snap.mode, style);
  lines.push(`${paint.bold("Orches CLI", style)}  ${stateText}${snap.ready ? paint.green(" (ready)", style) : paint.red(" (not ready)", style)}`);
  lines.push(`  Endpoint:      ${snap.endpoint ?? paint.dim("(none)", style)}`);
  if (snap.user) {
    const who = snap.user.email || snap.user.name || snap.user.id;
    const level = snap.access_level ? ` (${snap.access_level})` : "";
    lines.push(`  Account:       ${who}${paint.dim(level, style)}`);
  } else {
    lines.push(`  Account:       ${paint.dim("not signed in", style)}`);
  }
  if (snap.server_url) lines.push(`  Server:        ${snap.server_url}`);
  lines.push(
    `  Connector:     ${snap.connector_running ? paint.green("running", style) : paint.dim("stopped", style)}` +
      (snap.local_mcp_available ? `  ${paint.dim(`local MCP: ${snap.local_mcp_url}`, style)}` : ""),
  );
  if (defaultDevice) {
    lines.push(`  Default dev:   ${paint.cyan(defaultDevice, style)}`);
  }
  if (typeof snap.tool_count === "number") {
    const srv = snap.server_info?.name ? ` via ${snap.server_info.name}` : "";
    lines.push(`  MCP tools:     ${snap.tool_count}${paint.dim(srv, style)}`);
  }
  lines.push(`  Data dir:      ${paint.dim(snap.data_dir, style)}`);
  if (snap.warning) lines.push(`\n${paint.red("Warning:", style)} ${snap.warning}`);
  if (snap.hint) lines.push(`${paint.yellow("Hint:", style)} ${snap.hint}`);
  return `${lines.join("\n")}\n`;
}

function formatAgentLabel(raw: unknown): string {
  if (typeof raw === "object" && raw !== null) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id) return rec.id;
    if (typeof rec.title === "string" && rec.title) return rec.title;
    if (typeof rec.name === "string" && rec.name) return rec.name;
  }
  const str = String(raw ?? "-").trim();
  if (!str) return "-";
  // Gracefully unwrap stringified dict forms like "{'id': 'antigravity', ...}"
  const pyMatch = /['"]id['"]\s*:\s*['"]([^'"]+)['"]/u.exec(str);
  if (pyMatch?.[1]) return pyMatch[1];
  return str;
}

export function formatDevices(data: unknown, defaultDevice: string | undefined, style: FormatStyle): string {
  const rec = asObj(data);
  const devices = Array.isArray(rec.devices) ? rec.devices.map(asObj) : [];
  if (devices.length === 0) {
    return `${paint.dim("No authorized normal-mode devices found.", style)}\n`;
  }
  const agentsList = devices.map((d) =>
    Array.isArray(d.agents)
      ? d.agents.map((a) => formatAgentLabel(a)).join(", ")
      : Array.isArray(asObj(d.summary).agents)
        ? (asObj(d.summary).agents as unknown[]).map((a) => formatAgentLabel(a)).join(", ")
        : "",
  );
  const showAgentsCol = agentsList.some((a) => a.length > 0);
  const rows = devices.map((d, idx) => {
    const id = String(d.id ?? "");
    const name = String(d.name ?? id);
    const isDefault = defaultDevice && (defaultDevice === id || defaultDevice.toLowerCase() === name.toLowerCase());
    const presence = String(d.presence ?? "unknown");
    const platform = String(d.platform ?? "-");
    const link = deviceNavLink(id);
    const base = [
      statusBadge(presence, style),
      `${isDefault ? paint.cyan("* ", style) : ""}${paint.bold(truncate(name, 28), style)}`,
      platform,
      paint.dim(id, style),
      paint.dim(link ?? "-", style),
    ];
    if (showAgentsCol) base.push(truncate(agentsList[idx]!, 36));
    return base;
  });
  const headers = showAgentsCol
    ? ["STATUS", "NAME", "PLATFORM", "DEVICE ID", "LINK", "AGENTS"]
    : ["STATUS", "NAME", "PLATFORM", "DEVICE ID", "LINK"];
  let out = formatTable(headers, rows, style);
  if (rec.has_more && typeof rec.next_offset === "number") {
    out += paint.dim(`More devices available: rerun with --offset ${rec.next_offset}\n`, style);
  }
  return out;
}

export function formatAgents(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const agents = Array.isArray(rec.agents) ? rec.agents.map(asObj) : [];
  if (agents.length === 0) {
    return `${paint.dim("No agents found on this device.", style)}\n`;
  }
  const rows = agents.map((a) => {
    const id = String(a.id ?? "");
    const name = String(a.name ?? id);
    const status = String(a.status ?? (a.enabled ? "enabled" : "disabled"));
    const auth = String(a.auth_status ?? "-");
    const canCreate = a.can_create_session === false ? paint.dim("no", style) : paint.green("yes", style);
    return [paint.bold(id, style), truncate(name, 24), statusBadge(status, style), auth, canCreate];
  });
  return formatTable(["ID", "NAME", "STATUS", "AUTH", "NEW SESSION"], rows, style);
}

export function formatProjects(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const projects = Array.isArray(rec.projects) ? rec.projects.map(asObj) : [];
  const defaultCwd = typeof rec.default_cwd === "string" ? rec.default_cwd : "";
  if (projects.length === 0) {
    return defaultCwd
      ? `No registered projects. Default cwd: ${defaultCwd}\n`
      : `${paint.dim("No registered projects found.", style)}\n`;
  }
  const rows = projects.map((p) => [
    `${p.pinned ? paint.cyan("* ", style) : ""}${paint.bold(truncate(String(p.name ?? ""), 28), style)}`,
    String(p.cwd ?? ""),
    formatShortTime(p.updated_at),
  ]);
  let out = formatTable(["PROJECT", "CWD", "UPDATED"], rows, style);
  if (defaultCwd) out += paint.dim(`Default cwd: ${defaultCwd}\n`, style);
  if (rec.has_more && typeof rec.next_offset === "number") {
    out += paint.dim(`More projects available: rerun with --offset ${rec.next_offset}\n`, style);
  }
  return out;
}

export function formatSessions(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const sessions = Array.isArray(rec.sessions) ? rec.sessions.map(asObj) : [];
  if (sessions.length === 0) {
    return `${paint.dim("No matching sessions found.", style)}\n`;
  }
  const offset = typeof rec.offset === "number" && Number.isFinite(rec.offset) ? rec.offset : 0;
  let firstRef = "";
  const rows = sessions.map((s, idx) => {
    const sid = String(s.id ?? "");
    const handle = typeof s.handle === "string" ? s.handle : "";
    const shortSid = shortSessionId(sid);
    const displaySid = handle ? shortSid : sid;
    if (!firstRef) firstRef = handle || sid;
    const link = sessionNavLink(String(s.device_id ?? ""), sid);
    return [
      String(offset + idx + 1),
      handle ? paint.cyan(handle, style) : paint.dim("-", style),
      statusBadge(String(s.state ?? "idle"), style),
      paint.bold(truncate(String(s.title || "(untitled)"), 36), style),
      truncate(formatAgentLabel(s.agent), 16),
      truncate(String(s.device_name || shortId(String(s.device_id ?? "")) || "-"), 20),
      formatShortTime(s.updated_at),
      paint.dim(displaySid, style),
      paint.dim(link ?? "-", style),
    ];
  });
  let out = formatTable(["#", "HANDLE", "STATE", "TITLE", "AGENT", "DEVICE", "UPDATED", "SESSION", "LINK"], rows, style);
  const hints: string[] = [];
  if (firstRef) {
    hints.push(`'orches sessions read ${firstRef}' (or '1' / title) to inspect recent turns`);
  }
  if (rec.has_more && typeof rec.next_offset === "number") {
    hints.push(`rerun with --offset ${rec.next_offset} for older sessions`);
  }
  if (hints.length > 0) {
    out += paint.dim(`Next: ${hints.join("; ")}\n`, style);
  }
  return out;
}

export function formatSessionTranscript(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const session = asObj(rec.session);
  const lines: string[] = [];

  const deviceId = String(session.device_id ?? rec.device_id ?? "");
  const deviceName = String(session.device_name ?? rec.device_name ?? "");
  const sessionId = String(session.id ?? rec.session_id ?? "");
  const handle = String(session.handle ?? rec.handle ?? "");
  const shortSid = shortSessionId(sessionId);
  const cmdRef = handle || sessionId || "<session>";
  const title = String(session.title || (handle ? shortSid : sessionId) || "(session)");
  const status = String(rec.status ?? session.status ?? "unknown");

  lines.push(`${paint.bold(title, style)}  [${statusBadge(status, style)}]`);
  const metaParts: string[] = [];
  if (session.agent) metaParts.push(`agent=${formatAgentLabel(session.agent)}`);
  if (deviceName) metaParts.push(`device=${deviceName}`);
  else if (deviceId) metaParts.push(`device=${shortId(deviceId)}`);
  if (handle) metaParts.push(`session=${handle} (${shortSid})`);
  else if (sessionId) metaParts.push(`session=${sessionId}`);
  if (session.cwd) metaParts.push(`cwd=${session.cwd}`);
  if (typeof rec.elapsed_ms === "number") metaParts.push(`waited=${(rec.elapsed_ms / 1000).toFixed(1)}s`);
  if (metaParts.length > 0) lines.push(paint.dim(metaParts.join("  "), style));
  const navLink = sessionNavLink(deviceId, sessionId);
  if (navLink) lines.push(`Link: ${paint.dim(navLink, style)}`);

  if (session.read_only && session.read_only_reason !== "turn_running") {
    const reason = session.read_only_reason ? ` (${String(session.read_only_reason)})` : "";
    lines.push(paint.yellow(`READ-ONLY${reason}: do not send new messages to this session.`, style));
  }
  if (rec.timed_out === true) {
    lines.push(paint.yellow("Timed out while session is still running. Rerun 'orches sessions wait' to keep waiting.", style));
  }

  const turns = Array.isArray(rec.turns) ? rec.turns.map(asObj) : [];
  if (turns.length === 0) {
    lines.push(paint.dim("\n(no turns returned)", style));
  } else {
    for (const turn of turns) {
      const seq = turn.seq ?? "?";
      const header = `\n── Turn ${seq}${turn.status ? ` (${turn.status})` : ""} ──`;
      lines.push(paint.dim(header, style));
      const items = Array.isArray(turn.items) ? turn.items.map(asObj) : [];
      for (const item of items) {
        const role = String(item.role ?? item.kind ?? item.type ?? "");
        const text =
          typeof item.text === "string"
            ? item.text
            : typeof item.content === "string"
              ? item.content
              : typeof item.summary === "string"
                ? item.summary
                : "";
        if (role === "user") {
          lines.push(`${paint.cyan("User:", style)} ${text}`);
        } else if (role === "assistant" || role === "text" || role === "message") {
          lines.push(`${paint.green("Assistant:", style)} ${text}`);
        } else if (role === "tool" || role === "tool_call" || item.tool_name || item.name) {
          const toolName = String(item.tool_name ?? item.name ?? role);
          const preview = text || (item.status ? String(item.status) : "");
          lines.push(paint.dim(`  [tool: ${toolName}] ${truncate(preview, 140)}`, style));
        } else if (text) {
          lines.push(`${paint.dim(`[${role || "item"}]`, style)} ${text}`);
        }
      }
      // Fallback for turn objects exposing direct prompt/response text
      if (items.length === 0) {
        if (typeof turn.user === "string" && turn.user) lines.push(`${paint.cyan("User:", style)} ${turn.user}`);
        if (typeof turn.assistant === "string" && turn.assistant) {
          lines.push(`${paint.green("Assistant:", style)} ${turn.assistant}`);
        }
      }
    }
  }

  const pending = Array.isArray(rec.pending_interactions) ? rec.pending_interactions.map(asObj) : [];
  if (pending.length > 0) {
    lines.push(`\n${paint.yellow("PENDING INTERACTIONS:", style)}`);
    for (const item of pending) {
      const pid = String(item.id ?? "");
      const pTitle = String(item.title ?? item.kind ?? "Approval required");
      lines.push(`  • ${paint.bold(pTitle, style)} ${paint.dim(`(id=${pid})`, style)}`);
      if (typeof item.summary === "string" && item.summary) lines.push(`    ${item.summary}`);
      const actions = Array.isArray(item.actions) ? item.actions.map(asObj) : [];
      if (actions.length > 0) {
        const actionLabels = actions.map((a) => `${String(a.id)}${a.label ? ` (${String(a.label)})` : ""}`).join(", ");
        lines.push(`    Actions: ${actionLabels}`);
        const firstAction = String(actions[0]?.id ?? "allow_once");
        lines.push(
          paint.dim(
            `    Run: orches sessions approve ${cmdRef} ${pid} --action ${firstAction}`,
            style,
          ),
        );
      }
    }
  }

  if (rec.has_more && typeof rec.next_before_turn_seq === "number") {
    lines.push(
      paint.dim(
        `\nEarlier turns available: rerun with --before-turn ${rec.next_before_turn_seq}`,
        style,
      ),
    );
  }
  if (typeof rec.hint === "string" && rec.hint) {
    lines.push(paint.dim(`Hint: ${rec.hint}`, style));
  }
  return `${lines.join("\n")}\n`;
}

export function formatFilesList(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const entries = Array.isArray(rec.entries) ? rec.entries.map(asObj) : [];
  const headerPath = typeof rec.path === "string" ? rec.path : "";
  if (entries.length === 0) {
    return `${paint.dim(headerPath ? `(empty directory: ${headerPath})` : "(empty directory)", style)}\n`;
  }
  const rows = entries.map((e) => {
    const isDir = Boolean(e.is_dir || e.kind === "directory" || e.kind === "dir");
    const name = `${String(e.name ?? e.path ?? "")}${isDir ? "/" : ""}`;
    return [
      isDir ? paint.cyan("dir", style) : paint.dim(String(e.kind ?? "file"), style),
      isDir ? "-" : formatBytes(typeof e.size_bytes === "number" ? e.size_bytes : undefined),
      formatShortTime(e.mtime),
      isDir ? paint.bold(name, style) : name,
    ];
  });
  let out = headerPath ? `${paint.dim(headerPath, style)}\n` : "";
  out += formatTable(["TYPE", "SIZE", "MODIFIED", "NAME"], rows, style);
  if (rec.has_more && typeof rec.next_offset === "number") {
    out += paint.dim(`More entries available: rerun with --offset ${rec.next_offset}\n`, style);
  }
  return out;
}

export function formatFilesSearch(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const entries = Array.isArray(rec.entries) ? rec.entries.map(asObj) : [];
  if (entries.length === 0) {
    return `${paint.dim("No matching files found.", style)}\n`;
  }
  const lines = entries.map((e) => String(e.path ?? e.name ?? ""));
  if (rec.truncated) lines.push(paint.dim("(results truncated)", style));
  return `${lines.join("\n")}\n`;
}

export function formatDriveList(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const folders = Array.isArray(rec.folders) ? rec.folders : [];
  const files = Array.isArray(rec.files) ? rec.files.map(asObj) : [];
  const rows: string[][] = [];
  for (const folder of folders) {
    const fObj = typeof folder === "string" ? { name: folder, path: folder } : asObj(folder);
    rows.push([paint.cyan("dir", style), "-", "-", "-", paint.bold(`${String(fObj.name ?? fObj.path)}/`, style), String(fObj.ref ?? fObj.path ?? "")]);
  }
  for (const f of files) {
    rows.push([
      paint.dim("file", style),
      String(f.id ?? "-"),
      formatBytes(typeof f.size_bytes === "number" ? f.size_bytes : undefined),
      formatShortTime(f.created_at),
      String(f.name ?? f.filename ?? ""),
      paint.dim(String(f.ref ?? f.path ?? ""), style),
    ]);
  }
  if (rows.length === 0) {
    return `${paint.dim(`Cloud Drive folder '${String(rec.path ?? "/")}' is empty.`, style)}\n`;
  }
  let out = formatTable(["TYPE", "ID", "SIZE", "CREATED", "NAME", "REF"], rows, style);
  if (rec.has_more && typeof rec.next_offset === "number") {
    out += paint.dim(`More files available: rerun with --offset ${rec.next_offset}\n`, style);
  }
  return out;
}

export function formatTerminalsList(data: unknown, style: FormatStyle): string {
  const rec = asObj(data);
  const terms = Array.isArray(rec.terminals) ? rec.terminals.map(asObj) : [];
  if (terms.length === 0) {
    return `${paint.dim("No terminals found on this device.", style)}\n`;
  }
  const rows = terms.map((t) => [
    t.running ? paint.green("running", style) : paint.dim(`exited(${String(t.exit_code ?? "-")})`, style),
    paint.bold(String(t.id ?? ""), style),
    truncate(String(t.title || "-"), 24),
    truncate(String(t.cwd || "-"), 32),
    `${String(t.cols ?? "?")}x${String(t.rows ?? "?")}`,
  ]);
  return formatTable(["STATE", "TERMINAL ID", "TITLE", "CWD", "SIZE"], rows, style);
}

export function formatToolsList(tools: readonly McpToolInfo[], style: FormatStyle): string {
  if (tools.length === 0) return `${paint.dim("(no tools exposed)", style)}\n`;
  const rows = tools.map((t) => {
    const readOnly = Boolean((t.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint);
    return [
      paint.bold(t.name, style),
      readOnly ? paint.green("read", style) : paint.yellow("write", style),
      truncate(t.description ?? "", 74),
    ];
  });
  return (
    formatTable(["TOOL", "MODE", "DESCRIPTION"], rows, style) +
    paint.dim("Tip: run 'orches tools <tool_name>' for parameter schema and call example.\n", style)
  );
}

export function formatToolDetail(tool: McpToolInfo, style: FormatStyle): string {
  const lines: string[] = [];
  const readOnly = Boolean((tool.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint);
  lines.push(`${paint.bold(tool.name, style)}  [${readOnly ? paint.green("read-only", style) : paint.yellow("write", style)}]`);
  if (tool.description) lines.push(tool.description);
  const schema = asObj(tool.inputSchema);
  const props = asObj(schema.properties);
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const keys = Object.keys(props);
  if (keys.length > 0) {
    lines.push(`\n${paint.bold("Parameters:", style)}`);
    const rows = keys.map((k) => {
      const p = asObj(props[k]);
      const typeStr = Array.isArray(p.enum)
        ? p.enum.map(String).join("|")
        : String(p.type ?? "any");
      return [
        required.has(k) ? paint.cyan(`${k}*`, style) : k,
        paint.dim(typeStr, style),
        truncate(String(p.description ?? ""), 70),
      ];
    });
    lines.push(formatTable(["FIELD", "TYPE", "DESCRIPTION"], rows, style).trimEnd());
  }
  const exampleArgs: Record<string, unknown> = {};
  for (const k of required) {
    exampleArgs[k] = `<${k}>`;
  }
  lines.push(
    `\n${paint.dim("Example:", style)} orches call ${tool.name} '${JSON.stringify(exampleArgs)}' --json`,
  );
  return `${lines.join("\n")}\n`;
}

export function formatSkillStatus(statuses: readonly OrchesSkillTargetStatus[], style: FormatStyle): string {
  const rows = statuses.map((s) => {
    const state = !s.installed ? "not_installed" : s.up_to_date ? "up_to_date" : "outdated";
    return [
      paint.bold(s.id, style),
      statusBadge(state, style),
      s.detected ? paint.dim("detected", style) : paint.dim("-", style),
      s.dir,
    ];
  });
  return (
    formatTable(["TARGET", "STATUS", "AGENT", "PATH"], rows, style) +
    paint.dim("Run 'orches skill install' to install/update across detected agents (or '--target all').\n", style)
  );
}

export function formatSkillInstall(result: OrchesSkillInstallResult, style: FormatStyle): string {
  if (result.entries.length === 0) return `${paint.dim("No skill destinations selected.", style)}\n`;
  const rows = result.entries.map((e) => [
    paint.bold(e.id, style),
    statusBadge(e.status, style),
    e.dir,
  ]);
  const prefix = result.dry_run ? `${paint.yellow("Dry run (no files written):", style)}\n` : "";
  return `${prefix}${formatTable(["TARGET", "RESULT", "PATH"], rows, style)}`;
}

// ── Shell completions ────────────────────────────────────────────────────────────────────────────────────────────

const TOP_COMMANDS = [
  "status",
  "login",
  "logout",
  "use",
  "devices",
  "agents",
  "projects",
  "sessions",
  "group",
  "files",
  "drive",
  "exec",
  "term",
  "tools",
  "call",
  "skill",
  "completion",
];

export function renderCompletionScript(shell: string): string {
  if (shell === "zsh") {
    return `#compdef orches
_orches() {
  local -a commands sessions_cmds group_cmds files_cmds drive_cmds term_cmds skill_cmds
  commands=(
    'status:Show active mode, credentials and MCP reachability'
    'login:Sign in with full access (shared with Connector)'
    'logout:Clear cached MCP token and sign out'
    'use:Show, set, or clear the default device'
    'devices:List authorized normal-mode devices'
    'agents:List coding agents on a device'
    'projects:List registered project directories on a device'
    'sessions:List, read, create, send, wait, stop, or approve sessions'
    'group:List, inspect, read, or post in cloud collaboration groups'
    'files:List, search, read, or write files on a device'
    'drive:List Cloud Drive files or export device files to Drive'
    'exec:Run a one-shot shell command on a device'
    'term:Manage persistent interactive terminals on a device'
    'tools:List MCP tools or inspect a tool schema'
    'call:Call any MCP tool directly with JSON or key=value args'
    'skill:Inspect, print, or install the agents-anywhere agent skill'
    'completion:Generate shell completion script (zsh|bash|fish)'
  )
  sessions_cmds=(list ls read wait create send stop approve)
  group_cmds=(ls list status members read catchup reply post artifact)
  files_cmds=(ls list search read write)
  drive_cmds=(ls list save)
  term_cmds=(ls list open read write close)
  skill_cmds=(status print install)

  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "$words[2]" in
    sessions) _describe 'subcommand' sessions_cmds ;;
    group|groups) _describe 'subcommand' group_cmds ;;
    files) _describe 'subcommand' files_cmds ;;
    drive) _describe 'subcommand' drive_cmds ;;
    term) _describe 'subcommand' term_cmds ;;
    skill) _describe 'subcommand' skill_cmds ;;
    completion) compadd zsh bash fish ;;
  esac
}
compdef _orches orches
`;
  }
  if (shell === "bash") {
    return `_orches_completions() {
  local cur prev cmd
  cur="\${COMP_WORDS[COMP_CWORD]}"
  cmd="\${COMP_WORDS[1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${TOP_COMMANDS.join(" ")}" -- "$cur") )
    return 0
  fi
  case "$cmd" in
    sessions) COMPREPLY=( $(compgen -W "list ls read wait create send stop approve" -- "$cur") ) ;;
    group|groups) COMPREPLY=( $(compgen -W "ls list status members read catchup reply post artifact" -- "$cur") ) ;;
    files) COMPREPLY=( $(compgen -W "ls list search read write" -- "$cur") ) ;;
    drive) COMPREPLY=( $(compgen -W "ls list save" -- "$cur") ) ;;
    term) COMPREPLY=( $(compgen -W "ls list open read write close" -- "$cur") ) ;;
    skill) COMPREPLY=( $(compgen -W "status print install" -- "$cur") ) ;;
    completion) COMPREPLY=( $(compgen -W "zsh bash fish" -- "$cur") ) ;;
  esac
}
complete -F _orches_completions orches
`;
  }
  if (shell === "fish") {
    const lines = [
      `complete -c orches -f`,
      ...TOP_COMMANDS.map((c) => `complete -c orches -n "__fish_use_subcommand" -a "${c}"`),
      `complete -c orches -n "__fish_seen_subcommand_from sessions" -a "list ls read wait create send stop approve"`,
      `complete -c orches -n "__fish_seen_subcommand_from group groups" -a "ls list status members read catchup reply post artifact"`,
      `complete -c orches -n "__fish_seen_subcommand_from files" -a "ls list search read write"`,
      `complete -c orches -n "__fish_seen_subcommand_from drive" -a "ls list save"`,
      `complete -c orches -n "__fish_seen_subcommand_from term" -a "ls list open read write close"`,
      `complete -c orches -n "__fish_seen_subcommand_from skill" -a "status print install"`,
      `complete -c orches -n "__fish_seen_subcommand_from completion" -a "zsh bash fish"`,
    ];
    return `${lines.join("\n")}\n`;
  }
  throw new Error(`Unsupported shell "${shell}" (expected zsh|bash|fish)`);
}
