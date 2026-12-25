/**
 * Cross-platform local TCP listening-port discovery for the Side Browser & Port Previews launcher.
 *
 * Inspects real OS listening sockets (`lsof` on macOS, `ss` / `lsof` on Linux, `netstat` + `tasklist`
 * on Windows), filters to a requested TCP port range (default 3000–9999), excludes known OS/chat/DB
 * noise daemons and the Connector's own internal ports, normalizes connectable loopback hosts, and
 * returns a deterministic port-sorted list.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { inheritedEnv } from "../../common/child-env.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_LISTENING_PORT_MIN = 3000;
export const DEFAULT_LISTENING_PORT_MAX = 9999;
export const MAX_LISTENING_PORTS_RETURNED = 64;

const EXEC_TIMEOUT_MS = 3_000;
const EXEC_MAX_BUFFER = 2 * 1024 * 1024;

export interface ListeningPortInfo {
  port: number;
  host: string;
  bind_address: string;
  pid: number | null;
  process_name: string | null;
}

export interface RawListeningSocket {
  port: number;
  bindAddress: string;
  pid: number | null;
  processName: string | null;
}

export interface DiscoverListeningPortsOptions {
  minPort?: number;
  maxPort?: number;
  excludePorts?: Iterable<number>;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
}

/**
 * OS background services, chat/media apps, internal MeshCall/FRP processes, and common non-HTTP
 * infrastructure daemons that should not clutter the quick-connect port launcher.
 *
 * Intentionally does NOT exclude Docker / OrbStack / Lima proxies so containerized web apps remain visible.
 */
const NOISE_PROCESS_NAMES = new Set([
  // macOS / Linux / Windows OS daemons
  "controlcenter",
  "controlce",
  "rapportd",
  "mdnsresponder",
  "mdnsrespo",
  "sharingd",
  "airplayxpchelper",
  "airplayxp",
  "identityservicesd",
  "identitys",
  "remotepairingd",
  "cupsd",
  "sshd",
  "systemd-resolve",
  "systemd-resolved",
  "avahi-daemon",
  "rpcbind",
  "portmap",
  "svchost",
  "svchost.exe",
  "system",
  "services",
  "services.exe",
  "lsass",
  "lsass.exe",
  "spoolsv",
  "spoolsv.exe",
  "wininit",
  "wininit.exe",
  // Desktop chat / music / peripheral apps
  "qq",
  "wechat",
  "weixin",
  "feishu",
  "lark",
  "dingtalk",
  "neteasemusic",
  "neteasemu",
  "spotify",
  "lghub_agent",
  "lghub_age",
  "raycast",
  "1password",
  // Internal Agents Anywhere / tunneling / ADB / non-HTTP DB daemons
  "adb",
  "meshcall-router",
  "meshcall-router.exe",
  "meshcall",
  "frpc",
  "frpc.exe",
  "frps",
  "frps.exe",
  "postgres",
  "postmaster",
  "redis-server",
  "mysqld",
  "mariadbd",
  "mongod",
  "memcached",
  "clickhouse-server",
  "rabbitmq-server",
]);

function decodeLsofEscapes(value: string): string {
  return value.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function normalizeProcessName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isNoiseProcess(processName: string | null): boolean {
  if (!processName) return false;
  const base = processName
    .split(/[\\/]/)
    .pop()!
    .trim()
    .toLowerCase();
  return NOISE_PROCESS_NAMES.has(base);
}

function parseAddressAndPort(endpoint: string): { bindAddress: string; port: number } | null {
  const cleaned = endpoint.trim().replace(/\s*\(LISTEN\)$/i, "");
  if (!cleaned) return null;

  let bindAddress = "";
  let portStr = "";

  if (cleaned.startsWith("[")) {
    const closing = cleaned.indexOf("]:");
    if (closing < 1) return null;
    bindAddress = cleaned.slice(1, closing);
    portStr = cleaned.slice(closing + 2);
  } else {
    const colon = cleaned.lastIndexOf(":");
    if (colon < 0) return null;
    bindAddress = cleaned.slice(0, colon);
    portStr = cleaned.slice(colon + 1);
  }

  // Strip interface scopes like `127.0.0.1%lo` or `fe80::1%en0`.
  const scopeIdx = bindAddress.indexOf("%");
  if (scopeIdx >= 0) {
    bindAddress = bindAddress.slice(0, scopeIdx);
  }

  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return { bindAddress: bindAddress || "*", port };
}

function normalizeConnectHost(bindAddress: string): string {
  const addr = bindAddress.trim().toLowerCase();
  if (
    !addr ||
    addr === "*" ||
    addr === "0.0.0.0" ||
    addr === "::" ||
    addr === "::1" ||
    addr === "localhost" ||
    addr === "127.0.0.1" ||
    addr.startsWith("127.") ||
    addr.startsWith("::ffff:127.")
  ) {
    return "127.0.0.1";
  }
  if (addr.startsWith("::ffff:")) {
    return addr.slice("::ffff:".length);
  }
  // Link-local or generic IPv6 addresses are safer to connect via loopback if dual-stacked.
  if (addr.includes(":")) {
    return "127.0.0.1";
  }
  return bindAddress.trim();
}

function bindPriority(bindAddress: string): number {
  const addr = bindAddress.trim().toLowerCase();
  if (addr === "127.0.0.1" || addr === "localhost") return 4;
  if (addr === "*" || addr === "0.0.0.0") return 3;
  if (addr === "::1" || addr === "::") return 2;
  return 1;
}

/** Parse output of `lsof -nP -iTCP -sTCP:LISTEN -F pcn`. */
export function parseLsofListeningPorts(output: string): RawListeningSocket[] {
  const entries: RawListeningSocket[] = [];
  let currentPid: number | null = null;
  let currentProcess: string | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      currentProcess = null;
    } else if (tag === "c") {
      currentProcess = normalizeProcessName(decodeLsofEscapes(value));
    } else if (tag === "n") {
      const parsed = parseAddressAndPort(value);
      if (parsed) {
        entries.push({
          port: parsed.port,
          bindAddress: parsed.bindAddress,
          pid: currentPid,
          processName: currentProcess,
        });
      }
    }
  }
  return entries;
}

/** Parse output of Linux `ss -tlnpH`. */
export function parseSsListeningPorts(output: string): RawListeningSocket[] {
  const entries: RawListeningSocket[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const state = parts[0]!.toUpperCase();
    if (state !== "LISTEN") continue;

    const localEndpoint = parts[3]!;
    const parsed = parseAddressAndPort(localEndpoint);
    if (!parsed) continue;

    let processName: string | null = null;
    let pid: number | null = null;
    const usersMatch = line.match(/users:\(\("([^"]+)"(?:,pid=(\d+))?/);
    if (usersMatch) {
      processName = normalizeProcessName(usersMatch[1]);
      if (usersMatch[2]) {
        const parsedPid = Number.parseInt(usersMatch[2], 10);
        if (Number.isInteger(parsedPid) && parsedPid > 0) pid = parsedPid;
      }
    }

    entries.push({
      port: parsed.port,
      bindAddress: parsed.bindAddress,
      pid,
      processName,
    });
  }
  return entries;
}

/** Parse Windows `tasklist /FO CSV /NH` into a `pid -> imageName` lookup map. */
export function parseWindowsTasklistCsv(output: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (!match) continue;
    const name = normalizeProcessName(match[1]);
    const pid = Number.parseInt(match[2]!, 10);
    if (name && Number.isInteger(pid) && pid > 0) {
      map.set(pid, name);
    }
  }
  return map;
}

/** Parse output of Windows `netstat -ano -p TCP`. */
export function parseNetstatListeningPorts(
  output: string,
  pidToProcess?: ReadonlyMap<number, string>,
): RawListeningSocket[] {
  const entries: RawListeningSocket[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    if (parts[0]!.toUpperCase() !== "TCP") continue;

    const localEndpoint = parts[1]!;
    const foreignEndpoint = parts[2]!;
    const state = parts[3]!.toUpperCase();
    const pidStr = parts[4]!;

    // Windows netstat localizes the "LISTENING" label on non-English systems (e.g. "侦听"),
    // while listening sockets always have a zero foreign endpoint (`0.0.0.0:0` or `[::]:0`).
    const isListening =
      state === "LISTENING" ||
      state === "LISTEN" ||
      foreignEndpoint === "0.0.0.0:0" ||
      foreignEndpoint === "[::]:0";
    if (!isListening) continue;

    const parsed = parseAddressAndPort(localEndpoint);
    if (!parsed) continue;

    const parsedPid = Number.parseInt(pidStr, 10);
    const pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
    const processName = pid !== null ? normalizeProcessName(pidToProcess?.get(pid)) : null;

    entries.push({
      port: parsed.port,
      bindAddress: parsed.bindAddress,
      pid,
      processName,
    });
  }
  return entries;
}

export function filterAndNormalizeListeningPorts(
  raw: readonly RawListeningSocket[],
  options: {
    minPort?: number;
    maxPort?: number;
    excludePorts?: Iterable<number>;
    limit?: number;
  } = {},
): ListeningPortInfo[] {
  const minPort = options.minPort ?? DEFAULT_LISTENING_PORT_MIN;
  const maxPort = options.maxPort ?? DEFAULT_LISTENING_PORT_MAX;
  const limit = options.limit ?? MAX_LISTENING_PORTS_RETURNED;
  const excluded = new Set<number>(options.excludePorts ?? []);

  const byPort = new Map<number, ListeningPortInfo>();

  for (const item of raw) {
    if (item.port < minPort || item.port > maxPort) continue;
    if (excluded.has(item.port)) continue;
    if (isNoiseProcess(item.processName)) continue;

    const candidate: ListeningPortInfo = {
      port: item.port,
      host: normalizeConnectHost(item.bindAddress),
      bind_address: item.bindAddress,
      pid: item.pid,
      process_name: item.processName,
    };

    const existing = byPort.get(item.port);
    if (!existing) {
      byPort.set(item.port, candidate);
      continue;
    }

    const existingHasProc = existing.process_name !== null;
    const candidateHasProc = candidate.process_name !== null;
    const existingPrio = bindPriority(existing.bind_address);
    const candidatePrio = bindPriority(candidate.bind_address);

    if (
      (candidateHasProc && !existingHasProc) ||
      (candidateHasProc === existingHasProc && candidatePrio > existingPrio)
    ) {
      byPort.set(item.port, {
        ...candidate,
        pid: candidate.pid ?? existing.pid,
        process_name: candidate.process_name ?? existing.process_name,
      });
    } else if (!existingHasProc && candidateHasProc) {
      byPort.set(item.port, {
        ...existing,
        pid: existing.pid ?? candidate.pid,
        process_name: candidate.process_name,
      });
    }
  }

  return [...byPort.values()]
    .sort((a, b) => a.port - b.port)
    .slice(0, limit);
}

async function runCommand(
  cmd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(cmd, [...args], {
    env: inheritedEnv(),
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    windowsHide: true,
    ...(signal ? { signal } : {}),
  });
}

function isCommandNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT";
}

function isLsofEmptyExit(err: unknown): boolean {
  const e = err as { code?: number | string; stdout?: string; stderr?: string } | undefined;
  return e?.code === 1 && !(e.stderr?.trim());
}

async function runLsof(signal?: AbortSignal): Promise<RawListeningSocket[]> {
  const args = ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"];
  const candidates = process.platform === "darwin" ? ["/usr/sbin/lsof", "lsof"] : ["lsof", "/usr/sbin/lsof"];

  let lastErr: unknown = null;
  for (const bin of candidates) {
    try {
      const { stdout } = await runCommand(bin, args, signal);
      return parseLsofListeningPorts(stdout);
    } catch (err) {
      if (isLsofEmptyExit(err)) return [];
      if (isCommandNotFound(err)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

async function runLinuxDiscovery(signal?: AbortSignal): Promise<RawListeningSocket[]> {
  try {
    const { stdout } = await runCommand("ss", ["-tlnpH"], signal);
    return parseSsListeningPorts(stdout);
  } catch (err) {
    if (isCommandNotFound(err)) {
      return await runLsof(signal);
    }
    throw err;
  }
}

async function runWindowsDiscovery(signal?: AbortSignal): Promise<RawListeningSocket[]> {
  const { stdout } = await runCommand("netstat", ["-ano", "-p", "TCP"], signal);
  let pidToProcess: Map<number, string> | undefined;
  try {
    const tasks = await runCommand("tasklist", ["/FO", "CSV", "/NH"], signal);
    pidToProcess = parseWindowsTasklistCsv(tasks.stdout);
  } catch {
    // Process name enrichment is best-effort on Windows.
  }
  return parseNetstatListeningPorts(stdout, pidToProcess);
}

/** Discover real TCP listening ports on this host within `[minPort, maxPort]`. */
export async function discoverListeningPorts(
  options: DiscoverListeningPortsOptions = {},
): Promise<ListeningPortInfo[]> {
  const platform = options.platform ?? process.platform;
  let raw: RawListeningSocket[];
  if (platform === "darwin") {
    raw = await runLsof(options.signal);
  } else if (platform === "linux") {
    raw = await runLinuxDiscovery(options.signal);
  } else if (platform === "win32") {
    raw = await runWindowsDiscovery(options.signal);
  } else {
    raw = await runLsof(options.signal);
  }

  return filterAndNormalizeListeningPorts(raw, {
    minPort: options.minPort,
    maxPort: options.maxPort,
    excludePorts: options.excludePorts,
  });
}
