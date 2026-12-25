/**
 * Single-writer `anywhere-cli` CLI and `serve --rpc` host entrypoint (spec §1.8).
 *
 * - Only `serve` acquires `connector.lock`.
 * - Every other command first probes `local-admin.json` (`aa.v3.LocalAdmin/status`):
 *   - If a live `serve` is running: ALL operations route through local MeshCall RPC using the
 *     generated typed clients (`LocalAdminClient`, `AgentsClient`, `LogsClient`, `PreviewsClient`),
 *     never touching `state.db` or `cache.db` directly.
 *   - If no `serve` is running: runtime-only commands exit with `EXIT_NOT_RUNNING (3)`, while
 *     offline-capable commands safely operate on `dataDir` (refusing mutation if a wedged lock exists).
 */

import { existsSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { Mesh, MeshCallError, Router } from "meshcall";

import {
  AgentsClient,
  LocalAdminClient,
  LogsClient,
  PreviewsClient,
} from "../../generated/clients/index.js";
import {
  EXIT_ERROR,
  EXIT_NOT_RUNNING,
  EXIT_OK,
  EXIT_USAGE,
} from "../common/caller.js";
import { getChannelProfile, resolveChannel, type AppChannel } from "../common/channel.js";
import { normalizeCliServerUrl, resolveDataDir } from "../common/paths.js";
import type { DeviceMode } from "../contracts/timeline-types.js";
import { CloudHttpError } from "../host/cloud-client.js";
import {
  CONNECTOR_VERSION,
  ConnectorHost,
  probeLocalAdminOverMesh,
  type ConnectorHostOptions,
} from "../host/connector-host.js";
import type { ProbeBinary } from "../runtime/agents/agent-catalog.js";
import { runStdioMcpBridge } from "../runtime/mcp/local-mcp-server.js";
import type { LocalAdminAccessLevel, LocalAdminPairing } from "../services/local-admin-service.js";
import {
  ConnectorLockError,
  defaultIsPidAlive,
  lockFilePath,
  readLocalAdminDiscovery,
  readLockFile,
  type LocalAdminDiscovery,
  type LocalAdminProbeResult,
} from "../storage/lock.js";
import type { LogLevel } from "../storage/log-store.js";
import {
  cliAnsi,
  createStatusLine,
  formatLoginBanner,
  formatLoginSuccess,
  formatPairingAllowBanner,
  formatPairingSasBanner,
  formatPairingsTable,
  promptYesNo,
  tryOpenBrowser,
} from "./cli-interactive.js";
import { clearOrchesMcpCache } from "./orches-client.js";
import { runOrchesCli } from "./orches-cli.js";
import { defaultLinuxServiceDeps, LinuxServiceManager } from "./service/linux-service.js";
import { defaultServiceRuntime, runServiceCli } from "./service/service-cli.js";
import {
  offlineAgentSettings,
  offlineApplyAgentConfig,
  offlineClearCache,
  offlineDeleteLocalProfile,
  offlineDiffAgentConfig,
  offlineInspectAgentConfig,
  offlineListAgentConfigs,
  offlineListAgents,
  offlineListClients,
  offlineListLocalProfiles,
  offlineLoginPoll,
  offlineLoginStart,
  offlineLoginStatus,
  offlineLogout,
  offlineLogs,
  offlineMcp,
  offlineMode,
  offlineRestoreAgentConfig,
  offlineRevokeClient,
  offlineShowLocalProfile,
  offlineSwitchProvider,
  offlineUpsertLocalProfile,
  offlineAddClient,
  offlineStatus,
  type OfflineAgentSettingsPatch,
  type OfflineContext,
} from "./offline-ops.js";
import {
  isValidApiFormat,
  isValidModelVendor,
  MODEL_VENDOR_IDS,
  PROVIDER_API_FORMATS,
  type AgentConfigApplyInput,
  type AgentConfigDiffResult,
  type AgentConfigInspection,
  type LocalProfileSummary,
  type ModelVendorId,
  type ProviderApiFormat,
} from "../runtime/agent-config/index.js";

export interface CliIo {
  stdout?: Pick<Writable, "write">;
  stderr?: Pick<Writable, "write">;
  stdin?: Readable;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Test seam: injected fetch for offline CloudClient and `serve` ConnectorHost. */
  fetchImpl?: typeof fetch;
  /** Test seam: injected binary probe for offline `agents list`. */
  probeBinary?: ProbeBinary;
  /** Test seam: extra options merged into `ConnectorHost` when running `serve`. */
  hostOptions?: Partial<ConnectorHostOptions>;
  /** Override whether `serve` / interactive flows attach process SIGINT/SIGTERM listeners (default true). */
  installSignalHandlers?: boolean;
  /** Test seam: override detached browser launch during `login`. */
  openUrl?: (url: string) => boolean | Promise<boolean>;
  /** Internal hint when delegated from `orches login` so completion guidance references `orches`. */
  fromOrches?: boolean;
}

class CliUsageError extends Error {
  readonly exitCode = EXIT_USAGE;
  readonly code = "invalid_usage";
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

class CliNotRunningError extends Error {
  readonly exitCode = EXIT_NOT_RUNNING;
  readonly code = "not_running";
  readonly dataDir: string;
  constructor(dataDir: string, command: string) {
    super(`Connector is not running for ${dataDir}; '${command}' requires a live 'anywhere-cli serve' instance`);
    this.name = "CliNotRunningError";
    this.dataDir = dataDir;
  }
}

interface ParsedArgs {
  positionals: string[];
  booleans: Set<string>;
  values: Map<string, string[]>;
}

const VALUE_FLAGS = new Set([
  "data-dir",
  "host",
  "port",
  "mcp-port",
  "server",
  "device-name",
  "reason",
  "wait-ms",
  "access-level",
  "mode",
  "command",
  "args",
  "arg",
  "env",
  "unset-env",
  "auto-title",
  "provider",
  "name",
  "lines",
  "level",
  "source",
  "code",
  "label",
  "pub-key",
  "platform",
  "visibility",
  "ttl-minutes",
  "title",
  "scopes",
  "ttl",
  "principal",
  "profile",
  "vendor",
  "vendors",
  "models",
  "model",
  "default",
  "url",
  "key",
  "format",
  "id",
  "bind-mode",
  "iface",
  "endpoint",
  "pin",
  "uri",
]);

const BOOLEAN_FLAGS = new Set([
  "alpha",
  "json",
  "non-interactive",
  "help",
  "version",
  "rpc",
  "shutdown-on-stdin-close",
  "replace",
  "unbind",
  "watch",
  "follow",
  "refresh",
  "all",
  "wait",
  "no-browser",
  "yes",
  "tunnel",
  "restart",
  "rotate",
  "clear-command",
  "clear-args",
  "clear-provider",
  "best",
  "skip-official",
  "allow-jump-relay",
  "allow-being-relayed",
  "no-mdns",
  "mdns",
  "relay",
]);

const SHORT_FLAGS: Record<string, { name: string; takesValue: boolean }> = {
  h: { name: "help", takesValue: false },
  v: { name: "version", takesValue: false },
  f: { name: "follow", takesValue: false },
  n: { name: "lines", takesValue: true },
  y: { name: "yes", takesValue: false },
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();

  const pushValue = (key: string, val: string) => {
    const arr = values.get(key) ?? [];
    arr.push(val);
    values.set(key, arr);
  };

  let endOfFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (endOfFlags) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      endOfFlags = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          if (inlineVal === "true" || inlineVal === "1") booleans.add(name);
          else if (inlineVal === "false" || inlineVal === "0") booleans.delete(name);
          else throw new CliUsageError(`Invalid boolean value for --${name}: ${inlineVal}`);
        } else {
          booleans.add(name);
        }
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        const val = inlineVal !== undefined ? inlineVal : argv[++i];
        if (val === undefined) throw new CliUsageError(`Flag --${name} requires a value`);
        pushValue(name, val);
        continue;
      }
      throw new CliUsageError(`Unknown flag: --${name}`);
    }
    if (token.startsWith("-") && token.length === 2) {
      const short = SHORT_FLAGS[token.slice(1)];
      if (!short) throw new CliUsageError(`Unknown flag: ${token}`);
      if (short.takesValue) {
        const val = argv[++i];
        if (val === undefined) throw new CliUsageError(`Flag ${token} requires a value`);
        pushValue(short.name, val);
      } else {
        booleans.add(short.name);
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, booleans, values };
}

function lastVal(parsed: ParsedArgs, name: string): string | undefined {
  const arr = parsed.values.get(name);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

function allVals(parsed: ParsedArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}

function parsePositiveInt(raw: string, label: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliUsageError(`${label} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

function parseModeArg(raw: string): DeviceMode {
  if (raw === "encrypted" || raw === "normal") return raw;
  throw new CliUsageError(`Invalid mode "${raw}" (expected "encrypted" or "normal")`);
}

function parseBoolArg(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (lower === "on" || lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "off" || lower === "false" || lower === "0" || lower === "no") return false;
  throw new CliUsageError(`Invalid boolean "${raw}" (expected on|off|true|false)`);
}

function parseLogLevel(raw: string): LogLevel {
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  throw new CliUsageError(`Invalid log level "${raw}" (expected debug|info|warn|error)`);
}

function parseAccessLevel(raw: string): LocalAdminAccessLevel {
  if (raw === "device" || raw === "full") return raw;
  throw new CliUsageError(`Invalid access level "${raw}" (expected device|full)`);
}

function formatErrorObject(err: unknown): { exitCode: number; error: Record<string, unknown> } {
  if (err instanceof ConnectorLockError) {
    return { exitCode: err.exitCode, error: err.toStructuredError() };
  }
  if (err instanceof CliUsageError) {
    return { exitCode: err.exitCode, error: { code: err.code, message: err.message } };
  }
  if (err instanceof CliNotRunningError) {
    return {
      exitCode: err.exitCode,
      error: { code: err.code, message: err.message, data_dir: err.dataDir },
    };
  }
  if (err instanceof MeshCallError) {
    return {
      exitCode: EXIT_ERROR,
      error: {
        code: err.reason ?? err.code,
        rpc_code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
  }
  if (err instanceof CloudHttpError) {
    return {
      exitCode: EXIT_ERROR,
      error: {
        code: err.code ?? `http_${err.status}`,
        status: err.status,
        message: err.message,
      },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { exitCode: EXIT_ERROR, error: { code: "error", message } };
}

function usageText(channel?: AppChannel): string {
  const profile = getChannelProfile(channel);
  const cliCmd = profile.cliCommandNames[1];
  return [
    `${cliCmd} v${CONNECTOR_VERSION} — ${profile.cliPathMarker}`,
    "",
    `Usage: ${cliCmd} [global flags] <command> [args...]`,
    "",
    "Global flags:",
    `  --data-dir <dir>        Override data directory (default: ~/${profile.dotDirName}/connector-v3)`,
    "  --alpha                 Use the isolated Alpha channel (~/.agents-anywhere-alpha, ports 18941/17430)",
    "  --json                  Machine-readable JSON / NDJSON output (implies --non-interactive)",
    "  --non-interactive       Never prompt or block interactively",
    "  -v, --version           Print version",
    "  -h, --help              Show this help",
    "",
    "Native agent model config (works with or without a running daemon):",
    "  config status [agent]",
    "  config apply <agent|all> --profile <id-or-name> [--vendor <v1,v2>] [--models <m1,m2>] [--best] [--default <model>]",
    "  config set <agent> --url <baseUrl> --key <apiKey> [--format <fmt>] [--model <id>] [--name <displayName>]",
    "  config diff <agent> --profile <id-or-name> [--vendor <v1,v2>] [--models <m1,m2>] [--best] [--default <model>]",
    "  config restore <agent|all>",
    "  profile list",
    "  profile add <name> --format <fmt> --url <baseUrl> --key <apiKey> [--models <id1,id2>]",
    "  profile show <id-or-name>",
    "  profile remove <id-or-name>",
    "",
    "Connector & remote device commands:",
    "  serve [--rpc] [--shutdown-on-stdin-close] [--replace] [--host H] [--port P] [--mcp-port P]",
    "  stop [--reason R] [--wait-ms N]",
    "  status [--watch]",
    "  login [start|poll|status] [--server URL] [--access-level device|full] [--wait] [--no-browser]",
    "  logout [--unbind]",
    "  online [--mode encrypted|normal]",
    "  offline",
    "  mode [encrypted|normal]",
    "  mcp [on|off|local <on|off>|cloud <on|off>|config [--rotate]|serve]",
    "  agents [list [--refresh] | enable <id> | disable <id> | restart <id> | settings <id> ...]",
    "  agents settings codex --auto-title on|off",
    "  logs [--lines N] [--follow] [--level debug|info|warn|error] [--source S]",
    "  pair [list [--all] | watch | allow [id] [--wait] | approve [id] --code XXXX-XXXX | reject [id]]",
    "  clients [list | add <pub_key> --label <label> [--platform P] | revoke <pub_key>]",
    "  previews [list | open <port> [--host H] [--visibility private|public] [--ttl-minutes M] [--title T] | update <id> ... | close <id>]",
    "  lan [status | enable [--port P] [--allow-jump-relay] [--allow-being-relayed] [--no-mdns] | disable | qr [--ttl N] | clients | revoke <pub_key> | discover | peers | peer-add <uri|host:port> [--relay] | peer-remove <id> | peer-relay <id> <on|off>]",
    "  cache clear",
    "  local-token [--scopes s1,s2] [--ttl N] [--principal P] [--tunnel]",
    "",
    "Background service (Linux, systemd; asks for your sudo password, runs as you):",
    "  service install [--replace]   Start the Connector at boot, even before anyone logs in",
    "  service uninstall | status | start | stop | restart",
    "  orches <subcommand> [args...]  (alias: 'orches' — cross-device orchestration CLI)",
    "",
  ].join("\n");
}

function parseCsvFlag(parsed: ParsedArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    for (const raw of allVals(parsed, name)) {
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
      }
    }
  }
  return out;
}

function parseApiFormatArg(raw: string): ProviderApiFormat {
  const trimmed = raw.trim();
  if (isValidApiFormat(trimmed)) return trimmed;
  throw new CliUsageError(
    `Invalid --format "${raw}" (expected one of: ${PROVIDER_API_FORMATS.join(", ")})`,
  );
}

function parseVendorsArg(parsed: ParsedArgs): ModelVendorId[] | undefined {
  const items = parseCsvFlag(parsed, "vendor", "vendors");
  if (items.length === 0) return undefined;
  const out: ModelVendorId[] = [];
  for (const item of items) {
    const lower = item.toLowerCase();
    if (!isValidModelVendor(lower)) {
      throw new CliUsageError(
        `Invalid --vendor "${item}" (expected one of: ${MODEL_VENDOR_IDS.join(", ")})`,
      );
    }
    out.push(lower);
  }
  return out;
}

function formatConfigStatusTable(
  configs: readonly AgentConfigInspection[],
  style: ReturnType<typeof cliAnsi>,
): string {
  const lines: string[] = [];
  for (const cfg of configs) {
    const modeLabel =
      cfg.mode === "aa_profile"
        ? style.green(cfg.active_profile_name ? `aa_profile (${cfg.active_profile_name})` : "aa_profile")
        : cfg.mode === "official_auth"
          ? style.cyan("official_auth")
          : cfg.mode === "external_proxy"
            ? style.yellow(`external_proxy (${cfg.proxy_url ?? "localhost"})`)
            : cfg.mode === "custom_external"
              ? style.dim("custom_external")
              : style.dim("unconfigured");
    const rw = cfg.supports_model_config ? "" : ` ${style.dim("[read-only]")}`;
    const modelPart = cfg.default_model ? ` · ${cfg.default_model}` : "";
    const urlPart = cfg.base_url && cfg.mode !== "external_proxy" ? ` · ${style.dim(cfg.base_url)}` : "";
    const backupPart = cfg.has_backup ? ` ${style.dim("[backup]")}` : "";
    lines.push(`  ${cfg.agent_id.padEnd(13)} ${modeLabel}${modelPart}${urlPart}${backupPart}${rw}`);
    if (cfg.warning) {
      lines.push(`    ${style.yellow("!")} ${cfg.warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatDiffText(diff: AgentConfigDiffResult, style: ReturnType<typeof cliAnsi>): string {
  const lines: string[] = [
    `${style.bold(diff.agent_id)} (${diff.resolved_format ?? "unsupported"})`,
  ];
  if (diff.resolved_base_url) lines.push(`  endpoint: ${diff.resolved_base_url}`);
  if (diff.resolved_default_model) lines.push(`  default:  ${diff.resolved_default_model}`);
  if (diff.resolved_models.length > 0) {
    lines.push(
      `  models:   ${diff.resolved_models.map((m) => (m.name ? `${m.id} (${m.name})` : m.id)).join(", ")}`,
    );
  }
  if (diff.will_create_backup) {
    lines.push(`  backup:   ${style.green("will snapshot original pre-takeover config")}`);
  }
  if (diff.warning) {
    lines.push(`  ${style.yellow("warning:")}  ${diff.warning}`);
  }
  for (const file of diff.files) {
    lines.push(`  [${file.action}] ${file.path}`);
    for (const c of file.changes) lines.push(`    - ${c}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatProfileListText(
  profiles: readonly LocalProfileSummary[],
  style: ReturnType<typeof cliAnsi>,
): string {
  if (profiles.length === 0) {
    return `${style.dim("No local profiles saved. Run 'anywhere-cli profile add <name> --format <fmt> --url <url> --key <key>'.")}\n`;
  }
  const lines: string[] = [];
  for (const p of profiles) {
    const formats = p.endpoints.filter((e) => e.enabled).map((e) => e.format).join(", ");
    const keyInfo = p.has_key ? `key=${p.key_preview ?? "set"}` : "no-key";
    lines.push(
      `  ${style.bold(p.id)} (${p.name})  [${formats}]  ${p.models.length} models  ${style.dim(keyInfo)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

interface LiveConnection {
  discovery: LocalAdminDiscovery;
  probe: LocalAdminProbeResult;
  mesh: Mesh;
  localAdmin: LocalAdminClient;
  close(): Promise<void>;
}

async function connectLiveAdmin(dataDir: string): Promise<LiveConnection | null> {
  const discovery = readLocalAdminDiscovery(dataDir);
  if (!discovery) return null;
  const probe = await probeLocalAdminOverMesh(discovery, 1500);
  if (!probe) return null;
  const mesh = await Mesh.connect(new Router(discovery.router_url), {
    token: discovery.admin_token,
    retry: false,
  });
  return {
    discovery,
    probe,
    mesh,
    localAdmin: new LocalAdminClient(mesh),
    close: () => mesh.close().catch(() => undefined),
  };
}

/** Resolves the live business instance id via `LocalAdmin/open_local_tunnel` without reading SQLite. */
async function resolveLiveInstanceId(live: LiveConnection, serviceName: string): Promise<string> {
  const tun = await live.localAdmin.open_local_tunnel([serviceName], 300, "cli");
  return tun.device_id;
}

async function stopRunningInstance(
  dataDir: string,
  reason: string,
  waitMs: number,
): Promise<{ stopped: true; pid: number } | null> {
  const live = await connectLiveAdmin(dataDir);
  if (!live) return null;
  const pid = live.probe.pid;
  const nonce = live.probe.instance_nonce ?? live.discovery.instance_nonce;
  try {
    await live.localAdmin.shutdown(reason);
  } finally {
    await live.close();
  }
  const deadline = Date.now() + waitMs;
  const lPath = lockFilePath(dataDir);
  while (Date.now() < deadline) {
    if (!existsSync(lPath)) return { stopped: true, pid };
    const current = readLockFile(dataDir);
    if (!current || (nonce && current.instance_nonce !== nonce)) return { stopped: true, pid };
    if (pid !== process.pid && !defaultIsPidAlive(pid)) return { stopped: true, pid };
    await delay(50);
  }
  throw new Error(`Timed out waiting ${waitMs}ms for Connector (pid ${pid}) to stop`);
}

function buildAgentSettingsPatch(parsed: ParsedArgs): {
  patch: OfflineAgentSettingsPatch;
  providerId: string | null | undefined;
  restartIfRunning: boolean;
} {
  const patch: OfflineAgentSettingsPatch = {};
  const autoTitle = lastVal(parsed, "auto-title");
  if (autoTitle !== undefined) patch.auto_title = parseBoolArg(autoTitle);
  const name = lastVal(parsed, "name");
  if (name !== undefined) patch.name = name;

  if (parsed.booleans.has("clear-command")) patch.command = null;
  else {
    const cmd = lastVal(parsed, "command");
    if (cmd !== undefined) patch.command = cmd;
  }

  if (parsed.booleans.has("clear-args")) {
    patch.args = null;
  } else {
    const repeatedArgs = allVals(parsed, "arg");
    const csvArgs = lastVal(parsed, "args");
    if (repeatedArgs.length > 0) {
      patch.args = repeatedArgs;
    } else if (csvArgs !== undefined) {
      patch.args = csvArgs === "" ? [] : csvArgs.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }

  const envEntries = allVals(parsed, "env");
  if (envEntries.length > 0) {
    const envSet: Record<string, string> = {};
    for (const pair of envEntries) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new CliUsageError(`Invalid --env value "${pair}" (expected KEY=VALUE)`);
      envSet[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    patch.env_set = envSet;
  }
  const unsetEnv = allVals(parsed, "unset-env");
  if (unsetEnv.length > 0) patch.env_remove = unsetEnv;

  let providerId: string | null | undefined = undefined;
  if (parsed.booleans.has("clear-provider")) providerId = null;
  else {
    const prov = lastVal(parsed, "provider");
    if (prov !== undefined) providerId = prov;
  }

  return { patch, providerId, restartIfRunning: parsed.booleans.has("restart") };
}

function formatTextOutput(command: string, data: unknown): string {
  if (data === null || data === undefined) return "ok\n";
  if (command === "logs" && typeof data === "object" && "entries" in (data as Record<string, unknown>)) {
    const entries = (data as { entries: Array<{ ts: string; level: string; source: string; message: string }> }).entries;
    if (entries.length === 0) return "(no log entries)\n";
    return entries.map((e) => `[${e.ts}] ${e.level.toUpperCase()} [${e.source}] ${e.message}`).join("\n") + "\n";
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

async function withSigintAbort<T>(
  installSignals: boolean,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  if (installSignals) {
    process.on("SIGINT", onSigint);
  }
  try {
    return await fn(controller.signal);
  } finally {
    if (installSignals) {
      process.off("SIGINT", onSigint);
    }
  }
}

async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal?: AbortSignal,
): Promise<IteratorResult<T> | null> {
  if (!signal) return iterator.next();
  if (signal.aborted) return null;
  return await new Promise<IteratorResult<T> | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isActivePairingStatus(status: string): boolean {
  return status === "awaiting_allow" || status === "pending_reveal" || status === "awaiting_approval";
}

function isTerminalPairingStatus(status: string): boolean {
  return status === "approved" || status === "rejected" || status === "expired" || status === "invalidated";
}

async function resolvePairingIdArg(
  live: LiveConnection,
  rawId: string | undefined,
  allowedStatuses: readonly string[],
  action: "allow" | "approve" | "reject",
): Promise<string> {
  const { pairings } = await live.localAdmin.list_pairings(false);
  if (rawId !== undefined) {
    const trimmed = rawId.trim();
    const exact = pairings.find((p) => p.pairing_id === trimmed);
    if (exact) return exact.pairing_id;
    const prefixLower = trimmed.toLowerCase();
    const prefixMatches = pairings.filter((p) => p.pairing_id.toLowerCase().startsWith(prefixLower));
    if (prefixMatches.length === 1) return prefixMatches[0]!.pairing_id;
    if (prefixMatches.length > 1) {
      throw new CliUsageError(
        `Ambiguous pairing ID prefix "${trimmed}" (matches ${prefixMatches.length} active pairings). Run 'anywhere-cli pair list' to see full IDs.`,
      );
    }
    return trimmed;
  }

  const candidates = pairings.filter((p) => allowedStatuses.includes(p.status));
  if (candidates.length === 1) return candidates[0]!.pairing_id;
  if (candidates.length > 1) {
    throw new CliUsageError(
      `Multiple active pairing requests found (${candidates.length}). Pass a pairing ID (or unique prefix) from 'anywhere-cli pair list'.`,
    );
  }

  if (action === "allow") {
    const ready = pairings.filter((p) => p.status === "awaiting_approval");
    if (ready.length > 0) {
      throw new CliUsageError(
        `No pairing request is waiting to be allowed (${ready.length} request${ready.length === 1 ? " is" : "s are"} already awaiting code approval — run 'anywhere-cli pair' or 'anywhere-cli pair approve --code <XXXX-XXXX>').`,
      );
    }
    throw new CliUsageError(
      "No active pairing request waiting to be allowed. Start pairing from your Web or Mobile app first.",
    );
  }
  if (action === "approve") {
    const waitingAllow = pairings.filter((p) => p.status === "awaiting_allow" || p.status === "pending_reveal");
    if (waitingAllow.length > 0) {
      throw new CliUsageError(
        `No pairing request is ready for code verification yet (${waitingAllow.length} request${waitingAllow.length === 1 ? " is" : "s are"} still awaiting allow — run 'anywhere-cli pair' or 'anywhere-cli pair allow --wait').`,
      );
    }
    throw new CliUsageError("No active pairing request awaiting code approval.");
  }
  throw new CliUsageError("No active pairing requests to reject.");
}

async function waitForPairingReadyForApproval(
  live: LiveConnection,
  pairingId: string,
  signal?: AbortSignal,
): Promise<LocalAdminPairing | null> {
  const iterable = live.localAdmin.watch_pairings();
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await nextWithAbort(iterator, signal);
      if (!next || next.done) return null;
      const ev = next.value;
      if (ev.type === "snapshot") {
        const match = ev.pairings.find((p) => p.pairing_id === pairingId);
        if (match && ((match.status === "awaiting_approval" && match.sas_code) || isTerminalPairingStatus(match.status))) {
          return match;
        }
      } else if (ev.type === "pairing_updated" && ev.pairing.pairing_id === pairingId) {
        const p = ev.pairing;
        if ((p.status === "awaiting_approval" && p.sas_code) || isTerminalPairingStatus(p.status)) {
          return p;
        }
      }
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

async function waitForIncomingActivePairing(
  live: LiveConnection,
  signal?: AbortSignal,
): Promise<LocalAdminPairing | null> {
  const iterable = live.localAdmin.watch_pairings();
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await nextWithAbort(iterator, signal);
      if (!next || next.done) return null;
      const ev = next.value;
      if (ev.type === "snapshot") {
        const active = ev.pairings.find((p) => isActivePairingStatus(p.status));
        if (active) return active;
      } else if (ev.type === "pairing_updated" && isActivePairingStatus(ev.pairing.status)) {
        return ev.pairing;
      }
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

async function runInteractivePairingWizard(
  live: LiveConnection,
  io: {
    stdin: Readable;
    stdout: Pick<Writable, "write">;
    stderr: Pick<Writable, "write">;
    isTTY: boolean;
    env: NodeJS.ProcessEnv;
    installSignals: boolean;
  },
): Promise<number> {
  const style = cliAnsi(io.isTTY, io.env);
  return await withSigintAbort(io.installSignals, async (signal) => {
    const initial = await live.localAdmin.list_pairings(false);
    const active = initial.pairings.filter((p) => isActivePairingStatus(p.status));

    if (active.length > 1) {
      io.stdout.write(formatPairingsTable(active, style));
      io.stderr.write(
        "Multiple active pairing requests found. Run 'anywhere-cli pair allow <id> --wait' or reject stale requests first.\n",
      );
      return EXIT_USAGE;
    }

    let current: LocalAdminPairing | null = active[0] ?? null;
    if (!current) {
      const waitingLine = createStatusLine(io.stdout, io.isTTY);
      waitingLine.update(style.dim("Waiting for a pairing request from Web or Mobile... (Press Ctrl+C to cancel)"));
      try {
        current = await waitForIncomingActivePairing(live, signal);
      } finally {
        waitingLine.clear();
      }
      if (!current) {
        io.stdout.write(`${style.dim("Cancelled.")}\n`);
        return EXIT_ERROR;
      }
    }

    if (current.status === "awaiting_allow") {
      io.stdout.write(formatPairingAllowBanner(current, style));
      const allowIt = await promptYesNo(io.stdin, io.stdout, "Allow this device to start key exchange?", {
        defaultYes: false,
        signal,
      });
      if (signal.aborted) {
        io.stdout.write(`${style.dim("Cancelled.")}\n`);
        return EXIT_ERROR;
      }
      if (!allowIt) {
        await live.localAdmin.resolve_pairing(current.pairing_id, "reject");
        io.stdout.write(`${style.red("✗")} Pairing rejected.\n`);
        return EXIT_OK;
      }
      const allowed = await live.localAdmin.resolve_pairing(current.pairing_id, "allow");
      current = allowed.pairing;
    }

    if (current.status === "pending_reveal" || (current.status === "awaiting_approval" && !current.sas_code)) {
      const revealLine = createStatusLine(io.stdout, io.isTTY);
      revealLine.update(style.dim(`Waiting for ${current.client_label} to complete key exchange...`));
      let revealed: LocalAdminPairing | null = null;
      try {
        revealed = await waitForPairingReadyForApproval(live, current.pairing_id, signal);
      } finally {
        revealLine.clear();
      }
      if (!revealed) {
        io.stdout.write(`${style.dim("Cancelled.")}\n`);
        return EXIT_ERROR;
      }
      current = revealed;
    }

    if (current.status !== "awaiting_approval") {
      io.stderr.write(`${style.red("✗")} Pairing ended with status: ${current.status}\n`);
      return EXIT_ERROR;
    }

    io.stdout.write(formatPairingSasBanner(current, style));
    const matches = await promptYesNo(io.stdin, io.stdout, "Does the code on the other device match?", {
      defaultYes: false,
      signal,
    });
    if (signal.aborted) {
      io.stdout.write(`${style.dim("Cancelled.")}\n`);
      return EXIT_ERROR;
    }
    if (!matches) {
      await live.localAdmin.resolve_pairing(current.pairing_id, "reject");
      io.stdout.write(`${style.red("✗")} Pairing rejected.\n`);
      return EXIT_OK;
    }

    const approved = await live.localAdmin.resolve_pairing(
      current.pairing_id,
      "approve",
      current.sas_code ?? undefined,
    );
    const platformSuffix = approved.pairing.platform ? ` ${style.dim(`(${approved.pairing.platform})`)}` : "";
    io.stdout.write(`${style.green("✓")} ${style.bold(`Paired with ${approved.pairing.client_label}`)}${platformSuffix}.\n`);
    return EXIT_OK;
  });
}

// ── serve ────────────────────────────────────────────────────────────────────────────────────────────────────────

async function runServe(
  parsed: ParsedArgs,
  dataDir: string,
  channel: AppChannel,
  io: Required<Pick<CliIo, "stdout" | "stderr" | "stdin" | "env">> & CliIo,
): Promise<number> {
  const isRpc = parsed.booleans.has("rpc");
  const isJson = parsed.booleans.has("json");
  const shutdownOnStdinClose = parsed.booleans.has("shutdown-on-stdin-close");
  const replace = parsed.booleans.has("replace");
  const hostOpt = lastVal(parsed, "host");
  const portRaw = lastVal(parsed, "port");
  const portOpt = portRaw !== undefined ? parsePositiveInt(portRaw, "--port", 0, 65535) : undefined;
  const mcpPortRaw = lastVal(parsed, "mcp-port");
  const mcpPortOpt = mcpPortRaw !== undefined ? parsePositiveInt(mcpPortRaw, "--mcp-port", 0, 65535) : undefined;
  const serverOpt = lastVal(parsed, "server");
  const deviceNameOpt = lastVal(parsed, "device-name");

  if (replace) {
    await stopRunningInstance(dataDir, "cli_replace", 10_000);
  }

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let host: ConnectorHost | null = null;
  let stopping = false;
  const triggerStop = () => {
    if (stopping) return;
    stopping = true;
    void (host ? host.stop() : Promise.resolve())
      .catch(() => undefined)
      .finally(() => resolveDone());
  };

  const options: ConnectorHostOptions = {
    ...(io.hostOptions ?? {}),
    dataDir,
    channel,
    mode: isRpc ? "rpc" : "cli",
    ...(hostOpt !== undefined ? { host: hostOpt } : {}),
    ...(portOpt !== undefined ? { port: portOpt } : {}),
    ...(mcpPortOpt !== undefined ? { mcpPort: mcpPortOpt } : {}),
    ...(serverOpt !== undefined ? { defaultServerUrl: normalizeCliServerUrl(serverOpt) } : {}),
    ...(deviceNameOpt !== undefined ? { deviceName: deviceNameOpt } : {}),
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
    onShutdownRequested: async () => {
      triggerStop();
    },
  };
  host = new ConnectorHost(options);

  const installSignals = io.installSignalHandlers !== false;
  const onSignal = () => triggerStop();
  if (installSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  const onStdinEnd = () => triggerStop();
  const onStdinError = () => undefined;
  if (shutdownOnStdinClose) {
    io.stdin.on("error", onStdinError);
    io.stdin.once("end", onStdinEnd);
    io.stdin.once("close", onStdinEnd);
    io.stdin.resume();
  }

  try {
    const ready = await host.start();
    if (isRpc || isJson) {
      io.stdout.write(`${JSON.stringify(ready)}\n`);
    } else {
      io.stdout.write(
        `anywhere-cli v${ready.connector_version} ready at ${ready.router_url} (data_dir=${ready.data_dir})\n`,
      );
    }
    if (shutdownOnStdinClose && (io.stdin.readableEnded || io.stdin.destroyed)) {
      triggerStop();
    }
    await done;
    return EXIT_OK;
  } catch (err) {
    await host.stop().catch(() => undefined);
    const { exitCode, error } = formatErrorObject(err);
    if (isRpc) {
      // Spec §1.8: stdout stays strictly reserved for the single ready line; pre-ready fatal errors go to stderr.
      io.stderr.write(`${JSON.stringify({ ok: false, error })}\n`);
    } else if (isJson) {
      io.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    } else {
      io.stderr.write(`Error [${String(error.code ?? "error")}]: ${String(error.message ?? err)}\n`);
    }
    return exitCode;
  } finally {
    if (installSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    if (shutdownOnStdinClose) {
      io.stdin.off("end", onStdinEnd);
      io.stdin.off("close", onStdinEnd);
      io.stdin.off("error", onStdinError);
      io.stdin.pause();
    }
  }
}

// ── main dispatcher ──────────────────────────────────────────────────────────────────────────────────────────────

function splitOrchesSubcommand(argv: readonly string[]): string[] | null {
  const leadingGlobalFlags: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") return null;
    if (
      token === "--json" ||
      token === "--non-interactive" ||
      token === "--alpha" ||
      token.startsWith("--alpha=")
    ) {
      leadingGlobalFlags.push(token);
      continue;
    }
    if (token === "--data-dir") {
      const next = argv[i + 1];
      if (next === undefined) return null;
      leadingGlobalFlags.push(token, next);
      i += 1;
      continue;
    }
    if (token.startsWith("--data-dir=")) {
      leadingGlobalFlags.push(token);
      continue;
    }
    if (token.startsWith("-")) return null;
    if (token === "orches") {
      return [...leadingGlobalFlags, ...argv.slice(i + 1)];
    }
    return null;
  }
  return null;
}

export async function runCli(argv: readonly string[], rawIo: CliIo = {}): Promise<number> {
  const orchesArgv = splitOrchesSubcommand(argv);
  if (orchesArgv !== null) {
    return runOrchesCli(orchesArgv, {
      ...(rawIo.stdout ? { stdout: rawIo.stdout } : {}),
      ...(rawIo.stderr ? { stderr: rawIo.stderr } : {}),
      ...(rawIo.stdin ? { stdin: rawIo.stdin } : {}),
      ...(rawIo.isTTY !== undefined ? { isTTY: rawIo.isTTY } : {}),
      ...(rawIo.env ? { env: rawIo.env } : {}),
      ...(rawIo.fetchImpl ? { fetchImpl: rawIo.fetchImpl } : {}),
      delegateConnectorCli: (connectorArgv) => runCli(connectorArgv, { ...rawIo, fromOrches: true }),
    });
  }

  const stdout = rawIo.stdout ?? process.stdout;
  const stderr = rawIo.stderr ?? process.stderr;
  const stdin = rawIo.stdin ?? process.stdin;
  const env = rawIo.env ?? process.env;
  const isTTY = rawIo.isTTY ?? Boolean(process.stdout.isTTY && process.stdin.isTTY);

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const wantsJson = argv.includes("--json");
    const wantsRpc = argv.includes("--rpc");
    const { exitCode, error } = formatErrorObject(err);
    if (wantsRpc) stderr.write(`${JSON.stringify({ ok: false, error })}\n`);
    else if (wantsJson) stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else stderr.write(`Error: ${String(error.message)}\n`);
    return exitCode;
  }

  const isJson = parsed.booleans.has("json");
  const isRpc = parsed.booleans.has("rpc");
  const nonInteractive = isJson || parsed.booleans.has("non-interactive") || !isTTY;
  const channel = resolveChannel({
    ...(parsed.booleans.has("alpha") ? { alpha: true } : {}),
    env,
  });
  const channelProfile = getChannelProfile(channel);

  if (parsed.booleans.has("version")) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { version: CONNECTOR_VERSION } })}\n`);
    else stdout.write(`${CONNECTOR_VERSION}\n`);
    return EXIT_OK;
  }
  if (parsed.booleans.has("help") || parsed.positionals.length === 0) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { usage: usageText(channel) } })}\n`);
    else stdout.write(usageText(channel));
    return EXIT_OK;
  }

  const dataDir = resolveDataDir(lastVal(parsed, "data-dir"), env, { channel });
  const [command, ...rest] = parsed.positionals;

  if (command === "serve") {
    return runServe(parsed, dataDir, channel, { ...rawIo, stdout, stderr, stdin, env });
  }

  if (command === "mcp" && rest[0] === "serve") {
    await runStdioMcpBridge({
      dataDir,
      connectorVersion: CONNECTOR_VERSION,
      stdin,
      stdout,
      stderr,
      ...(rawIo.fetchImpl ? { fetchImpl: rawIo.fetchImpl } : {}),
    });
    return EXIT_OK;
  }

  if (command === "service") {
    const sudoCanPrompt =
      !isJson && !parsed.booleans.has("non-interactive") && (rawIo.isTTY ?? Boolean(process.stdin.isTTY));
    return runServiceCli(
      { sub: rest[0], replace: parsed.booleans.has("replace") },
      {
        platform: process.platform,
        createManager: () =>
          new LinuxServiceManager(
            defaultLinuxServiceDeps(env, (dir) => stopRunningInstance(dir, "service_install", 10_000), {
              // sudo reads the password from the terminal, so piping stdout (`| tee`) must not disable the prompt.
              interactive: sudoCanPrompt,
              announce: sudoCanPrompt
                ? () => stderr.write("Administrator access is needed to change the system service.\n")
                : undefined,
            }),
            dataDir,
            CONNECTOR_VERSION,
          ),
        resolveRuntime: () => defaultServiceRuntime(env),
        stdout,
        stderr,
        json: isJson,
      },
    );
  }

  const offlineCtx: OfflineContext = {
    dataDir,
    channel,
    env,
    ...(rawIo.fetchImpl ? { fetchImpl: rawIo.fetchImpl } : {}),
    ...(rawIo.probeBinary ? { probeBinary: rawIo.probeBinary } : {}),
    ...(lastVal(parsed, "server") ? { defaultServerUrl: lastVal(parsed, "server") } : {}),
    ...(lastVal(parsed, "device-name") ? { deviceName: lastVal(parsed, "device-name") } : {}),
  };

  const emitResult = (data: unknown) => {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data })}\n`);
    else stdout.write(formatTextOutput(command!, data));
  };

  const emitEvent = (event: unknown, textLine?: string) => {
    if (isJson) stdout.write(`${JSON.stringify(event)}\n`);
    else stdout.write(`${textLine ?? JSON.stringify(event)}\n`);
  };

  let live: LiveConnection | null = null;
  try {
    live = await connectLiveAdmin(dataDir);

    switch (command) {
      case "stop": {
        if (!live) throw new CliNotRunningError(dataDir, "stop");
        const reason = lastVal(parsed, "reason") ?? "cli_stop";
        const waitMsRaw = lastVal(parsed, "wait-ms");
        const waitMs = waitMsRaw !== undefined ? parsePositiveInt(waitMsRaw, "--wait-ms", 100, 120_000) : 10_000;
        const pid = live.probe.pid;
        const nonce = live.probe.instance_nonce ?? live.discovery.instance_nonce;
        await live.localAdmin.shutdown(reason);
        await live.close();
        live = null;
        const deadline = Date.now() + waitMs;
        const lPath = lockFilePath(dataDir);
        while (Date.now() < deadline) {
          if (!existsSync(lPath)) break;
          const current = readLockFile(dataDir);
          if (!current || (nonce && current.instance_nonce !== nonce)) break;
          if (pid !== process.pid && !defaultIsPidAlive(pid)) break;
          await delay(50);
        }
        emitResult({ stopped: true, pid });
        return EXIT_OK;
      }

      case "status": {
        const watch = parsed.booleans.has("watch");
        if (watch) {
          if (!live) throw new CliNotRunningError(dataDir, "status --watch");
          for await (const item of live.localAdmin.watch_status()) {
            emitEvent(item);
          }
          return EXIT_OK;
        }
        if (live) {
          const st = await live.localAdmin.status();
          emitResult({ running: true, ...st });
        } else {
          emitResult(await offlineStatus(offlineCtx));
        }
        return EXIT_OK;
      }

      case "login": {
        const sub = rest[0];
        if (sub === "status") {
          const auth = live ? await live.localAdmin.auth_status() : await offlineLoginStatus(offlineCtx);
          emitResult(auth);
          return EXIT_OK;
        }
        if (sub === "poll") {
          const polled = live ? await live.localAdmin.login_poll() : await offlineLoginPoll(offlineCtx);
          emitResult(polled);
          return EXIT_OK;
        }
        if (sub !== undefined && sub !== "start") {
          throw new CliUsageError(`Unknown login subcommand: ${sub} (expected start|poll|status)`);
        }
        const rawServer = lastVal(parsed, "server");
        const serverUrl = rawServer !== undefined ? normalizeCliServerUrl(rawServer) : undefined;
        const accessRaw = lastVal(parsed, "access-level");
        const accessLevel = accessRaw !== undefined ? parseAccessLevel(accessRaw) : undefined;
        const shouldWait = parsed.booleans.has("wait") || (sub === undefined && !nonInteractive);
        const noBrowser = parsed.booleans.has("no-browser") || nonInteractive;

        const started = live
          ? await live.localAdmin.login_start(serverUrl, accessLevel)
          : await offlineLoginStart(offlineCtx, {
              ...(serverUrl !== undefined ? { serverUrl } : {}),
              ...(accessLevel !== undefined ? { accessLevel } : {}),
            });

        if (!shouldWait) {
          emitResult(started);
          return EXIT_OK;
        }

        if (isJson) {
          emitEvent({ type: "started", ...started });
          if (live) {
            for await (const state of live.localAdmin.login_watch()) {
              emitEvent(state);
              if (state.status === "approved") return EXIT_OK;
              if (state.status === "denied" || state.status === "expired") return EXIT_ERROR;
            }
            return EXIT_OK;
          }
          while (true) {
            const state = await offlineLoginPoll(offlineCtx);
            emitEvent(state);
            if (state.status === "approved") return EXIT_OK;
            if (state.status === "denied" || state.status === "expired" || state.status === "none") {
              return EXIT_ERROR;
            }
            await delay((state.interval_seconds ?? 1) * 1000);
          }
        }

        const style = cliAnsi(isTTY, env);
        const targetUrl = started.verification_uri_complete ?? started.verification_uri;
        const browserOpened = await tryOpenBrowser(targetUrl, {
          env,
          noBrowser,
          ...(rawIo.openUrl ? { openUrl: rawIo.openUrl } : {}),
        });
        stdout.write(
          formatLoginBanner({
            serverUrl: started.server_url,
            userCode: started.user_code,
            verificationUri: started.verification_uri,
            verificationUriComplete: started.verification_uri_complete,
            accessLevel: started.access_level,
            browserOpened,
            style,
          }),
        );

        const installSignals = rawIo.installSignalHandlers !== false;
        const [orchesCmd, cliCmd] = channelProfile.cliCommandNames;
        const retryCmd = rawIo.fromOrches ? `${orchesCmd} login` : `${cliCmd} login`;
        return await withSigintAbort(installSignals, async (signal) => {
          const statusLine = createStatusLine(stdout, isTTY);
          const startedAtMs = Date.now();
          statusLine.update(style.dim("Waiting for approval in browser..."));
          let tickTimer: ReturnType<typeof setInterval> | null = null;
          if (isTTY) {
            tickTimer = setInterval(() => {
              const sec = Math.max(1, Math.floor((Date.now() - startedAtMs) / 1000));
              statusLine.update(style.dim(`Waiting for approval in browser... (${sec}s)`));
            }, 1000);
            tickTimer.unref?.();
          }

          const finishApproved = async (authHint: Awaited<ReturnType<typeof offlineLoginStatus>> | null) => {
            const auth =
              authHint ?? (live ? await live.localAdmin.auth_status() : await offlineLoginStatus(offlineCtx));
            const liveStatus = live ? await live.localAdmin.status().catch(() => null) : null;
            stdout.write(
              formatLoginSuccess({
                auth,
                serverUrl: started.server_url,
                online: Boolean(liveStatus?.online),
                mode: liveStatus?.mode ?? null,
                ...(rawIo.fromOrches ? { fromOrches: true } : {}),
                channel,
                style,
              }),
            );
            return EXIT_OK;
          };

          try {
            if (live) {
              const iterable = live.localAdmin.login_watch();
              const iterator = iterable[Symbol.asyncIterator]();
              try {
                while (true) {
                  const next = await nextWithAbort(iterator, signal);
                  if (!next) {
                    statusLine.clear();
                    stdout.write(`${style.dim("Cancelled.")}\n`);
                    return EXIT_ERROR;
                  }
                  if (next.done) return EXIT_OK;
                  const state = next.value;
                  if (state.status === "approved") {
                    statusLine.clear();
                    return await finishApproved(state.auth);
                  }
                  if (state.status === "denied") {
                    statusLine.clear();
                    stderr.write(`${style.red("✗")} Login request was denied.\n`);
                    return EXIT_ERROR;
                  }
                  if (state.status === "expired") {
                    statusLine.clear();
                    stderr.write(
                      `${style.red("✗")} Login code expired. Run ${style.bold(retryCmd)} to try again.\n`,
                    );
                    return EXIT_ERROR;
                  }
                }
              } finally {
                await iterator.return?.().catch(() => undefined);
              }
            }

            while (true) {
              if (signal.aborted) {
                statusLine.clear();
                stdout.write(`${style.dim("Cancelled.")}\n`);
                return EXIT_ERROR;
              }
              const state = await offlineLoginPoll(offlineCtx);
              if (state.status === "approved") {
                statusLine.clear();
                return await finishApproved(state.auth);
              }
              if (state.status === "denied") {
                statusLine.clear();
                stderr.write(`${style.red("✗")} Login request was denied.\n`);
                return EXIT_ERROR;
              }
              if (state.status === "expired" || state.status === "none") {
                statusLine.clear();
                stderr.write(
                  `${style.red("✗")} Login code expired. Run ${style.bold(retryCmd)} to try again.\n`,
                );
                return EXIT_ERROR;
              }
              try {
                await delay((state.interval_seconds ?? 1) * 1000, undefined, { signal });
              } catch {
                statusLine.clear();
                stdout.write(`${style.dim("Cancelled.")}\n`);
                return EXIT_ERROR;
              }
            }
          } finally {
            if (tickTimer) clearInterval(tickTimer);
            statusLine.clear();
          }
        });
      }

      case "logout": {
        const unbind = parsed.booleans.has("unbind");
        clearOrchesMcpCache(dataDir);
        const res = live ? await live.localAdmin.logout(unbind) : await offlineLogout(offlineCtx, { unbind });
        emitResult(res);
        return EXIT_OK;
      }

      case "online": {
        if (!live) throw new CliNotRunningError(dataDir, "online");
        const modeRaw = lastVal(parsed, "mode") ?? rest[0];
        const mode = modeRaw !== undefined ? parseModeArg(modeRaw) : undefined;
        const st = await live.localAdmin.online(mode);
        emitResult(st);
        return EXIT_OK;
      }

      case "offline": {
        if (!live) throw new CliNotRunningError(dataDir, "offline");
        const st = await live.localAdmin.offline();
        emitResult(st);
        return EXIT_OK;
      }

      case "mode": {
        const modeRaw = rest[0] ?? lastVal(parsed, "mode");
        if (modeRaw === undefined) {
          if (live) {
            const st = await live.localAdmin.status();
            emitResult({
              mode: st.mode,
              allow_mcp: st.allow_mcp,
              allow_local_mcp: st.allow_local_mcp,
              allow_cloud_mcp: st.allow_cloud_mcp,
              device_id: st.device_id,
            });
          } else {
            emitResult(await offlineMode(offlineCtx));
          }
          return EXIT_OK;
        }
        const nextMode = parseModeArg(modeRaw);
        if (live) {
          const st = await live.localAdmin.switch_mode(nextMode);
          emitResult({
            mode: st.mode,
            allow_mcp: st.allow_mcp,
            allow_local_mcp: st.allow_local_mcp,
            allow_cloud_mcp: st.allow_cloud_mcp,
            device_id: st.device_id,
          });
        } else {
          emitResult(await offlineMode(offlineCtx, nextMode));
        }
        return EXIT_OK;
      }

      case "mcp": {
        const arg = rest[0];
        if (arg === undefined) {
          if (live) {
            const st = await live.localAdmin.status();
            emitResult({
              allow_mcp: st.allow_mcp,
              allow_local_mcp: st.allow_local_mcp,
              allow_cloud_mcp: st.allow_cloud_mcp,
              mode: st.mode,
              mcp_url: st.mcp_url,
            });
          } else {
            emitResult(await offlineMcp(offlineCtx));
          }
          return EXIT_OK;
        }
        if (arg === "config") {
          if (!live) throw new CliNotRunningError(dataDir, "mcp config");
          const cfg = parsed.booleans.has("rotate")
            ? await live.localAdmin.rotate_local_mcp_token()
            : await live.localAdmin.get_local_mcp();
          emitResult(cfg);
          return EXIT_OK;
        }
        if (arg === "local" || arg === "cloud") {
          const valArg = rest[1];
          if (valArg === undefined) {
            if (live) {
              const st = await live.localAdmin.status();
              emitResult({
                allow_mcp: st.allow_mcp,
                allow_local_mcp: st.allow_local_mcp,
                allow_cloud_mcp: st.allow_cloud_mcp,
                mode: st.mode,
                mcp_url: st.mcp_url,
              });
            } else {
              emitResult(await offlineMcp(offlineCtx));
            }
            return EXIT_OK;
          }
          const allow = parseBoolArg(valArg);
          if (live) {
            const res =
              arg === "local"
                ? await live.localAdmin.set_mcp_policy(allow, undefined)
                : await live.localAdmin.set_mcp_policy(undefined, allow);
            emitResult(res);
          } else {
            emitResult(await offlineMcp(offlineCtx, allow, arg));
          }
          return EXIT_OK;
        }
        const allow = parseBoolArg(arg);
        if (live) {
          const res = await live.localAdmin.set_mcp(allow);
          emitResult(res);
        } else {
          emitResult(await offlineMcp(offlineCtx, allow));
        }
        return EXIT_OK;
      }

      case "agents": {
        const sub = rest[0] ?? "list";
        if (sub === "list") {
          const refresh = parsed.booleans.has("refresh");
          if (live) {
            const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
            const client = new AgentsClient(live.mesh, instanceId);
            emitResult(refresh ? await client.refresh_scan() : await client.list());
          } else {
            emitResult(await offlineListAgents(offlineCtx, refresh));
          }
          return EXIT_OK;
        }
        if (sub === "enable" || sub === "disable" || sub === "restart") {
          const agentId = rest[1];
          if (!agentId) throw new CliUsageError(`agents ${sub} requires <agent_id>`);
          if (!live) throw new CliNotRunningError(dataDir, `agents ${sub}`);
          const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
          const client = new AgentsClient(live.mesh, instanceId);
          const info =
            sub === "enable"
              ? await client.enable(agentId)
              : sub === "disable"
                ? await client.disable(agentId)
                : await client.restart(agentId);
          emitResult(info);
          return EXIT_OK;
        }
        if (sub === "settings") {
          const agentId = rest[1];
          if (!agentId) throw new CliUsageError("agents settings requires <agent_id>");
          const { patch, providerId, restartIfRunning } = buildAgentSettingsPatch(parsed);
          const hasPatch = Object.keys(patch).length > 0;
          const hasProvider = providerId !== undefined;
          if (live) {
            const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
            const client = new AgentsClient(live.mesh, instanceId);
            if (!hasPatch && !hasProvider) {
              emitResult(await client.get_settings(agentId));
            } else {
              let result: unknown = null;
              if (hasProvider) {
                result = await client.switch_provider(agentId, providerId, restartIfRunning || undefined);
              }
              if (hasPatch) {
                result = await client.update_settings(
                  agentId,
                  patch.name,
                  patch.command,
                  patch.args,
                  patch.env_set,
                  patch.env_remove,
                  restartIfRunning || undefined,
                  patch.scratch_dirs,
                  patch.agy_app_data_dir,
                  patch.auto_title,
                );
              }
              emitResult(result);
            }
          } else {
            let result: unknown = null;
            if (hasProvider) {
              result = await offlineSwitchProvider(offlineCtx, agentId, providerId);
            }
            if (hasPatch || !hasProvider) {
              result = await offlineAgentSettings(offlineCtx, agentId, hasPatch ? patch : undefined);
            }
            emitResult(result);
          }
          return EXIT_OK;
        }
        throw new CliUsageError(`Unknown agents subcommand: ${sub} (expected list|enable|disable|restart|settings)`);
      }

      case "logs": {
        const linesRaw = lastVal(parsed, "lines");
        const lines = linesRaw !== undefined ? parsePositiveInt(linesRaw, "--lines", 1, 1000) : 100;
        const levelRaw = lastVal(parsed, "level");
        const level = levelRaw !== undefined ? parseLogLevel(levelRaw) : undefined;
        const source = lastVal(parsed, "source");
        const follow = parsed.booleans.has("follow");

        if (follow) {
          if (!live) throw new CliNotRunningError(dataDir, "logs --follow");
          const instanceId = await resolveLiveInstanceId(live, "aa.v3.Logs");
          const client = new LogsClient(live.mesh, instanceId);
          for await (const entry of client.watch(lines, undefined, level, source)) {
            emitEvent(entry, `[${entry.ts}] ${entry.level.toUpperCase()} [${entry.source}] ${entry.message}`);
          }
          return EXIT_OK;
        }

        if (live) {
          const instanceId = await resolveLiveInstanceId(live, "aa.v3.Logs");
          const client = new LogsClient(live.mesh, instanceId);
          emitResult(await client.list(lines, undefined, level, source));
        } else {
          emitResult(offlineLogs(offlineCtx, { lines, ...(level ? { level } : {}), ...(source ? { source } : {}) }));
        }
        return EXIT_OK;
      }

      case "pair": {
        if (!live) throw new CliNotRunningError(dataDir, "pair");
        const liveConn = live;
        const style = cliAnsi(isTTY, env);
        const sub = rest[0];

        if (sub === undefined) {
          if (!nonInteractive && !isJson) {
            return await runInteractivePairingWizard(liveConn, {
              stdin,
              stdout,
              stderr,
              isTTY,
              env,
              installSignals: rawIo.installSignalHandlers !== false,
            });
          }
          const includeTerminal = parsed.booleans.has("all");
          const res = await liveConn.localAdmin.list_pairings(includeTerminal);
          if (isJson) emitResult(res);
          else stdout.write(formatPairingsTable(res.pairings, style));
          return EXIT_OK;
        }

        if (sub === "list") {
          const includeTerminal = parsed.booleans.has("all");
          const res = await liveConn.localAdmin.list_pairings(includeTerminal);
          if (isJson) emitResult(res);
          else stdout.write(formatPairingsTable(res.pairings, style));
          return EXIT_OK;
        }

        if (sub === "watch") {
          for await (const ev of liveConn.localAdmin.watch_pairings()) {
            emitEvent(ev);
          }
          return EXIT_OK;
        }

        if (sub === "allow") {
          const targetId = await resolvePairingIdArg(liveConn, rest[1], ["awaiting_allow"], "allow");
          const res = await liveConn.localAdmin.resolve_pairing(targetId, "allow");
          if (parsed.booleans.has("wait")) {
            const installSignals = rawIo.installSignalHandlers !== false;
            return await withSigintAbort(installSignals, async (signal) => {
              const statusLine = isJson ? null : createStatusLine(stdout, isTTY);
              statusLine?.update(
                style.dim(`Waiting for ${res.pairing.client_label} to complete key exchange...`),
              );
              let settled: LocalAdminPairing | null = null;
              try {
                settled = await waitForPairingReadyForApproval(liveConn, res.pairing_id, signal);
              } finally {
                statusLine?.clear();
              }
              if (!settled) {
                if (!isJson) stdout.write(`${style.dim("Cancelled.")}\n`);
                return EXIT_ERROR;
              }
              if (isJson) {
                emitResult({
                  ...res,
                  status: settled.status,
                  expires_at: settled.expires_at,
                  pairing: settled,
                });
                return settled.status === "awaiting_approval" || settled.status === "approved"
                  ? EXIT_OK
                  : EXIT_ERROR;
              }
              if (settled.status === "awaiting_approval") {
                stdout.write(formatPairingSasBanner(settled, style));
                stdout.write(
                  `${style.dim("Next:")} Compare the code above, then run:\n  ${style.bold(
                    `anywhere-cli pair approve --code ${settled.sas_code ?? "XXXX-XXXX"}`,
                  )}\n`,
                );
                return EXIT_OK;
              }
              stderr.write(`${style.red("✗")} Pairing ended with status: ${settled.status}\n`);
              return EXIT_ERROR;
            });
          }
          if (isJson) {
            emitResult(res);
          } else {
            stdout.write(
              `${style.green("✓")} Allowed key exchange for ${style.bold(res.pairing.client_label)}.\n${style.dim(
                "Next:",
              )} Run ${style.bold("anywhere-cli pair")} (or ${style.bold("anywhere-cli pair list")}) to verify the code.\n`,
            );
          }
          return EXIT_OK;
        }

        if (sub === "approve") {
          const targetId = await resolvePairingIdArg(live, rest[1], ["awaiting_approval"], "approve");
          const sasCode = lastVal(parsed, "code")?.trim();
          if (!sasCode && !parsed.booleans.has("yes")) {
            throw new CliUsageError(
              "pair approve requires --code <XXXX-XXXX> to verify the SAS code (or run 'anywhere-cli pair' interactively; pass --yes to skip code check in automation)",
            );
          }
          const res = await live.localAdmin.resolve_pairing(targetId, "approve", sasCode);
          if (isJson) {
            emitResult(res);
          } else {
            const platformSuffix = res.pairing.platform ? ` ${style.dim(`(${res.pairing.platform})`)}` : "";
            stdout.write(
              `${style.green("✓")} ${style.bold(`Paired with ${res.pairing.client_label}`)}${platformSuffix}.\n`,
            );
          }
          return EXIT_OK;
        }

        if (sub === "reject") {
          const targetId = await resolvePairingIdArg(
            live,
            rest[1],
            ["awaiting_allow", "pending_reveal", "awaiting_approval"],
            "reject",
          );
          const res = await live.localAdmin.resolve_pairing(targetId, "reject");
          if (isJson) {
            emitResult(res);
          } else {
            stdout.write(
              `${style.red("✗")} Rejected pairing request from ${style.bold(res.pairing.client_label)}.\n`,
            );
          }
          return EXIT_OK;
        }

        throw new CliUsageError(`Unknown pair subcommand: ${sub} (expected list|watch|allow|approve|reject)`);
      }

      case "clients": {
        const sub = rest[0] ?? "list";
        if (sub === "list") {
          emitResult(live ? await live.localAdmin.list_clients() : await offlineListClients(offlineCtx));
          return EXIT_OK;
        }
        if (sub === "add") {
          const pubKey = rest[1] ?? lastVal(parsed, "pub-key");
          const label = lastVal(parsed, "label") ?? rest[2];
          const platform = lastVal(parsed, "platform");
          if (!pubKey || !label) {
            throw new CliUsageError("clients add requires <client_pub_key> --label <label>");
          }
          const added = live
            ? await live.localAdmin.add_client(pubKey, label, platform)
            : await offlineAddClient(offlineCtx, {
                clientPubKey: pubKey,
                clientLabel: label,
                ...(platform !== undefined ? { platform } : {}),
              });
          emitResult(added);
          return EXIT_OK;
        }
        if (sub === "revoke") {
          const pubKey = rest[1] ?? lastVal(parsed, "pub-key");
          if (!pubKey) throw new CliUsageError("clients revoke requires <client_pub_key>");
          const revoked = live
            ? await live.localAdmin.revoke_client(pubKey)
            : await offlineRevokeClient(offlineCtx, pubKey);
          emitResult(revoked);
          return EXIT_OK;
        }
        throw new CliUsageError(`Unknown clients subcommand: ${sub} (expected list|add|revoke)`);
      }

      case "previews": {
        if (!live) throw new CliNotRunningError(dataDir, "previews");
        const sub = rest[0] ?? "list";
        const instanceId = await resolveLiveInstanceId(live, "aa.v3.Previews");
        const client = new PreviewsClient(live.mesh, instanceId);
        if (sub === "list") {
          emitResult(await client.list());
          return EXIT_OK;
        }
        if (sub === "open") {
          const portRaw = rest[1] ?? lastVal(parsed, "port");
          if (!portRaw) throw new CliUsageError("previews open requires <port>");
          const port = parsePositiveInt(portRaw, "<port>", 1, 65535);
          const localHost = lastVal(parsed, "host");
          const visRaw = lastVal(parsed, "visibility");
          if (visRaw !== undefined && visRaw !== "private" && visRaw !== "public") {
            throw new CliUsageError(`Invalid --visibility "${visRaw}" (expected private|public)`);
          }
          const ttlRaw = lastVal(parsed, "ttl-minutes");
          const ttlMinutes = ttlRaw !== undefined ? parsePositiveInt(ttlRaw, "--ttl-minutes", 1, 1440) : undefined;
          const title = lastVal(parsed, "title");
          emitResult(await client.open(port, localHost, visRaw, ttlMinutes, title));
          return EXIT_OK;
        }
        if (sub === "update") {
          const previewId = rest[1];
          if (!previewId) throw new CliUsageError("previews update requires <preview_id>");
          const visRaw = lastVal(parsed, "visibility");
          if (visRaw !== undefined && visRaw !== "private" && visRaw !== "public") {
            throw new CliUsageError(`Invalid --visibility "${visRaw}" (expected private|public)`);
          }
          const title = lastVal(parsed, "title");
          emitResult(await client.update(previewId, visRaw, title));
          return EXIT_OK;
        }
        if (sub === "close") {
          const previewId = rest[1];
          if (!previewId) throw new CliUsageError("previews close requires <preview_id>");
          emitResult(await client.close(previewId));
          return EXIT_OK;
        }
        throw new CliUsageError(`Unknown previews subcommand: ${sub} (expected list|open|update|close)`);
      }

      case "cache": {
        const sub = rest[0];
        if (sub !== "clear") {
          throw new CliUsageError(`Unknown cache subcommand: ${sub ?? "(missing)"} (expected clear)`);
        }
        const res = live ? await live.localAdmin.clear_cache() : await offlineClearCache(offlineCtx);
        emitResult(res);
        return EXIT_OK;
      }

      case "config": {
        const sub = rest[0] ?? "status";
        const style = cliAnsi(isTTY, env);

        const buildApplyInputFromFlags = (requireProfile: boolean): AgentConfigApplyInput => {
          const profileId = lastVal(parsed, "profile")?.trim();
          if (requireProfile && !profileId) {
            throw new CliUsageError(`config ${sub} requires --profile <id-or-name>`);
          }
          const vendors = parseVendorsArg(parsed);
          const modelIds = parseCsvFlag(parsed, "models", "model");
          const defaultModel = lastVal(parsed, "default")?.trim();
          const bestOnly = parsed.booleans.has("best");
          return {
            ...(profileId ? { profile_id: profileId } : {}),
            ...(vendors ? { vendors } : {}),
            ...(modelIds.length > 0 ? { model_ids: modelIds } : {}),
            ...(defaultModel ? { default_model: defaultModel } : {}),
            ...(bestOnly ? { best_only: true } : {}),
          };
        };

        if (sub === "status") {
          const agentArg = rest[1]?.trim();
          if (live) {
            const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
            const client = new AgentsClient(live.mesh, instanceId);
            if (agentArg) {
              const info = await client.inspect_agent_config(agentArg);
              if (isJson) emitResult(info);
              else stdout.write(formatConfigStatusTable([info], style));
            } else {
              const res = await client.list_agent_configs();
              if (isJson) emitResult(res);
              else stdout.write(formatConfigStatusTable(res.configs, style));
            }
          } else if (agentArg) {
            const info = await offlineInspectAgentConfig(offlineCtx, agentArg);
            if (isJson) emitResult(info);
            else stdout.write(formatConfigStatusTable([info], style));
          } else {
            const res = await offlineListAgentConfigs(offlineCtx);
            if (isJson) emitResult(res);
            else stdout.write(formatConfigStatusTable(res.configs, style));
          }
          return EXIT_OK;
        }

        if (sub === "diff") {
          const agentId = rest[1]?.trim();
          if (!agentId) throw new CliUsageError("config diff requires <agent> --profile <id-or-name>");
          const input = buildApplyInputFromFlags(true);
          const diff = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                const client = new AgentsClient(live.mesh, instanceId);
                return client.diff_agent_config(
                  agentId,
                  input.profile_id,
                  input.profile_name,
                  input.base_url,
                  input.api_key,
                  input.api_format,
                  input.endpoints,
                  input.models,
                  input.default_model,
                  input.vendors,
                  input.model_ids,
                  input.best_only,
                );
              })()
            : await offlineDiffAgentConfig(offlineCtx, agentId, input);
          if (isJson) emitResult(diff);
          else stdout.write(formatDiffText(diff, style));
          return EXIT_OK;
        }

        if (sub === "apply") {
          const target = rest[1]?.trim();
          if (!target) throw new CliUsageError("config apply requires <agent|all> --profile <id-or-name>");
          const input = buildApplyInputFromFlags(true);
          const skipOfficial = parsed.booleans.has("skip-official");
          if (live) {
            const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
            const client = new AgentsClient(live.mesh, instanceId);
            if (target.toLowerCase() === "all") {
              const listed = await client.list_agent_configs();
              const results = [];
              const skipped: Array<{ agent_id: string; reason: string }> = [];
              for (const cfg of listed.configs) {
                if (!cfg.supports_model_config) continue;
                if (skipOfficial && cfg.mode === "official_auth") {
                  skipped.push({ agent_id: cfg.agent_id, reason: "official_auth_preserved" });
                  continue;
                }
                try {
                  results.push(
                    await client.apply_agent_config(
                      cfg.agent_id,
                      input.profile_id,
                      input.profile_name,
                      input.base_url,
                      input.api_key,
                      input.api_format,
                      input.endpoints,
                      input.models,
                      input.default_model,
                      input.vendors,
                      input.model_ids,
                      input.best_only,
                      true,
                    ),
                  );
                } catch (err) {
                  skipped.push({
                    agent_id: cfg.agent_id,
                    reason: err instanceof Error ? err.message : String(err),
                  });
                }
              }
              const payload = { results, skipped };
              if (isJson) emitResult(payload);
              else {
                stdout.write(
                  `${style.green("✓")} Applied profile to ${results.length} agent(s)${skipped.length > 0 ? ` (${skipped.length} skipped)` : ""}.\n`,
                );
              }
            } else {
              const res = await client.apply_agent_config(
                target,
                input.profile_id,
                input.profile_name,
                input.base_url,
                input.api_key,
                input.api_format,
                input.endpoints,
                input.models,
                input.default_model,
                input.vendors,
                input.model_ids,
                input.best_only,
                true,
              );
              if (isJson) emitResult(res);
              else {
                stdout.write(
                  `${style.green("✓")} Applied to ${style.bold(res.agent_id)} (${res.inspection.default_model ?? res.inspection.base_url ?? "ok"}${res.backup_created ? ", backed up original" : ""}).\n`,
                );
              }
            }
          } else {
            const res = await offlineApplyAgentConfig(offlineCtx, target, input, {
              skipOfficialAuth: skipOfficial,
            });
            if (isJson) emitResult(res);
            else if ("results" in res) {
              stdout.write(
                `${style.green("✓")} Applied profile to ${res.results.length} agent(s)${res.skipped.length > 0 ? ` (${res.skipped.length} skipped)` : ""}.\n`,
              );
            } else {
              stdout.write(
                `${style.green("✓")} Applied to ${style.bold(res.agent_id)} (${res.inspection.default_model ?? res.inspection.base_url ?? "ok"}${res.backup_created ? ", backed up original" : ""}).\n`,
              );
            }
          }
          return EXIT_OK;
        }

        if (sub === "set") {
          const agentId = rest[1]?.trim();
          const url = lastVal(parsed, "url")?.trim();
          const apiKey = lastVal(parsed, "key")?.trim();
          if (!agentId || !url || !apiKey) {
            throw new CliUsageError(
              "config set requires <agent> --url <baseUrl> --key <apiKey> [--format <fmt>] [--model <id>] [--name <displayName>]",
            );
          }
          const formatRaw = lastVal(parsed, "format");
          const format = formatRaw ? parseApiFormatArg(formatRaw) : undefined;
          const modelId = lastVal(parsed, "model")?.trim() ?? lastVal(parsed, "default")?.trim();
          const displayName = lastVal(parsed, "name")?.trim();
          const models = modelId
            ? [{ id: modelId, ...(displayName ? { name: displayName } : {}) }]
            : undefined;
          const input: AgentConfigApplyInput = {
            profile_id: "cli-direct",
            profile_name: displayName || "Direct Config",
            base_url: url,
            api_key: apiKey,
            ...(format ? { api_format: format } : {}),
            ...(models ? { models } : {}),
            ...(modelId ? { default_model: modelId } : {}),
          };
          const res = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                const client = new AgentsClient(live.mesh, instanceId);
                return client.apply_agent_config(
                  agentId,
                  input.profile_id,
                  input.profile_name,
                  input.base_url,
                  input.api_key,
                  input.api_format,
                  undefined,
                  input.models,
                  input.default_model,
                  undefined,
                  undefined,
                  undefined,
                  true,
                );
              })()
            : await offlineApplyAgentConfig(offlineCtx, agentId, input);
          if (isJson) emitResult(res);
          else if (!("results" in res)) {
            stdout.write(
              `${style.green("✓")} Configured ${style.bold(res.agent_id)} -> ${res.inspection.base_url ?? url}${res.inspection.default_model ? ` (${res.inspection.default_model})` : ""}.\n`,
            );
          }
          return EXIT_OK;
        }

        if (sub === "restore") {
          const target = rest[1]?.trim();
          if (!target) throw new CliUsageError("config restore requires <agent|all>");
          const res = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                const client = new AgentsClient(live.mesh, instanceId);
                return client.restore_agent_config(target, true);
              })()
            : await offlineRestoreAgentConfig(offlineCtx, target);
          if (isJson) emitResult(res);
          else if ("results" in res && Array.isArray(res.results)) {
            stdout.write(`${style.green("✓")} Restored ${res.results.length} agent(s).\n`);
          } else {
            stdout.write(
              `${style.green("✓")} Restored ${style.bold(res.agent_id)} (mode=${res.inspection?.mode ?? "restored"}).\n`,
            );
          }
          return EXIT_OK;
        }

        throw new CliUsageError(
          `Unknown config subcommand: ${sub} (expected status|apply|set|diff|restore)`,
        );
      }

      case "profile": {
        const sub = rest[0] ?? "list";
        const style = cliAnsi(isTTY, env);

        if (sub === "list") {
          const res = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                return new AgentsClient(live.mesh, instanceId).list_local_profiles();
              })()
            : await offlineListLocalProfiles(offlineCtx);
          if (isJson) emitResult(res);
          else stdout.write(formatProfileListText(res.profiles, style));
          return EXIT_OK;
        }

        if (sub === "show") {
          const idOrName = rest[1]?.trim();
          if (!idOrName) throw new CliUsageError("profile show requires <id-or-name>");
          let profile: LocalProfileSummary | null = null;
          if (live) {
            const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
            const listed = await new AgentsClient(live.mesh, instanceId).list_local_profiles();
            const lower = idOrName.toLowerCase();
            profile =
              listed.profiles.find(
                (p) => p.id === idOrName || p.id.toLowerCase() === lower || p.name.toLowerCase() === lower,
              ) ?? null;
          } else {
            profile = await offlineShowLocalProfile(offlineCtx, idOrName);
          }
          if (!profile) {
            throw new MeshCallError("not_found", `Local profile "${idOrName}" not found`, {
              retryable: false,
              details: { reason: "profile_not_found" },
            });
          }
          if (isJson) emitResult(profile);
          else stdout.write(formatProfileListText([profile], style));
          return EXIT_OK;
        }

        if (sub === "add") {
          const name = rest[1]?.trim() ?? lastVal(parsed, "name")?.trim();
          const formatRaw = lastVal(parsed, "format");
          const url = lastVal(parsed, "url")?.trim();
          const apiKey = lastVal(parsed, "key")?.trim();
          const explicitId = lastVal(parsed, "id")?.trim();
          if (!name || !formatRaw || !url || !apiKey) {
            throw new CliUsageError(
              "profile add requires <name> --format <fmt> --url <baseUrl> --key <apiKey> [--models <id1,id2>]",
            );
          }
          const format = parseApiFormatArg(formatRaw);
          const modelIds = parseCsvFlag(parsed, "models", "model");
          const models = modelIds.map((id) => ({ id }));
          const endpoints = [{ format, base_url: url, enabled: true }];
          const saved = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                return new AgentsClient(live.mesh, instanceId).upsert_local_profile(
                  explicitId,
                  name,
                  apiKey,
                  endpoints,
                  models,
                );
              })()
            : await offlineUpsertLocalProfile(offlineCtx, {
                ...(explicitId ? { id: explicitId } : {}),
                name,
                default_api_key: apiKey,
                endpoints,
                models,
              });
          if (isJson) emitResult(saved);
          else {
            stdout.write(
              `${style.green("✓")} Saved profile ${style.bold(saved.id)} (${saved.name}) [${format} -> ${url}].\n`,
            );
          }
          return EXIT_OK;
        }

        if (sub === "remove" || sub === "rm" || sub === "delete") {
          const idOrName = rest[1]?.trim();
          if (!idOrName) throw new CliUsageError("profile remove requires <id-or-name>");
          const res = live
            ? await (async () => {
                const instanceId = await resolveLiveInstanceId(live, "aa.v3.Agents");
                return new AgentsClient(live.mesh, instanceId).delete_local_profile(idOrName);
              })()
            : await offlineDeleteLocalProfile(offlineCtx, idOrName);
          if (isJson) emitResult(res);
          else {
            stdout.write(
              res.removed
                ? `${style.green("✓")} Removed profile ${style.bold(res.profile_id)}.\n`
                : `${style.dim(`Profile "${idOrName}" was not found.`)}\n`,
            );
          }
          return EXIT_OK;
        }

        throw new CliUsageError(
          `Unknown profile subcommand: ${sub} (expected list|add|show|remove)`,
        );
      }

      case "lan": {
        if (!live) throw new CliNotRunningError(dataDir, "lan");
        const emitLan = (data: unknown, formatText: () => string) => {
          if (isJson) stdout.write(`${JSON.stringify({ ok: true, data })}\n`);
          else stdout.write(`${formatText()}\n`);
        };
        const sub = (parsed.positionals[1] ?? "status").toLowerCase();

        if (sub === "status") {
          const st = await live.localAdmin.lan_status();
          emitLan(st, () => {
            const lines = [
              `LAN service: ${st.running ? `running (port ${st.actual_port ?? st.port})` : st.enabled ? "enabled (stopped)" : "disabled"}`,
              `Device ID:   ${st.device_id}`,
              `Public key:  ${st.e2e_public_key}`,
              `mDNS:        ${st.mdns_enabled ? "on" : "off"}`,
              `Jump relay:  outbound=${st.allow_jump_relay ? "on" : "off"}, inbound=${st.allow_being_relayed ? "on" : "off"}`,
              `Paired:      ${st.paired_clients_count} inbound client(s), ${st.peers_count} outbound peer(s)`,
            ];
            if (st.endpoints.length > 0) {
              lines.push("Endpoints:");
              for (const ep of st.endpoints) {
                lines.push(`  - [${ep.kind}] ${ep.host}:${ep.port}${ep.label ? ` (${ep.label})` : ""}`);
              }
            }
            if (st.last_error) lines.push(`Last error:  ${st.last_error}`);
            return lines.join("\n");
          });
          return EXIT_OK;
        }

        if (sub === "enable" || sub === "disable") {
          const portRaw = lastVal(parsed, "port");
          const port = portRaw !== undefined ? parsePositiveInt(portRaw, "--port", 0, 65535) : undefined;
          const bindRaw = lastVal(parsed, "bind-mode");
          const bindMode = bindRaw === "all" || bindRaw === "selected" ? bindRaw : undefined;
          if (bindRaw !== undefined && !bindMode) {
            throw new CliUsageError(`Invalid --bind-mode "${bindRaw}" (expected all|selected)`);
          }
          const selectedIfaces = parseCsvFlag(parsed, "iface");
          const customEndpoints = parseCsvFlag(parsed, "endpoint");
          const mdnsEnabled = parsed.booleans.has("no-mdns")
            ? false
            : parsed.booleans.has("mdns")
              ? true
              : undefined;
          const allowJumpRelay = parsed.booleans.has("allow-jump-relay") ? true : undefined;
          const allowBeingRelayed = parsed.booleans.has("allow-being-relayed") ? true : undefined;
          const st = await live.localAdmin.lan_update_settings(
            sub === "enable",
            port,
            bindMode,
            selectedIfaces.length > 0 ? selectedIfaces : undefined,
            customEndpoints.length > 0 ? customEndpoints : undefined,
            mdnsEnabled,
            allowJumpRelay,
            allowBeingRelayed,
          );
          emitLan(st, () =>
            st.running
              ? `LAN service enabled on port ${st.actual_port ?? st.port} (${st.endpoints.length} endpoint(s)).`
              : "LAN service disabled.",
          );
          return EXIT_OK;
        }

        if (sub === "qr") {
          const ttlRaw = lastVal(parsed, "ttl");
          const ttl = ttlRaw !== undefined ? parsePositiveInt(ttlRaw, "--ttl", 30, 1800) : undefined;
          const qr = await live.localAdmin.lan_create_pairing_qr(ttl);
          emitLan(qr, () =>
            [
              `Pairing URI (expires ${qr.expires_at}, single-use):`,
              qr.uri,
            ].join("\n"),
          );
          return EXIT_OK;
        }

        if (sub === "clients") {
          const res = await live.localAdmin.lan_list_paired_clients();
          emitLan(res, () =>
            res.clients.length === 0
              ? "No paired LAN clients."
              : res.clients
                  .map(
                    (c) =>
                      `${c.client_label} (${c.platform ?? "unknown"})  pub=${c.client_pub_key}  relay=${c.allow_relay_through ? "on" : "off"}`,
                  )
                  .join("\n"),
          );
          return EXIT_OK;
        }

        if (sub === "revoke") {
          const pubKey = parsed.positionals[2] ?? lastVal(parsed, "pub-key");
          if (!pubKey) throw new CliUsageError("Usage: anywhere-cli lan revoke <client_pub_key>");
          const res = await live.localAdmin.lan_revoke_paired_client(pubKey);
          emitLan(res, () => (res.revoked ? `Revoked LAN client ${pubKey}.` : `LAN client ${pubKey} not found.`));
          return EXIT_OK;
        }

        if (sub === "discover") {
          const res = await live.localAdmin.lan_discover(2000, undefined);
          emitLan(res, () =>
            res.devices.length === 0
              ? "No nearby LAN devices discovered."
              : res.devices
                  .map((d) => {
                    const eps = d.endpoints.map((e) => `${e.host}:${e.port}`).join(", ");
                    return `${d.name} (${d.device_id})  ${eps}${d.already_in_list ? "  [already in list]" : ""}`;
                  })
                  .join("\n"),
          );
          return EXIT_OK;
        }

        if (sub === "peers") {
          const res = await live.localAdmin.lan_peer_list();
          emitLan(res, () =>
            res.peers.length === 0
              ? "No outbound LAN peers configured."
              : res.peers
                  .map(
                    (p) =>
                      `${p.name} (${p.peer_device_id})  status=${p.status}  endpoint=${p.active_endpoint ?? p.last_good_endpoint ?? "-"}  jump_relay=${p.allow_relay ? "on" : "off"}`,
                  )
                  .join("\n"),
          );
          return EXIT_OK;
        }

        if (sub === "peer-add") {
          const target = parsed.positionals[2] ?? lastVal(parsed, "uri") ?? lastVal(parsed, "endpoint");
          if (!target) throw new CliUsageError("Usage: anywhere-cli lan peer-add <aa-lan://...|host:port> [--no-relay]");
          const isUri = target.trim().toLowerCase().startsWith("aa-lan://");
          const allowRelay = parsed.booleans.has("no-relay") ? false : parsed.booleans.has("relay") ? true : undefined;
          const label = lastVal(parsed, "label");
          const res = await live.localAdmin.lan_peer_pair_start(
            isUri ? target : undefined,
            isUri ? undefined : [target],
            label,
            allowRelay,
            undefined,
          );
          emitLan(res, () =>
            res.status === "approved"
              ? `Paired and added LAN peer "${res.device_name}" (${res.peer_device_id}) via ${res.endpoint}.`
              : `Pairing started with "${res.device_name}" (id=${res.pairing_id}, status=${res.status}). Approve on target device.`,
          );
          return EXIT_OK;
        }

        if (sub === "peer-remove") {
          const peerId = parsed.positionals[2];
          if (!peerId) throw new CliUsageError("Usage: anywhere-cli lan peer-remove <peer_device_id>");
          const res = await live.localAdmin.lan_peer_remove(peerId);
          emitLan(res, () => (res.removed ? `Removed LAN peer ${peerId}.` : `LAN peer ${peerId} not found.`));
          return EXIT_OK;
        }

        if (sub === "peer-relay") {
          const peerId = parsed.positionals[2];
          const toggle = parsed.positionals[3];
          if (!peerId || !toggle) {
            throw new CliUsageError("Usage: anywhere-cli lan peer-relay <peer_device_id> <on|off>");
          }
          const allow = parseBoolArg(toggle);
          const updated = await live.localAdmin.lan_peer_update(peerId, allow, undefined, undefined, undefined);
          emitLan(updated, () => `LAN peer "${updated.name}" jump relay set to ${updated.allow_relay ? "on" : "off"}.`);
          return EXIT_OK;
        }

        throw new CliUsageError(
          `Unknown lan subcommand: ${sub} (expected status|enable|disable|qr|clients|revoke|discover|peers|peer-add|peer-remove|peer-relay)`,
        );
      }

      case "local-token": {
        if (!live) throw new CliNotRunningError(dataDir, "local-token");
        const scopesRaw = lastVal(parsed, "scopes");
        const scopes = scopesRaw
          ? scopesRaw.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
        const ttlRaw = lastVal(parsed, "ttl");
        const ttl = ttlRaw !== undefined ? parsePositiveInt(ttlRaw, "--ttl", 60, 86_400) : undefined;
        const principal = lastVal(parsed, "principal");
        const res = parsed.booleans.has("tunnel")
          ? await live.localAdmin.open_local_tunnel(scopes, ttl, principal)
          : await live.localAdmin.issue_local_token(scopes, ttl, principal);
        emitResult(res);
        return EXIT_OK;
      }

      default:
        throw new CliUsageError(`Unknown command: ${command}`);
    }
  } catch (err) {
    const { exitCode, error } = formatErrorObject(err);
    if (isRpc) stderr.write(`${JSON.stringify({ ok: false, error })}\n`);
    else if (isJson) stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else stderr.write(`Error [${String(error.code ?? "error")}]: ${String(error.message ?? err)}\n`);
    return exitCode;
  } finally {
    if (live) await live.close();
  }
}
