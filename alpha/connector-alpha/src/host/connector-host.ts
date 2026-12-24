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

import { Context, type Fiber } from "cordis";
import {
  generateE2EKey,
  InvalidArgumentError,
  Mesh,
  MeshCallError,
  Router,
  type RouterCredentials,
} from "meshcall";

import {
  getChannelProfile,
  resolveChannel,
  type AppChannel,
  type ChannelIdentity,
} from "../common/channel.js";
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
  canonicalizeServerUrl,
  resolveDataDir,
} from "../common/paths.js";
import { devicePlatform } from "../runtime/device/device-ops.js";
import { TerminalManager } from "../runtime/terminal/terminal-manager.js";
import { PreviewManager, type FrpcRunner } from "../runtime/preview/preview-manager.js";
import { AGENT_CATALOG } from "../runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../runtime/agents/agent-process.js";
import {
  AgentDriverRegistryService,
  AgentSupervisorService,
} from "../runtime/agents/drivers/index.js";
import { AgentConfigEngine, type AgentConfigEnvOptions } from "../runtime/agent-config/index.js";
import {
  MultiAgentAapHub,
  type MultiAgentAapHubOptions,
} from "../runtime/agents/multi-agent-aap-hub.js";
import {
  AccountService,
  classifyCloudError,
  CloudAppearanceSyncPlugin,
  ConnectorHostBusService,
  HostRemoteUpdateService,
  LanMdnsPlugin,
  LanRuntimeService,
  LocalMcpService,
  LocalMeshService,
  PairingAndLanPeersService,
  PENDING_LOGIN_KV_KEY,
  PresencePlugin,
  PushDispatcherPlugin,
  REMOTE_LOGOUT_SEQ_KV_KEY,
  RemoteLinkMonitorPlugin,
  RemoteMeshService,
  TelemetryService,
  type PersistedDeviceCodePendingLogin,
  type PersistedHandoffPendingLogin,
  type PersistedPendingLogin,
} from "./cordis/index.js";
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
  type DeviceRemoteUpdateState,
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
  CloudClient,
  CloudHttpError,
  isDeviceIdConflict,
  isMethodNotFound,
  type CloudDeviceRecord,
  type RouterTokenEntry,
} from "./cloud-client.js";
import { LocalRouterHost } from "./local-router-host.js";
import {
  buildAdvertisedEndpoints,
  inspectNetworkInterfaces,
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

import {
  classifyRuntimeErrorCode,
  isTelemetryDisabledByEnv,
  type TelemetryReporter,
  type TelemetryReporterOptions,
} from "../runtime/telemetry/telemetry-reporter.js";
import { CONNECTOR_VERSION } from "../common/version.js";
export { CONNECTOR_VERSION };

const ADMIN_TOKEN_TTL_SECONDS = 29 * 24 * 3600;
const LOCAL_TUNNEL_TTL_SECONDS = 24 * 3600;
const REMOTE_RETRY_INITIAL_MS = 2_000;
const REMOTE_RETRY_MAX_MS = 60_000;
const DEFAULT_REMOTE_LINK_MONITOR_INTERVAL_MS = 2_000;
const DEFAULT_NOTIFY_PUSH_COOLDOWN_MS = 4_000;
const NOTIFY_PUSH_TIMEOUT_MS = 5_000;

export interface ConnectorHostOptions {
  dataDir: string;
  channel?: AppChannel;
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
  /** Optional overrides for the built-in anonymized telemetry reporter (primarily for tests). */
  telemetryOptions?: Partial<TelemetryReporterOptions>;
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

export {
  PENDING_LOGIN_KV_KEY,
  REMOTE_LOGOUT_SEQ_KV_KEY,
  type PersistedDeviceCodePendingLogin,
  type PersistedHandoffPendingLogin,
  type PersistedPendingLogin,
};

type Connection = LocalAdminStatus["connection"];

export class ConnectorHost implements LocalAdminController, DeviceAdminController {
  readonly options: ConnectorHostOptions;
  readonly channel: AppChannel;
  readonly #channelProfile: ChannelIdentity;
  readonly dataDir: string;
  readonly hostMode: LockHostMode;
  readonly connectorVersion: string;

  #started = false;
  #startInFlight: Promise<ConnectorReadyPayload> | null = null;
  #stopRequested = false;
  #stopping: Promise<void> | null = null;
  #startedAt = new Date().toISOString();
  #instanceNonce = randomUUID();

  readonly #ctx = new Context();
  #hostBus: ConnectorHostBusService | null = null;
  #telemetryService: TelemetryService | null = null;
  #accountService: AccountService | null = null;
  #pairingService: PairingAndLanPeersService | null = null;
  #remoteUpdateService: HostRemoteUpdateService | null = null;
  #localMeshService: LocalMeshService | null = null;
  #localMcpFiber: Fiber<LocalMcpService> | null = null;
  #localMcpService: LocalMcpService | null = null;
  #lanRuntimeFiber: Fiber<LanRuntimeService> | null = null;
  #lanRuntimeService: LanRuntimeService | null = null;
  #lanMdnsFiber: Fiber | null = null;
  #remoteFiber: Fiber<RemoteMeshService> | null = null;
  #remoteService: RemoteMeshService | null = null;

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
  #lanLastError: string | null = null;

  #localAdminService!: LocalAdminService;
  #deviceAdminService!: DeviceAdminService;
  #deviceService!: DeviceService;
  #businessServices: object[] = [];
  #lanBusinessServices: object[] = [];
  #unsubscribeHubRuntime: (() => void) | null = null;
  #releaseGlobalProxyAgents: (() => void) | null = null;
  #serviceFetch: typeof fetch | undefined;
  #driveProgressInFlight = new Set<string>();

  #remoteRetryTimer: NodeJS.Timeout | null = null;
  #remoteRetryDelay = REMOTE_RETRY_INITIAL_MS;
  #remoteGeneration = 0;
  #routerToken: { token: string; expiresAtMs: number } | null = null;

  #connection: Connection = "offline";
  #lastError: string | null = null;
  #statusListeners = new Set<(s: LocalAdminStatus) => void>();
  #adminToken = "";
  #readyPayload: ConnectorReadyPayload | null = null;
  #mutex: Promise<unknown> = Promise.resolve();

  constructor(options: ConnectorHostOptions) {
    this.options = options;
    this.channel = resolveChannel(options.channel ? { channel: options.channel } : undefined);
    this.#channelProfile = getChannelProfile(this.channel);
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
  get cordis(): Context {
    return this.#ctx;
  }
  get telemetry(): TelemetryReporter | null {
    return this.#telemetryService?.reporter ?? null;
  }
  get localRouter(): LocalRouterHost {
    if (!this.#localMeshService) throw new Error("ConnectorHost is not started");
    return this.#localMeshService.router;
  }
  get ready(): ConnectorReadyPayload {
    if (!this.#readyPayload) throw new Error("ConnectorHost is not started");
    return this.#readyPayload;
  }
  get instanceNonce(): string {
    return this.#lock?.instanceNonce ?? this.#instanceNonce;
  }
  get remoteConnected(): boolean {
    return this.#remoteService?.isRouterConnected ?? false;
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
        this.#hostBus = await this.#ctx.use(ConnectorHostBusService);
        this.#hostBus.on("status:changed", () => this.#emitStatus());
        this.#cloud = this.options.cloudClient ?? new CloudClient({ fetchImpl: this.#serviceFetch });
        this.#accountService = await this.#ctx.use(AccountService, {
          stateDb: this.#stateDb,
          cloud: this.#cloud,
          ...(this.options.defaultServerUrl !== undefined
            ? { defaultServerUrl: this.options.defaultServerUrl }
            : {}),
          channelDefaultCloudServerUrl: this.#channelProfile.defaultCloudServerUrl,
          ...(this.options.deviceName !== undefined ? { optionDeviceName: this.options.deviceName } : {}),
          exclusive: (fn) => this.#exclusive(fn),
          syncLocalInstance: () => this.#syncLocalInstance(),
          syncLocalMcpServer: () => this.#syncLocalMcpServer(),
          disconnectRemote: () => this.#disconnectRemoteInternal(),
          maybeAutoConnectRemote: (opts) => this.#maybeAutoConnectRemote(opts),
          clearRouterToken: () => {
            this.#routerToken = null;
          },
          setOfflineConnection: () => this.#setConnection("offline"),
          log: (level, message, fields) => this.#log(level, message, fields),
        });
        this.#remoteUpdateService = await this.#ctx.use(HostRemoteUpdateService, {
          connectorVersion: this.connectorVersion,
          onUpdateChanged: () => this.#deviceService?.notifyUpdateChanged(),
        });
        this.#telemetryService = await this.#ctx.use(TelemetryService, {
          reporterOptions: {
            isEnabled: () => this.#stateDb.getSettings().telemetryEnabled,
            getAnonId: (now) => this.#stateDb.getOrRotateTelemetryAnonId(now),
            getServerUrl: () => this.#activeProfile()?.serverUrl ?? null,
            getHeartbeatContext: () => {
              const binding = this.#activeProfile()?.binding;
              const mode = binding ? (binding.mode === "encrypted" ? "encrypted" : "standard") : "local_only";
              return {
                mode,
                lanEnabled: this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort).enabled,
              };
            },
            getInstalledAgentIds: () =>
              this.#hub?.lastScanEntries().filter((entry) => entry.installed).map((entry) => entry.agent_id) ?? [],
            channel: this.channel,
            appVersion: this.connectorVersion,
            fetchImpl: this.#serviceFetch,
            ...(this.options.telemetryOptions ?? {}),
          },
        });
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
        await this.#ctx.use(PushDispatcherPlugin, {
          cooldownMs: this.options.notifyPushCooldownMs ?? DEFAULT_NOTIFY_PUSH_COOLDOWN_MS,
          timeoutMs: NOTIFY_PUSH_TIMEOUT_MS,
          getDeviceName: () => this.#activeDeviceName(),
          log: (level, message) => this.#log(level, message),
        });
        await this.#ctx.use(CloudAppearanceSyncPlugin, {
          stateDb: this.#stateDb,
          cloud: this.#cloud,
          getActiveProfile: () => this.#activeProfile(),
          getDeviceName: () => this.#activeDeviceName(),
          freshAuth: (profile) => this.#freshAuth(profile),
          log: (level, message) => this.#log(level, message),
        });
        await this.#ctx.use(AgentDriverRegistryService);
        await this.#ctx.use(AgentSupervisorService);
        this.#hub = new MultiAgentAapHub({
          stateDb: this.#stateDb,
          cacheDb: this.#cacheDb,
          dataDir: this.dataDir,
          logStore: this.#logStore,
          agentConfig: this.#agentConfig,
          catalog: AGENT_CATALOG,
          cordis: this.#ctx,
          onSessionNotification: (event) => {
            this.#hostBus?.emit("session:notification", event);
          },
          onProjectsChanged: () => {
            this.#deviceService?.notifyProjectsChanged();
            this.#hostBus?.emit("projects:changed");
          },
          ...(this.telemetry ? { telemetry: this.telemetry } : {}),
          ...(this.options.agentHandlerFactory ? { handlerFactory: this.options.agentHandlerFactory } : {}),
          ...(this.options.hubOptions ?? {}),
        });
        await this.#hub.builtinDriversReady;
        if (this.options.enablePresence !== false) {
          this.#ctx.use(PresencePlugin, {
            connectorVersion: this.connectorVersion,
            stateDb: this.#stateDb,
            hub: this.#hub,
            getMode: (fallback) => this.#activeProfile()?.binding?.mode ?? fallback,
            fetchLatestRouterTokens: () => this.#latestRouterTokens(),
            onRevoked: (profileId) => this.#scheduleHandleRemoteRevoked(profileId, this.#remoteGeneration),
            ...(this.options.presenceIntervalMs !== undefined
              ? { presenceIntervalMs: this.options.presenceIntervalMs }
              : {}),
            log: (level, message) => this.#log(level, message),
          });
        }
        this.#ctx.use(RemoteLinkMonitorPlugin, {
          intervalMs:
            this.options.remoteLinkMonitorIntervalMs ?? DEFAULT_REMOTE_LINK_MONITOR_INTERVAL_MS,
          isCurrentlyOnline: () => this.#connection === "online",
          onLinkLost: () => {
            this.#log("warn", "remote router link lost; waiting for MeshCall reconnect");
            this.#setConnection("connecting", "Remote router connection interrupted; reconnecting");
          },
          onLinkRestored: () => {
            this.#log("info", "remote router link restored");
            this.#setConnection("online", null);
          },
        });

        this.#pairingService = await this.#ctx.use(PairingAndLanPeersService, {
          stateDb: this.#stateDb,
          sas: this.#sas,
          gate: this.#gate,
          defaultLanPort: this.#channelProfile.defaultLanPort,
          lanMdnsServiceType: this.#channelProfile.lanMdnsServiceType,
          disableMdns: Boolean(this.options.lanOptions?.disableMdns),
          getActiveProfile: () => this.#activeProfile(),
          requireProfile: () => this.#requireProfile(),
          getDeviceName: () => this.#activeDeviceName(),
          onNotifySettingsChanged: () => this.#deviceService?.notifySettingsChanged(),
          onNotifyPairedClientsChanged: () => this.#deviceService?.notifyPairedClientsChanged(),
          onRecordLanPairingTelemetry: () => this.telemetry?.recordFeatureUsed("lan_pairing"),
          onLog: (level, message, fields) => this.#log(level, message, fields),
        });

        this.#buildServices();

        this.#localMeshService = await this.#ctx.use(LocalMeshService, {
          routerOptions: {
            dataDir: this.dataDir,
            ...(this.options.host ? { host: this.options.host } : {}),
            ...(this.options.port !== undefined ? { port: this.options.port } : {}),
            ...(this.options.routerBinaryPath ? { binaryPath: this.options.routerBinaryPath } : {}),
            httpCorsOrigins: this.options.httpCorsOrigins ?? ["app://aa"],
          },
          instanceNonce: this.instanceNonce,
          initialBusinessInstanceId: this.#activeInstanceId(),
          localAdminService: this.#localAdminService,
          businessServices: this.#businessServices,
          gate: this.#gate,
          onRouterStarted: (latencyMs) => {
            this.telemetry?.recordConnectionResult({
              connection: "local",
              outcome: "ok",
              latencyMs,
            });
          },
        });
        checkNotStopped();

        this.#hub.start();
        let lastPresenceRuntimes = this.#hub.getPresenceSummary().runtimes.join(",");
        this.#unsubscribeHubRuntime = this.#hub.subscribeRuntime(() => {
          const nextRuntimes = this.#hub.getPresenceSummary().runtimes.join(",");
          if (nextRuntimes !== lastPresenceRuntimes) {
            lastPresenceRuntimes = nextRuntimes;
            this.#hostBus?.emit("hub:runtime_changed");
          }
        });
        await this.#syncLocalMcpServer();
        checkNotStopped();
        if (this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort).enabled) {
          await this.#startLanRuntime().catch((err) => {
            this.#lanLastError = err instanceof Error ? err.message : String(err);
            this.#log("warn", "LAN service failed to start on boot", { error: this.#lanLastError });
          });
          checkNotStopped();
        }

        const admin = await this.#localMeshService.issueAdminToken(ADMIN_TOKEN_TTL_SECONDS);
        checkNotStopped();
        this.#adminToken = admin.token;
        const tunnel = await this.#localMeshService.router.openLocalTunnel({
          instanceId: this.#activeInstanceId(),
          ttlSeconds: LOCAL_TUNNEL_TTL_SECONDS,
          principal: "desktop",
        });
        checkNotStopped();
        this.#lock?.writeLocalAdminDiscovery({
          routerUrl: this.#localMeshService.url,
          httpUrl: this.#localMeshService.httpUrl,
          adminToken: admin.token,
        });

        this.#readyPayload = this.#buildReady(tunnel.credential, tunnel.expires_at_unix_ms);
        this.#log("info", "connector ready", { mode: this.hostMode });
        this.#telemetryService?.start();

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
      router_url: this.#localMeshService!.url,
      http_url: this.#localMeshService!.httpUrl,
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
    if (this.#remoteRetryTimer) clearTimeout(this.#remoteRetryTimer);
    this.#remoteRetryTimer = null;
    this.#remoteGeneration += 1;
    this.#accountService?.abortLoginWatchers();
    await quiet(() => this.#disconnectRemoteInternal());
    // Let any in-flight state-changing operation bail out before the routers go away.
    await quiet(() => this.#mutex);
    await quiet(() => this.#disconnectRemoteInternal());
    // Dispose the Cordis root fiber: cascades in reverse dependency order across
    // RemoteMesh (+ Presence, Push, LinkMonitor, CloudAppearanceSync), LanMdns -> LanRuntime,
    // LocalMcp, LocalMesh (LocalBusiness -> LocalAdmin -> LocalRouter), HostRemoteUpdate,
    // PairingAndLanPeers, Account, Telemetry, and HostBus.
    await quiet(() => this.#ctx.fiber.dispose());
    this.#remoteFiber = null;
    this.#remoteService = null;
    this.#lanMdnsFiber = null;
    this.#lanRuntimeFiber = null;
    this.#lanRuntimeService = null;
    this.#localMcpFiber = null;
    this.#localMcpService = null;
    this.#localMeshService = null;
    this.#remoteUpdateService = null;
    this.#pairingService = null;
    this.#accountService = null;
    this.#telemetryService = null;
    this.#hostBus = null;
    this.#unsubscribeHubRuntime?.();
    this.#unsubscribeHubRuntime = null;
    this.#releaseGlobalProxyAgents?.();
    this.#releaseGlobalProxyAgents = null;
    await quiet(() => this.#previews?.disposeAll());
    await quiet(() => this.#terminals?.disposeAll());
    await quiet(() => this.#hub?.dispose());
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
      ...(this.telemetry ? { telemetry: this.telemetry } : {}),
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
        // Reactive fan-out via Cordis HostBus: LocalMcp, CloudAppearanceSync, LanMdns,
        // Telemetry, and Presence each subscribe independently and clean up on unload.
        this.#hostBus?.emit("settings:changed", {
          ...(changed?.deviceNameChanged ? { deviceNameChanged: true } : {}),
          ...(changed?.deviceColorChanged ? { deviceColorChanged: true } : {}),
          ...(changed?.telemetryEnabledChanged ? { telemetryEnabledChanged: true } : {}),
        });
        this.#emitStatus();
      },
      onProjectsChanged: () => {
        this.#hostBus?.emit("projects:changed");
      },
      getRemoteUpdateState: () => this.getHostUpdateState(),
      onRemoteUpdateCommand: (action) => this.#remoteUpdateService!.dispatchCommand(action),
      onDriveUploadProgress: (ev) => {
        this.#reportDriveUploadProgress(ev);
      },
      lanPeers: this.#pairingService!.lanPeers,
      getLanEndpoints: () => this.#advertisedLanEndpoints(),
      getOrchesInstallerOptions: () => ({ channel: this.channel }),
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
      this.#localMeshService?.url,
      this.#localMeshService?.httpUrl,
      this.#localMcpService?.url,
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
    const lanPort = this.#lanRuntimeService?.port;
    if (lanPort) ports.push(lanPort);
    const lanInternalPort = this.#lanRuntimeService?.internalRouterPort;
    if (lanInternalPort) ports.push(lanInternalPort);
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
    return this.#channelProfile.defaultLocalMcpPort;
  }

  async #syncLocalMcpServer(): Promise<void> {
    const shouldRun = !this.#stopping && this.#effectiveAllowLocalMcp();
    if (shouldRun) {
      if (!this.#localMcpFiber) {
        const fiber = this.#ctx.use(LocalMcpService, {
          serverOptions: {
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
          },
        });
        this.#localMcpFiber = fiber;
        try {
          this.#localMcpService = await fiber;
        } catch (err) {
          if (this.#localMcpFiber === fiber) {
            this.#localMcpFiber = null;
            this.#localMcpService = null;
          }
          await fiber.dispose().catch(() => undefined);
          throw err;
        }
      }
    } else if (this.#localMcpFiber) {
      const fiber = this.#localMcpFiber;
      this.#localMcpFiber = null;
      this.#localMcpService = null;
      await fiber.dispose().catch(() => undefined);
    }
  }

  #buildLocalMcpConfig(): LocalAdminLocalMcpConfig {
    const allowLocalMcp = this.#effectiveAllowLocalMcp();
    const mode = this.#activeProfile()?.binding?.mode ?? null;
    const releaseDefaultDir = resolveDataDir(undefined, {}, { channel: "release" });
    const extraDirArgs =
      path.resolve(this.dataDir) !== path.resolve(releaseDefaultDir) ? ["--data-dir", this.dataDir] : [];
    const argvEntry = process.argv[1] ? path.resolve(process.argv[1]) : "";
    const hasScriptEntry = /\.(?:[cm]?js)$/i.test(argvEntry);
    const stdioCommand = hasScriptEntry ? process.execPath : this.#channelProfile.cliCommandNames[1];
    const stdioArgs = hasScriptEntry
      ? [argvEntry, "mcp", "serve", ...extraDirArgs]
      : ["mcp", "serve", ...extraDirArgs];
    const stdioEnv: Record<string, string> =
      hasScriptEntry && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};

    return {
      allow_mcp: allowLocalMcp,
      mode,
      url: allowLocalMcp ? (this.#localMcpService?.url ?? null) : null,
      token: allowLocalMcp ? this.#stateDb.getOrCreateLocalMcpToken() : null,
      data_dir: this.dataDir,
      stdio_command: stdioCommand,
      stdio_args: stdioArgs,
      stdio_env: stdioEnv,
    };
  }

  /** The business instance id follows the active profile's device id; re-mount only the business mesh when it changes. */
  async #syncLocalInstance(): Promise<void> {
    if (this.#stopping || !this.#localMeshService) return;
    await this.#localMeshService.syncBusinessInstance(this.#activeInstanceId());
  }

  // ── profile helpers (delegated to AccountService) ──────────────────────────────────────────────────────────────

  #activeProfile(): ProfileRecord | null {
    return this.#accountService?.activeProfile() ?? null;
  }

  #requireProfile(): ProfileRecord {
    return this.#accountService!.requireProfile();
  }

  #cloudCredentials(): { serverUrl: string; accessToken: string; deviceId?: string } | null {
    return this.#accountService?.cloudCredentials() ?? null;
  }

  #freshAuth(profile: ProfileRecord, minValidityMs?: number): Promise<ProfileRecord> {
    return this.#accountService!.freshAuth(profile, minValidityMs);
  }

  // ── status ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #emitStatus(): void {
    if (this.#statusListeners.size === 0 || !this.#localMeshService) return;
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
      router_url: this.#localMeshService!.url,
      http_url: this.#localMeshService!.httpUrl,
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
      mcp_url: this.#localMcpService?.url ?? null,
      e2e_public_key: binding?.e2ePublicKey ?? null,
      connection: this.#connection,
      last_error: this.#lastError,
      remote_logout_seq: this.#accountService?.getRemoteLogoutSeq() ?? 0,
      lan_enabled: this.#stateDb.getLanSettings().enabled,
      lan_running: this.#lanRuntimeService?.isRunning ?? false,
      lan_port: this.#lanRuntimeService?.port ?? null,
      lan_device_id: this.#stateDb.getOrCreateLanIdentity().deviceId,
      telemetry_enabled: this.#stateDb.getSettings().telemetryEnabled,
      telemetry_env_disabled: isTelemetryDisabledByEnv(process.env),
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

  // ── account (delegated to AccountService) ──────────────────────────────────────────────────────────────────────

  getAuthStatus(): LocalAdminAuthStatus {
    return this.#accountService!.getAuthStatus();
  }

  loginStart(input: { serverUrl?: string; accessLevel: LocalAdminAccessLevel }): Promise<LocalAdminLoginStart> {
    return this.#accountService!.loginStart(input);
  }

  loginHandoffStart(input: {
    serverUrl: string;
    userId: string;
    loginToken: string;
  }): Promise<LocalAdminLoginHandoffStart> {
    return this.#accountService!.loginHandoffStart(input);
  }

  loginPoll(): Promise<LocalAdminLoginState> {
    return this.#accountService!.loginPoll();
  }

  loginCancel(): Promise<{ cancelled: boolean }> {
    return this.#accountService!.loginCancel();
  }

  watchLogin(signal: AbortSignal): AsyncIterable<LocalAdminLoginState> {
    return this.#accountService!.watchLogin(signal);
  }

  getAccessToken(input: { minValiditySeconds?: number }): Promise<LocalAdminAccessToken> {
    return this.#accountService!.getAccessToken(input);
  }

  logout(input: { unbind: boolean }): Promise<{ loggedOut: boolean; unbound: boolean }> {
    return this.#accountService!.logout(input);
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
      this.#hostBus?.emit("settings:changed", {
        deviceNameChanged: true,
        deviceColorChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
    }
    return changed;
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
      if (this.#effectiveAllowLocalMcp() && !this.#localMcpService?.isRunning) {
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
        this.#hostBus?.emit("settings:changed", {
          localMcpTokenRotated: true,
          skipCloudAppearanceSync: true,
        });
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
        (this.#remoteService !== null || this.#connection === "connecting" || this.#connection === "error");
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
    this.#accountService?.clearPendingLogin();
    this.#routerToken = null;
    this.#accountService?.bumpRemoteLogoutSeq();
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

  async #connectRemoteInternal(
    throwOnError: boolean,
    options?: { allowFullLogoutOnRevoked?: boolean },
  ): Promise<void> {
    const profile = this.#activeProfile();
    const binding = profile?.binding;
    if (!profile || !profile.auth || !binding?.enrollOnline) return;
    await this.#disconnectRemoteInternal();
    const generation = ++this.#remoteGeneration;
    const connectStartedAt = Date.now();
    this.#setConnection("connecting");
    try {
      const entries = await this.#latestRouterTokens();
      if (this.#stopping || generation !== this.#remoteGeneration) return;
      const fiber = this.#ctx.use(RemoteMeshService, {
        profile,
        binding,
        initialTokens: entries,
        getCachedRouterToken: () => this.#routerToken,
        fetchLatestRouterTokens: () => this.#latestRouterTokens(),
        isRevokedCredentialsError: isRevokedDeviceCredentialsError,
        onRevoked: (profileId) => this.#scheduleHandleRemoteRevoked(profileId, generation),
        ...(this.options.buildRemoteMesh ? { buildRemoteMesh: this.options.buildRemoteMesh } : {}),
        deviceAdminService: this.#deviceAdminService,
        businessServices: this.#businessServices,
        gate: this.#gate,
      });
      this.#remoteFiber = fiber;
      let service: RemoteMeshService;
      try {
        service = await fiber;
      } catch (serveErr) {
        if (this.#remoteFiber === fiber) {
          this.#remoteFiber = null;
          this.#remoteService = null;
        }
        await fiber.dispose().catch(() => undefined);
        throw serveErr;
      }
      if (this.#stopping || generation !== this.#remoteGeneration) {
        if (this.#remoteFiber === fiber) {
          this.#remoteFiber = null;
          this.#remoteService = null;
        }
        await fiber.dispose().catch(() => undefined);
        return;
      }
      this.#remoteService = service;
      this.#remoteRetryDelay = REMOTE_RETRY_INITIAL_MS;
      this.#setConnection("online");
      this.telemetry?.recordConnectionResult({
        connection: "cloud",
        outcome: "ok",
        latencyMs: Date.now() - connectStartedAt,
      });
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
      this.telemetry?.recordConnectionResult({
        connection: "cloud",
        outcome: "error",
        latencyMs: Date.now() - connectStartedAt,
        errorCode: classifyRuntimeErrorCode(error),
      });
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

  async #disconnectRemoteInternal(): Promise<void> {
    this.#remoteGeneration += 1;
    const fiber = this.#remoteFiber;
    this.#remoteFiber = null;
    this.#remoteService = null;
    this.#routerToken = null;
    // Disposing the RemoteMeshService Fiber automatically tears down Presence,
    // LinkMonitor, and PushDispatcher remote context before closing the Mesh.
    await fiber?.dispose().catch(() => undefined);
  }

  // ── local access (delegated to LocalMeshService) ───────────────────────────────────────────────────────────────

  openLocalTunnel(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalTunnel> {
    return this.#localMeshService!.openLocalTunnel(this.#activeInstanceId(), input);
  }

  issueLocalToken(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalToken> {
    return this.#localMeshService!.issueLocalToken(input);
  }

  // ── pairing & clients (delegated to PairingAndLanPeersService) ─────────────────────────────────────────────────

  listPairings(includeTerminal: boolean): SasPairingView[] {
    return this.#pairingService!.listPairings(includeTerminal);
  }

  watchPairings(listener: SasPairingListener): () => void {
    return this.#pairingService!.watchPairings(listener);
  }

  resolvePairing(input: { pairingId: string; decision: SasPairingDecision; expectedSasCode?: string }): SasPairingResolveResult {
    return this.#pairingService!.resolvePairing(input);
  }

  listClients(): { profileId: string | null; clients: PairedClientRecord[] } {
    return this.#pairingService!.listClients();
  }

  addClient(input: { clientPubKey: string; clientLabel: string; platform?: string }): PairedClientRecord {
    return this.#pairingService!.addClient(input);
  }

  revokeClient(clientPubKey: string): boolean {
    return this.#pairingService!.revokeClient(clientPubKey);
  }

  async clearCache(): Promise<void> {
    this.#cacheDb.clearAll();
    this.#log("info", "cache cleared");
  }

  async setTelemetry(enabled: boolean): Promise<{ telemetryEnabled: boolean; telemetryEnvDisabled: boolean }> {
    return this.#exclusive(async () => {
      const updated = this.#stateDb.updateSettings({ telemetryEnabled: enabled }, { markCloudSync: false });
      const envDisabled = isTelemetryDisabledByEnv(process.env);
      this.#hostBus?.emit("settings:changed", {
        telemetryEnabledChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
      return {
        telemetryEnabled: updated.telemetryEnabled,
        telemetryEnvDisabled: envDisabled,
      };
    });
  }

  // ── LAN service & outbound LAN/VPN peers (independent of cloud profiles) ───────────────────────────────────────

  #advertisedLanEndpoints(portOverride?: number): LanEndpointSpec[] {
    const settings = this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort);
    const port = portOverride ?? this.#lanRuntimeService?.port ?? settings.port;
    if (!port || port <= 0) return [];
    return buildAdvertisedEndpoints(settings, port, inspectNetworkInterfaces());
  }

  #resolveLanBindHosts(): string[] {
    const settings = this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort);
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

  async #syncLanMdns(enabled: boolean): Promise<void> {
    const shouldRun =
      enabled && !this.options.lanOptions?.disableMdns && Boolean(this.#lanRuntimeService?.isRunning);
    if (shouldRun) {
      if (!this.#lanMdnsFiber) {
        const fiber = this.#ctx.use(LanMdnsPlugin, {
          serviceType: this.#channelProfile.lanMdnsServiceType,
          stateDb: this.#stateDb,
          getDeviceName: () => this.#activeDeviceName(),
          getDeviceColor: () => this.#stateDb.getSettings().deviceColor,
          getAdvertisedEndpoints: (portOverride) => this.#advertisedLanEndpoints(portOverride),
          onLog: (level, msg, fields) => this.#log(level, msg, fields),
        });
        this.#lanMdnsFiber = fiber;
        try {
          await fiber;
        } catch (err) {
          if (this.#lanMdnsFiber === fiber) this.#lanMdnsFiber = null;
          await fiber.dispose().catch(() => undefined);
          throw err;
        }
      }
    } else if (this.#lanMdnsFiber) {
      const fiber = this.#lanMdnsFiber;
      this.#lanMdnsFiber = null;
      await fiber.dispose().catch(() => undefined);
    }
  }

  async #startLanRuntime(): Promise<void> {
    if (this.#lanRuntimeService?.isRunning) return;
    const lanStartedAt = Date.now();
    const settings = this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort);
    try {
      const bindHosts = this.#resolveLanBindHosts();
      const fiber = this.#ctx.use(LanRuntimeService, {
        dataDir: this.dataDir,
        ...(this.options.routerBinaryPath ? { routerBinaryPath: this.options.routerBinaryPath } : {}),
        defaultLanPort: this.#channelProfile.defaultLanPort,
        port: settings.port,
        bindHosts,
        allowPortFallback: this.options.lanOptions?.allowPortFallback !== false,
        stateDb: this.#stateDb,
        sas: this.#sas,
        gate: this.#gate,
        businessServices: this.#lanBusinessServices,
        connectorVersion: this.connectorVersion,
        getCloudDeviceId: () => this.#activeProfile()?.binding?.deviceId ?? null,
        getDeviceName: () => this.#activeDeviceName(),
        getDeviceColor: () => this.#stateDb.getSettings().deviceColor,
        getAdvertisedEndpoints: (portOverride) => this.#advertisedLanEndpoints(portOverride),
        onLog: (level, message, fields) => this.#log(level, message, fields),
      });
      this.#lanRuntimeFiber = fiber;
      try {
        this.#lanRuntimeService = await fiber;
      } catch (err) {
        if (this.#lanRuntimeFiber === fiber) {
          this.#lanRuntimeFiber = null;
          this.#lanRuntimeService = null;
        }
        await fiber.dispose().catch(() => undefined);
        throw err;
      }
      this.#lanLastError = null;
      await this.#syncLanMdns(settings.mdnsEnabled);
      this.telemetry?.recordConnectionResult({
        connection: "lan",
        outcome: "ok",
        latencyMs: Date.now() - lanStartedAt,
      });
      this.#emitStatus();
    } catch (err) {
      await this.#stopLanRuntime().catch(() => undefined);
      this.#lanLastError = err instanceof Error ? err.message : String(err);
      this.telemetry?.recordConnectionResult({
        connection: "lan",
        outcome: "error",
        latencyMs: Date.now() - lanStartedAt,
        errorCode: classifyRuntimeErrorCode(err),
      });
      this.#emitStatus();
      throw err;
    }
  }

  async #stopLanRuntime(): Promise<void> {
    const mdnsFiber = this.#lanMdnsFiber;
    const lanFiber = this.#lanRuntimeFiber;
    this.#lanMdnsFiber = null;
    this.#lanRuntimeFiber = null;
    this.#lanRuntimeService = null;
    // Disposing LanRuntimeService automatically stops LanMdnsPlugin first,
    // closes LAN sessions, stops LanGateway, unmounts LanMesh, and stops LanRouter.
    await mdnsFiber?.dispose().catch(() => undefined);
    await lanFiber?.dispose().catch(() => undefined);
  }

  getLanStatus(): LanStatus {
    const settings = this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort);
    const identity = this.#stateDb.getOrCreateLanIdentity();
    const interfaces = inspectNetworkInterfaces();
    const actualPort = this.#lanRuntimeService?.port ?? null;
    const effectivePort = actualPort ?? (settings.port > 0 ? settings.port : this.#channelProfile.defaultLanPort);
    const endpoints = buildAdvertisedEndpoints(settings, effectivePort, interfaces);
    return {
      enabled: settings.enabled,
      running: this.#lanRuntimeService?.isRunning ?? false,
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
      const prev = this.#stateDb.getLanSettings(this.#channelProfile.defaultLanPort);
      const next = this.#stateDb.updateLanSettings(patch, this.#channelProfile.defaultLanPort);
      const needsRestart =
        prev.port !== next.port ||
        prev.bindMode !== next.bindMode ||
        JSON.stringify(prev.selectedInterfaces) !== JSON.stringify(next.selectedInterfaces);

      if (!next.enabled) {
        this.#lanLastError = null;
        await this.#stopLanRuntime();
      } else if (!this.#lanRuntimeService?.isRunning || needsRestart) {
        await this.#stopLanRuntime();
        await this.#startLanRuntime();
      } else if (prev.mdnsEnabled !== next.mdnsEnabled) {
        await this.#syncLanMdns(next.mdnsEnabled);
      }
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
      return this.getLanStatus();
    });
  }

  createLanPairingQr(ttlSeconds?: number): LanPairingQrResult {
    if (!this.#lanRuntimeService?.isRunning) {
      throw new MeshCallError("failed_precondition", "Enable the LAN service before generating a pairing QR", {
        retryable: false,
        details: { reason: "lan_not_running" },
      });
    }
    return this.#lanRuntimeService.createPairingQr(ttlSeconds);
  }

  listLanPairedClients(): LanPairedClientInfo[] {
    return this.#pairingService!.listLanPairedClients();
  }

  updateLanPairedClient(input: {
    clientPubKey: string;
    allowRelayThrough?: boolean;
    clientLabel?: string;
  }): LanPairedClientInfo {
    return this.#pairingService!.updateLanPairedClient(input);
  }

  revokeLanPairedClient(clientPubKey: string): boolean {
    return this.#pairingService!.revokeLanPairedClient(clientPubKey);
  }

  discoverLanDevices(input: {
    timeoutMs?: number;
    knownDeviceIds?: string[];
  }): Promise<LanDiscoveredDevice[]> {
    return this.#pairingService!.discoverLanDevices(input);
  }

  probeLanEndpoints(input: {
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
    return this.#pairingService!.probeLanEndpoints(input);
  }

  startLanPeerPairing(input: {
    uri?: string;
    endpoints?: string[];
    clientLabel?: string;
    allowRelay?: boolean;
    knownDeviceIds?: string[];
  }): Promise<StartLanPeerPairingResult> {
    return this.#pairingService!.startLanPeerPairing(input);
  }

  pollLanPeerPairing(pairingId: string): Promise<PollLanPeerPairingResult> {
    return this.#pairingService!.pollLanPeerPairing(pairingId);
  }

  cancelLanPeerPairing(pairingId: string): boolean {
    return this.#pairingService!.cancelLanPeerPairing(pairingId);
  }

  listLanPeers(): LanPeerInfo[] {
    return this.#pairingService!.listLanPeers();
  }

  updateLanPeer(input: {
    peerDeviceId: string;
    allowRelay?: boolean;
    pinnedEndpoint?: string | null;
    customEndpoints?: string[];
    name?: string;
  }): LanPeerInfo {
    return this.#pairingService!.updateLanPeer(input);
  }

  removeLanPeer(peerDeviceId: string): Promise<boolean> {
    return this.#pairingService!.removeLanPeer(peerDeviceId);
  }

  reconnectLanPeer(peerDeviceId: string): Promise<LanPeerInfo> {
    return this.#pairingService!.reconnectLanPeer(peerDeviceId);
  }

  // ── Host Desktop remote update bridge (delegated to HostRemoteUpdateService) ───────────────────────────────────

  getHostUpdateState(): DeviceRemoteUpdateState {
    return this.#remoteUpdateService!.getState();
  }

  reportHostUpdateState(state: DeviceRemoteUpdateState): DeviceRemoteUpdateState {
    return this.#remoteUpdateService!.reportState(state);
  }

  watchHostUpdateCommands(listener: (command: LocalAdminHostUpdateCommand) => void): () => void {
    return this.#remoteUpdateService!.watchCommands(listener);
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
      this.#hostBus?.emit("settings:changed", {
        deviceNameChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#deviceService?.notifySettingsChanged();
      this.#emitStatus();
    });
  }

  async setDeviceColor(deviceColor: string | null): Promise<void> {
    await this.#exclusive(async () => {
      this.#stateDb.updateSettings({ deviceColor }, { markCloudSync: false });
      this.#stateDb.clearPendingCloudAppearanceSync({ color: true });
      this.#hostBus?.emit("settings:changed", {
        deviceColorChanged: true,
        skipCloudAppearanceSync: true,
      });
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

export { CloudHttpError, readLocalAdminDiscovery };
export type { RouterCredentials };
export const CONNECTOR_BUSINESS_SERVICES = [...BUSINESS_SERVICES];
export { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE };
