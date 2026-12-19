/**
 * `ConnectorHost`: assembles one Connector process.
 *
 *   - single-instance lock + `local-admin.json` discovery (spec 1.8)
 *   - `state.db` / `cache.db` / logs, SAS pairing, `DeviceGate`, terminals, previews, `MultiAgentAapHub`
 *   - `LocalMesh`  (embedded 127.0.0.1 router): `aa.v3.LocalAdmin` + the 7 business services, no pairing
 *   - `RemoteMesh` (cloud edge router, only while online): `aa.v3.DeviceAdmin` + the 7 business services behind `DeviceGate`
 *
 * It also implements the controller interfaces of `LocalAdminService` and `DeviceAdminService`, i.e. all account,
 * enrollment, mode, pairing and client state changes of the device live here (single writer).
 */

import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  generateE2EKey,
  InvalidArgumentError,
  Mesh,
  MeshCallError,
  Router,
  UnavailableError,
  type RouterCredentials,
} from "meshcall";
import type { RunningServer } from "meshcall";

import { isPlaceholderDeviceName, resolveOnlineDeviceName } from "../common/device-name.js";
import {
  clearSystemProxyCache,
  createProxyFetch,
  detectSystemProxy,
  installGlobalServiceProxyAgents,
  redactProxyUrl,
  resolveFrpcProxyUrl,
  type ProxyConfig,
} from "../common/network-proxy.js";
import {
  bareOriginControlFallback,
  canonicalizeServerUrl,
  computeProfileId,
  DEFAULT_CLOUD_SERVER_URL,
  normalizeCliServerUrl,
  resolveDataDir,
} from "../common/paths.js";
import { devicePlatform } from "../runtime/device/device-ops.js";
import { DEFAULT_LOCAL_MCP_PORT, LocalMcpHttpServer } from "../runtime/mcp/local-mcp-server.js";
import { TerminalManager } from "../runtime/terminal/terminal-manager.js";
import { PreviewManager, type FrpcRunner } from "../runtime/preview/preview-manager.js";
import { AGENT_CATALOG } from "../runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../runtime/agents/agent-process.js";
import { AgentConfigEngine, type AgentConfigEnvOptions } from "../runtime/agent-config/index.js";
import {
  MultiAgentAapHub,
  type MultiAgentAapHubOptions,
  type SessionNotificationEvent,
} from "../runtime/agents/multi-agent-aap-hub.js";
import {
  buildNotifyPushPayload,
  isInvalidArgumentPushError,
  isLiveActivityOnlyEvent,
  stripExtendedNotifyPushFields,
} from "./push-notify.js";
import { getCurrentCaller, type CallerIdentity } from "../common/caller.js";
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  createAapMeshServices,
  type DeviceMode,
} from "../contracts/timeline-types.js";
import {
  BUSINESS_SERVICES,
  DeviceGate,
} from "../security/device-gate.js";
import {
  SasPairingManager,
  type SasPairingDecision,
  type SasPairingListener,
  type SasPairingManagerOptions,
  type SasPairingResolveResult,
  type SasPairingView,
} from "../security/sas-pairing.js";
import { AgentsService } from "../services/agents-service.js";
import {
  DeviceAdminService,
  type CloseTunnelSessionsInput,
  type DeviceAdminController,
  type DeviceAdminProfile,
  type DeviceUpdateInfo,
  type RevokeCollaboratorClientsInput,
  type RevokeCollaboratorClientsResult,
} from "../services/device-admin-service.js";
import { DeviceService } from "../services/device-service.js";
import {
  createUnsupportedRemoteUpdateState,
  type DeviceRemoteUpdateState,
  type LocalAdminHostUpdateAction,
  type LocalAdminHostUpdateCommand,
} from "../common/remote-update-schemas.js";
import {
  LocalAdminService,
  type LocalAdminAccessLevel,
  type LocalAdminAccessToken,
  type LocalAdminAuthStatus,
  type LocalAdminController,
  type LocalAdminLocalClientOptions,
  type LocalAdminLocalMcpConfig,
  type LocalAdminLocalToken,
  type LocalAdminLocalTunnel,
  type LocalAdminLoginHandoffStart,
  type LocalAdminLoginStart,
  type LocalAdminLoginState,
  type LocalAdminStatus,
} from "../services/local-admin-service.js";
import { LogsService } from "../services/logs-service.js";
import { PreviewsService } from "../services/previews-service.js";
import { TerminalsService } from "../services/terminals-service.js";
import { CacheDb } from "../storage/cache-db.js";
import {
  ConnectorLock,
  readLocalAdminDiscovery,
  type LocalAdminDiscovery,
  type LocalAdminProbeResult,
  type LockHostMode,
} from "../storage/lock.js";
import { LogStore } from "../storage/log-store.js";
import {
  StateDb,
  type PairedClientRecord,
  type ProfileRecord,
} from "../storage/state-db.js";
import {
  CONTROL_SERVICE,
  CloudClient,
  CloudHttpError,
  isDeviceIdConflict,
  isMethodNotFound,
  PresenceLoop,
  type CloudDeviceRecord,
  type RouterTokenEntry,
  type PresenceSnapshot,
} from "./cloud-client.js";
import { LocalRouterHost } from "./local-router-host.js";
import {
  buildAdvertisedEndpoints,
  discoverLanDevicesViaMdns,
  inspectNetworkInterfaces,
  LAN_PAIRING_PROFILE_ID,
  LanGateway,
  LanMdnsAdvertiser,
  LanPeerPool,
  LanRouterHost,
  parseEndpointString,
  dedupeEndpoints,
  DEFAULT_LAN_PORT,
  type LanBindMode,
  type LanDiscoveredDevice,
  type LanEndpointSpec,
  type LanHelloPayload,
  type LanPairedClientInfo,
  type LanPairingQrResult,
  type LanPeerInfo,
  type LanStatus,
  type PollLanPeerPairingResult,
  type StartLanPeerPairingResult,
} from "../runtime/lan/index.js";

import { CONNECTOR_VERSION } from "../common/version.js";
export { CONNECTOR_VERSION };

const ADMIN_TOKEN_TTL_SECONDS = 29 * 24 * 3600;
const LOCAL_TUNNEL_TTL_SECONDS = 24 * 3600;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const REMOTE_RETRY_INITIAL_MS = 2_000;
const REMOTE_RETRY_MAX_MS = 60_000;
const DEFAULT_REMOTE_LINK_MONITOR_INTERVAL_MS = 2_000;
const DEFAULT_NOTIFY_PUSH_COOLDOWN_MS = 4_000;
const NOTIFY_PUSH_TIMEOUT_MS = 5_000;

export interface ConnectorHostOptions {
  dataDir: string;
  mode?: LockHostMode;
  connectorVersion?: string;
  host?: string;
  port?: number;
  /** Preferred loopback port for the local Streamable HTTP MCP server (`0` = ephemeral). */
  mcpPort?: number;
  routerBinaryPath?: string;
  httpCorsOrigins?: string[];
  frpcRunner?: FrpcRunner;
  /** @deprecated Unused legacy option kept for test fixture compatibility; native agent-config stores inside `dataDir`. */
  ccSwitchDir?: string;
  /** Optional overrides for the first-party native agent config engine (tests). */
  agentConfigOptions?: Partial<Omit<AgentConfigEnvOptions, "dataDir">>;
  cloudClient?: CloudClient;
  fetchImpl?: typeof fetch;
  /** Used by `login_start` when the caller gives no `server_url` and no profile is active. */
  defaultServerUrl?: string;
  deviceName?: string;
  agentHandlerFactory?: AgentHandlerFactory;
  hubOptions?: Partial<MultiAgentAapHubOptions>;
  sasOptions?: Partial<SasPairingManagerOptions>;
  /** Presence heartbeats to `aa.v3.Control` (default on while online). */
  enablePresence?: boolean;
  /** Tests build the Mesh to the "cloud" edge Router here (default: bearer token from `fetchRouterTokens`). */
  buildRemoteMesh?: (entry: RouterTokenEntry, credentials: { token: () => Promise<string> }) => Mesh;
  /** Skip the single-instance lock (isolated sub-tests only). */
  skipLock?: boolean;
  /** `LocalAdmin/shutdown` hook. Default: `stop()`. */
  onShutdownRequested?: (reason?: string) => void | Promise<void>;
  /** Override presence heartbeat cadence (tests). */
  presenceIntervalMs?: number;
  /** Override remote router link health check cadence (tests). */
  remoteLinkMonitorIntervalMs?: number;
  /** Per-session push notification cooldown in ms (default 4000; 0 disables). */
  notifyPushCooldownMs?: number;
  /** Force-install global HTTP/HTTPS proxy routing agents even when test hooks are injected. */
  enableGlobalProxyAgents?: boolean;
  /** Optional LAN runtime test/runtime flags (e.g. disable UDP multicast mDNS in isolated unit tests). */
  lanOptions?: {
    disableMdns?: boolean;
    allowPortFallback?: boolean;
  };
}

export interface ConnectorReadyPayload {
  v: 1;
  event: "ready";
  router_url: string;
  http_url: string;
  admin_token: string;
  local_tunnel: { credential: string; device_id: string; expires_at: string };
  logged_in: boolean;
  online: boolean;
  mode: DeviceMode | null;
  e2e_public_key: string | null;
  connector_version: string;
  data_dir: string;
}


/** Short-lived `LocalAdmin/status` probe used by `ConnectorLock.acquire` (spec 1.8, step 2). */
export async function probeLocalAdminOverMesh(
  discovery: LocalAdminDiscovery,
  timeoutMs: number,
): Promise<LocalAdminProbeResult | null> {
  let mesh: Mesh | undefined;
  let finished = false;
  const work = (async (): Promise<LocalAdminProbeResult | null> => {
    const connected = await Mesh.connect(new Router(discovery.router_url), {
      token: discovery.admin_token,
      retry: false,
    });
    if (finished) {
      await connected.close().catch(() => undefined);
      return null;
    }
    mesh = connected;
    const status = await connected.unary<Record<string, never>, LocalAdminStatus>(
      "aa.v3.LocalAdmin",
      "status",
      {},
      { timeoutMs },
    );
    return {
      pid: status.pid,
      instance_nonce: status.instance_nonce,
      mode: status.host_mode,
      connector_version: status.connector_version,
      router_url: status.router_url,
      data_dir: status.data_dir,
    };
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.catch(() => null), timeout]);
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    void work.catch(() => undefined);
    if (mesh) await mesh.close().catch(() => undefined);
  }
}

export const PENDING_LOGIN_KV_KEY = "pending_login";
export const REMOTE_LOGOUT_SEQ_KV_KEY = "remote_logout_seq";

export interface PersistedDeviceCodePendingLogin {
  kind?: "device_code";
  serverUrl: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  accessLevel: LocalAdminAccessLevel;
  expiresAtMs: number;
  intervalSeconds: number;
}

export interface PersistedHandoffPendingLogin {
  kind: "handoff";
  serverUrl: string;
  userId: string;
  loginToken: string;
  requestSecret: string;
  accessLevel: LocalAdminAccessLevel;
  expiresAtMs: number;
  intervalSeconds: number;
}

export type PersistedPendingLogin = PersistedDeviceCodePendingLogin | PersistedHandoffPendingLogin;

type PendingLogin = PersistedPendingLogin & {
  settled: LocalAdminLoginState | null;
};

type Connection = LocalAdminStatus["connection"];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class ConnectorHost implements LocalAdminController, DeviceAdminController {
  readonly options: ConnectorHostOptions;
  readonly dataDir: string;
  readonly hostMode: LockHostMode;
  readonly connectorVersion: string;

  #started = false;
  #startInFlight: Promise<ConnectorReadyPayload> | null = null;
  #stopRequested = false;
  #stopping: Promise<void> | null = null;
  #startedAt = new Date().toISOString();
  #instanceNonce = randomUUID();

  #lock: ConnectorLock | null = null;
  #stateDb!: StateDb;
  #cacheDb!: CacheDb;
  #logStore!: LogStore;
  #sas!: SasPairingManager;
  #gate!: DeviceGate;
  #terminals!: TerminalManager;
  #previews!: PreviewManager;
  #agentConfig!: AgentConfigEngine;
  #cloud!: CloudClient;
  #hub!: MultiAgentAapHub;
  #router!: LocalRouterHost;
  #localMcp: LocalMcpHttpServer | null = null;
  #lanRouter: LanRouterHost | null = null;
  #lanBusinessMesh: Mesh | null = null;
  #lanBusinessServing: RunningServer | null = null;
  #lanGateway: LanGateway | null = null;
  #lanMdns: LanMdnsAdvertiser | null = null;
  #lanPeers!: LanPeerPool;
  #lanLastError: string | null = null;

  #localAdminService!: LocalAdminService;
  #deviceAdminService!: DeviceAdminService;
  #deviceService!: DeviceService;
  #businessServices: object[] = [];
  #lanBusinessServices: object[] = [];
  #unsubscribeHubRuntime: (() => void) | null = null;
  #releaseGlobalProxyAgents: (() => void) | null = null;
  #serviceFetch: typeof fetch | undefined;
  #appearanceSyncPromise: Promise<void> | null = null;
  #appearanceSyncRequested = false;
  #driveProgressInFlight = new Set<string>();

  /** `aa.v3.LocalAdmin` lives on its own Mesh for the whole host lifetime (never re-mounted). */
  #localAdminMesh: Mesh | null = null;
  #localAdminServing: RunningServer | null = null;
  /** The 7 business services follow the active instance id (machine id <-> device id). */
  #localBusinessMesh: Mesh | null = null;
  #localBusinessServing: RunningServer | null = null;
  #localInstanceId: string | null = null;
  #localGeneration = 0;

  #remoteMesh: Mesh | null = null;
  #remoteServing: RunningServer | null = null;
  #remoteProfileId: string | null = null;
  #remoteMode: DeviceMode | null = null;
  #remoteRetryTimer: NodeJS.Timeout | null = null;
  #remoteRetryDelay = REMOTE_RETRY_INITIAL_MS;
  #remoteLinkMonitor: NodeJS.Timeout | null = null;
  #remoteGeneration = 0;
  #presence: PresenceLoop | null = null;
  #routerToken: { token: string; expiresAtMs: number } | null = null;
  #pushCooldowns = new Map<string, number>();
  #pushSessionQueues = new Map<
    string,
    { running: boolean; inFlightType: SessionNotificationEvent["eventType"] | null; pending: SessionNotificationEvent[] }
  >();
  #pushMethodMissingLogged = false;
  #pushServerRejectsActorRole = false;
  #pushServerRejectsLiveActivityEvents = false;

  #connection: Connection = "offline";
  #lastError: string | null = null;
  #pendingLogin: PendingLogin | null = null;
  #loginWatchAborts = new Set<AbortController>();
  #statusListeners = new Set<(s: LocalAdminStatus) => void>();
  #hostUpdateWatchers = new Set<(cmd: LocalAdminHostUpdateCommand) => void>();
  #hostUpdateState: DeviceRemoteUpdateState | null = null;
  #hostUpdateStateWaiters = new Set<() => void>();
  #pendingUpdateInstallTimer: NodeJS.Timeout | null = null;
  #adminToken = "";
  #readyPayload: ConnectorReadyPayload | null = null;
  #mutex: Promise<unknown> = Promise.resolve();

  constructor(options: ConnectorHostOptions) {
    this.options = options;
    this.dataDir = options.dataDir;
    this.hostMode = options.mode ?? "cli";
    this.connectorVersion = options.connectorVersion ?? CONNECTOR_VERSION;
  }

  // ── accessors (tests, hosts) ───────────────────────────────────────────────────────────────────────────────────

  get stateDb(): StateDb {
    return this.#stateDb;
  }
  get cacheDb(): CacheDb {
    return this.#cacheDb;
  }
  get hub(): MultiAgentAapHub {
    return this.#hub;
  }
  get gate(): DeviceGate {
    return this.#gate;
  }
  get sas(): SasPairingManager {
    return this.#sas;
  }
  get logStore(): LogStore {
    return this.#logStore;
  }
  get localRouter(): LocalRouterHost {
    return this.#router;
  }
  get ready(): ConnectorReadyPayload {
    if (!this.#readyPayload) throw new Error("ConnectorHost is not started");
    return this.#readyPayload;
  }
  get instanceNonce(): string {
    return this.#lock?.instanceNonce ?? this.#instanceNonce;
  }
  get remoteConnected(): boolean {
    if (this.#remoteServing === null) return false;
    const server = (this.#remoteServing as { server?: { routerConnected?: boolean } }).server;
    if (typeof server?.routerConnected === "boolean") {
      return server.routerConnected;
    }
    return true;
  }

  #log(level: "info" | "warn", message: string, fields?: Record<string, unknown>): void {
    this.#logStore.log(level, "connector", message, fields);
  }

  // ── serialization of state-changing operations ─────────────────────────────────────────────────────────────────

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mutex.then(fn, fn);
    this.#mutex = run.catch(() => undefined);
    return run;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────────────────────────────────────────

  async start(): Promise<ConnectorReadyPayload> {
    if (this.#started) return this.ready;
    if (this.#startInFlight) return this.#startInFlight;
    if (this.#stopRequested) {
      throw new Error("ConnectorHost was stopped before start completed");
    }
    this.#started = true;
    const checkNotStopped = () => {
      if (this.#stopRequested) {
        throw new Error("ConnectorHost was stopped while starting");
      }
    };
    const run = (async (): Promise<ConnectorReadyPayload> => {
      try {
        if (!this.options.skipLock) {
          this.#lock = await ConnectorLock.acquire({
            dataDir: this.dataDir,
            mode: this.hostMode,
            connectorVersion: this.connectorVersion,
            probeLocalAdmin: probeLocalAdminOverMesh,
          });
          checkNotStopped();
        }

        this.#stateDb = new StateDb(this.dataDir);
        const savedPending = this.#stateDb.getKv<PersistedPendingLogin>(PENDING_LOGIN_KV_KEY);
        if (savedPending && typeof savedPending.expiresAtMs === "number" && Number.isFinite(savedPending.expiresAtMs)) {
          if (savedPending.expiresAtMs > Date.now()) {
            this.#pendingLogin = { ...savedPending, settled: null };
          } else {
            this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
          }
        } else if (savedPending) {
          this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
        }
        this.#cacheDb = new CacheDb(this.dataDir);
        this.#logStore = new LogStore(this.dataDir, {
          stderrEcho: this.hostMode === "cli",
          asyncWrite: true,
        });
        this.#serviceFetch =
          this.options.fetchImpl ??
          createProxyFetch(() => this.#stateDb.getSettings().serviceProxy);
        const shouldInstallGlobalProxy =
          this.options.enableGlobalProxyAgents === true ||
          (!this.options.fetchImpl && !this.options.buildRemoteMesh);
        if (shouldInstallGlobalProxy) {
          this.#releaseGlobalProxyAgents = installGlobalServiceProxyAgents(
            () => this.#stateDb.getSettings().serviceProxy,
          );
        }
        this.#cloud = this.options.cloudClient ?? new CloudClient({ fetchImpl: this.#serviceFetch });
        this.#agentConfig = new AgentConfigEngine({
          dataDir: this.dataDir,
          ...(this.options.agentConfigOptions ?? {}),
        });
        this.#sas = new SasPairingManager({ stateDb: this.#stateDb, ...(this.options.sasOptions ?? {}) });
        this.#gate = new DeviceGate({ stateDb: this.#stateDb });
        this.#terminals = new TerminalManager();
        this.#previews = new PreviewManager({
          controlApi: this.#cloud.createPreviewControlApi(() => this.#cloudCredentials()),
          logStore: this.#logStore,
          dataDir: this.dataDir,
          getProxyUrl: async (frpHost, frpPort) => {
            const cfg = this.#stateDb.getSettings().serviceProxy;
            const sys =
              cfg.mode === "system"
                ? await detectSystemProxy().catch(() => ({
                    httpUrl: null,
                    httpsUrl: null,
                    socksUrl: null,
                    noProxy: null,
                    source: "none" as const,
                  }))
                : { httpUrl: null, httpsUrl: null, socksUrl: null, noProxy: null, source: "none" as const };
            return resolveFrpcProxyUrl(cfg, frpHost, frpPort, sys);
          },
          ...(this.options.frpcRunner ? { frpcRunner: this.options.frpcRunner } : {}),
        });
        this.#hub = new MultiAgentAapHub({
          stateDb: this.#stateDb,
          cacheDb: this.#cacheDb,
          dataDir: this.dataDir,
          logStore: this.#logStore,
          agentConfig: this.#agentConfig,
          catalog: AGENT_CATALOG,
          onSessionNotification: (event) => {
            this.#enqueueSessionNotification(event);
          },
          onProjectsChanged: () => {
            this.#deviceService?.notifyProjectsChanged();
            this.#presence?.reportNow();
          },
          ...(this.options.agentHandlerFactory ? { handlerFactory: this.options.agentHandlerFactory } : {}),
          ...(this.options.hubOptions ?? {}),
        });

        this.#lanPeers = new LanPeerPool({
          stateDb: this.#stateDb,
          getClientIdentity: () => this.#stateDb.getOrCreateLanClientIdentity(),
          getSelfDeviceIds: () => {
            const ids = new Set<string>([
              this.#stateDb.getMachineId(),
              this.#stateDb.getOrCreateLanIdentity().deviceId,
            ]);
            const activeCloudId = this.#activeProfile()?.binding?.deviceId;
            if (activeCloudId) ids.add(activeCloudId);
            return ids;
          },
          getSelfE2EPublicKey: () => this.#stateDb.getOrCreateLanIdentity().e2ePublicKey,
          getSelfLanDeviceId: () => this.#stateDb.getOrCreateLanIdentity().deviceId,
          getSelfDeviceName: () => this.#activeDeviceName(),
          getDefaultClientLabel: () => this.#activeDeviceName(),
          onPeerChanged: () => {
            this.#deviceService?.notifySettingsChanged();
            this.#emitStatus();
          },
          onLog: (level, message, fields) => this.#log(level, message, fields),
        });

        this.#buildServices();

        this.#localMcp = new LocalMcpHttpServer({
          dataDir: this.dataDir,
          connectorVersion: this.connectorVersion,
          stateDb: this.#stateDb,
          hub: this.#hub,
          terminals: this.#terminals,
          getDeviceId: () => this.#activeInstanceId(),
          getDeviceName: () => this.#activeDeviceName(),
          getMode: () => this.#activeProfile()?.binding?.mode ?? null,
          isMcpAllowed: () => this.#effectiveAllowLocalMcp(),
          getToken: () => this.#stateDb.getOrCreateLocalMcpToken(),
          httpCorsOrigins: this.options.httpCorsOrigins ?? ["app://aa"],
          preferredPort: this.#resolveLocalMcpPort(),
          onLog: (level, message, fields) => this.#log(level, message, fields),
        });

        this.#router = new LocalRouterHost({
          dataDir: this.dataDir,
          ...(this.options.host ? { host: this.options.host } : {}),
          ...(this.options.port !== undefined ? { port: this.options.port } : {}),
          ...(this.options.routerBinaryPath ? { binaryPath: this.options.routerBinaryPath } : {}),
          httpCorsOrigins: this.options.httpCorsOrigins ?? ["app://aa"],
        });
        await this.#router.start();
        checkNotStopped();
        await this.#mountLocalAdmin();
        checkNotStopped();
        await this.#mountLocalBusiness();
        checkNotStopped();

        this.#hub.start();
        let lastPresenceRuntimes = this.#hub.getPresenceSummary().runtimes.join(",");
        this.#unsubscribeHubRuntime = this.#hub.subscribeRuntime(() => {
          const nextRuntimes = this.#hub.getPresenceSummary().runtimes.join(",");
          if (nextRuntimes !== lastPresenceRuntimes) {
            lastPresenceRuntimes = nextRuntimes;
            this.#presence?.reportNow();
          }
        });
        await this.#syncLocalMcpServer();
        checkNotStopped();
        if (this.#stateDb.getLanSettings().enabled) {
          await this.#startLanRuntime().catch((err) => {
            this.#lanLastError = err instanceof Error ? err.message : String(err);
            this.#log("warn", "LAN service failed to start on boot", { error: this.#lanLastError });
          });
          checkNotStopped();
        }

        const admin = await this.#router.issueAdminToken(ADMIN_TOKEN_TTL_SECONDS);
        checkNotStopped();
        this.#adminToken = admin.token;
        const tunnel = await this.#router.openLocalTunnel({
          instanceId: this.#activeInstanceId(),
          ttlSeconds: LOCAL_TUNNEL_TTL_SECONDS,
          principal: "desktop",
        });
        checkNotStopped();
        this.#lock?.writeLocalAdminDiscovery({
          routerUrl: this.#router.url,
          httpUrl: this.#router.httpUrl,
          adminToken: admin.token,
        });

        this.#readyPayload = this.#buildReady(tunnel.credential, tunnel.expires_at_unix_ms);
        this.#log("info", "connector ready", { mode: this.hostMode });

        void this.#maybeAutoConnectRemote();
        return this.#readyPayload;
      } catch (error) {
        this.#stopRequested = true;
        await this.#doStop().catch(() => undefined);
        throw error;
      } finally {
        this.#startInFlight = null;
      }
    })();
    this.#startInFlight = run;
    return run;
  }

  #buildReady(credential: string, expiresAtUnixMs: number): ConnectorReadyPayload {
    const profile = this.#activeProfile();
    return {
      v: 1,
      event: "ready",
      router_url: this.#router.url,
      http_url: this.#router.httpUrl,
      admin_token: this.#adminToken,
      local_tunnel: {
        credential,
        device_id: this.#activeInstanceId(),
        expires_at: new Date(expiresAtUnixMs).toISOString(),
      },
      logged_in: Boolean(profile?.auth),
      online: this.remoteConnected,
      mode: profile?.binding?.mode ?? null,
      e2e_public_key: profile?.binding?.e2ePublicKey ?? null,
      connector_version: this.connectorVersion,
      data_dir: this.dataDir,
    };
  }

  /** Idempotent graceful teardown (reverse order of start). */
  stop(): Promise<void> {
    this.#stopRequested = true;
    this.#stopping ??= (async () => {
      if (this.#startInFlight) {
        await this.#startInFlight.catch(() => undefined);
      }
      await this.#doStop();
    })();
    return this.#stopping;
  }

  async #doStop(): Promise<void> {
    if (!this.#started) return;
    const quiet = async (fn: () => unknown) => {
      try {
        await fn();
      } catch {
        // best-effort teardown
      }
    };
    for (const ac of [...this.#loginWatchAborts]) {
      ac.abort();
    }
    this.#loginWatchAborts.clear();
    if (this.#remoteRetryTimer) clearTimeout(this.#remoteRetryTimer);
    this.#remoteRetryTimer = null;
    if (this.#remoteLinkMonitor) clearInterval(this.#remoteLinkMonitor);
    this.#remoteLinkMonitor = null;
    if (this.#pendingUpdateInstallTimer) clearTimeout(this.#pendingUpdateInstallTimer);
    this.#pendingUpdateInstallTimer = null;
    this.#hostUpdateWatchers.clear();
    this.#hostUpdateState = null;
    for (const wake of [...this.#hostUpdateStateWaiters]) wake();
    this.#hostUpdateStateWaiters.clear();
    this.#remoteGeneration += 1;
    this.#localGeneration += 1;
    await quiet(() => this.#disconnectRemoteInternal());
    // Let any in-flight state-changing operation bail out before the routers go away.
    await quiet(() => this.#mutex);
    await quiet(() => this.#appearanceSyncPromise);
    await quiet(() => this.#disconnectRemoteInternal());
    await quiet(() => this.#stopLanRuntime());
    await quiet(() => this.#lanPeers?.dispose());
    await quiet(() => this.#localMcp?.stop());
    this.#unsubscribeHubRuntime?.();
    this.#unsubscribeHubRuntime = null;
    this.#releaseGlobalProxyAgents?.();
    this.#releaseGlobalProxyAgents = null;
    await quiet(() => this.#previews?.disposeAll());
    await quiet(() => this.#terminals?.disposeAll());
    await quiet(() => this.#hub?.dispose());
    await quiet(() => this.#unmountLocalBusiness());
    await quiet(() => this.#unmountLocalAdmin());
    await quiet(() => this.#router?.stop());
    await quiet(() => this.#gate?.dispose());
    await quiet(() => this.#sas?.dispose());
    await quiet(() => this.#logStore?.flush());
    await quiet(() => this.#cacheDb?.close());
    await quiet(() => this.#stateDb?.close());
    this.#lock?.release();
    this.#statusListeners.clear();
  }

  // ── service wiring ─────────────────────────────────────────────────────────────────────────────────────────────

  #resolveCaller = (ctx: Parameters<DeviceGate["getCaller"]>[0]): CallerIdentity =>
    this.#gate.getCaller(ctx) ?? getCurrentCaller() ?? this.#gate.resolveCaller("remote", ctx);

  #buildServices(): void {
    const resolveCaller = this.#resolveCaller;
    const [aapAgents, aapSessions] = createAapMeshServices(this.#hub);
    const agents = new AgentsService({
      hub: this.#hub,
      stateDb: this.#stateDb,
      cacheDb: this.#cacheDb,
      catalog: AGENT_CATALOG,
      agentConfig: this.#agentConfig,
      resolveCaller,
    });
    const terminals = new TerminalsService({ terminals: this.#terminals, stateDb: this.#stateDb, resolveCaller });
    const device = new DeviceService({
      stateDb: this.#stateDb,
      dataDir: this.dataDir,
      connectorVersion: this.connectorVersion,
      ...(this.options.deviceName ? { deviceName: this.options.deviceName } : {}),
      resolveCaller,
      onRevokeClient: (clientPubKey, profileId) => {
        this.#gate.revokeClient(profileId, clientPubKey);
      },
      onSessionMetaChanged: (sessionId) => this.#hub.notifySessionMetaChanged(sessionId),
      onSessionArchive: async (sessionId, archived, alsoAgent) => {
        await this.#hub.archiveSession({ session_id: sessionId, archived, also_agent: alsoAgent });
      },
      onSessionRename: async (sessionId, title, alsoAgent) => {
        await this.#hub.renameSession({ session_id: sessionId, title, also_agent: alsoAgent }, {});
      },
      onExportSessionContext: (request, deviceName, ctx) =>
        this.#hub.exportSessionContext(request, deviceName, ctx),
      onSettingsChanged: (changed) => {
        if (changed?.deviceNameChanged && this.#stateDb.getSettings().deviceName === null) {
          const fallbackName = resolveOnlineDeviceName({
            optionDeviceName: this.options.deviceName,
          });
          const profile = this.#activeProfile();
          if (profile?.binding && profile.binding.deviceName !== fallbackName) {
            this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
              ...profile.binding,
              deviceName: fallbackName,
            });
          }
          this.#stateDb.markPendingCloudAppearanceSync({ name: true });
        }
        this.#localMcp?.refreshDiscovery();
        if (changed?.deviceNameChanged || changed?.deviceColorChanged) {
          void this.#syncAppearanceToCloud();
          this.#lanMdns?.announce(120);
        }
        this.#presence?.reportNow();
        this.#emitStatus();
      },
      onProjectsChanged: () => {
        this.#presence?.reportNow();
      },
      getRemoteUpdateState: () => this.getHostUpdateState(),
      onRemoteUpdateCommand: (action) => this.#dispatchHostUpdateCommand(action),
      onDriveUploadProgress: (ev) => {
        this.#reportDriveUploadProgress(ev);
      },
      lanPeers: this.#lanPeers,
      getLanEndpoints: () => this.#advertisedLanEndpoints(),
      ...(this.#serviceFetch ? { fetchImpl: this.#serviceFetch } : {}),
    });
    this.#deviceService = device;
    const logs = new LogsService({ logStore: this.#logStore, resolveCaller });
    const previews = new PreviewsService({
      previews: this.#previews,
      resolveCaller,
      getExcludedPorts: () => this.#internalListeningPorts(),
    });
    this.#businessServices = [aapAgents, aapSessions, agents, terminals, device, logs, previews];
    // LanMesh never exposes cloud FRP Previews, LocalAdmin, or DeviceAdmin.
    this.#lanBusinessServices = [aapAgents, aapSessions, agents, terminals, device, logs];

    this.#localAdminService = new LocalAdminService({
      controller: this,
      resolveCaller: (ctx) => this.#gate.getCaller(ctx) ?? getCurrentCaller() ?? this.#gate.resolveCaller("local", ctx),
    });
    this.#deviceAdminService = new DeviceAdminService({
      pairing: this.#sas,
      controller: this,
      connectorVersion: this.connectorVersion,
      resolveCaller: (ctx) => this.#gate.getCaller(ctx) ?? getCurrentCaller() ?? this.#gate.resolveCaller("remote", ctx),
    });
  }

  // ── LocalMesh ──────────────────────────────────────────────────────────────────────────────────────────────────

  #activeInstanceId(): string {
    return this.#activeProfile()?.binding?.deviceId ?? this.#stateDb.getMachineId();
  }

  #activeDeviceName(): string {
    return resolveOnlineDeviceName({
      localDeviceName: this.#stateDb.getSettings().deviceName,
      bindingDeviceName: this.#activeProfile()?.binding?.deviceName,
      optionDeviceName: this.options.deviceName,
    });
  }

  #reportDriveUploadProgress(event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }): void {
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    if (!profile || !binding?.deviceSecret) return;
    if (this.#driveProgressInFlight.has(event.fileId)) return;
    this.#driveProgressInFlight.add(event.fileId);
    void this.#cloud
      .reportDriveUploadProgress(profile.serverUrl, {
        deviceId: binding.deviceId,
        deviceSecret: binding.deviceSecret,
        fileId: event.fileId,
        phase: "uploading",
        transferredBytes: event.transferredBytes,
        totalBytes: event.totalBytes,
        bytesPerSecond: event.bytesPerSecond,
      })
      .catch((err) => {
        this.#logStore?.log("debug", "drive", `progress report skipped for ${event.fileId}: ${String(err)}`);
      })
      .finally(() => {
        this.#driveProgressInFlight.delete(event.fileId);
      });
  }

  #effectiveAllowLocalMcp(): boolean {
    return this.#stateDb.getEffectiveAllowLocalMcp(this.#activeProfile()?.binding ?? null);
  }

  #effectiveAllowCloudMcp(): boolean {
    return this.#stateDb.getEffectiveAllowCloudMcp(this.#activeProfile()?.binding ?? null);
  }

  #effectiveAllowMcp(): boolean {
    return this.#stateDb.getEffectiveAllowMcp(this.#activeProfile()?.binding ?? null);
  }

  #internalListeningPorts(): number[] {
    const ports: number[] = [];
    const urls = [
      (this.#router as LocalRouterHost | undefined)?.url,
      (this.#router as LocalRouterHost | undefined)?.httpUrl,
      this.#localMcp?.url,
    ];
    for (const raw of urls) {
      if (!raw) continue;
      try {
        const parsed = new URL(raw);
        if (parsed.port) {
          const n = Number.parseInt(parsed.port, 10);
          if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.push(n);
        }
      } catch {
        // ignore unparseable URLs
      }
    }
    if (this.#lanGateway?.port) ports.push(this.#lanGateway.port);
    if (this.#lanRouter?.isRunning) ports.push(this.#lanRouter.internalPort);
    return ports;
  }

  #resolveLocalMcpPort(): number {
    if (this.options.mcpPort !== undefined) return this.options.mcpPort;
    if (this.options.skipLock || this.options.port !== undefined) return 0;
    const rawEnv = process.env.AA_LOCAL_MCP_PORT?.trim();
    if (rawEnv) {
      const parsed = Number.parseInt(rawEnv, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) return parsed;
    }
    return DEFAULT_LOCAL_MCP_PORT;
  }

  async #syncLocalMcpServer(): Promise<void> {
    if (!this.#localMcp) return;
    if (!this.#stopping && this.#effectiveAllowLocalMcp()) {
      await this.#localMcp.start();
    } else {
      await this.#localMcp.stop();
    }
  }

  #buildLocalMcpConfig(): LocalAdminLocalMcpConfig {
    const allowLocalMcp = this.#effectiveAllowLocalMcp();
    const mode = this.#activeProfile()?.binding?.mode ?? null;
    const defaultDir = resolveDataDir();
    const extraDirArgs = path.resolve(this.dataDir) !== path.resolve(defaultDir) ? ["--data-dir", this.dataDir] : [];
    const argvEntry = process.argv[1] ? path.resolve(process.argv[1]) : "";
    const hasScriptEntry = /\.(?:[cm]?js)$/i.test(argvEntry);
    const stdioCommand = hasScriptEntry ? process.execPath : "anywhere-cli";
    const stdioArgs = hasScriptEntry
      ? [argvEntry, "mcp", "serve", ...extraDirArgs]
      : ["mcp", "serve", ...extraDirArgs];
    const stdioEnv: Record<string, string> =
      hasScriptEntry && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};

    return {
      allow_mcp: allowLocalMcp,
      mode,
      url: allowLocalMcp ? (this.#localMcp?.url ?? null) : null,
      token: allowLocalMcp ? this.#stateDb.getOrCreateLocalMcpToken() : null,
      data_dir: this.dataDir,
      stdio_command: stdioCommand,
      stdio_args: stdioArgs,
      stdio_env: stdioEnv,
    };
  }

  async #mountLocalAdmin(): Promise<void> {
    const mesh = new Mesh(new Router(this.#router.url), { credentials: this.#router.localServerCredentials() });
    const instanceId = `local-admin-${this.instanceNonce}`;
    mesh.mount(this.#localAdminService, {
      instanceId,
      accessLog: false,
      strict: true,
      interceptors: [this.#gate.createLocalInterceptor()],
    });
    const serving = await mesh.startServing({ instanceId, accessLog: false, strict: true });
    this.#localAdminMesh = mesh;
    this.#localAdminServing = serving;
  }

  async #unmountLocalAdmin(): Promise<void> {
    const serving = this.#localAdminServing;
    const mesh = this.#localAdminMesh;
    this.#localAdminServing = null;
    this.#localAdminMesh = null;
    await serving?.close({ drain: false }).catch(() => undefined);
    await mesh?.close().catch(() => undefined);
  }

  async #mountLocalBusiness(): Promise<void> {
    const generation = ++this.#localGeneration;
    const instanceId = this.#activeInstanceId();
    const mesh = new Mesh(new Router(this.#router.url), { credentials: this.#router.localServerCredentials() });
    mesh.mount(...this.#businessServices, {
      instanceId,
      accessLog: false,
      strict: true,
      acceptTunnels: true,
      interceptors: [this.#gate.createLocalInterceptor()],
    });
    const serving = await mesh.startServing({ instanceId, accessLog: false, strict: true });
    if (this.#stopping || generation !== this.#localGeneration) {
      await serving.close({ drain: false }).catch(() => undefined);
      await mesh.close().catch(() => undefined);
      return;
    }
    this.#localBusinessServing = serving;
    this.#localBusinessMesh = mesh;
    this.#localInstanceId = instanceId;
  }

  async #unmountLocalBusiness(): Promise<void> {
    const serving = this.#localBusinessServing;
    const mesh = this.#localBusinessMesh;
    this.#localBusinessServing = null;
    this.#localBusinessMesh = null;
    this.#localInstanceId = null;
    await serving?.close({ drain: false }).catch(() => undefined);
    await mesh?.close().catch(() => undefined);
  }

  /** The business instance id follows the active profile's device id; re-mount only the business mesh when it changes. */
  async #syncLocalInstance(): Promise<void> {
    if (this.#stopping || this.#localInstanceId === this.#activeInstanceId()) return;
    await this.#unmountLocalBusiness();
    await this.#mountLocalBusiness();
  }

  // ── profile helpers ────────────────────────────────────────────────────────────────────────────────────────────

  #activeProfile(): ProfileRecord | null {
    const id = this.#stateDb.getActiveProfileId();
    return id ? this.#stateDb.getProfile(id) : null;
  }

  #requireProfile(): ProfileRecord {
    const profile = this.#activeProfile();
    if (!profile) {
      throw new MeshCallError("failed_precondition", "No active profile (log in first)", {
        retryable: false,
        details: { reason: "no_active_profile" },
      });
    }
    return profile;
  }

  #cloudCredentials(): { serverUrl: string; accessToken: string; deviceId?: string } | null {
    const profile = this.#activeProfile();
    if (!profile?.auth) return null;
    return {
      serverUrl: profile.serverUrl,
      accessToken: profile.auth.accessToken,
      ...(profile.binding ? { deviceId: profile.binding.deviceId } : {}),
    };
  }

  /** Returns the profile with a fresh access token (refreshing it when it is about to expire). */
  async #freshAuth(profile: ProfileRecord, minValidityMs: number = ACCESS_TOKEN_REFRESH_MARGIN_MS): Promise<ProfileRecord> {
    const auth = profile.auth;
    if (!auth) {
      throw new MeshCallError("unauthenticated", "Not logged in", { retryable: false, details: { reason: "not_logged_in" } });
    }
    const expiresAt = auth.expiresAt ? Date.parse(auth.expiresAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > minValidityMs) return profile;
    if (!auth.refreshToken) {
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
        this.#stateDb.clearProfileAuth(profile.profileId);
        this.#emitStatus();
        throw new MeshCallError("unauthenticated", "Session expired; please sign in again", {
          retryable: false,
          details: { reason: "session_expired" },
        });
      }
      return profile;
    }
    let tokens;
    try {
      tokens = await this.#cloud.refreshAccessToken(profile.serverUrl, auth.refreshToken, auth.accessLevel);
    } catch (err) {
      if (err instanceof CloudHttpError && (err.status === 401 || err.status === 403)) {
        // Clear invalidated credentials immediately so Desktop SSO / background callers stop spamming /auth/refresh 401.
        this.#log("warn", "refresh token rejected by control plane; clearing stored auth", {
          status: err.status,
          profile_id: profile.profileId,
        });
        this.#stateDb.clearProfileAuth(profile.profileId);
        this.#emitStatus();
        throw new MeshCallError("unauthenticated", "Session expired; please sign in again", {
          retryable: false,
          details: { reason: "session_expired" },
        });
      }
      throw err;
    }
    return this.#stateDb.upsertProfileAuth(profile.profileId, profile.serverUrl, profile.userId, {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? auth.refreshToken,
      accessLevel: tokens.accessLevel ?? auth.accessLevel,
      ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
      user: tokens.user ?? auth.user,
    });
  }

  // ── status ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #emitStatus(): void {
    if (this.#statusListeners.size === 0) return;
    const status = this.#statusSync();
    for (const listener of [...this.#statusListeners]) {
      try {
        listener(status);
      } catch {
        // isolate listeners
      }
    }
  }

  #setConnection(connection: Connection, error: string | null = null): void {
    this.#connection = connection;
    this.#lastError = error;
    this.#emitStatus();
  }

  #getRemoteLogoutSeq(): number {
    const raw = this.#stateDb.getKv<number>(REMOTE_LOGOUT_SEQ_KV_KEY);
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  }

  #bumpRemoteLogoutSeq(): number {
    const next = this.#getRemoteLogoutSeq() + 1;
    this.#stateDb.setKv(REMOTE_LOGOUT_SEQ_KV_KEY, next);
    return next;
  }

  #statusSync(): LocalAdminStatus {
    const profile = this.#activeProfile();
    const binding = profile?.binding ?? null;
    return {
      pid: process.pid,
      instance_nonce: this.instanceNonce,
      host_mode: this.hostMode,
      connector_version: this.connectorVersion,
      data_dir: this.dataDir,
      started_at: this.#startedAt,
      router_url: this.#router.url,
      http_url: this.#router.httpUrl,
      logged_in: Boolean(profile?.auth),
      online: this.remoteConnected,
      mode: binding?.mode ?? null,
      needs_enrollment_choice: Boolean(profile?.auth) && !binding,
      active_profile_id: profile?.profileId ?? null,
      server_url: profile?.serverUrl ?? null,
      user: profile?.auth ? { id: profile.userId, ...(profile.auth.user.email ? { email: profile.auth.user.email } : {}), ...(profile.auth.user.name ? { name: profile.auth.user.name } : {}) } : null,
      device_id: binding?.deviceId ?? null,
      device_name: this.#activeDeviceName(),
      device_color: this.#stateDb.getSettings().deviceColor,
      allow_mcp: this.#effectiveAllowMcp(),
      allow_local_mcp: this.#effectiveAllowLocalMcp(),
      allow_cloud_mcp: this.#effectiveAllowCloudMcp(),
      mcp_url: this.#localMcp?.url ?? null,
      e2e_public_key: binding?.e2ePublicKey ?? null,
      connection: this.#connection,
      last_error: this.#lastError,
      remote_logout_seq: this.#getRemoteLogoutSeq(),
      lan_enabled: this.#stateDb.getLanSettings().enabled,
      lan_running: this.#lanGateway?.isRunning ?? false,
      lan_port: this.#lanGateway?.port ?? null,
      lan_device_id: this.#stateDb.getOrCreateLanIdentity().deviceId,
    } as LocalAdminStatus;
  }

  getStatus(): LocalAdminStatus {
    return this.#statusSync();
  }

  subscribeStatus(listener: (status: LocalAdminStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => {
      this.#statusListeners.delete(listener);
    };
  }

  async shutdown(reason?: string): Promise<void> {
    if (this.options.onShutdownRequested) {
      await this.options.onShutdownRequested(reason);
      return;
    }
    await this.stop();
  }

  // ── account ────────────────────────────────────────────────────────────────────────────────────────────────────

  #authStatusSync(): LocalAdminAuthStatus {
    const profile = this.#activeProfile();
    const pending = this.#pendingLogin;
    return {
      logged_in: Boolean(profile?.auth),
      profile_id: profile?.profileId ?? null,
      server_url: profile?.serverUrl ?? null,
      user: profile?.auth ? { id: profile.userId, ...(profile.auth.user.email ? { email: profile.auth.user.email } : {}), ...(profile.auth.user.name ? { name: profile.auth.user.name } : {}) } : null,
      access_level: profile?.auth?.accessLevel ?? null,
      expires_at: profile?.auth?.expiresAt ?? null,
      needs_enrollment_choice: Boolean(profile?.auth) && !profile?.binding,
      pending_login:
        pending && pending.kind !== "handoff" && pending.expiresAtMs > Date.now()
          ? {
              server_url: pending.serverUrl,
              user_code: pending.userCode,
              verification_uri: pending.verificationUri,
              verification_uri_complete: pending.verificationUriComplete,
              access_level: pending.accessLevel,
              expires_at: new Date(pending.expiresAtMs).toISOString(),
            }
          : null,
    } as LocalAdminAuthStatus;
  }

  getAuthStatus(): LocalAdminAuthStatus {
    return this.#authStatusSync();
  }

  async loginStart(input: { serverUrl?: string; accessLevel: LocalAdminAccessLevel }): Promise<LocalAdminLoginStart> {
    return this.#exclusive(async () => {
      const rawServer =
        input.serverUrl !== undefined
          ? input.serverUrl
          : (this.#activeProfile()?.serverUrl ||
              this.options.defaultServerUrl ||
              process.env.AA_SERVER_URL?.trim() ||
              DEFAULT_CLOUD_SERVER_URL);
      let serverUrl = normalizeCliServerUrl(rawServer);
      if (serverUrl === "") {
        throw new InvalidArgumentError("server_url is required (no active profile or default server configured)", {
          details: { reason: "server_url_required" },
        });
      }
      const clientName = resolveOnlineDeviceName({
        localDeviceName: this.#stateDb.getSettings().deviceName,
        optionDeviceName: this.options.deviceName,
        bindingDeviceName: this.#activeProfile()?.binding?.deviceName,
      });
      let started;
      try {
        started = await this.#cloud.startDeviceLogin(serverUrl, {
          accessLevel: input.accessLevel,
          clientName,
        });
      } catch (err) {
        // Single-domain deployments expose the control API at `/api/control`; transparently retry
        // once when a bare root origin answers 404, 405, or non-JSON SPA HTML.
        const fallbackUrl = bareOriginControlFallback(serverUrl);
        const shouldRetryWithControlPrefix =
          fallbackUrl !== null &&
          err instanceof CloudHttpError &&
          (err.status === 404 ||
            err.status === 405 ||
            (err.status === 502 && err.message.includes("answered without device_code")));
        if (shouldRetryWithControlPrefix && fallbackUrl) {
          try {
            started = await this.#cloud.startDeviceLogin(fallbackUrl, {
              accessLevel: input.accessLevel,
              clientName,
            });
            serverUrl = fallbackUrl;
          } catch (retryErr) {
            throw classifyLoginError(retryErr);
          }
        } else {
          throw classifyLoginError(err);
        }
      }
      // Abort any stale login watchers from previous attempts so they do not multiply /auth/device/poll traffic.
      for (const ac of [...this.#loginWatchAborts]) {
        ac.abort();
      }
      this.#loginWatchAborts.clear();

      const parsedExpiresAt = Date.parse(started.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExpiresAt)
        ? parsedExpiresAt
        : Date.now() + 10 * 60_000;
      const persisted: PersistedPendingLogin = {
        serverUrl,
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        verificationUriComplete: started.verificationUriComplete ?? null,
        accessLevel: input.accessLevel,
        expiresAtMs,
        intervalSeconds: started.intervalSeconds,
      };
      this.#pendingLogin = { ...persisted, settled: null };
      this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
      this.#emitStatus();
      return {
        server_url: serverUrl,
        user_code: started.userCode,
        verification_uri: started.verificationUri,
        verification_uri_complete: started.verificationUriComplete ?? null,
        access_level: input.accessLevel,
        expires_at: new Date(expiresAtMs).toISOString(),
        interval_seconds: started.intervalSeconds,
      };
    });
  }

  async loginHandoffStart(input: {
    serverUrl: string;
    userId: string;
    loginToken: string;
  }): Promise<LocalAdminLoginHandoffStart> {
    return this.#exclusive(async () => {
      let serverUrl = normalizeCliServerUrl(input.serverUrl);
      if (serverUrl === "") {
        throw new InvalidArgumentError("server_url is required", {
          details: { field: "server_url", reason: "server_url_required" },
        });
      }
      const deviceName = resolveOnlineDeviceName({
        localDeviceName: this.#stateDb.getSettings().deviceName,
        optionDeviceName: this.options.deviceName,
        bindingDeviceName: this.#activeProfile()?.binding?.deviceName,
      });
      let claimed;
      try {
        claimed = await this.#cloud.requestHandoffLogin(serverUrl, {
          userId: input.userId,
          loginToken: input.loginToken,
          deviceName,
          clientPlatform: "desktop",
        });
      } catch (err) {
        const fallbackUrl = bareOriginControlFallback(serverUrl);
        const shouldRetryWithControlPrefix =
          fallbackUrl !== null &&
          err instanceof CloudHttpError &&
          (err.status === 404 ||
            err.status === 405 ||
            (err.status === 502 && err.message.includes("answered without request_secret")));
        if (shouldRetryWithControlPrefix && fallbackUrl) {
          try {
            claimed = await this.#cloud.requestHandoffLogin(fallbackUrl, {
              userId: input.userId,
              loginToken: input.loginToken,
              deviceName,
              clientPlatform: "desktop",
            });
            serverUrl = fallbackUrl;
          } catch (retryErr) {
            throw classifyLoginError(retryErr);
          }
        } else {
          throw classifyLoginError(err);
        }
      }

      for (const ac of [...this.#loginWatchAborts]) {
        ac.abort();
      }
      this.#loginWatchAborts.clear();

      const parsedExpiresAt = Date.parse(claimed.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExpiresAt) ? parsedExpiresAt : Date.now() + 5 * 60_000;
      const persisted: PersistedHandoffPendingLogin = {
        kind: "handoff",
        serverUrl,
        userId: input.userId,
        loginToken: input.loginToken,
        requestSecret: claimed.requestSecret,
        accessLevel: "full",
        expiresAtMs,
        intervalSeconds: 2,
      };
      this.#pendingLogin = { ...persisted, settled: null };
      this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
      this.#emitStatus();

      const status =
        claimed.status === "approved" || claimed.status === "rejected" || claimed.status === "expired"
          ? claimed.status
          : "pending_web_confirm";
      return {
        server_url: serverUrl,
        user_id: input.userId,
        status,
        expires_at: new Date(expiresAtMs).toISOString(),
        interval_seconds: persisted.intervalSeconds,
      };
    });
  }

  async #finalizeApprovedLogin(
    serverUrl: string,
    tokens: {
      accessToken: string;
      refreshToken?: string;
      accessLevel?: LocalAdminAccessLevel;
      expiresAt?: string;
      user: { id: string; email?: string; name?: string };
    },
    fallbackAccessLevel: LocalAdminAccessLevel,
  ): Promise<LocalAdminLoginState> {
    const user = tokens.user;
    const profileId = computeProfileId(serverUrl, user.id);
    this.#stateDb.upsertProfileAuth(profileId, serverUrl, user.id, {
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      accessLevel: tokens.accessLevel ?? fallbackAccessLevel,
      ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
      user,
    });
    this.#stateDb.setActiveProfileId(profileId);
    this.#pendingLogin = null;
    this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
    await this.#syncLocalInstance();
    const settled: LocalAdminLoginState = { status: "approved", interval_seconds: null, auth: this.#authStatusSync() };
    this.#emitStatus();
    // Fresh login with a stale prior binding should clear only the dead binding so enrollment can proceed.
    void this.#maybeAutoConnectRemote({ allowFullLogoutOnRevoked: false });
    return settled;
  }

  async loginPoll(): Promise<LocalAdminLoginState> {
    return this.#exclusive(async () => {
      const pending = this.#pendingLogin;
      if (!pending) {
        return { status: "none", interval_seconds: null, auth: this.#authStatusSync().logged_in ? this.#authStatusSync() : null };
      }
      if (pending.settled) return pending.settled;
      if (!Number.isFinite(pending.expiresAtMs) || pending.expiresAtMs <= Date.now()) {
        this.#pendingLogin = null;
        this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
        return { status: "expired", interval_seconds: null, auth: null };
      }
      if (pending.kind === "handoff") {
        const handoff = await this.#cloud.pollHandoffLoginStatus(pending.serverUrl, {
          loginToken: pending.loginToken,
          requestSecret: pending.requestSecret,
        });
        if (handoff.status === "pending_scan" || handoff.status === "pending_web_confirm") {
          return { status: "pending", interval_seconds: pending.intervalSeconds, auth: null };
        }
        if (handoff.status === "rejected") {
          this.#pendingLogin = null;
          this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
          return { status: "denied", interval_seconds: null, auth: null };
        }
        if (handoff.status === "expired" || handoff.status === "consumed") {
          this.#pendingLogin = null;
          this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
          return { status: "expired", interval_seconds: null, auth: null };
        }
        // status === "approved" -> exchange single-use token + claimant secret for full user credentials.
        const tokens = await this.#cloud.exchangeHandoffLogin(pending.serverUrl, {
          userId: pending.userId,
          loginToken: pending.loginToken,
          requestSecret: pending.requestSecret,
        });
        return this.#finalizeApprovedLogin(pending.serverUrl, tokens, pending.accessLevel);
      }
      const result = await this.#cloud.pollDeviceLogin(pending.serverUrl, pending.deviceCode);
      switch (result.status) {
        case "pending":
        case "slow_down": {
          const nextInterval =
            result.intervalSeconds ??
            (result.status === "slow_down"
              ? Math.min(60, Math.max(5, (pending.intervalSeconds || 5) + 5))
              : pending.intervalSeconds);
          if (nextInterval !== pending.intervalSeconds) {
            pending.intervalSeconds = nextInterval;
            const { settled: _settled, ...persisted } = pending;
            this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
          }
          return { status: result.status, interval_seconds: pending.intervalSeconds, auth: null };
        }
        case "denied":
        case "expired": {
          this.#pendingLogin = null;
          this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
          return { status: result.status, interval_seconds: null, auth: null };
        }
        case "approved": {
          return this.#finalizeApprovedLogin(pending.serverUrl, result.tokens, pending.accessLevel);
        }
      }
    });
  }

  async loginCancel(): Promise<{ cancelled: boolean }> {
    return this.#exclusive(async () => {
      const hadPending = this.#pendingLogin !== null;
      this.#pendingLogin = null;
      this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
      for (const ac of [...this.#loginWatchAborts]) {
        ac.abort();
      }
      this.#loginWatchAborts.clear();
      if (hadPending) {
        this.#emitStatus();
      }
      return { cancelled: hadPending };
    });
  }

  async *watchLogin(signal: AbortSignal): AsyncIterable<LocalAdminLoginState> {
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    this.#loginWatchAborts.add(localAbort);
    try {
      let last: string | null = null;
      while (!localAbort.signal.aborted) {
        const state = await this.loginPoll();
        if (localAbort.signal.aborted) return;
        if (state.status !== last) {
          last = state.status;
          yield state;
        }
        if (state.status === "approved" || state.status === "denied" || state.status === "expired" || state.status === "none") return;
        await sleep((state.interval_seconds ?? 1) * 1000, localAbort.signal);
      }
    } finally {
      signal.removeEventListener("abort", onParentAbort);
      this.#loginWatchAborts.delete(localAbort);
    }
  }

  async getAccessToken(input: { minValiditySeconds?: number }): Promise<LocalAdminAccessToken> {
    return this.#exclusive(async () => {
      try {
        let profile = this.#requireProfile();
        if (!profile.auth) {
          throw new MeshCallError("unauthenticated", "Not logged in", { retryable: false, details: { reason: "not_logged_in" } });
        }
        profile = await this.#freshAuth(profile, Math.max(ACCESS_TOKEN_REFRESH_MARGIN_MS, (input.minValiditySeconds ?? 0) * 1000));
        const auth = profile.auth!;
        return {
          access_token: auth.accessToken,
          access_level: auth.accessLevel,
          expires_at: auth.expiresAt ?? null,
          server_url: profile.serverUrl,
          user_id: profile.userId,
        };
      } catch (err) {
        throw classifyCloudError(err);
      }
    });
  }

  async logout(input: { unbind: boolean }): Promise<{ loggedOut: boolean; unbound: boolean }> {
    return this.#exclusive(async () => {
      const initial = this.#activeProfile();
      if (!initial) return { loggedOut: false, unbound: false };
      let profile: ProfileRecord = initial;
      await this.#disconnectRemoteInternal();
      if (input.unbind && profile.auth && profile.binding) {
        const deviceId = profile.binding.deviceId;
        profile = await this.#freshAuth(profile).catch(() => profile);
        const token = profile.auth?.accessToken;
        if (token) {
          await this.#cloud
            .deleteDevice(profile.serverUrl, token, deviceId)
            .catch((error) => this.#log("warn", `device delete during logout failed: ${String(error)}`));
        }
      }
      const auth = profile.auth;
      if (auth?.refreshToken) {
        await this.#cloud.logoutToken(profile.serverUrl, auth.refreshToken, auth.accessToken).catch(() => undefined);
      }
      let unbound = false;
      if (input.unbind) {
        unbound = this.#stateDb.deleteProfile(profile.profileId);
      } else {
        this.#stateDb.clearProfileAuth(profile.profileId);
        this.#stateDb.setActiveProfileId(null);
      }
      this.#pendingLogin = null;
      this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
      this.#routerToken = null;
      await this.#syncLocalInstance();
      await this.#syncLocalMcpServer();
      this.#setConnection("offline");
      return { loggedOut: true, unbound };
    });
  }

  // ── online / mode / mcp ────────────────────────────────────────────────────────────────────────────────────────

  async #registerAndBindDevice(
    profile: ProfileRecord,
    accessToken: string,
    mode: DeviceMode,
    settingsDeviceName: string | null,
    fallbackBindingName?: string,
  ): Promise<void> {
    const keys = await generateE2EKey();
    const platform = devicePlatform();
    const settingsColor = this.#stateDb.getSettings().deviceColor;
    const deviceName = resolveOnlineDeviceName({
      localDeviceName: settingsDeviceName,
      optionDeviceName: this.options.deviceName,
      bindingDeviceName: fallbackBindingName,
    });
    let registered: Awaited<ReturnType<CloudClient["registerDevice"]>> | null = null;
    let deviceId = randomUUID();
    for (let attempt = 0; attempt < 3 && !registered; attempt += 1) {
      try {
        registered = await this.#cloud.registerDevice(profile.serverUrl, accessToken, {
          deviceId,
          name: deviceName,
          ...(settingsColor ? { color: settingsColor } : {}),
          platform,
          modeHint: mode,
          connectorVersion: this.connectorVersion,
          ...(mode === "encrypted" ? { e2ePublicKeyHint: keys.publicKey } : {}),
        });
      } catch (error) {
        if (isDeviceIdConflict(error) && attempt < 2) {
          deviceId = randomUUID();
          continue;
        }
        throw error;
      }
    }
    if (!registered) throw new MeshCallError("internal", "Device registration failed", { retryable: true });
    if (settingsDeviceName !== null && isPlaceholderDeviceName(settingsDeviceName)) {
      this.#stateDb.updateSettings({ deviceName: null }, { markCloudSync: false });
    }
    const initialAllow = mode === "normal" ? this.#stateDb.getSettings().allowLocalMcp : false;
    this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
      enrollOnline: true,
      mode,
      deviceId,
      deviceSecret: registered.device_secret,
      e2ePublicKey: keys.publicKey,
      e2ePrivateKey: keys.privateKey,
      allowMcp: initialAllow,
      allowLocalMcp: initialAllow,
      allowCloudMcp: initialAllow,
      deviceName,
    });
    this.#stateDb.clearPendingCloudAppearanceSync();
    this.#routerToken = null;
    await this.#syncLocalInstance();
    await this.#syncLocalMcpServer();
    this.#deviceService?.notifySettingsChanged();
  }

  #reconcileServerAppearance(server: {
    name?: string | null;
    color?: string | null;
    hasColor?: boolean;
  }): boolean {
    const pending = this.#stateDb.getPendingCloudAppearanceSync();
    const profile = this.#activeProfile();
    const binding = profile?.binding ?? null;
    let changed = false;

    if (!pending.name && typeof server.name === "string") {
      const trimmed = server.name.trim();
      if (
        trimmed.length > 0 &&
        !isPlaceholderDeviceName(trimmed) &&
        (this.#activeDeviceName() !== trimmed || (binding !== null && binding.deviceName !== trimmed))
      ) {
        this.#stateDb.updateSettings({ deviceName: trimmed }, { markCloudSync: false });
        if (profile && binding && binding.deviceName !== trimmed) {
          this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
            ...binding,
            deviceName: trimmed,
          });
        }
        changed = true;
      }
    }

    if (!pending.color && server.hasColor) {
      const nextColor =
        typeof server.color === "string" && server.color.trim().length > 0
          ? server.color.trim().toLowerCase()
          : null;
      if (this.#stateDb.getSettings().deviceColor !== nextColor) {
        this.#stateDb.updateSettings({ deviceColor: nextColor }, { markCloudSync: false });
        changed = true;
      }
    }

    if (changed) {
      this.#localMcp?.refreshDiscovery();
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
    }
    return changed;
  }

  #syncAppearanceToCloud(): Promise<void> {
    this.#appearanceSyncRequested = true;
    if (this.#appearanceSyncPromise) return this.#appearanceSyncPromise;
    const run = (async () => {
      while (this.#appearanceSyncRequested && !this.#stopping) {
        this.#appearanceSyncRequested = false;
        const profile = this.#activeProfile();
        const binding = profile?.binding;
        if (!profile?.auth || !binding?.enrollOnline) return;
        const pending = this.#stateDb.getPendingCloudAppearanceSync();
        if (!pending.name && !pending.color) return;
        const targetName = pending.name ? this.#activeDeviceName() : undefined;
        const targetColor = pending.color ? this.#stateDb.getSettings().deviceColor : undefined;
        try {
          const fresh = await this.#freshAuth(profile);
          const accessToken = fresh.auth?.accessToken;
          if (!accessToken || this.#stopping) return;
          await this.#cloud.updateDevice(profile.serverUrl, accessToken, binding.deviceId, {
            ...(pending.name && targetName ? { name: targetName } : {}),
            ...(pending.color
              ? targetColor
                ? { color: targetColor }
                : { clearColor: true }
              : {}),
          });
          if (this.#stopping) return;
          const clearFields: { name?: boolean; color?: boolean } = {};
          if (pending.name && this.#activeDeviceName() === targetName) {
            clearFields.name = true;
          }
          if (pending.color && this.#stateDb.getSettings().deviceColor === targetColor) {
            clearFields.color = true;
          }
          if (clearFields.name || clearFields.color) {
            this.#stateDb.clearPendingCloudAppearanceSync(clearFields);
          }
          const stillPending = this.#stateDb.getPendingCloudAppearanceSync();
          if (stillPending.name || stillPending.color) {
            this.#appearanceSyncRequested = true;
          }
        } catch (error) {
          this.#log("warn", `device appearance sync failed: ${String(error)}`);
          return;
        }
      }
    })().finally(() => {
      this.#appearanceSyncPromise = null;
    });
    this.#appearanceSyncPromise = run;
    return run;
  }

  async goOnline(input: { mode?: DeviceMode }): Promise<void> {
    await this.#exclusive(async () => {
      try {
        let profile = this.#requireProfile();
        if (!profile.auth) {
          throw new MeshCallError("unauthenticated", "Not logged in", { retryable: false, details: { reason: "not_logged_in" } });
        }
        profile = await this.#freshAuth(profile);
        const auth = profile.auth!;
        const settingsDeviceName = this.#stateDb.getSettings().deviceName;
        if (!profile.binding) {
          if (!input.mode) {
            throw new InvalidArgumentError("mode (encrypted | normal) must be chosen on first enrollment", {
              details: { reason: "mode_required" },
            });
          }
          await this.#registerAndBindDevice(profile, auth.accessToken, input.mode, settingsDeviceName);
          await this.#connectRemoteInternal(true);
          return;
        }

        const existingBinding = profile.binding;
        if (settingsDeviceName !== null && isPlaceholderDeviceName(settingsDeviceName)) {
          this.#stateDb.updateSettings({ deviceName: null }, { markCloudSync: false });
        }
        const pendingAppearance = this.#stateDb.getPendingCloudAppearanceSync();
        const optionName = this.options.deviceName?.trim() || null;
        const hasExplicitOptionRename = Boolean(
          optionName && !isPlaceholderDeviceName(optionName) && optionName !== existingBinding.deviceName,
        );
        const shouldPushName =
          pendingAppearance.name ||
          hasExplicitOptionRename ||
          isPlaceholderDeviceName(existingBinding.deviceName);
        const shouldPushColor = pendingAppearance.color;
        const deviceName = resolveOnlineDeviceName({
          localDeviceName: this.#stateDb.getSettings().deviceName,
          optionDeviceName: this.options.deviceName,
          bindingDeviceName: existingBinding.deviceName,
        });

        let bindingMissingOnServer = false;
        let serverDevice: CloudDeviceRecord | undefined;
        const settingsColor = this.#stateDb.getSettings().deviceColor;
        try {
          serverDevice = await this.#cloud.updateDevice(profile.serverUrl, auth.accessToken, existingBinding.deviceId, {
            connectorVersion: this.connectorVersion,
            modeHint: existingBinding.mode,
            ...(existingBinding.mode === "encrypted" ? { e2ePublicKeyHint: existingBinding.e2ePublicKey } : {}),
            ...(shouldPushName ? { name: deviceName } : {}),
            ...(shouldPushColor
              ? settingsColor
                ? { color: settingsColor }
                : { clearColor: true }
              : {}),
          });
          if (shouldPushName || shouldPushColor) {
            this.#stateDb.clearPendingCloudAppearanceSync({
              ...(shouldPushName ? { name: true } : {}),
              ...(shouldPushColor ? { color: true } : {}),
            });
          }
        } catch (error) {
          if (error instanceof CloudHttpError && error.status === 404) {
            bindingMissingOnServer = true;
          } else {
            this.#log("warn", `device name sync failed: ${String(error)}`);
          }
        }

        if (bindingMissingOnServer) {
          this.#log("warn", "stored device record no longer exists on server; re-registering device");
          this.#stateDb.clearProfileBinding(profile.profileId);
          await this.#registerAndBindDevice(
            profile,
            auth.accessToken,
            input.mode ?? existingBinding.mode,
            this.#stateDb.getSettings().deviceName,
            existingBinding.deviceName,
          );
          await this.#connectRemoteInternal(true);
          return;
        }

        this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...existingBinding,
          deviceName: shouldPushName ? deviceName : existingBinding.deviceName,
          enrollOnline: true,
        });
        if (serverDevice) {
          this.#reconcileServerAppearance({
            name: serverDevice.name,
            color: serverDevice.color,
            hasColor: Object.prototype.hasOwnProperty.call(serverDevice, "color"),
          });
        }
        await this.#syncLocalMcpServer();
        try {
          await this.#connectRemoteInternal(true);
        } catch (error) {
          if (isRevokedDeviceCredentialsError(error)) {
            this.#log("warn", "stored device credentials were revoked on server; re-registering device");
            this.#stateDb.clearProfileBinding(profile.profileId);
            await this.#registerAndBindDevice(
              profile,
              auth.accessToken,
              input.mode ?? existingBinding.mode,
              settingsDeviceName,
              existingBinding.deviceName,
            );
            await this.#connectRemoteInternal(true);
          } else {
            throw error;
          }
        }
      } catch (err) {
        throw classifyCloudError(err);
      }
    });
  }

  async goOffline(): Promise<void> {
    await this.#exclusive(async () => {
      const profile = this.#requireProfile();
      await this.#disconnectRemoteInternal();
      if (profile.binding) {
        this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...profile.binding,
          enrollOnline: false,
        });
      }
      this.#setConnection("offline");
    });
  }

  async switchMode(mode: DeviceMode): Promise<void> {
    await this.#exclusive(async () => {
      const profile = this.#requireProfile();
      const binding = profile.binding;
      if (!binding) {
        throw new MeshCallError("failed_precondition", "Device is not enrolled", { retryable: false, details: { reason: "not_enrolled" } });
      }
      if (binding.mode === mode) return;
      const wasConnected = this.remoteConnected;
      await this.#disconnectRemoteInternal();
      const nextAllow = mode === "normal";
      this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
        ...binding,
        mode,
        allowMcp: nextAllow,
        allowLocalMcp: nextAllow,
        allowCloudMcp: nextAllow,
      });
      if (mode === "normal") {
        this.#stateDb.updateSettings({ allowLocalMcp: true, allowMcp: true });
      }
      if (profile.auth) {
        const fresh = await this.#freshAuth(profile).catch(() => profile);
        await this.#cloud
          .updateDevice(profile.serverUrl, fresh.auth!.accessToken, binding.deviceId, {
            modeHint: mode,
            ...(mode === "encrypted" ? { e2ePublicKeyHint: binding.e2ePublicKey } : {}),
          })
          .catch((error) => this.#log("warn", `device mode update failed: ${String(error)}`));
      }
      await this.#syncLocalMcpServer();
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
      if (wasConnected || binding.enrollOnline) {
        try {
          await this.#connectRemoteInternal(true);
        } catch (err) {
          throw classifyCloudError(err);
        }
      }
    });
  }

  async setMcp(allow: boolean): Promise<boolean> {
    const profile = this.#activeProfile();
    const binding = profile?.binding ?? null;
    const res = await this.setMcpPolicy({
      allowLocalMcp: allow,
      ...(binding?.mode === "normal" ? { allowCloudMcp: allow } : {}),
    });
    return res.allowMcp;
  }

  async setMcpPolicy(input: {
    allowLocalMcp?: boolean;
    allowCloudMcp?: boolean;
  }): Promise<{ allowMcp: boolean; allowLocalMcp: boolean; allowCloudMcp: boolean }> {
    return this.#exclusive(async () => {
      const profile = this.#activeProfile();
      const binding = profile?.binding ?? null;
      if (input.allowCloudMcp === true) {
        if (!binding) {
          throw new MeshCallError("failed_precondition", "Enable remote access before allowing Cloud MCP", {
            retryable: false,
            details: { reason: "not_enrolled" },
          });
        }
        if (binding.mode === "encrypted") {
          throw new MeshCallError("failed_precondition", "Cloud MCP is disabled in end-to-end encrypted mode", {
            retryable: false,
            details: { reason: "cloud_mcp_forbidden_in_encrypted_mode" },
          });
        }
      }

      const nextLocal =
        input.allowLocalMcp !== undefined
          ? input.allowLocalMcp
          : this.#stateDb.getEffectiveAllowLocalMcp(binding);
      const nextCloud =
        binding?.mode === "normal"
          ? input.allowCloudMcp !== undefined
            ? input.allowCloudMcp
            : this.#stateDb.getEffectiveAllowCloudMcp(binding)
          : false;

      if (profile && binding) {
        this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...binding,
          allowMcp: nextLocal || nextCloud,
          allowLocalMcp: nextLocal,
          allowCloudMcp: nextCloud,
        });
      }
      if (input.allowLocalMcp !== undefined) {
        this.#stateDb.updateSettings({ allowLocalMcp: nextLocal, allowMcp: nextLocal });
      }
      await this.#syncLocalMcpServer();
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
      return {
        allowMcp: this.#effectiveAllowMcp(),
        allowLocalMcp: this.#effectiveAllowLocalMcp(),
        allowCloudMcp: this.#effectiveAllowCloudMcp(),
      };
    });
  }

  async getLocalMcpConfig(): Promise<LocalAdminLocalMcpConfig> {
    return this.#exclusive(async () => {
      if (this.#effectiveAllowLocalMcp() && this.#localMcp && !this.#localMcp.isRunning) {
        await this.#syncLocalMcpServer();
      }
      return this.#buildLocalMcpConfig();
    });
  }

  async rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> {
    return this.#exclusive(async () => {
      this.#stateDb.rotateLocalMcpToken();
      if (this.#effectiveAllowLocalMcp()) {
        await this.#syncLocalMcpServer();
        this.#localMcp?.refreshDiscovery();
      }
      return this.#buildLocalMcpConfig();
    });
  }

  getServiceProxy(): ProxyConfig {
    return this.#stateDb.getSettings().serviceProxy;
  }

  async setServiceProxy(input: ProxyConfig): Promise<ProxyConfig> {
    return this.#exclusive(async () => {
      const prev = this.#stateDb.getSettings().serviceProxy;
      const changed =
        prev.mode !== input.mode || prev.url !== input.url || prev.noProxy !== input.noProxy;
      const saved = this.#stateDb.updateSettings({ serviceProxy: input }, { markCloudSync: false }).serviceProxy;
      clearSystemProxyCache();
      if (changed) {
        this.#log("info", "service proxy updated", {
          mode: saved.mode,
          url: redactProxyUrl(saved.url),
          no_proxy: saved.noProxy,
        });
      }
      const profile = this.#activeProfile();
      const shouldReconnect =
        changed &&
        Boolean(profile?.binding?.enrollOnline) &&
        (this.#remoteMesh !== null || this.#connection === "connecting" || this.#connection === "error");
      if (shouldReconnect) {
        await this.#disconnectRemoteInternal();
        this.#remoteRetryDelay = REMOTE_RETRY_INITIAL_MS;
        void this.#connectRemoteInternal(false);
      }
      this.#emitStatus();
      return saved;
    });
  }

  // ── RemoteMesh ─────────────────────────────────────────────────────────────────────────────────────────────────

  async #maybeAutoConnectRemote(options?: { allowFullLogoutOnRevoked?: boolean }): Promise<void> {
    const profile = this.#activeProfile();
    if (!profile?.auth || !profile.binding?.enrollOnline) return;
    await this.#exclusive(async () => {
      if (this.remoteConnected) return;
      await this.#connectRemoteInternal(false, options);
    }).catch(() => undefined);
  }

  async #latestRouterTokens(): Promise<RouterTokenEntry[]> {
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    if (!profile || !binding?.deviceSecret) {
      throw new MeshCallError("failed_precondition", "Device is not enrolled online", { retryable: false, details: { reason: "not_enrolled" } });
    }
    const tokens = await this.#cloud.fetchRouterTokens(profile.serverUrl, binding.deviceId, binding.deviceSecret);
    if (tokens.device_name !== undefined || tokens.device_color !== undefined) {
      this.#reconcileServerAppearance({
        name: tokens.device_name,
        color: tokens.device_color,
        hasColor: tokens.device_color !== undefined,
      });
    }
    const entries = tokens.tokens;
    const entry = entries[0];
    if (!entry) throw new MeshCallError("unavailable", "Control plane returned no router tokens", { retryable: true });
    this.#routerToken = { token: entry.token, expiresAtMs: Date.parse(entry.expires_at) };
    return entries;
  }

  async #performRemoteLogoutInternal(profile: ProfileRecord, reason: string): Promise<void> {
    this.#log("warn", "remote device credentials revoked or signed out remotely; destroying local credentials and returning offline", {
      reason,
      profile_id: profile.profileId,
    });
    await this.#disconnectRemoteInternal();
    const auth = profile.auth;
    if (auth?.refreshToken) {
      await this.#cloud.logoutToken(profile.serverUrl, auth.refreshToken, auth.accessToken).catch(() => undefined);
    }
    this.#stateDb.deleteProfile(profile.profileId);
    this.#pendingLogin = null;
    this.#stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
    this.#routerToken = null;
    this.#bumpRemoteLogoutSeq();
    await this.#syncLocalInstance().catch(() => undefined);
    await this.#syncLocalMcpServer().catch(() => undefined);
    this.#setConnection("offline");
  }

  #scheduleHandleRemoteRevoked(profileId: string, generation: number, reason: string = "credentials_revoked"): void {
    void this.#exclusive(async () => {
      if (this.#stopping || generation !== this.#remoteGeneration) return;
      const profile = this.#activeProfile();
      if (!profile || profile.profileId !== profileId) return;
      await this.#performRemoteLogoutInternal(profile, reason);
    }).catch(() => undefined);
  }

  #startRemoteLinkMonitor(generation: number): void {
    if (this.#remoteLinkMonitor) {
      clearInterval(this.#remoteLinkMonitor);
      this.#remoteLinkMonitor = null;
    }
    const intervalMs = this.options.remoteLinkMonitorIntervalMs ?? DEFAULT_REMOTE_LINK_MONITOR_INTERVAL_MS;
    if (intervalMs <= 0) return;
    this.#remoteLinkMonitor = setInterval(() => {
      if (this.#stopping || generation !== this.#remoteGeneration || this.#remoteServing === null) {
        if (this.#remoteLinkMonitor) {
          clearInterval(this.#remoteLinkMonitor);
          this.#remoteLinkMonitor = null;
        }
        return;
      }
      const connected = this.remoteConnected;
      if (!connected && this.#connection === "online") {
        this.#log("warn", "remote router link lost; waiting for MeshCall reconnect");
        this.#setConnection("connecting", "Remote router connection interrupted; reconnecting");
      } else if (connected && this.#connection !== "online") {
        this.#log("info", "remote router link restored");
        this.#setConnection("online", null);
        this.#presence?.reportNow();
        const pending = this.#stateDb.getPendingCloudAppearanceSync();
        if (pending.name || pending.color) {
          void this.#syncAppearanceToCloud();
        }
      }
    }, intervalMs);
    this.#remoteLinkMonitor.unref();
  }

  async #connectRemoteInternal(
    throwOnError: boolean,
    options?: { allowFullLogoutOnRevoked?: boolean },
  ): Promise<void> {
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    if (!profile || !profile.auth || !binding?.enrollOnline) return;
    await this.#disconnectRemoteInternal();
    const generation = ++this.#remoteGeneration;
    this.#setConnection("connecting");
    try {
      const entries = await this.#latestRouterTokens();
      const entry = entries[0]!;
      // Consume the prefetched token once for the initial dial. Every subsequent
      // invocation happens on reconnect (router restart, close 4401, network drop),
      // so always request a brand-new token instead of replaying a dead cached token.
      let initialTokenPending = true;
      const credentials = {
        token: async () => {
          if (initialTokenPending) {
            initialTokenPending = false;
            const cached = this.#routerToken;
            if (cached && cached.expiresAtMs - Date.now() > 30_000) return cached.token;
          }
          try {
            const fresh = await this.#latestRouterTokens();
            this.#presence?.updateTokens(fresh);
            return fresh[0]!.token;
          } catch (err) {
            if (isRevokedDeviceCredentialsError(err)) {
              this.#scheduleHandleRemoteRevoked(profile.profileId, generation);
            }
            throw err;
          }
        },
      };
      const mesh = this.options.buildRemoteMesh
        ? this.options.buildRemoteMesh(entry, credentials)
        : new Mesh(new Router(entry.router_url), { token: credentials.token });
      const common = {
        instanceId: binding.deviceId,
        accessLog: false,
        strict: true,
        interceptors: [this.#gate.createRemoteInterceptor()],
      };
      mesh.mount(this.#deviceAdminService, common);
      mesh.mount(...this.#businessServices, {
        ...common,
        acceptTunnels: true,
        onTunnelClosed: (closed) => {
          this.#gate.closeTunnel(closed.tunnelId, closed.reason);
        },
        ...(binding.mode === "encrypted"
          ? {
              requireE2E: true,
              requireE2EPeer: true,
              e2ePrivateKey: binding.e2ePrivateKey,
              authorizeE2EPeer: (peer: Parameters<DeviceGate["authorizeE2EPeer"]>[0]) => this.#gate.authorizeE2EPeer(peer),
            }
          : {}),
      });
      let serving: RunningServer;
      try {
        serving = await mesh.startServing({ instanceId: binding.deviceId, accessLog: false, strict: true });
      } catch (serveErr) {
        await mesh.close().catch(() => undefined);
        throw serveErr;
      }
      if (this.#stopping || generation !== this.#remoteGeneration) {
        await serving.close({ drain: false }).catch(() => undefined);
        await mesh.close().catch(() => undefined);
        return;
      }
      this.#remoteMesh = mesh;
      this.#remoteServing = serving;
      this.#remoteProfileId = profile.profileId;
      this.#remoteMode = binding.mode;
      this.#remoteRetryDelay = REMOTE_RETRY_INITIAL_MS;
      this.#startPresence(profile, entries, generation);
      this.#startRemoteLinkMonitor(generation);
      this.#setConnection("online");
      const pendingAppearance = this.#stateDb.getPendingCloudAppearanceSync();
      if (pendingAppearance.name || pendingAppearance.color) {
        void this.#syncAppearanceToCloud();
      }
      this.#log("info", "remote mesh online", { mode: binding.mode });
    } catch (error) {
      if (!throwOnError && isRevokedDeviceCredentialsError(error)) {
        if (options?.allowFullLogoutOnRevoked !== false) {
          await this.#performRemoteLogoutInternal(profile, "credentials_revoked");
          return;
        }
        this.#log("warn", "stale device binding revoked before fresh login; clearing local binding for re-enrollment");
        this.#stateDb.clearProfileBinding(profile.profileId);
        this.#routerToken = null;
        await this.#syncLocalInstance().catch(() => undefined);
        await this.#syncLocalMcpServer().catch(() => undefined);
        this.#setConnection("offline");
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#setConnection("error", message);
      this.#log("warn", `remote connect failed: ${message}`);
      if (throwOnError) throw error;
      this.#scheduleRemoteRetry();
    }
  }

  #scheduleRemoteRetry(): void {
    if (this.#remoteRetryTimer || this.#stopping) return;
    const delay = this.#remoteRetryDelay;
    this.#remoteRetryDelay = Math.min(delay * 2, REMOTE_RETRY_MAX_MS);
    this.#remoteRetryTimer = setTimeout(() => {
      this.#remoteRetryTimer = null;
      void this.#maybeAutoConnectRemote();
    }, delay);
    this.#remoteRetryTimer.unref();
  }

  #startPresence(profile: ProfileRecord, entries: RouterTokenEntry[], generation: number): void {
    if (this.options.enablePresence === false || !profile.binding) return;
    const binding = profile.binding;
    this.#presence = new PresenceLoop({
      deviceId: binding.deviceId,
      platform: devicePlatform(),
      connectorVersion: this.connectorVersion,
      getMode: () => this.#activeProfile()?.binding?.mode ?? binding.mode,
      getColor: () =>
        this.#stateDb.getPendingCloudAppearanceSync().color ? this.#stateDb.getSettings().deviceColor : null,
      shouldClearColor: () =>
        this.#stateDb.getPendingCloudAppearanceSync().color && this.#stateDb.getSettings().deviceColor === null,
      e2ePublicKey: binding.e2ePublicKey,
      getSnapshot: (): PresenceSnapshot => {
        const sessions = this.#stateDb.listSessionsMeta({
          excludeHidden: true,
          limit: 50,
        });
        return {
          summary: this.#hub.getPresenceSummary(),
          projects: this.#stateDb.listProjects().map((p) => ({ id: p.id, cwd: p.cwd, name: p.name, updated_at: p.updated_at })),
          sessions: sessions.map((s) => ({
            id: s.id,
            agent_id: s.agent_id,
            cwd: s.cwd,
            title: s.title,
            pinned: s.pinned,
            archived: s.archived,
            updated_at: s.updated_at,
          })),
        } as PresenceSnapshot;
      },
      tokens: entries,
      refreshTokens: async () => this.#latestRouterTokens(),
      onRevoked: () => this.#scheduleHandleRemoteRevoked(profile.profileId, generation),
      ...(this.options.presenceIntervalMs !== undefined ? { intervalMs: this.options.presenceIntervalMs } : {}),
      log: (level, message) => this.#log(level, message),
    });
    this.#presence.start();
  }

  #enqueueSessionNotification(event: SessionNotificationEvent): void {
    // Serialize notification RPCs per session AND coalesce queued `progress` bursts under slow networks
    // so a stalled `progress` stream never builds an unbounded backlog ahead of `activity` / `error` / `interrupted`.
    const key = event.sessionId;
    let state = this.#pushSessionQueues.get(key);
    if (!state) {
      state = { running: false, inFlightType: null, pending: [] };
      this.#pushSessionQueues.set(key, state);
    }
    const pending = state.pending;
    if (event.eventType === "progress") {
      this.#pushCooldowns.delete(`${event.sessionId}:activity`);
      this.#pushCooldowns.delete(`${event.sessionId}:error`);
      if (pending.length > 0 && pending[pending.length - 1]!.eventType === "progress") {
        // Coalesce consecutive unsent progress updates to only the latest snapshot.
        pending[pending.length - 1] = event;
      } else {
        pending.push(event);
      }
    } else if (event.eventType === "interrupted") {
      // `interrupted` terminates the Live Activity, so any unsent trailing progress updates are obsolete.
      while (pending.length > 0 && pending[pending.length - 1]!.eventType === "progress") {
        pending.pop();
      }
      pending.push(event);
    } else if (event.eventType === "activity" || event.eventType === "error") {
      // Drop obsolete unsent trailing progress updates UNLESS the immediately preceding event was a terminal
      // state (`activity`/`error`), in which case keep ONE progress transition so the server observes Turn 2.
      while (pending.length > 0 && pending[pending.length - 1]!.eventType === "progress") {
        const beforeType =
          pending.length >= 2 ? pending[pending.length - 2]!.eventType : state.inFlightType;
        if (beforeType === "activity" || beforeType === "error") {
          break;
        }
        pending.pop();
      }
      pending.push(event);
    } else {
      pending.push(event);
    }

    if (state.running) return;
    state.running = true;
    void (async () => {
      try {
        while (state.pending.length > 0) {
          const nextEvent = state.pending.shift()!;
          state.inFlightType = nextEvent.eventType;
          try {
            await this.#handleSessionNotification(nextEvent);
          } catch {
            // `#handleSessionNotification` handles its own logging; never break the session drain loop.
          }
        }
      } finally {
        state.running = false;
        state.inFlightType = null;
        if (state.pending.length === 0 && this.#pushSessionQueues.get(key) === state) {
          this.#pushSessionQueues.delete(key);
        }
      }
    })();
  }

  async #handleSessionNotification(event: SessionNotificationEvent): Promise<void> {
    if (this.#stopping) return;
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    const mesh = this.#remoteMesh;
    if (!binding || !mesh || !this.remoteConnected) return;

    const isLiveActivityEvent = isLiveActivityOnlyEvent(event.eventType);
    if (event.eventType === "progress") {
      // Clear local terminal cooldowns BEFORE any encrypted-mode or legacy-server early return, so a fast
      // follow-up turn's completion or error is never swallowed within the 4s cooldown window.
      this.#pushCooldowns.delete(`${event.sessionId}:activity`);
      this.#pushCooldowns.delete(`${event.sessionId}:error`);
    }
    if (isLiveActivityEvent && this.#pushServerRejectsLiveActivityEvents) return;
    // Encrypted-mode redline: never leak Todo progress timing or metadata off an encrypted device.
    if (binding.mode === "encrypted" && event.eventType === "progress") return;

    const now = Date.now();
    const cooldownMs = this.options.notifyPushCooldownMs ?? DEFAULT_NOTIFY_PUSH_COOLDOWN_MS;
    if (cooldownMs > 0 && !isLiveActivityEvent) {
      const key = `${event.sessionId}:${event.eventType}`;
      const prev = this.#pushCooldowns.get(key);
      if (prev !== undefined && now - prev < cooldownMs) return;
      this.#pushCooldowns.set(key, now);
      if (this.#pushCooldowns.size > 200) {
        for (const [k, ts] of this.#pushCooldowns) {
          if (now - ts >= cooldownMs) this.#pushCooldowns.delete(k);
        }
      }
    }

    const payload = buildNotifyPushPayload({
      deviceId: binding.deviceId,
      mode: binding.mode,
      deviceName: this.#activeDeviceName(),
      event,
      includeActorRole: !this.#pushServerRejectsActorRole,
      includeProgressFields: !this.#pushServerRejectsLiveActivityEvents,
    });

    if (event.eventType === "approval") {
      this.#presence?.reportNow();
    }

    try {
      await mesh.unary(CONTROL_SERVICE, "notify_push", payload, { timeoutMs: NOTIFY_PUSH_TIMEOUT_MS });
    } catch (error) {
      if (isMethodNotFound(error)) {
        if (!this.#pushMethodMissingLogged) {
          this.#pushMethodMissingLogged = true;
          this.#log("warn", `control plane does not implement ${CONTROL_SERVICE}/notify_push yet`);
        }
        return;
      }
      if (isInvalidArgumentPushError(error) && isLiveActivityEvent) {
        this.#pushServerRejectsLiveActivityEvents = true;
        this.#log(
          "info",
          `control plane rejected ${event.eventType} on ${CONTROL_SERVICE}/notify_push; disabling Live Activity progress/interrupt pushes for this connection`,
        );
        return;
      }
      const { legacyPayload, droppedActorRole, droppedProgressFields } = stripExtendedNotifyPushFields(payload);
      if (isInvalidArgumentPushError(error) && (droppedActorRole || droppedProgressFields)) {
        if (droppedActorRole) this.#pushServerRejectsActorRole = true;
        if (droppedProgressFields) this.#pushServerRejectsLiveActivityEvents = true;
        this.#log(
          "info",
          `control plane rejected extended fields on ${CONTROL_SERVICE}/notify_push; retrying without them for backward compatibility`,
        );
        try {
          await mesh.unary(CONTROL_SERVICE, "notify_push", legacyPayload, { timeoutMs: NOTIFY_PUSH_TIMEOUT_MS });
          return;
        } catch (retryError) {
          this.#log(
            "warn",
            `push notification dispatch failed after legacy retry: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
          );
          return;
        }
      }
      this.#log("warn", `push notification dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #disconnectRemoteInternal(): Promise<void> {
    this.#remoteGeneration += 1;
    if (this.#remoteLinkMonitor) {
      clearInterval(this.#remoteLinkMonitor);
      this.#remoteLinkMonitor = null;
    }
    const presence = this.#presence;
    const serving = this.#remoteServing;
    const mesh = this.#remoteMesh;
    this.#presence = null;
    this.#remoteServing = null;
    this.#remoteMesh = null;
    this.#remoteProfileId = null;
    this.#remoteMode = null;
    this.#routerToken = null;
    this.#pushServerRejectsActorRole = false;
    this.#pushServerRejectsLiveActivityEvents = false;
    await presence?.stop().catch(() => undefined);
    await serving?.close({ drain: false }).catch(() => undefined);
    await mesh?.close().catch(() => undefined);
    if (presence || serving || mesh) this.#emitStatus();
  }

  // ── local access ───────────────────────────────────────────────────────────────────────────────────────────────

  async openLocalTunnel(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalTunnel> {
    const instanceId = this.#activeInstanceId();
    const opened = await this.#router.openLocalTunnel({
      instanceId,
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      router_url: this.#router.url,
      http_url: this.#router.httpUrl,
      credential: opened.credential,
      device_id: instanceId,
      tunnel_id: opened.tunnel_id,
      principal: opened.principal,
      expires_at: new Date(opened.expires_at_unix_ms).toISOString(),
    };
  }

  async issueLocalToken(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalToken> {
    const issued = await this.#router.issueLocalClientToken({
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      token: issued.token,
      token_id: issued.token_id,
      principal: issued.principal ?? "local_client",
      router_url: this.#router.url,
      scopes: issued.scopes.map((s) => s.service),
      expires_at: new Date(issued.expires_at_unix_ms).toISOString(),
    };
  }

  // ── pairing & clients (active profile) ─────────────────────────────────────────────────────────────────────────

  listPairings(includeTerminal: boolean): SasPairingView[] {
    const lanPairings = this.#sas.listPairings(LAN_PAIRING_PROFILE_ID, { includeTerminal });
    const profile = this.#activeProfile();
    const cloudPairings = profile ? this.#sas.listPairings(profile.profileId, { includeTerminal }) : [];
    return [...lanPairings, ...cloudPairings].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  watchPairings(listener: SasPairingListener): () => void {
    return this.#sas.watchPairings((event) => {
      if (event.profile_id === LAN_PAIRING_PROFILE_ID) {
        listener(event);
        return;
      }
      const active = this.#stateDb.getActiveProfileId();
      if (active && event.profile_id === active) listener(event);
    });
  }

  resolvePairing(input: { pairingId: string; decision: SasPairingDecision; expectedSasCode?: string }): SasPairingResolveResult {
    const lanMatch = this.#sas
      .listPairings(LAN_PAIRING_PROFILE_ID, { includeTerminal: true })
      .some((p) => p.pairing_id === input.pairingId);
    if (lanMatch) {
      const result = this.#sas.resolvePairing({
        profileId: LAN_PAIRING_PROFILE_ID,
        pairingId: input.pairingId,
        decision: input.decision,
        ...(input.expectedSasCode !== undefined ? { expectedSasCode: input.expectedSasCode } : {}),
      });
      if (result.paired_client !== null) {
        this.#emitStatus();
      }
      return result;
    }
    const profile = this.#requireProfile();
    const result = this.#sas.resolvePairing({
      profileId: profile.profileId,
      pairingId: input.pairingId,
      decision: input.decision,
      ...(input.expectedSasCode !== undefined ? { expectedSasCode: input.expectedSasCode } : {}),
    });
    if (result.paired_client !== null) {
      this.#deviceService?.notifyPairedClientsChanged();
    }
    return result;
  }

  listClients(): { profileId: string | null; clients: PairedClientRecord[] } {
    const profile = this.#activeProfile();
    if (!profile) return { profileId: null, clients: [] };
    return { profileId: profile.profileId, clients: this.#stateDb.listPairedClients(profile.profileId) };
  }

  addClient(input: { clientPubKey: string; clientLabel: string; platform?: string }): PairedClientRecord {
    const profile = this.#requireProfile();
    const record = this.#stateDb.upsertPairedClient({
      profileId: profile.profileId,
      clientPubKey: input.clientPubKey,
      clientLabel: input.clientLabel,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
    this.#deviceService?.notifyPairedClientsChanged();
    return record;
  }

  revokeClient(clientPubKey: string): boolean {
    const profile = this.#requireProfile();
    const revoked = this.#gate.revokeClient(profile.profileId, clientPubKey);
    if (revoked) {
      this.#deviceService?.notifyPairedClientsChanged();
    }
    return revoked;
  }

  async clearCache(): Promise<void> {
    this.#cacheDb.clearAll();
    this.#log("info", "cache cleared");
  }

  // ── LAN service & outbound LAN/VPN peers (independent of cloud profiles) ───────────────────────────────────────

  #advertisedLanEndpoints(portOverride?: number): LanEndpointSpec[] {
    const port = portOverride ?? this.#lanGateway?.port ?? this.#stateDb.getLanSettings().port;
    if (!port || port <= 0) return [];
    const settings = this.#stateDb.getLanSettings();
    return buildAdvertisedEndpoints(settings, port, inspectNetworkInterfaces());
  }

  #resolveLanBindHosts(): string[] {
    const settings = this.#stateDb.getLanSettings();
    if (settings.bindMode !== "selected" || settings.selectedInterfaces.length === 0) {
      return ["0.0.0.0"];
    }
    const selected = new Set(settings.selectedInterfaces);
    const ifaces = inspectNetworkInterfaces().filter((iface) => selected.has(iface.name));
    const addrs = [...new Set(ifaces.map((i) => i.address))];
    if (addrs.length === 0) {
      throw new MeshCallError(
        "failed_precondition",
        "No active IP addresses found for the selected network interfaces",
        { retryable: false, details: { reason: "no_selected_interface_addresses" } },
      );
    }
    return addrs;
  }

  async #startLanRuntime(): Promise<void> {
    if (this.#lanGateway?.isRunning) return;
    const settings = this.#stateDb.getLanSettings();
    const identity = this.#stateDb.getOrCreateLanIdentity();

    const lanRouter = new LanRouterHost({
      dataDir: this.dataDir,
      ...(this.options.routerBinaryPath ? { binaryPath: this.options.routerBinaryPath } : {}),
    });
    let businessMesh: Mesh | null = null;
    let businessServing: RunningServer | null = null;
    let gateway: LanGateway | null = null;
    try {
      await lanRouter.start();
      businessMesh = new Mesh(new Router(lanRouter.url), {
        credentials: lanRouter.serverCredentials(),
      });
      businessMesh.mount(...this.#lanBusinessServices, {
        instanceId: identity.deviceId,
        accessLog: false,
        strict: true,
        acceptTunnels: true,
        requireE2E: true,
        requireE2EPeer: true,
        e2ePrivateKey: identity.e2ePrivateKey,
        authorizeE2EPeer: (peer) => this.#gate.authorizeLanE2EPeer(peer),
        onTunnelClosed: (closed) => {
          this.#gate.closeTunnel(closed.tunnelId, closed.reason);
        },
        interceptors: [this.#gate.createLanInterceptor()],
      });
      businessServing = await businessMesh.startServing({
        instanceId: identity.deviceId,
        accessLog: false,
        strict: true,
      });

      gateway = new LanGateway({
        stateDb: this.#stateDb,
        sas: this.#sas,
        lanRouter,
        getIdentity: () => this.#stateDb.getOrCreateLanIdentity(),
        getCloudDeviceId: () => this.#activeProfile()?.binding?.deviceId ?? null,
        getDeviceName: () => this.#activeDeviceName(),
        getDeviceColor: () => this.#stateDb.getSettings().deviceColor,
        getPlatform: () => devicePlatform(),
        getConnectorVersion: () => this.connectorVersion,
        getEndpoints: (actualPort) => this.#advertisedLanEndpoints(actualPort),
        onClientPaired: () => {
          this.#emitStatus();
        },
        onLog: (level, message, fields) => this.#log(level, message, fields),
      });

      const bindHosts = this.#resolveLanBindHosts();
      const bound = await gateway.start({
        port: settings.port,
        bindHosts,
        allowPortFallback: this.options.lanOptions?.allowPortFallback !== false,
      });

      this.#lanRouter = lanRouter;
      this.#lanBusinessMesh = businessMesh;
      this.#lanBusinessServing = businessServing;
      this.#lanGateway = gateway;
      this.#lanLastError = null;

      if (settings.mdnsEnabled && !this.options.lanOptions?.disableMdns) {
        const mdns = new LanMdnsAdvertiser({
          getDescriptor: () => {
            const activePort = this.#lanGateway?.port;
            if (!activePort) return null;
            const eps = this.#advertisedLanEndpoints(activePort);
            const ipv4s = eps
              .filter((e) => e.kind === "lan" && /^\d+\.\d+\.\d+\.\d+$/.test(e.host))
              .map((e) => e.host);
            return {
              deviceId: this.#stateDb.getOrCreateLanIdentity().deviceId,
              deviceName: this.#activeDeviceName(),
              deviceColor: this.#stateDb.getSettings().deviceColor,
              platform: devicePlatform(),
              port: activePort,
              ipv4Addresses: ipv4s,
            };
          },
          onLog: (level, msg, fields) => {
            if (level !== "debug") this.#log(level, msg, fields);
          },
        });
        await mdns.start();
        this.#lanMdns = mdns;
      }

      this.#log("info", "LAN gateway started", { port: bound.port, hosts: bound.hosts });
      this.#emitStatus();
    } catch (err) {
      await gateway?.stop().catch(() => undefined);
      await businessServing?.close({ drain: false }).catch(() => undefined);
      await businessMesh?.close().catch(() => undefined);
      await lanRouter.stop().catch(() => undefined);
      this.#lanLastError = err instanceof Error ? err.message : String(err);
      this.#emitStatus();
      throw err;
    }
  }

  async #stopLanRuntime(): Promise<void> {
    const mdns = this.#lanMdns;
    const gateway = this.#lanGateway;
    const serving = this.#lanBusinessServing;
    const mesh = this.#lanBusinessMesh;
    const router = this.#lanRouter;
    this.#lanMdns = null;
    this.#lanGateway = null;
    this.#lanBusinessServing = null;
    this.#lanBusinessMesh = null;
    this.#lanRouter = null;

    this.#gate?.closeAllLanSessions();
    await mdns?.stop().catch(() => undefined);
    await gateway?.stop().catch(() => undefined);
    await serving?.close({ drain: false }).catch(() => undefined);
    await mesh?.close().catch(() => undefined);
    await router?.stop().catch(() => undefined);
    this.#emitStatus();
  }

  getLanStatus(): LanStatus {
    const settings = this.#stateDb.getLanSettings();
    const identity = this.#stateDb.getOrCreateLanIdentity();
    const interfaces = inspectNetworkInterfaces();
    const actualPort = this.#lanGateway?.port ?? null;
    const effectivePort = actualPort ?? (settings.port > 0 ? settings.port : DEFAULT_LAN_PORT);
    const endpoints = buildAdvertisedEndpoints(settings, effectivePort, interfaces);
    return {
      enabled: settings.enabled,
      running: this.#lanGateway?.isRunning ?? false,
      port: settings.port,
      actual_port: actualPort,
      bind_mode: settings.bindMode,
      selected_interfaces: settings.selectedInterfaces,
      custom_endpoints: settings.customEndpoints,
      mdns_enabled: settings.mdnsEnabled,
      allow_jump_relay: settings.allowJumpRelay,
      allow_being_relayed: settings.allowBeingRelayed,
      device_id: identity.deviceId,
      device_name: this.#activeDeviceName(),
      device_color: this.#stateDb.getSettings().deviceColor,
      e2e_public_key: identity.e2ePublicKey,
      endpoints,
      interfaces,
      paired_clients_count: this.#stateDb.listLanPairedClients().length,
      peers_count: this.#stateDb.listLanPeers().length,
      last_error: this.#lanLastError,
    };
  }

  async updateLanSettings(patch: {
    enabled?: boolean;
    port?: number;
    bindMode?: LanBindMode;
    selectedInterfaces?: string[];
    customEndpoints?: string[];
    mdnsEnabled?: boolean;
    allowJumpRelay?: boolean;
    allowBeingRelayed?: boolean;
  }): Promise<LanStatus> {
    return this.#exclusive(async () => {
      const prev = this.#stateDb.getLanSettings();
      const next = this.#stateDb.updateLanSettings(patch);
      const needsRestart =
        prev.port !== next.port ||
        prev.bindMode !== next.bindMode ||
        JSON.stringify(prev.selectedInterfaces) !== JSON.stringify(next.selectedInterfaces);

      if (!next.enabled) {
        this.#lanLastError = null;
        await this.#stopLanRuntime();
      } else if (!this.#lanGateway?.isRunning || needsRestart) {
        await this.#stopLanRuntime();
        await this.#startLanRuntime();
      } else if (prev.mdnsEnabled !== next.mdnsEnabled) {
        if (next.mdnsEnabled && !this.options.lanOptions?.disableMdns) {
          await this.#lanMdns?.stop().catch(() => undefined);
          const mdns = new LanMdnsAdvertiser({
            getDescriptor: () => {
              const activePort = this.#lanGateway?.port;
              if (!activePort) return null;
              const eps = this.#advertisedLanEndpoints(activePort);
              const ipv4s = eps
                .filter((e) => e.kind === "lan" && /^\d+\.\d+\.\d+\.\d+$/.test(e.host))
                .map((e) => e.host);
              return {
                deviceId: this.#stateDb.getOrCreateLanIdentity().deviceId,
                deviceName: this.#activeDeviceName(),
                deviceColor: this.#stateDb.getSettings().deviceColor,
                platform: devicePlatform(),
                port: activePort,
                ipv4Addresses: ipv4s,
              };
            },
          });
          await mdns.start();
          this.#lanMdns = mdns;
        } else {
          await this.#lanMdns?.stop().catch(() => undefined);
          this.#lanMdns = null;
        }
      }
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
      return this.getLanStatus();
    });
  }

  createLanPairingQr(ttlSeconds?: number): LanPairingQrResult {
    if (!this.#lanGateway?.isRunning) {
      throw new MeshCallError("failed_precondition", "Enable the LAN service before generating a pairing QR", {
        retryable: false,
        details: { reason: "lan_not_running" },
      });
    }
    return this.#lanGateway.createPairingQr(ttlSeconds);
  }

  listLanPairedClients(): LanPairedClientInfo[] {
    return this.#stateDb.listLanPairedClients().map((c) => ({
      client_pub_key: c.clientPubKey,
      client_label: c.clientLabel,
      platform: c.platform,
      allow_relay_through: c.allowRelayThrough,
      paired_at: c.pairedAt,
      last_seen_at: c.lastSeenAt,
    }));
  }

  updateLanPairedClient(input: {
    clientPubKey: string;
    allowRelayThrough?: boolean;
    clientLabel?: string;
  }): LanPairedClientInfo {
    const updated = this.#stateDb.updateLanPairedClient(input.clientPubKey, {
      ...(input.allowRelayThrough !== undefined ? { allowRelayThrough: input.allowRelayThrough } : {}),
      ...(input.clientLabel !== undefined ? { clientLabel: input.clientLabel } : {}),
    });
    if (!updated) {
      throw new MeshCallError("not_found", "Unknown LAN paired client", {
        retryable: false,
        details: { reason: "lan_client_not_found" },
      });
    }
    return {
      client_pub_key: updated.clientPubKey,
      client_label: updated.clientLabel,
      platform: updated.platform,
      allow_relay_through: updated.allowRelayThrough,
      paired_at: updated.pairedAt,
      last_seen_at: updated.lastSeenAt,
    };
  }

  revokeLanPairedClient(clientPubKey: string): boolean {
    const revoked = this.#gate.revokeLanClient(clientPubKey);
    if (revoked) this.#emitStatus();
    return revoked;
  }

  async discoverLanDevices(input: {
    timeoutMs?: number;
    knownDeviceIds?: string[];
  }): Promise<LanDiscoveredDevice[]> {
    const selfIds = new Set<string>([
      this.#stateDb.getMachineId(),
      this.#stateDb.getOrCreateLanIdentity().deviceId,
    ]);
    const activeCloudId = this.#activeProfile()?.binding?.deviceId;
    if (activeCloudId) selfIds.add(activeCloudId);

    const discovered = this.options.lanOptions?.disableMdns
      ? []
      : await discoverLanDevicesViaMdns({
          timeoutMs: input.timeoutMs,
          excludeDeviceIds: selfIds,
        });

    const knownIds = new Set<string>(input.knownDeviceIds ?? []);
    for (const peer of this.#stateDb.listLanPeers()) {
      knownIds.add(peer.peerDeviceId);
      if (peer.cloudDeviceId) knownIds.add(peer.cloudDeviceId);
    }

    return discovered.map((d) => ({
      ...d,
      already_in_list: knownIds.has(d.device_id) || Boolean(d.cloud_device_id && knownIds.has(d.cloud_device_id)),
    }));
  }

  async probeLanEndpoints(input: {
    endpoints: string[];
    expectedDeviceId?: string;
    expectedE2EPublicKey?: string;
  }): Promise<{
    reachable: boolean;
    endpoint: string | null;
    hello: LanHelloPayload | null;
    latency_ms: number | null;
    error: string | null;
  }> {
    return this.#lanPeers.probeEndpoints(input);
  }

  async startLanPeerPairing(input: {
    uri?: string;
    endpoints?: string[];
    clientLabel?: string;
    allowRelay?: boolean;
    knownDeviceIds?: string[];
  }): Promise<StartLanPeerPairingResult> {
    return this.#lanPeers.startPairing(input);
  }

  async pollLanPeerPairing(pairingId: string): Promise<PollLanPeerPairingResult> {
    return this.#lanPeers.pollPairing(pairingId);
  }

  cancelLanPeerPairing(pairingId: string): boolean {
    return this.#lanPeers.cancelPairing(pairingId);
  }

  listLanPeers(): LanPeerInfo[] {
    return this.#lanPeers.listPeers();
  }

  updateLanPeer(input: {
    peerDeviceId: string;
    allowRelay?: boolean;
    pinnedEndpoint?: string | null;
    customEndpoints?: string[];
    name?: string;
  }): LanPeerInfo {
    const existing = this.#stateDb.getLanPeer(input.peerDeviceId);
    if (!existing) {
      throw new MeshCallError("not_found", `Unknown LAN peer: ${input.peerDeviceId}`, {
        retryable: false,
        details: { reason: "lan_peer_not_found" },
      });
    }
    let nextEndpoints = existing.endpoints;
    if (input.customEndpoints !== undefined) {
      const nonCustom = existing.endpoints.filter((e) => e.kind !== "custom");
      const custom: LanEndpointSpec[] = [];
      for (const raw of input.customEndpoints) {
        const parsed = parseEndpointString(raw, DEFAULT_LAN_PORT, "custom");
        if (parsed) custom.push({ ...parsed, kind: "custom", label: "Custom" });
      }
      nextEndpoints = dedupeEndpoints([...custom, ...nonCustom]);
    }
    const updated = this.#stateDb.upsertLanPeer({
      ...existing,
      ...(input.name !== undefined ? { name: input.name.trim() || existing.name } : {}),
      ...(input.allowRelay !== undefined ? { allowRelay: input.allowRelay } : {}),
      ...(input.pinnedEndpoint !== undefined ? { pinnedEndpoint: input.pinnedEndpoint } : {}),
      endpoints: nextEndpoints,
    });
    if (input.pinnedEndpoint !== undefined && input.pinnedEndpoint !== existing.pinnedEndpoint) {
      void this.#lanPeers.disconnectPeer(input.peerDeviceId);
    }
    this.#deviceService?.notifySettingsChanged();
    this.#emitStatus();
    return this.#lanPeers.toPeerInfo(updated);
  }

  async removeLanPeer(peerDeviceId: string): Promise<boolean> {
    return this.#lanPeers.removePeer(peerDeviceId);
  }

  async reconnectLanPeer(peerDeviceId: string): Promise<LanPeerInfo> {
    return this.#lanPeers.reconnectPeer(peerDeviceId);
  }

  // ── Host Desktop remote update bridge ──────────────────────────────────────────────────────────────────────────

  getHostUpdateState(): DeviceRemoteUpdateState {
    if (this.#hostUpdateWatchers.size === 0 || !this.#hostUpdateState) {
      return createUnsupportedRemoteUpdateState(this.connectorVersion);
    }
    return { ...this.#hostUpdateState };
  }

  reportHostUpdateState(state: DeviceRemoteUpdateState): DeviceRemoteUpdateState {
    const normalized: DeviceRemoteUpdateState = { ...state };
    this.#hostUpdateState = normalized;
    this.#deviceService?.notifyUpdateChanged();
    for (const wake of [...this.#hostUpdateStateWaiters]) {
      wake();
    }
    this.#hostUpdateStateWaiters.clear();
    return { ...normalized };
  }

  watchHostUpdateCommands(listener: (command: LocalAdminHostUpdateCommand) => void): () => void {
    this.#hostUpdateWatchers.add(listener);
    return () => {
      this.#hostUpdateWatchers.delete(listener);
      if (this.#hostUpdateWatchers.size === 0) {
        this.#hostUpdateState = null;
        this.#deviceService?.notifyUpdateChanged();
      }
    };
  }

  async #dispatchHostUpdateCommand(action: LocalAdminHostUpdateAction): Promise<DeviceRemoteUpdateState> {
    const current = this.getHostUpdateState();
    if (this.#hostUpdateWatchers.size === 0 || !current.supported) {
      throw new MeshCallError(
        "failed_precondition",
        "Remote updates require Agents Anywhere Desktop on this device",
        { retryable: false, details: { reason: "remote_update_unsupported" } },
      );
    }

    const emitCommand = (cmd: LocalAdminHostUpdateCommand) => {
      for (const listener of [...this.#hostUpdateWatchers]) {
        try {
          listener(cmd);
        } catch {
          // isolate listeners
        }
      }
    };

    if (action === "install") {
      if (!current.can_auto_install) {
        throw new MeshCallError(
          "failed_precondition",
          "Automatic restart-to-update is not supported by this Desktop build",
          { retryable: false, details: { reason: "auto_install_unsupported" } },
        );
      }
      if (current.status !== "ready") {
        throw new MeshCallError(
          "failed_precondition",
          "Update is not downloaded and ready to install yet",
          { retryable: false, details: { reason: "update_not_ready" } },
        );
      }
      const nextState: DeviceRemoteUpdateState = {
        ...current,
        status: "installing",
        error: null,
        error_detail: null,
      };
      this.#hostUpdateState = nextState;
      this.#deviceService?.notifyUpdateChanged();
      const command: LocalAdminHostUpdateCommand = { command_id: randomUUID(), action: "install" };
      if (this.#pendingUpdateInstallTimer) clearTimeout(this.#pendingUpdateInstallTimer);
      // Defer emitting the install command briefly so the RPC reply flushes to the remote client
      // before Desktop's beforeQuitAndInstall() tears down the managed Connector tunnel.
      this.#pendingUpdateInstallTimer = setTimeout(() => {
        this.#pendingUpdateInstallTimer = null;
        emitCommand(command);
      }, 150);
      this.#pendingUpdateInstallTimer.unref();
      return { ...nextState };
    }

    const waiter = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#hostUpdateStateWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, 400);
      timer.unref();
      this.#hostUpdateStateWaiters.add(finish);
    });

    emitCommand({ command_id: randomUUID(), action });
    await waiter;
    return this.getHostUpdateState();
  }

  // ── DeviceAdminController ──────────────────────────────────────────────────────────────────────────────────────

  getActiveProfile(): DeviceAdminProfile | null {
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    if (!profile || !binding) return null;
    return {
      profileId: profile.profileId,
      deviceId: binding.deviceId,
      deviceName: this.#activeDeviceName(),
      mode: binding.mode,
      devicePublicKey: binding.e2ePublicKey,
    };
  }

  async renameDevice(deviceName: string): Promise<void> {
    await this.#exclusive(async () => {
      const trimmed = deviceName.trim();
      if (!trimmed) return;
      this.#stateDb.updateSettings({ deviceName: trimmed }, { markCloudSync: false });
      this.#stateDb.clearPendingCloudAppearanceSync({ name: true });
      const profile = this.#activeProfile();
      if (profile?.binding && profile.binding.deviceName !== trimmed) {
        this.#stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...profile.binding,
          deviceName: trimmed,
        });
      }
      this.#localMcp?.refreshDiscovery();
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
    });
  }

  async setDeviceColor(deviceColor: string | null): Promise<void> {
    await this.#exclusive(async () => {
      this.#stateDb.updateSettings({ deviceColor }, { markCloudSync: false });
      this.#stateDb.clearPendingCloudAppearanceSync({ color: true });
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
    });
  }

  forceLogout(reason?: string): void {
    const profile = this.#activeProfile();
    if (!profile) return;
    const generation = this.#remoteGeneration;
    const effectiveReason = reason?.trim() || "remote_logout";
    // Defer teardown by one short tick so the DeviceAdmin/force_logout RPC response flushes over the
    // remote WebSocket before #disconnectRemoteInternal() closes the mesh.
    const timer = setTimeout(() => {
      this.#scheduleHandleRemoteRevoked(profile.profileId, generation, effectiveReason);
    }, 15);
    timer.unref();
  }

  closeTunnelSessions(input: CloseTunnelSessionsInput): number {
    const profile = this.#activeProfile();
    if (!profile) return 0;
    let closed = 0;
    if (input.tunnelId) {
      closed += this.#gate.closeTunnel(input.tunnelId, input.reason);
    }
    if (input.clientPubKey) {
      closed += this.#gate.closePeerSessions(profile.profileId, input.clientPubKey);
    }
    if (!input.tunnelId && !input.clientPubKey) {
      closed += this.#gate.closePeerSessions(profile.profileId);
      closed += this.#gate.closeAllTunnels(input.reason);
    }
    return closed;
  }

  revokeCollaboratorClients(input: RevokeCollaboratorClientsInput): RevokeCollaboratorClientsResult {
    const profile = this.#activeProfile();
    if (!profile) {
      return { revokedClients: 0, closedSessions: 0 };
    }
    const res = this.#gate.revokeCollaboratorClients(profile.profileId, input);
    if (res.revokedClients > 0) {
      this.#deviceService?.notifyPairedClientsChanged();
    }
    return res;
  }

  checkUpdate(): DeviceUpdateInfo {
    return {
      current_version: this.connectorVersion,
      latest_version: null,
      update_available: false,
      checked_at: new Date().toISOString(),
      release_url: null,
    };
  }
}

function isRevokedDeviceCredentialsError(err: unknown): boolean {
  return err instanceof CloudHttpError && err.status === 401;
}

function classifyCloudError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof CloudHttpError) {
    if (err.status === 401) {
      return new MeshCallError("unauthenticated", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "unauthenticated" },
      });
    }
    if (err.status === 403) {
      return new MeshCallError("permission_denied", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "permission_denied" },
      });
    }
    if (err.status === 404) {
      return new MeshCallError("not_found", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "not_found" },
      });
    }
    if (err.status >= 400 && err.status < 500) {
      return new InvalidArgumentError(err.message, {
        details: { status: err.status, reason: err.code ?? "cloud_http_error" },
      });
    }
    return new UnavailableError(err.message, {
      details: { status: err.status, reason: err.code ?? "cloud_unavailable" },
    });
  }
  return new UnavailableError(err instanceof Error ? err.message : String(err), {
    details: { reason: "server_unreachable" },
  });
}

function classifyLoginError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof CloudHttpError) {
    if (err.status >= 400 && err.status < 500) {
      return new InvalidArgumentError(err.message, {
        details: { status: err.status, reason: err.code ?? "cloud_http_error" },
      });
    }
    return new UnavailableError(err.message, {
      details: { status: err.status, reason: err.code ?? "cloud_unavailable" },
    });
  }
  return new UnavailableError(err instanceof Error ? err.message : String(err), {
    details: { reason: "server_unreachable" },
  });
}

export { CloudHttpError, readLocalAdminDiscovery };
export type { RouterCredentials };
export const CONNECTOR_BUSINESS_SERVICES = [...BUSINESS_SERVICES];
export { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE };
