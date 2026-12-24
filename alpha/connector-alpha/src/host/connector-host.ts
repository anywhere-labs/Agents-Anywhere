/**
 * `ConnectorHost`: thin Cordis v4 orchestrator assembling one Connector process.
 *
 * All long-lived subsystems live as Cordis v4 Services / child Fibers on `#ctx`:
 *   - `hostBus`             (`ConnectorHostBusService`)
 *   - `storage`             (`ConnectorStorageService`: `StateDb` / `CacheDb` / `LogStore`)
 *   - `security`            (`ConnectorSecurityService`: `SasPairingManager` / `DeviceGate`)
 *   - `agentConfig`         (`AgentConfigService`)
 *   - `agentDrivers`        (`AgentDriverRegistryService` + 8 built-in Driver Plugins)
 *   - `agentSupervisor`     (`AgentSupervisorService` + per-Agent child Fibers)
 *   - `terminals` / `previews` / `telemetry` / `hub`
 *   - `account` / `pairing` / `remoteUpdate`
 *   - `rpcServices`         (`ConnectorRpcServicesService`: 7 business services + LocalAdmin + DeviceAdmin)
 *   - `localMesh`           (`LocalMeshService` + `LocalBusinessMeshPlugin`)
 *   - `localMcpCoordinator` (`LocalMcpCoordinatorService` + dynamic `LocalMcpService` Fiber)
 *   - `lanCoordinator`      (`LanCoordinatorService` + dynamic `LanRuntimeService` / `LanMdnsPlugin`)
 *   - `remoteConnection`    (`RemoteConnectionService` + dynamic `RemoteMeshService` + Presence / Push / LinkMonitor / AppearanceSync)
 *
 * `ConnectorHost` itself stays a clean facade implementing `LocalAdminController` and
 * `DeviceAdminController` plus single-instance lock & root Fiber lifecycle.
 */

import { randomUUID } from "node:crypto";

import { Context } from "cordis";
import { Mesh, Router, type RouterCredentials } from "meshcall";

import {
  getChannelProfile,
  resolveChannel,
  type AppChannel,
  type ChannelIdentity,
} from "../common/channel.js";
import { resolveOnlineDeviceName } from "../common/device-name.js";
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
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  type DeviceMode,
} from "../contracts/timeline-types.js";
import type { AgentConfigEnvOptions } from "../runtime/agent-config/index.js";
import type { AgentHandlerFactory } from "../runtime/agents/agent-process.js";
import {
  AgentDriverRegistryService,
  AgentSupervisorService,
} from "../runtime/agents/drivers/index.js";
import type {
  MultiAgentAapHub,
  MultiAgentAapHubOptions,
} from "../runtime/agents/multi-agent-aap-hub.js";
import type {
  LanBindMode,
  LanDiscoveredDevice,
  LanHelloPayload,
  LanPairedClientInfo,
  LanPairingQrResult,
  LanPeerInfo,
  LanStatus,
  PollLanPeerPairingResult,
  StartLanPeerPairingResult,
} from "../runtime/lan/index.js";
import type { FrpcRunner } from "../runtime/preview/preview-manager.js";
import {
  isTelemetryDisabledByEnv,
  type TelemetryReporter,
  type TelemetryReporterOptions,
} from "../runtime/telemetry/telemetry-reporter.js";
import { BUSINESS_SERVICES, type DeviceGate } from "../security/device-gate.js";
import type {
  SasPairingDecision,
  SasPairingListener,
  SasPairingManager,
  SasPairingManagerOptions,
  SasPairingResolveResult,
  SasPairingView,
} from "../security/sas-pairing.js";
import type {
  CloseTunnelSessionsInput,
  DeviceAdminController,
  DeviceAdminProfile,
  DeviceUpdateInfo,
  RevokeCollaboratorClientsInput,
  RevokeCollaboratorClientsResult,
} from "../services/device-admin-service.js";
import type {
  DeviceRemoteUpdateState,
  LocalAdminHostUpdateCommand,
} from "../common/remote-update-schemas.js";
import type {
  LocalAdminAccessLevel,
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminController,
  LocalAdminLocalClientOptions,
  LocalAdminLocalMcpConfig,
  LocalAdminLocalToken,
  LocalAdminLocalTunnel,
  LocalAdminLoginHandoffStart,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminStatus,
} from "../services/local-admin-service.js";
import type { CacheDb } from "../storage/cache-db.js";
import {
  ConnectorLock,
  readLocalAdminDiscovery,
  type LocalAdminDiscovery,
  type LocalAdminProbeResult,
  type LockHostMode,
} from "../storage/lock.js";
import type { LogStore } from "../storage/log-store.js";
import type { PairedClientRecord, StateDb } from "../storage/state-db.js";
import {
  CloudClient,
  CloudHttpError,
  type RouterTokenEntry,
} from "./cloud-client.js";
import {
  AccountService,
  AgentConfigService,
  AgentHubService,
  CloudAppearanceSyncPlugin,
  ConnectorHostBusService,
  ConnectorRpcServicesService,
  ConnectorSecurityService,
  ConnectorStorageService,
  HostRemoteUpdateService,
  LanCoordinatorService,
  LocalMcpCoordinatorService,
  LocalMeshService,
  PairingAndLanPeersService,
  PENDING_LOGIN_KV_KEY,
  PresencePlugin,
  PreviewRuntimeService,
  PushDispatcherPlugin,
  REMOTE_LOGOUT_SEQ_KV_KEY,
  RemoteConnectionService,
  RemoteLinkMonitorPlugin,
  TelemetryService,
  TerminalRuntimeService,
  type PersistedDeviceCodePendingLogin,
  type PersistedHandoffPendingLogin,
  type PersistedPendingLogin,
} from "./cordis/index.js";
import type { LocalRouterHost } from "./local-router-host.js";
import { CONNECTOR_VERSION } from "../common/version.js";

export { CONNECTOR_VERSION };

const ADMIN_TOKEN_TTL_SECONDS = 29 * 24 * 3600;
const LOCAL_TUNNEL_TTL_SECONDS = 24 * 3600;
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
  #storage: ConnectorStorageService | null = null;
  #security: ConnectorSecurityService | null = null;
  #hubService: AgentHubService | null = null;
  #telemetryService: TelemetryService | null = null;
  #accountService: AccountService | null = null;
  #pairingService: PairingAndLanPeersService | null = null;
  #remoteUpdateService: HostRemoteUpdateService | null = null;
  #localMeshService: LocalMeshService | null = null;
  #localMcpCoordinator: LocalMcpCoordinatorService | null = null;
  #lanCoordinator: LanCoordinatorService | null = null;
  #remoteConnection: RemoteConnectionService | null = null;

  #lock: ConnectorLock | null = null;
  #releaseGlobalProxyAgents: (() => void) | null = null;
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
    return this.#storage!.stateDb;
  }
  get cacheDb(): CacheDb {
    return this.#storage!.cacheDb;
  }
  get logStore(): LogStore {
    return this.#storage!.logStore;
  }
  get hub(): MultiAgentAapHub {
    return this.#hubService!.hub;
  }
  get gate(): DeviceGate {
    return this.#security!.gate;
  }
  get sas(): SasPairingManager {
    return this.#security!.sas;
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
    return this.#remoteConnection?.isConnected ?? false;
  }

  #log(level: "info" | "warn", message: string, fields?: Record<string, unknown>): void {
    this.#storage?.logStore.log(level, "connector", message, fields);
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mutex.then(fn, fn);
    this.#mutex = run.catch(() => undefined);
    return run;
  }

  #activeInstanceId(): string {
    return this.#accountService?.activeProfile()?.binding?.deviceId ?? this.stateDb.getMachineId();
  }

  #activeDeviceName(): string {
    return resolveOnlineDeviceName({
      localDeviceName: this.stateDb.getSettings().deviceName,
      bindingDeviceName: this.#accountService?.activeProfile()?.binding?.deviceName,
      optionDeviceName: this.options.deviceName,
    });
  }

  #internalListeningPorts(): number[] {
    const ports: number[] = [];
    const urls = [
      this.#localMeshService?.url,
      this.#localMeshService?.httpUrl,
      this.#localMcpCoordinator?.url,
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
    const lanPort = this.#lanCoordinator?.port;
    if (lanPort) ports.push(lanPort);
    const lanInternalPort = this.#lanCoordinator?.internalRouterPort;
    if (lanInternalPort) ports.push(lanInternalPort);
    return ports;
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

        // 1. Core bus, storage, security, and agent driver/supervisor services
        this.#hostBus = await this.#ctx.use(ConnectorHostBusService);
        this.#hostBus.on("status:changed", () => this.#emitStatus());

        this.#storage = await this.#ctx.use(ConnectorStorageService, {
          dataDir: this.dataDir,
          hostMode: this.hostMode,
        });
        const stateDb = this.#storage.stateDb;

        const serviceFetch =
          this.options.fetchImpl ??
          createProxyFetch(() => stateDb.getSettings().serviceProxy);
        const shouldInstallGlobalProxy =
          this.options.enableGlobalProxyAgents === true ||
          (!this.options.fetchImpl && !this.options.buildRemoteMesh);
        if (shouldInstallGlobalProxy) {
          this.#releaseGlobalProxyAgents = installGlobalServiceProxyAgents(
            () => stateDb.getSettings().serviceProxy,
          );
        }

        const cloud = this.options.cloudClient ?? new CloudClient({ fetchImpl: serviceFetch });

        this.#security = await this.#ctx.use(ConnectorSecurityService, {
          ...(this.options.sasOptions ? { sasOptions: this.options.sasOptions } : {}),
        });
        await this.#ctx.use(AgentConfigService, {
          dataDir: this.dataDir,
          ...(this.options.agentConfigOptions ? { options: this.options.agentConfigOptions } : {}),
        });
        await this.#ctx.use(AgentDriverRegistryService);
        await this.#ctx.use(AgentSupervisorService);
        await this.#ctx.use(TerminalRuntimeService);

        // 2. Account, remote update, telemetry, previews, hub, and pairing services
        this.#accountService = await this.#ctx.use(AccountService, {
          stateDb,
          cloud,
          ...(this.options.defaultServerUrl !== undefined
            ? { defaultServerUrl: this.options.defaultServerUrl }
            : {}),
          channelDefaultCloudServerUrl: this.#channelProfile.defaultCloudServerUrl,
          ...(this.options.deviceName !== undefined ? { optionDeviceName: this.options.deviceName } : {}),
          exclusive: (fn) => this.#exclusive(fn),
          syncLocalInstance: async () => {
            if (!this.#stopping && this.#localMeshService) {
              await this.#localMeshService.syncBusinessInstance(this.#activeInstanceId());
            }
          },
          syncLocalMcpServer: async () => {
            await this.#localMcpCoordinator?.syncServer();
          },
          disconnectRemote: async () => {
            await this.#remoteConnection?.disconnectInternal();
          },
          maybeAutoConnectRemote: async (opts) => {
            await this.#remoteConnection?.maybeAutoConnect(opts);
          },
          clearRouterToken: () => {
            this.#remoteConnection?.clearRouterToken();
          },
          setOfflineConnection: () => {
            this.#remoteConnection?.setConnection("offline");
          },
          log: (level, message, fields) => this.#log(level, message, fields),
        });

        await this.#ctx.use(PreviewRuntimeService, {
          dataDir: this.dataDir,
          controlApi: cloud.createPreviewControlApi(() => this.#accountService?.cloudCredentials() ?? null),
          getProxyUrl: async (frpHost, frpPort) => {
            const cfg = stateDb.getSettings().serviceProxy;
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

        this.#remoteUpdateService = await this.#ctx.use(HostRemoteUpdateService, {
          connectorVersion: this.connectorVersion,
          onUpdateChanged: () => this.#hostBus?.emit("device:update_changed"),
        });

        this.#telemetryService = await this.#ctx.use(TelemetryService, {
          reporterOptions: {
            isEnabled: () => stateDb.getSettings().telemetryEnabled,
            getAnonId: (now) => stateDb.getOrRotateTelemetryAnonId(now),
            getServerUrl: () => this.#accountService?.activeProfile()?.serverUrl ?? null,
            getHeartbeatContext: () => {
              const binding = this.#accountService?.activeProfile()?.binding;
              const mode = binding
                ? binding.mode === "encrypted"
                  ? "encrypted"
                  : "standard"
                : "local_only";
              return {
                mode,
                lanEnabled: stateDb.getLanSettings(this.#channelProfile.defaultLanPort).enabled,
              };
            },
            getInstalledAgentIds: () =>
              this.#hubService?.hub
                .lastScanEntries()
                .filter((entry) => entry.installed)
                .map((entry) => entry.agent_id) ?? [],
            channel: this.channel,
            appVersion: this.connectorVersion,
            fetchImpl: serviceFetch,
            ...(this.options.telemetryOptions ?? {}),
          },
        });

        this.#hubService = await this.#ctx.use(AgentHubService, {
          dataDir: this.dataDir,
          ...(this.telemetry ? { telemetry: this.telemetry } : {}),
          ...(this.options.agentHandlerFactory
            ? { agentHandlerFactory: this.options.agentHandlerFactory }
            : {}),
          ...(this.options.hubOptions ? { hubOptions: this.options.hubOptions } : {}),
        });

        this.#pairingService = await this.#ctx.use(PairingAndLanPeersService, {
          stateDb,
          sas: this.#security.sas,
          gate: this.#security.gate,
          defaultLanPort: this.#channelProfile.defaultLanPort,
          lanMdnsServiceType: this.#channelProfile.lanMdnsServiceType,
          disableMdns: Boolean(this.options.lanOptions?.disableMdns),
          getActiveProfile: () => this.#accountService?.activeProfile() ?? null,
          requireProfile: () => this.#accountService!.requireProfile(),
          getDeviceName: () => this.#activeDeviceName(),
          onNotifySettingsChanged: () => this.#hostBus?.emit("device:settings_changed"),
          onNotifyPairedClientsChanged: () => this.#hostBus?.emit("device:paired_clients_changed"),
          onRecordLanPairingTelemetry: () => this.telemetry?.recordFeatureUsed("lan_pairing"),
          onLog: (level, message, fields) => this.#log(level, message, fields),
        });

        // 3. RPC services, LocalMesh, LocalMcp, LAN, and RemoteConnection coordinators
        const rpcServices = await this.#ctx.use(ConnectorRpcServicesService, {
          dataDir: this.dataDir,
          connectorVersion: this.connectorVersion,
          channel: this.channel,
          ...(this.options.deviceName ? { optionDeviceName: this.options.deviceName } : {}),
          fetchImpl: serviceFetch,
          localAdminController: this,
          deviceAdminController: this,
          getInternalListeningPorts: () => this.#internalListeningPorts(),
          getAdvertisedLanEndpoints: () => this.#lanCoordinator?.advertisedEndpoints() ?? [],
          onDriveUploadProgress: (ev) => {
            this.#remoteConnection?.reportDriveUploadProgress(ev);
          },
        });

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
          localAdminService: rpcServices.localAdminService,
          businessServices: rpcServices.businessServices,
          gate: this.#security.gate,
          onRouterStarted: (latencyMs) => {
            this.telemetry?.recordConnectionResult({
              connection: "local",
              outcome: "ok",
              latencyMs,
            });
          },
        });
        checkNotStopped();

        this.#localMcpCoordinator = await this.#ctx.use(LocalMcpCoordinatorService, {
          dataDir: this.dataDir,
          connectorVersion: this.connectorVersion,
          channelProfile: this.#channelProfile,
          httpCorsOrigins: this.options.httpCorsOrigins ?? ["app://aa"],
          ...(this.options.mcpPort !== undefined ? { mcpPort: this.options.mcpPort } : {}),
          ...(this.options.skipLock !== undefined ? { skipLock: this.options.skipLock } : {}),
          ...(this.options.port !== undefined ? { port: this.options.port } : {}),
          exclusive: (fn) => this.#exclusive(fn),
          isStopping: () => Boolean(this.#stopping),
          getActiveInstanceId: () => this.#activeInstanceId(),
          getActiveDeviceName: () => this.#activeDeviceName(),
          log: (level, message, fields) => this.#log(level, message, fields),
        });

        this.#lanCoordinator = await this.#ctx.use(LanCoordinatorService, {
          dataDir: this.dataDir,
          connectorVersion: this.connectorVersion,
          channelProfile: this.#channelProfile,
          ...(this.options.routerBinaryPath ? { routerBinaryPath: this.options.routerBinaryPath } : {}),
          ...(this.options.lanOptions?.disableMdns !== undefined
            ? { disableMdns: this.options.lanOptions.disableMdns }
            : {}),
          ...(this.options.lanOptions?.allowPortFallback !== undefined
            ? { allowPortFallback: this.options.lanOptions.allowPortFallback }
            : {}),
          getLanBusinessServices: () => rpcServices.lanBusinessServices,
          getActiveDeviceName: () => this.#activeDeviceName(),
          exclusive: (fn) => this.#exclusive(fn),
          log: (level, message, fields) => this.#log(level, message, fields),
        });

        this.#remoteConnection = await this.#ctx.use(RemoteConnectionService, {
          connectorVersion: this.connectorVersion,
          ...(this.options.deviceName !== undefined ? { optionDeviceName: this.options.deviceName } : {}),
          cloud,
          ...(this.options.buildRemoteMesh ? { buildRemoteMesh: this.options.buildRemoteMesh } : {}),
          getDeviceAdminService: () => rpcServices.deviceAdminService,
          getBusinessServices: () => rpcServices.businessServices,
          getActiveDeviceName: () => this.#activeDeviceName(),
          exclusive: (fn) => this.#exclusive(fn),
          isStopping: () => Boolean(this.#stopping),
          syncLocalInstance: async () => {
            if (!this.#stopping && this.#localMeshService) {
              await this.#localMeshService.syncBusinessInstance(this.#activeInstanceId());
            }
          },
          log: (level, message, fields) => this.#log(level, message, fields),
        });

        // 4. Reactive remote plugins (auto-activate whenever `remoteMesh` mounts)
        await this.#ctx.use(PushDispatcherPlugin, {
          cooldownMs: this.options.notifyPushCooldownMs ?? DEFAULT_NOTIFY_PUSH_COOLDOWN_MS,
          timeoutMs: NOTIFY_PUSH_TIMEOUT_MS,
          getDeviceName: () => this.#activeDeviceName(),
          log: (level, message) => this.#log(level, message),
        });
        await this.#ctx.use(CloudAppearanceSyncPlugin, {
          stateDb,
          cloud,
          getActiveProfile: () => this.#accountService?.activeProfile() ?? null,
          getDeviceName: () => this.#activeDeviceName(),
          freshAuth: (profile) => this.#accountService!.freshAuth(profile),
          log: (level, message) => this.#log(level, message),
        });
        if (this.options.enablePresence !== false) {
          this.#ctx.use(PresencePlugin, {
            connectorVersion: this.connectorVersion,
            stateDb,
            hub: this.#hubService.hub,
            getMode: (fallback) => this.#accountService?.activeProfile()?.binding?.mode ?? fallback,
            fetchLatestRouterTokens: () => this.#remoteConnection!.latestRouterTokens(),
            onRevoked: (profileId) =>
              this.#remoteConnection!.scheduleHandleRevoked(
                profileId,
                this.#remoteConnection!.generation,
              ),
            ...(this.options.presenceIntervalMs !== undefined
              ? { presenceIntervalMs: this.options.presenceIntervalMs }
              : {}),
            log: (level, message) => this.#log(level, message),
          });
        }
        this.#ctx.use(RemoteLinkMonitorPlugin, {
          intervalMs:
            this.options.remoteLinkMonitorIntervalMs ?? DEFAULT_REMOTE_LINK_MONITOR_INTERVAL_MS,
          isCurrentlyOnline: () => this.#remoteConnection?.connection === "online",
          onLinkLost: () => {
            this.#log("warn", "remote router link lost; waiting for MeshCall reconnect");
            this.#remoteConnection?.setConnection(
              "connecting",
              "Remote router connection interrupted; reconnecting",
            );
          },
          onLinkRestored: () => {
            this.#log("info", "remote router link restored");
            this.#remoteConnection?.setConnection("online", null);
          },
        });

        // 5. Boot runtime activities & publish local discovery
        this.#hubService.start();
        await this.#localMcpCoordinator.syncServer();
        checkNotStopped();
        await this.#lanCoordinator.startIfEnabledOnBoot();
        checkNotStopped();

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
        this.#telemetryService.start();

        void this.#remoteConnection.maybeAutoConnect();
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
    const profile = this.#accountService?.activeProfile() ?? null;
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

  /** Idempotent graceful teardown via Cordis root Fiber cascade. */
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
    this.#accountService?.abortLoginWatchers();
    await quiet(() => this.#remoteConnection?.disconnectInternal());
    // Let any in-flight state-changing operation settle before services tear down.
    await quiet(() => this.#mutex);
    await quiet(() => this.#remoteConnection?.disconnectInternal());
    // Dispose the Cordis root fiber: cascades in reverse dependency order across
    // RemoteConnection -> RemoteMesh (+ Presence/Push/LinkMonitor/AppearanceSync),
    // LanCoordinator -> LanMdns/LanRuntime, LocalMcpCoordinator -> LocalMcp,
    // LocalMesh, RpcServices, Pairing, Account, Hub -> AgentSupervisor/Drivers,
    // Terminals, Previews, Telemetry, Security, Storage (Logs/CacheDb/StateDb), HostBus.
    await quiet(() => this.#ctx.fiber.dispose());
    this.#remoteConnection = null;
    this.#lanCoordinator = null;
    this.#localMcpCoordinator = null;
    this.#localMeshService = null;
    this.#remoteUpdateService = null;
    this.#pairingService = null;
    this.#accountService = null;
    this.#telemetryService = null;
    this.#hubService = null;
    this.#security = null;
    this.#storage = null;
    this.#hostBus = null;
    this.#releaseGlobalProxyAgents?.();
    this.#releaseGlobalProxyAgents = null;
    this.#lock?.release();
    this.#statusListeners.clear();
  }

  // ── status ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #emitStatus(): void {
    if (this.#statusListeners.size === 0 || !this.#localMeshService) return;
    const status = this.getStatus();
    for (const listener of [...this.#statusListeners]) {
      try {
        listener(status);
      } catch {
        // isolate listeners
      }
    }
  }

  getStatus(): LocalAdminStatus {
    const profile = this.#accountService?.activeProfile() ?? null;
    const binding = profile?.binding ?? null;
    const settings = this.stateDb.getSettings();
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
      user: profile?.auth
        ? {
            id: profile.userId,
            ...(profile.auth.user.email ? { email: profile.auth.user.email } : {}),
            ...(profile.auth.user.name ? { name: profile.auth.user.name } : {}),
          }
        : null,
      device_id: binding?.deviceId ?? null,
      device_name: this.#activeDeviceName(),
      device_color: settings.deviceColor,
      allow_mcp: this.#localMcpCoordinator?.effectiveAllowMcp() ?? false,
      allow_local_mcp: this.#localMcpCoordinator?.effectiveAllowLocalMcp() ?? false,
      allow_cloud_mcp: this.#localMcpCoordinator?.effectiveAllowCloudMcp() ?? false,
      mcp_url: this.#localMcpCoordinator?.url ?? null,
      e2e_public_key: binding?.e2ePublicKey ?? null,
      connection: this.#remoteConnection?.connection ?? "offline",
      last_error: this.#remoteConnection?.lastError ?? null,
      remote_logout_seq: this.#accountService?.getRemoteLogoutSeq() ?? 0,
      lan_enabled: this.stateDb.getLanSettings().enabled,
      lan_running: this.#lanCoordinator?.isRunning ?? false,
      lan_port: this.#lanCoordinator?.port ?? null,
      lan_device_id: this.stateDb.getOrCreateLanIdentity().deviceId,
      telemetry_enabled: settings.telemetryEnabled,
      telemetry_env_disabled: isTelemetryDisabledByEnv(process.env),
    } as LocalAdminStatus;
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

  // ── LocalAdminController facade (delegating to Cordis services) ────────────────────────────────────────────────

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

  goOnline(input: { mode?: DeviceMode }): Promise<void> {
    return this.#remoteConnection!.goOnline(input);
  }

  goOffline(): Promise<void> {
    return this.#remoteConnection!.goOffline();
  }

  switchMode(mode: DeviceMode): Promise<void> {
    return this.#remoteConnection!.switchMode(mode);
  }

  setMcp(allow: boolean): Promise<boolean> {
    return this.#localMcpCoordinator!.setMcp(allow);
  }

  setMcpPolicy(input: {
    allowLocalMcp?: boolean;
    allowCloudMcp?: boolean;
  }): Promise<{ allowMcp: boolean; allowLocalMcp: boolean; allowCloudMcp: boolean }> {
    return this.#localMcpCoordinator!.setMcpPolicy(input);
  }

  getLocalMcpConfig(): Promise<LocalAdminLocalMcpConfig> {
    return this.#localMcpCoordinator!.getLocalMcpConfig();
  }

  rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> {
    return this.#localMcpCoordinator!.rotateLocalMcpToken();
  }

  getServiceProxy(): ProxyConfig {
    return this.stateDb.getSettings().serviceProxy;
  }

  async setServiceProxy(input: ProxyConfig): Promise<ProxyConfig> {
    return this.#exclusive(async () => {
      const prev = this.stateDb.getSettings().serviceProxy;
      const changed =
        prev.mode !== input.mode || prev.url !== input.url || prev.noProxy !== input.noProxy;
      const saved = this.stateDb.updateSettings({ serviceProxy: input }, { markCloudSync: false }).serviceProxy;
      clearSystemProxyCache();
      if (changed) {
        this.#log("info", "service proxy updated", {
          mode: saved.mode,
          url: redactProxyUrl(saved.url),
          no_proxy: saved.noProxy,
        });
        await this.#remoteConnection?.reconnectForProxyChange();
      }
      this.#hostBus?.emit("status:changed");
      return saved;
    });
  }

  openLocalTunnel(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalTunnel> {
    return this.#localMeshService!.openLocalTunnel(this.#activeInstanceId(), input);
  }

  issueLocalToken(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalToken> {
    return this.#localMeshService!.issueLocalToken(input);
  }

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
    this.cacheDb.clearAll();
    this.#log("info", "cache cleared");
  }

  async setTelemetry(enabled: boolean): Promise<{ telemetryEnabled: boolean; telemetryEnvDisabled: boolean }> {
    return this.#exclusive(async () => {
      const updated = this.stateDb.updateSettings({ telemetryEnabled: enabled }, { markCloudSync: false });
      const envDisabled = isTelemetryDisabledByEnv(process.env);
      this.#hostBus?.emit("settings:changed", {
        telemetryEnabledChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#hostBus?.emit("device:settings_changed");
      this.#hostBus?.emit("status:changed");
      return {
        telemetryEnabled: updated.telemetryEnabled,
        telemetryEnvDisabled: envDisabled,
      };
    });
  }

  getLanStatus(): LanStatus {
    return this.#lanCoordinator!.getLanStatus();
  }

  updateLanSettings(patch: {
    enabled?: boolean;
    port?: number;
    bindMode?: LanBindMode;
    selectedInterfaces?: string[];
    customEndpoints?: string[];
    mdnsEnabled?: boolean;
    allowJumpRelay?: boolean;
    allowBeingRelayed?: boolean;
  }): Promise<LanStatus> {
    return this.#lanCoordinator!.updateLanSettings(patch);
  }

  createLanPairingQr(ttlSeconds?: number): LanPairingQrResult {
    return this.#lanCoordinator!.createPairingQr(ttlSeconds);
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

  getHostUpdateState(): DeviceRemoteUpdateState {
    return this.#remoteUpdateService!.getState();
  }

  reportHostUpdateState(state: DeviceRemoteUpdateState): DeviceRemoteUpdateState {
    return this.#remoteUpdateService!.reportState(state);
  }

  watchHostUpdateCommands(listener: (command: LocalAdminHostUpdateCommand) => void): () => void {
    return this.#remoteUpdateService!.watchCommands(listener);
  }

  // ── DeviceAdminController facade ───────────────────────────────────────────────────────────────────────────────

  getActiveProfile(): DeviceAdminProfile | null {
    const profile = this.#accountService?.activeProfile();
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
      this.stateDb.updateSettings({ deviceName: trimmed }, { markCloudSync: false });
      this.stateDb.clearPendingCloudAppearanceSync({ name: true });
      const profile = this.#accountService?.activeProfile();
      if (profile?.binding && profile.binding.deviceName !== trimmed) {
        this.stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...profile.binding,
          deviceName: trimmed,
        });
      }
      this.#hostBus?.emit("settings:changed", {
        deviceNameChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#hostBus?.emit("device:settings_changed");
      this.#hostBus?.emit("status:changed");
    });
  }

  async setDeviceColor(deviceColor: string | null): Promise<void> {
    await this.#exclusive(async () => {
      this.stateDb.updateSettings({ deviceColor }, { markCloudSync: false });
      this.stateDb.clearPendingCloudAppearanceSync({ color: true });
      this.#hostBus?.emit("settings:changed", {
        deviceColorChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.#hostBus?.emit("device:settings_changed");
      this.#hostBus?.emit("status:changed");
    });
  }

  forceLogout(reason?: string): void {
    this.#remoteConnection?.forceLogout(reason);
  }

  closeTunnelSessions(input: CloseTunnelSessionsInput): number {
    const profile = this.#accountService?.activeProfile();
    if (!profile) return 0;
    let closed = 0;
    if (input.tunnelId) {
      closed += this.gate.closeTunnel(input.tunnelId, input.reason);
    }
    if (input.clientPubKey) {
      closed += this.gate.closePeerSessions(profile.profileId, input.clientPubKey);
    }
    if (!input.tunnelId && !input.clientPubKey) {
      closed += this.gate.closePeerSessions(profile.profileId);
      closed += this.gate.closeAllTunnels(input.reason);
    }
    return closed;
  }

  revokeCollaboratorClients(input: RevokeCollaboratorClientsInput): RevokeCollaboratorClientsResult {
    const profile = this.#accountService?.activeProfile();
    if (!profile) {
      return { revokedClients: 0, closedSessions: 0 };
    }
    const res = this.gate.revokeCollaboratorClients(profile.profileId, input);
    if (res.revokedClients > 0) {
      this.#hostBus?.emit("device:paired_clients_changed");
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

export { CloudHttpError, readLocalAdminDiscovery };
export type { RouterCredentials };
export const CONNECTOR_BUSINESS_SERVICES = [...BUSINESS_SERVICES];
export { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE };
