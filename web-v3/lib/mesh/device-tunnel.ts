// Unified MeshCall device tunnel pool across all 7 Connector v3 business services:
//   - `aap.v1.Agents` & `aap.v1.Sessions` (first-party AAP v0.1)
//   - `aa.v3.Agents` (process lifecycle, local settings, install, sign-in, CC Switch, usage)
//   - `aa.v3.Device` (device info/settings, projects, session meta, FS, git, transfers, paired clients)
//   - `aa.v3.Terminals` (PTY/pipe terminals with single-controller duplex attach)
//   - `aa.v3.Logs` (rotating NDJSON diagnostic logs)
//   - `aa.v3.Previews` (authenticated FRP HTTP port previews)
//
// Transport symmetry (`docs/v3/next-architecture-proposal.md` §0 & §4):
//   1. Local machine in Desktop (`localConnection` on `127.0.0.1` LocalRouter): plain `mtun_...`, zero pairing.
//   2. Remote normal device: cloud `mtun_...` tunnel via `aa.v3.Control/open_tunnel`.
//   3. Remote encrypted device: cloud `mtun_e2e....` tunnel + `Noise_IK_25519_AESGCM_SHA256` with pinned `device_pub`
//      from Commit-Reveal + 8-char Crockford Base32 SAS pairing. Never downgrades to plaintext.
//   4. All 7 services are `targeted: true` — every call passes `{ instance: device.id }`.

import {
  Mesh,
  Router,
  UnavailableError,
  type CallOptions,
  type MeshCallRpc,
  type RpcDuplex,
  type RpcStream,
} from "meshcall/web"

import { buildAapContentParts } from "@/lib/aap/parts"
import { clearSessionInterrupted, markSessionInterrupted } from "@/lib/notifications/dispatcher"
import { randomUuid } from "@/lib/crypto/webcrypto"
import {
  AapClientError,
  connectAapWeb,
  type AapSession,
  type AgentDescriptor,
  type CommandDescriptor,
  type CommandInvocation,
  type ContentPart,
  type SelectionValue,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
} from "@/lib/aap/web-client"
import {
  createAapSessionBridgeState,
  mapAapSession,
  mapAapSessionSummary,
  mapAapTurnsToMessages,
  mapInspectContextToPrepared,
  reduceAapWatchEventToUiEvents,
  resolveRewindAfterTurnId,
  turnSeqFromGlobalSeq,
  type AapSessionBridgeState,
} from "@/lib/aap/timeline-adapter"
import { inspectRpcError, isRouterRefusal } from "@/lib/errors/rpc-error"
import {
  AgentsClient,
  type AgentConfigInspection,
  type AgentConfigModelSpec,
  type AgentsEvent,
  type AgentsListResponseAgentInfo,
  type AgentSettings as GeneratedAgentSettings,
  type ApplyAgentConfigResponse,
  type DeleteLocalProfileResponse,
  type DiffAgentConfigResponse,
  type InstallAgentResponse,
  type ListAgentConfigsResponse,
  type ListLocalProfilesResponse,
  type LocalProfileSummary,
  type ProfileEndpointInput,
  type RestoreAgentConfigResponse,
  type SignInResult,
} from "@/lib/generated/agents"
import {
  DeviceClient,
  type DeviceInfo,
  type DeviceLoadSample,
  type DeviceWatchEvent,
  type FsListResponse,
  type FsMkdirResponse,
  type FsReadResponse,
  type FsWriteResponse,
  type LanRelayedPeerInfo,
  type ProjectRecord,
  type SessionLayout,
  type SessionLayoutTab,
  type SessionLayoutTabPatch,
  type WorkbenchSessionMeta,
} from "@/lib/generated/device"
import {
  CLIENT_PLATFORM_METADATA_KEY,
  CLIENT_USER_NAME_METADATA_KEY,
  detectClientAuthorPlatform,
} from "@/lib/workbench/authors"
import { toSessionLayout, type PanelTabSpec } from "@/lib/workbench/panel-tabs"
import { LogsClient, type LogEntry, type LogsListResponse } from "@/lib/generated/logs"
import {
  PreviewsClient,
  type ListeningPortInfo,
  type ListeningPortsResponse,
  type PreviewEvent,
  type PreviewInfo,
  type PreviewListResponse,
} from "@/lib/generated/previews"
import {
  TerminalsClient,
  type TerminalInfo as GeneratedTerminalInfo,
  type TerminalOutputFrame as GeneratedTerminalOutputFrame,
} from "@/lib/generated/terminals"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import {
  BASE64URL_32_RE,
  buildTrustRecord,
  computeSasCode,
  computeSasCommit,
  encodeBase64Url,
  formatKeyFingerprint,
  generatePairingId,
  generateRandomNonce,
  PairingError,
} from "@/lib/mesh/pairing"
import { clientPlatform, ensureDesktopAllowedWs, type DesktopLocalConnection } from "@/lib/platform/desktop"
import { vault } from "@/lib/storage/idb"
import { base64ToBytes, textToBase64 } from "@/lib/terminal/base64"
import type {
  AgentEntry,
  AgentUpdate,
  DeviceMode,
  DeviceProviderBindings,
  DeviceRecord,
  DeviceSettings,
  DeviceStatus,
  ListDirsResult,
  Message,
  ModelProvider,
  NewAgent,
  OpenTunnelResponse,
  PairedClientEntry,
  PreparedAgent,
  ProviderApiFormat,
  ProviderInput,
  ProviderList,
  ReadFileResult,
  SasPairingPollResult,
  SasPairingRequest,
  Session,
  SessionListPayload,
  SignInMethod,
  SubscriptionUsage,
  TerminalAttachRequest,
  TerminalController,
  TerminalInfo,
  TerminalInputFrame,
  TerminalOutputFrame,
  WatchEvent,
} from "@/lib/types/v3"

const terminalUtf8Decoder = new TextDecoder()

const INITIAL_WATCH_MAX_TURNS = 12
const HISTORY_PAGE_MAX_TURNS = 10
const HISTORY_PAGE_MAX_TURNS_CAP = 25
const SLOT_WATCH_MAX_TURNS = 10

export type {
  AgentDescriptor,
  DeviceInfo,
  DeviceLoadSample,
  DeviceWatchEvent,
  FsListResponse,
  FsReadResponse,
  FsWriteResponse,
  InstallAgentResponse,
  LanRelayedPeerInfo,
  ListeningPortInfo,
  ListeningPortsResponse,
  LogEntry,
  LogsListResponse,
  PreviewEvent,
  PreviewInfo,
  PreviewListResponse,
  ProjectRecord,
  SignInResult,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
  WorkbenchSessionMeta,
}

export interface LocalTunnelProvider {
  getConnection: () => DesktopLocalConnection | null
  refreshConnection: () => Promise<DesktopLocalConnection | null>
}

export interface BridgeTunnelTransport {
  createRpc: (device: TunnelDeviceTarget) => MeshCallRpc
  attachTerminal: (
    device: TunnelDeviceTarget,
    request: TerminalAttachRequest,
    signal?: AbortSignal
  ) => Promise<RpcDuplex<TerminalInputFrame, TerminalOutputFrame>>
}

export type TunnelDeviceTarget = Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & {
  e2e_public_key_hint?: string | null
  is_lan?: boolean
  lan_via_cloud?: boolean
  lan_relay_host_id?: string | null
}

/**
 * True when an E2EE RPC/stream error indicates this client's pairing was revoked on the device:
 * - Explicit Connector revocation signal (`details.reason === "client_revoked"` or `"client_not_paired"`)
 *   thrown when an active E2EE tunnel is severed or called after revocation.
 * - Server-side Noise_IK handshake refusal (`source === "server"`, `reason === "e2e_handshake_failed"`)
 *   when the device still advertises the exact same public key (`devicePubHint === pinnedPub`), which is
 *   what MeshCall returns on a fresh reconnect after `authorizeE2EPeer` rejects a revoked peer.
 */
export function isClientRevokedRpcError(
  err: unknown,
  opts?: { devicePubHint?: string | null; pinnedPub?: string | null }
): boolean {
  if (isRouterRefusal(err)) return false
  const info = inspectRpcError(err)
  if (info.reason === "client_revoked" || info.reason === "client_not_paired") {
    return true
  }
  if (
    info.source === "server" &&
    info.reason === "e2e_handshake_failed" &&
    opts?.devicePubHint &&
    opts?.pinnedPub &&
    opts.devicePubHint === opts.pinnedPub
  ) {
    return true
  }
  return false
}

interface PooledTunnel {
  deviceId: string
  mode: DeviceMode | "local" | "lan" | "bridge"
  tunnelId: string
  expiresAtMs: number
  mesh: MeshCallRpc
  pinnedPub?: string
}

/**
 * Wraps the local Desktop `LocalMesh` connection so any generated MeshCall client targeting
 * `peerDeviceId` transparently routes through `aa.v3.Device/lan_relay_*` on the local Connector.
 * Closing this wrapper is a no-op because the underlying `localMesh` belongs to the local machine.
 */
function mergeCallOpts(base: CallOptions, extra?: CallOptions): CallOptions {
  if (!extra) return { ...base }
  const metadata =
    base.metadata || extra.metadata ? { ...(base.metadata ?? {}), ...(extra.metadata ?? {}) } : undefined
  return {
    ...base,
    ...extra,
    ...(metadata ? { metadata } : {}),
  }
}

type LocalDuplexOptions = Parameters<NonNullable<MeshCallRpc["duplex"]>>[3]

export function createLocalLanRelayRpc(
  localMesh: MeshCallRpc,
  localDeviceId: string,
  peerDeviceId: string,
  baseOptions: CallOptions = {}
): MeshCallRpc {
  const forwardOpts = (opts?: CallOptions, stripSchemas: { response?: boolean; item?: boolean } = {}): CallOptions => {
    const merged = mergeCallOpts(baseOptions, opts)
    const out: CallOptions = { ...merged, instance: localDeviceId }
    // `lan_relay_unary` / `lan_relay_stream` wrap responses in `{ payload }`; forwarding the inner
    // method's `responseSchema` / `itemSchema` would make MeshCall reject the `{ payload }` envelope.
    if (stripSchemas.response) delete out.responseSchema
    if (stripSchemas.item) delete out.itemSchema
    return out
  }
  const rpc: MeshCallRpc = {
    async unary<Request, Response>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): Promise<Response> {
      const merged = forwardOpts(options, { response: true, item: true })
      const res = await localMesh.unary<Record<string, unknown>, { payload: Response }>(
        "aa.v3.Device",
        "lan_relay_unary",
        {
          peer_device_id: peerDeviceId,
          service,
          method,
          payload: (request ?? {}) as Record<string, unknown>,
          ...(merged.timeoutMs !== undefined ? { timeout_ms: merged.timeoutMs } : {}),
        },
        merged
      )
      return res.payload
    },
    serverStream<Request, Item>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): RpcStream<Item> {
      const merged = forwardOpts(options, { response: true, item: true })
      const inner = localMesh.serverStream<Record<string, unknown>, { payload: Item }>(
        "aa.v3.Device",
        "lan_relay_stream",
        {
          peer_device_id: peerDeviceId,
          service,
          method,
          payload: (request ?? {}) as Record<string, unknown>,
        },
        merged
      )
      const wrapped: RpcStream<Item> = {
        get trailers() {
          return inner.trailers
        },
        cancel: (reason?: string) => inner.cancel(reason),
        next: async () => {
          const step = await inner.next()
          if (step.done) return { done: true, value: undefined }
          return { done: false, value: step.value.payload }
        },
        [Symbol.asyncIterator]() {
          return this
        },
      }
      return wrapped
    },
    async clientStream<Request, Item, Response>(): Promise<Response> {
      throw new UnavailableError("clientStream is not supported over LAN relay", { retryable: false })
    },
    duplex<Request, InputItem, OutputItem>(
      service: string,
      method: string,
      request: Request,
      options?: LocalDuplexOptions
    ): RpcDuplex<InputItem, OutputItem> {
      if (service !== "aa.v3.Terminals" || method !== "attach" || !localMesh.duplex) {
        throw new UnavailableError(`Duplex method ${service}/${method} is not supported over LAN relay`, {
          retryable: false,
        })
      }
      const merged = forwardOpts(options, { response: true }) as LocalDuplexOptions
      const reqObj = (request ?? {}) as Record<string, unknown>
      return localMesh.duplex<Record<string, unknown>, InputItem, OutputItem>(
        "aa.v3.Device",
        "lan_relay_terminal_attach",
        { peer_device_id: peerDeviceId, ...reqObj },
        merged
      )
    },
    withOptions(options: CallOptions) {
      return createLocalLanRelayRpc(
        localMesh,
        localDeviceId,
        peerDeviceId,
        mergeCallOpts(baseOptions, options)
      ) as typeof rpc
    },
    async close() {
      // Underlying `localMesh` is owned by the local machine tunnel.
    },
  }
  return rpc
}

const TUNNEL_FRESH_MARGIN_MS = 60_000

const DEFAULT_MAX_RPC_FILE_BYTES = 10 * 1024 * 1024

function toWebSocketUrl(url: string): string {
  if (url.startsWith("https://")) return `wss://${url.slice("https://".length)}`
  if (url.startsWith("http://")) return `ws://${url.slice("http://".length)}`
  return url
}

export function mapGeneratedInstallJob(
  job: AgentsListResponseAgentInfo["install_job"]
): import("@/lib/types/v3").AgentInstallJob | undefined {
  if (!job) return undefined
  return {
    method: job.method,
    state: job.state,
    ...(job.stage ? { stage: job.stage } : {}),
    ...(job.progress !== undefined ? { progress: job.progress } : {}),
    ...(job.detail !== undefined ? { detail: job.detail } : {}),
    started_at: job.started_at,
    ...(job.ended_at !== undefined ? { ended_at: job.ended_at } : {}),
    ...(job.exit_code !== undefined ? { exit_code: job.exit_code } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    output: job.output ?? "",
  }
}

export function mapGeneratedAgentToEntry(
  info: AgentsListResponseAgentInfo,
  settings?: GeneratedAgentSettings | null
): AgentEntry {
  const signIn: SignInMethod[] | undefined =
    info.login !== null && info.login !== undefined
      ? [
          {
            id: "aa:program",
            name: info.login.length > 0 ? info.login.join(" ") : info.name,
            kind: "terminal",
          },
        ]
      : undefined
  const supportsCcSwitch = info.cc_switch_supported
  const supportsUsage = info.usage_supported
  return {
    id: info.agent_id,
    name: info.name,
    builtin: info.kind === "builtin",
    enabled: info.enabled,
    command: settings?.command ?? info.program ?? info.agent_id,
    args: settings?.args ?? [],
    env_keys: settings?.env_keys ?? [],
    customized: settings
      ? info.kind === "builtin" &&
        (settings.command !== null ||
          (settings.supports_args && settings.args !== null && settings.args.length > 0) ||
          settings.env_keys.length > 0)
      : info.customized,
    ...(signIn ? { sign_in: signIn } : {}),
    running: info.status === "running" && !info.sleeping ? 1 : 0,
    busy: 0,
    sessions: info.session_count,
    ...(info.kind === "custom" ? { custom: true as const } : {}),
    installed: info.installed,
    ...(info.program ? { program: info.program } : {}),
    ...(info.missing ? { missing: info.missing } : {}),
    ...(info.website ? { website: info.website } : {}),
    ...(info.kind === "builtin" || info.install_methods.length > 0
      ? {
          install: {
            methods: info.install_methods.map((m) => ({
              id: m.id,
              command: m.command,
              available: m.available,
              ...(m.needs ? { needs: m.needs } : {}),
            })),
            ...(info.install_job ? { job: mapGeneratedInstallJob(info.install_job) } : {}),
          },
        }
      : {}),
    ...(supportsCcSwitch
      ? {
          cc_switch: {
            available: true,
            ...(info.provider_id ? { provider: { id: info.provider_id } } : {}),
          },
        }
      : {}),
    ...(supportsUsage ? { usage: true } : {}),
    can_sign_out: info.can_sign_out,
    status: info.status,
    sleeping: info.sleeping,
    restart_required: info.restart_required,
    last_error: info.last_error,
    protocol: info.protocol,
    version: info.version,
    provider_id: info.provider_id,
    command_override: settings ? settings.command : null,
    scratch_dirs: settings?.scratch_dirs ?? info.scratch_dirs,
    default_scratch_dirs: settings?.default_scratch_dirs ?? info.default_scratch_dirs,
    agy_app_data_dir: settings?.agy_app_data_dir ?? info.agy_app_data_dir,
    auto_title: settings?.auto_title ?? info.auto_title,
  }
}

function mapGeneratedTerminalInfo(raw: GeneratedTerminalInfo): TerminalInfo {
  const controller: TerminalController | null = raw.controller_id
    ? {
        client_id: raw.controller_id,
        label: raw.controller_label ?? raw.controller_id,
        connected: raw.controller_connected,
        since: raw.created_at,
      }
    : null
  return {
    id: raw.id,
    title: raw.title,
    cwd: raw.cwd,
    shell: raw.shell,
    cols: raw.cols,
    rows: raw.rows,
    created_at: raw.created_at,
    running: raw.running,
    exit_code: raw.exit_code,
    exit_signal: raw.signal,
    exited_at: raw.exited_at,
    pid: raw.pid,
    mode: raw.mode,
    owner: raw.owner,
    controller,
    generation: raw.generation,
    viewers: raw.viewers,
  }
}

function mapGeneratedTerminalFrame(frame: GeneratedTerminalOutputFrame): TerminalOutputFrame {
  switch (frame.type) {
    case "snapshot":
      return {
        type: "snapshot",
        data: textToBase64(frame.data),
        seq: frame.seq,
        cols: frame.cols,
        rows: frame.rows,
      }
    case "output":
      return { type: "output", data: textToBase64(frame.data), seq: frame.seq }
    case "control":
      return {
        type: "control",
        controller: frame.controller_id
          ? {
              client_id: frame.controller_id,
              label: frame.controller_label ?? frame.controller_id,
              connected: frame.controller_connected,
              since: new Date().toISOString(),
            }
          : null,
        generation: frame.generation,
        you: frame.you,
        cols: frame.cols,
        rows: frame.rows,
      }
    case "rejected":
      return { type: "rejected", reason: frame.reason, generation: frame.generation }
    case "exit":
      return {
        type: "exit",
        exit_code: frame.exit_code,
        exit_signal: frame.signal ?? null,
      }
  }
}

export function slugAgentId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_.]+$/, "")
    .slice(0, 64)
  return slug || `custom-${randomUuid().slice(0, 8)}`
}

export function isUnsupportedSlotsMethodError(err: unknown): boolean {
  if (err instanceof AapClientError) {
    if (err.meshCode === "method_not_found" || err.code === "unsupported_capability") {
      return true
    }
    if (/unknown (?:unary |stream )?method.*(?:watch_slots|get_slots)/i.test(err.message)) {
      return true
    }
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /unknown (?:unary |stream )?method.*(?:watch_slots|get_slots)/i.test(msg)
}

export class DeviceTunnelManager {
  private readonly accountId: string
  private readonly control: ControlPlaneClient | null
  private readonly localProvider?: LocalTunnelProvider
  private readonly bridgeTransport?: BridgeTunnelTransport
  private readonly getUserDisplayName?: () => string | null | undefined
  private readonly pool = new Map<string, PooledTunnel>()
  private readonly connecting = new Map<string, { promise: Promise<PooledTunnel>; forced: boolean }>()
  private readonly connectGen = new Map<string, number>()
  /** Per `(deviceId:sessionId)` AAP state for queue/turn ID resolution & pagination. */
  private readonly sessionBridges = new Map<string, AapSessionBridgeState>()
  /** Single-use client nonces held between `pairing_start` and host Allow -> `pairing_reveal`. */
  private readonly pendingPairings = new Map<
    string,
    { deviceId: string; nonceC: Uint8Array; clientPub: string }
  >()
  private readonly clientRevokedListeners = new Set<(deviceId: string) => void>()
  private readonly lanPeerIds = new Set<string>()
  private readonly cloudRelayedHosts = new Map<string, TunnelDeviceTarget>()
  private closed = false

  constructor(
    accountId: string,
    control: ControlPlaneClient | null,
    localProvider?: LocalTunnelProvider,
    bridgeTransport?: BridgeTunnelTransport,
    getUserDisplayName?: () => string | null | undefined
  ) {
    this.accountId = accountId
    this.control = control
    this.localProvider = localProvider
    this.bridgeTransport = bridgeTransport
    this.getUserDisplayName = getUserDisplayName
  }

  onClientRevoked(listener: (deviceId: string) => void): () => void {
    this.clientRevokedListeners.add(listener)
    return () => {
      this.clientRevokedListeners.delete(listener)
    }
  }

  private emitClientRevoked(deviceId: string): void {
    for (const listener of [...this.clientRevokedListeners]) {
      try {
        listener(deviceId)
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  isLocalDevice(deviceId: string): boolean {
    const conn = this.localProvider?.getConnection()
    return Boolean(conn && conn.deviceId === deviceId)
  }

  setLanPeerIds(peerIds: Iterable<string>): void {
    const next = new Set(peerIds)
    for (const prevId of this.lanPeerIds) {
      if (!next.has(prevId)) {
        const pooled = this.pool.get(prevId)
        if (pooled?.mode === "lan" && pooled.tunnelId.startsWith("lan:")) {
          this.pool.delete(prevId)
        }
      }
    }
    this.lanPeerIds.clear()
    for (const id of next) this.lanPeerIds.add(id)
  }

  setCloudRelayedPeers(entries: Iterable<[string, TunnelDeviceTarget]>): void {
    const next = new Map<string, TunnelDeviceTarget>(entries)
    for (const [prevPeerId, prevHost] of this.cloudRelayedHosts) {
      const nextHost = next.get(prevPeerId)
      if (!nextHost || nextHost.id !== prevHost.id) {
        const pooled = this.pool.get(prevPeerId)
        if (pooled?.mode === "lan" && pooled.tunnelId.startsWith("cloud-lan:")) {
          this.pool.delete(prevPeerId)
        }
      }
    }
    this.cloudRelayedHosts.clear()
    for (const [peerId, host] of next) {
      this.cloudRelayedHosts.set(peerId, host)
    }
  }

  isLanPeer(device: Pick<TunnelDeviceTarget, "id" | "is_lan" | "lan_via_cloud">): boolean {
    if (device.lan_via_cloud || this.cloudRelayedHosts.has(device.id)) return false
    return Boolean(device.is_lan || this.lanPeerIds.has(device.id))
  }

  private bumpDeviceGen(deviceId: string): number {
    const next = (this.connectGen.get(deviceId) ?? 0) + 1
    this.connectGen.set(deviceId, next)
    return next
  }

  private isTunnelExpiringSoon(pooled: PooledTunnel): boolean {
    return pooled.expiresAtMs - Date.now() <= TUNNEL_FRESH_MARGIN_MS
  }

  /**
   * True when the error indicates the pooled tunnel credential is no longer accepted:
   *   - Router explicitly refused (`UnauthenticatedError` with `source: "router"`, HTTP 401 / close 4401)
   *   - Browser WS upgrade through a reverse proxy masked HTTP 401 as close 1006 (`UnavailableError`)
   *     while the tunnel credential is expired or within the refresh margin.
   */
  private isTunnelRefreshableError(err: unknown, pooled: PooledTunnel): boolean {
    if (isRouterRefusal(err)) return true
    if (
      (err instanceof UnavailableError || inspectRpcError(err).code === "unavailable") &&
      this.isTunnelExpiringSoon(pooled)
    ) {
      return true
    }
    return false
  }

  async closeDevice(deviceId: string): Promise<void> {
    this.bumpDeviceGen(deviceId)
    const existing = this.pool.get(deviceId)
    this.pool.delete(deviceId)
    const relayPrefix = `cloud-lan:${deviceId}:`
    for (const [peerId, entry] of [...this.pool.entries()]) {
      if (entry.tunnelId.startsWith(relayPrefix)) {
        this.bumpDeviceGen(peerId)
        this.pool.delete(peerId)
      }
    }
    if (existing) {
      await existing.mesh.close?.().catch(() => undefined)
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true
    for (const deviceId of this.pool.keys()) this.bumpDeviceGen(deviceId)
    for (const deviceId of this.connecting.keys()) this.bumpDeviceGen(deviceId)
    const entries = [...this.pool.values()]
    this.pool.clear()
    this.pendingPairings.clear()
    this.sessionBridges.clear()
    this.clientRevokedListeners.clear()
    this.connectGen.clear()
    await Promise.all(entries.map((entry) => entry.mesh.close?.().catch(() => undefined)))
  }

  // ── 4-Stage Commit-Reveal + 8-char Crockford Base32 SAS Cross-Device Pairing (spec §1.9) ──

  /**
   * Stage 1: send pairing request + commitment (`pairing_start`) and hold `nonce_c` locally.
   * Neither key/nonce exchange nor the SAS code is shown until the target device user clicks Allow.
   */
  async startSasPairing(
    device: Pick<DeviceRecord, "id" | "name">,
    clientLabel: string
  ): Promise<SasPairingRequest> {
    if (!this.control) {
      throw new PairingError("device_offline", "Sign in to pair remote encrypted devices")
    }
    const identity = await vault.getOrCreateClientIdentity()
    const pairingId = generatePairingId()
    const nonceC = generateRandomNonce()

    const commit = await computeSasCommit({
      deviceId: device.id,
      pairingId,
      clientPub: identity.publicKey,
      nonceC,
    })

    let startRes: { device_id: string; status: SasPairingRequest["status"]; expires_at: string }
    try {
      startRes = await this.control.pairingStart({
        deviceId: device.id,
        pairingId,
        cPub: identity.publicKey,
        clientLabel,
        commit,
        platform: clientPlatform(),
      })
    } catch (err) {
      const info = inspectRpcError(err)
      const msg = info.message || (err instanceof Error ? err.message : String(err))
      if (info.reason === "pairing_rate_limited" || /rate.?limit|pause|cooldown/i.test(msg)) {
        throw new PairingError("pairing_rate_limited", msg)
      }
      if (
        info.reason === "pairing_in_progress" ||
        info.reason === "too_many_pending_pairings" ||
        /already in progress|pairing_in_progress|too.?many.*pending/i.test(msg)
      ) {
        throw new PairingError("pairing_in_progress", msg)
      }
      if (
        info.code === "device_offline" ||
        info.reason === "device_offline" ||
        info.code === "not_found" ||
        info.code === "unavailable" ||
        /offline|not.?found|unavailable/i.test(msg)
      ) {
        throw new PairingError("device_offline", msg)
      }
      throw new PairingError("e2e_handshake_failed", msg)
    }

    if (startRes.device_id !== device.id) {
      throw new PairingError(
        "e2e_handshake_failed",
        "Device returned mismatched device ID during SAS pairing"
      )
    }

    this.pendingPairings.set(pairingId, {
      deviceId: device.id,
      nonceC,
      clientPub: identity.publicKey,
    })

    return {
      pairingId,
      deviceId: device.id,
      status: startRes.status,
      expiresAt: startRes.expires_at,
    }
  }

  /**
   * Stages 2–4 poll & automatic Commit-Reveal advancement:
   * - While `awaiting_allow`, waits for the target device user to click Allow.
   * - Once `pending_reveal` with `(d_pub, nonce_d)` arrives, verifies `d_pub`, performs the
   *   single-use `pairing_reveal(nonce_c)`, computes the 8-char SAS code locally, and returns
   *   `challenge` so both screens display the matching code simultaneously.
   * - While `awaiting_approval` / `approved`, reports advisory remote status (never a trust signal).
   */
  async pollSasPairingStatus(
    deviceId: string,
    pairingId: string
  ): Promise<SasPairingPollResult> {
    if (!this.control) {
      throw new PairingError("device_offline", "Not signed in to control plane")
    }
    const res = await this.control.pairingStatus({ deviceId, pairingId })

    if (res.status === "pending_reveal" && res.d_pub && res.nonce_d) {
      const pending = this.pendingPairings.get(pairingId)
      if (pending && pending.deviceId === deviceId) {
        this.pendingPairings.delete(pairingId)
        if (res.device_id !== deviceId || !BASE64URL_32_RE.test(res.d_pub)) {
          throw new PairingError(
            "e2e_handshake_failed",
            "Device returned invalid public key or mismatched device ID during SAS pairing"
          )
        }
        const previous = await vault.getDeviceTrust(this.accountId, deviceId)
        if (previous && previous.device_pub !== res.d_pub) {
          throw new PairingError(
            "device_pub_mismatch",
            "This device advertised a different encryption key than the one pinned locally. " +
              "If the device was reset, remove its local trust record in Settings first."
          )
        }
        let revealed: { status: SasPairingPollResult["status"]; expires_at: string }
        try {
          revealed = await this.control.pairingReveal({
            deviceId,
            pairingId,
            nonceC: encodeBase64Url(pending.nonceC),
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/expired/i.test(msg)) throw new PairingError("pairing_expired", msg)
          if (/invalidat|commit/i.test(msg)) throw new PairingError("pairing_invalidated", msg)
          throw new PairingError("e2e_handshake_failed", msg)
        }
        const [sasCode, fingerprint] = await Promise.all([
          computeSasCode({
            deviceId,
            pairingId,
            clientPub: pending.clientPub,
            devicePub: res.d_pub,
            nonceC: pending.nonceC,
            nonceD: res.nonce_d,
          }),
          formatKeyFingerprint(res.d_pub),
        ])
        const expiresAt = revealed.expires_at || res.expires_at
        return {
          pairing_id: pairingId,
          status: revealed.status,
          expires_at: expiresAt,
          challenge: {
            pairingId,
            deviceId,
            devicePub: res.d_pub,
            sasCode,
            fingerprint,
            expiresAt,
          },
        }
      }
    }

    if (
      res.status === "approved" ||
      res.status === "rejected" ||
      res.status === "expired" ||
      res.status === "invalidated"
    ) {
      this.pendingPairings.delete(pairingId)
    }

    return {
      pairing_id: res.pairing_id,
      status: res.status,
      expires_at: res.expires_at,
    }
  }

  /**
   * Step 5–6 of SAS pairing: called ONLY after the user confirms both screens show the exact same
   * SAS code. Pins `d_pub` locally and establishes a mutual `Noise_IK_25519_AESGCM_SHA256` tunnel.
   */
  async completeSasPairing(params: {
    deviceId: string
    devicePub: string
    deviceNameHint?: string
  }): Promise<{ deviceId: string; info: DeviceInfo; trustPub: string }> {
    if (!this.control) {
      throw new PairingError("device_offline", "Not signed in to control plane")
    }
    const { deviceId, devicePub, deviceNameHint } = params
    const previous = await vault.getDeviceTrust(this.accountId, deviceId)
    if (previous && previous.device_pub !== devicePub) {
      throw new PairingError(
        "device_pub_mismatch",
        "This device carries a different key than the one pinned locally. Remove the old trust record in Settings first."
      )
    }

    const trustRecord = buildTrustRecord({ deviceId, devicePub, deviceNameHint })
    await vault.saveDeviceTrust(this.accountId, trustRecord)
    const rollback = async () => {
      if (previous) await vault.saveDeviceTrust(this.accountId, previous)
      else await vault.removeDeviceTrust(this.accountId, deviceId)
    }

    let mesh: Mesh | undefined
    try {
      const identity = await vault.getOrCreateClientIdentity()
      const opened = await this.control.openTunnel({ deviceId, e2eKey: devicePub })
      if (!opened.credential.startsWith("mtun_e2e.")) {
        throw new PairingError(
          "e2e_required_locally",
          "Control plane returned a non-E2E tunnel credential for a locally pinned encrypted device"
        )
      }
      await this.closeDevice(deviceId)
      if (this.closed) {
        throw new PairingError("device_offline", "Tunnel manager closed")
      }
      const gen = this.bumpDeviceGen(deviceId)
      let pooledRef: PooledTunnel | null = null
      let initialCredPending = true
      const tunnelSource = async (): Promise<string> => {
        if (initialCredPending) {
          initialCredPending = false
          return opened.credential
        }
        if (!this.control) {
          throw new PairingError(
            "device_offline",
            "Remote devices require signing in to a control server."
          )
        }
        const refreshed = await this.control.openTunnel({ deviceId, e2eKey: devicePub })
        if (!refreshed.credential.startsWith("mtun_e2e.")) {
          throw new PairingError(
            "e2e_required_locally",
            "Refused plaintext tunnel for an encrypted device."
          )
        }
        if (pooledRef) {
          pooledRef.tunnelId = refreshed.tunnel_id
          pooledRef.expiresAtMs = Date.parse(refreshed.expires_at) || Date.now() + 3600_000
        }
        return refreshed.credential
      }
      mesh = new Mesh(new Router(toWebSocketUrl(opened.router_url)), {
        tunnel: tunnelSource,
        e2eKey: devicePub,
        e2eIdentity: {
          privateKey: identity.privateKey,
          instanceId: deviceId,
        },
      })
      await mesh.connect()
      const info = await new DeviceClient(mesh, deviceId).info()
      if (this.closed || this.connectGen.get(deviceId) !== gen) {
        await mesh.close().catch(() => undefined)
        throw new PairingError("device_offline", "Pairing cancelled while connecting")
      }
      pooledRef = {
        deviceId,
        mode: "encrypted",
        tunnelId: opened.tunnel_id,
        expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
        mesh,
        pinnedPub: devicePub,
      }
      this.pool.set(deviceId, pooledRef)
      return { deviceId, info, trustPub: devicePub }
    } catch (err) {
      await mesh?.close().catch(() => undefined)
      await rollback().catch(() => undefined)
      if (err instanceof PairingError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (/rejected|denied|unauthorized|not.?paired/i.test(msg)) {
        throw new PairingError("pairing_rejected", msg)
      }
      if (/expired/i.test(msg)) throw new PairingError("pairing_expired", msg)
      throw new PairingError("e2e_handshake_failed", msg)
    }
  }

  // ── Unified Tunnel Pool (LocalRouter > Cloud Normal / Cloud E2E Noise_IK) ──

  private async openTunnelForDevice(
    device: TunnelDeviceTarget,
    forceRefresh = false,
    failedPooled?: PooledTunnel
  ): Promise<PooledTunnel> {
    if (this.closed) {
      throw new UnavailableError("Tunnel manager closed", { retryable: false })
    }
    if (this.bridgeTransport) {
      const existingBridge = this.pool.get(device.id)
      if (existingBridge && !forceRefresh) return existingBridge
      const pooled: PooledTunnel = {
        deviceId: device.id,
        mode: "bridge",
        tunnelId: "bridge",
        expiresAtMs: Number.POSITIVE_INFINITY,
        mesh: this.bridgeTransport.createRpc(device),
      }
      this.pool.set(device.id, pooled)
      return pooled
    }
    const existing = this.pool.get(device.id)
    if (!forceRefresh) {
      if (existing) return existing
      const inflight = this.connecting.get(device.id)
      if (inflight) return inflight.promise
    } else {
      if (failedPooled && existing && existing !== failedPooled) {
        return existing
      }
      const inflight = this.connecting.get(device.id)
      if (inflight?.forced) return inflight.promise
      if (inflight) {
        // Wait for the in-flight non-forced dial; if it replaced the failed tunnel cleanly, reuse it.
        const settled = await inflight.promise.catch(() => null)
        if (settled && (!failedPooled || settled !== failedPooled) && this.pool.get(device.id) === settled) {
          return settled
        }
      }
    }

    const gen = this.bumpDeviceGen(device.id)
    const stale = this.pool.get(device.id)
    const task = (async (): Promise<PooledTunnel> => {
      if (stale) {
        if (this.pool.get(device.id) === stale) this.pool.delete(device.id)
        await stale.mesh.close?.().catch(() => undefined)
      }

      // 1. Local Desktop Connector ALWAYS wins: plain `mtun_...` on `127.0.0.1` LocalRouter, zero pairing.
      let localConn = this.localProvider?.getConnection() ?? null
      if (localConn && localConn.deviceId === device.id) {
        if (forceRefresh && this.localProvider) {
          localConn = await this.localProvider.refreshConnection()
        }
        if (localConn && localConn.deviceId === device.id) {
          let pooledRef: PooledTunnel | null = null
          let initialCredPending = true
          const initialCred = localConn.credential
          const tunnelSource = async (): Promise<string> => {
            if (initialCredPending) {
              initialCredPending = false
              return initialCred
            }
            const refreshed = await this.localProvider?.refreshConnection()
            if (!refreshed || refreshed.deviceId !== device.id) {
              throw new UnavailableError("Local connector connection changed", { retryable: true })
            }
            if (pooledRef) {
              pooledRef.expiresAtMs = Date.parse(refreshed.expiresAt) || Date.now() + 3600_000
            }
            return refreshed.credential
          }
          const mesh = new Mesh(new Router(toWebSocketUrl(localConn.routerUrl)), {
            tunnel: tunnelSource,
          })
          try {
            await mesh.connect()
          } catch (err) {
            await mesh.close().catch(() => undefined)
            throw err
          }
          if (this.connectGen.get(device.id) !== gen) {
            await mesh.close().catch(() => undefined)
            const replacement = this.pool.get(device.id)
            if (replacement) return replacement
            throw new UnavailableError("Local tunnel was closed while connecting", { retryable: true })
          }
          const pooled: PooledTunnel = {
            deviceId: device.id,
            mode: "local",
            tunnelId: "local",
            expiresAtMs: Date.parse(localConn.expiresAt) || Date.now() + 3600_000,
            mesh,
          }
          pooledRef = pooled
          this.pool.set(device.id, pooled)
          return pooled
        }
      }

      // 1b. Direct LAN / VPN peer added on local Desktop Connector: route through LocalMesh `aa.v3.Device/lan_relay_*`
      //     (Connector maintains the encrypted Noise_IK tunnel to the peer; works even when signed out of cloud).
      if (this.isLanPeer(device) && localConn) {
        const localPooled = await this.openTunnelForDevice(
          { id: localConn.deviceId, mode_hint: "normal", presence: "online" },
          forceRefresh
        )
        if (this.connectGen.get(device.id) !== gen) {
          const replacement = this.pool.get(device.id)
          if (replacement) return replacement
          throw new UnavailableError("LAN tunnel was closed while connecting", { retryable: true })
        }
        const pooled: PooledTunnel = {
          deviceId: device.id,
          mode: "lan",
          tunnelId: `lan:${device.id}`,
          expiresAtMs: localPooled.expiresAtMs,
          mesh: createLocalLanRelayRpc(localPooled.mesh, localConn.deviceId, device.id),
        }
        this.pool.set(device.id, pooled)
        return pooled
      }

      // 1c. Cloud-account-relayed local direct peer (1 hop: Cloud tunnel -> owned host A -> LAN peer B).
      const cloudRelayHost = this.cloudRelayedHosts.get(device.id)
      if (cloudRelayHost) {
        const hostPooled = await this.openTunnelForDevice(cloudRelayHost, forceRefresh)
        if (this.connectGen.get(device.id) !== gen) {
          const replacement = this.pool.get(device.id)
          if (replacement) return replacement
          throw new UnavailableError("Relayed tunnel was closed while connecting", { retryable: true })
        }
        const pooled: PooledTunnel = {
          deviceId: device.id,
          mode: "lan",
          tunnelId: `cloud-lan:${cloudRelayHost.id}:${device.id}`,
          expiresAtMs: hostPooled.expiresAtMs,
          mesh: createLocalLanRelayRpc(hostPooled.mesh, cloudRelayHost.id, device.id),
        }
        this.pool.set(device.id, pooled)
        return pooled
      }

      if (!this.control) {
        throw new PairingError(
          "device_offline",
          "Remote devices require signing in to a control server."
        )
      }

      // 2. Remote device: enforce local E2EE pin / mode_hint strictly.
      const trust = await vault.getDeviceTrust(this.accountId, device.id)
      if (trust?.require_e2ee && device.mode_hint === "normal") {
        throw new PairingError(
          "e2e_required_locally",
          "This device reports normal mode, but a pinned E2EE key is stored locally. Clear the pinned key to reconnect in normal mode."
        )
      }
      const requireE2ee = Boolean(trust?.require_e2ee) || device.mode_hint === "encrypted"

      if (requireE2ee && !trust) {
        throw new PairingError(
          "e2e_not_paired",
          "This encrypted device is not paired with this client yet; start SAS pairing to verify and connect."
        )
      }

      const opened: OpenTunnelResponse = await this.control.openTunnel({
        deviceId: device.id,
        ...(trust ? { e2eKey: trust.device_pub } : {}),
      })
      const remoteRouterUrl = toWebSocketUrl(opened.router_url)
      await ensureDesktopAllowedWs(remoteRouterUrl)

      if (requireE2ee) {
        if (!opened.credential.startsWith("mtun_e2e.")) {
          throw new PairingError(
            "e2e_required_locally",
            "Refused plaintext tunnel for an encrypted device."
          )
        }
        const identity = await vault.getOrCreateClientIdentity()
        let pooledRef: PooledTunnel | null = null
        let initialCredPending = true
        const tunnelSource = async (): Promise<string> => {
          if (initialCredPending) {
            initialCredPending = false
            return opened.credential
          }
          if (!this.control) {
            throw new PairingError(
              "device_offline",
              "Remote devices require signing in to a control server."
            )
          }
          const refreshed = await this.control.openTunnel({
            deviceId: device.id,
            e2eKey: trust!.device_pub,
          })
          if (!refreshed.credential.startsWith("mtun_e2e.")) {
            throw new PairingError(
              "e2e_required_locally",
              "Refused plaintext tunnel for an encrypted device."
            )
          }
          if (pooledRef) {
            pooledRef.tunnelId = refreshed.tunnel_id
            pooledRef.expiresAtMs = Date.parse(refreshed.expires_at) || Date.now() + 3600_000
          }
          return refreshed.credential
        }
        const mesh = new Mesh(new Router(remoteRouterUrl), {
          tunnel: tunnelSource,
          e2eKey: trust!.device_pub,
          e2eIdentity: {
            privateKey: identity.privateKey,
            instanceId: device.id,
          },
        })
        try {
          await mesh.connect()
        } catch (err) {
          await mesh.close().catch(() => undefined)
          if (
            isClientRevokedRpcError(err, {
              devicePubHint: device.e2e_public_key_hint,
              pinnedPub: trust?.device_pub,
            })
          ) {
            this.emitClientRevoked(device.id)
            throw new PairingError(
              "tunnel_revoked",
              inspectRpcError(err).message || "Client pairing was revoked by the device."
            )
          }
          throw new PairingError(
            "e2e_handshake_failed",
            err instanceof Error ? err.message : "E2E Noise_IK handshake failed"
          )
        }
        if (this.connectGen.get(device.id) !== gen) {
          await mesh.close().catch(() => undefined)
          const replacement = this.pool.get(device.id)
          if (replacement) return replacement
          throw new UnavailableError("Encrypted tunnel was closed while connecting", { retryable: true })
        }
        const pooled: PooledTunnel = {
          deviceId: device.id,
          mode: "encrypted",
          tunnelId: opened.tunnel_id,
          expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
          mesh,
          pinnedPub: trust!.device_pub,
        }
        pooledRef = pooled
        this.pool.set(device.id, pooled)
        return pooled
      }

      let pooledRef: PooledTunnel | null = null
      let initialCredPending = true
      const tunnelSource = async (): Promise<string> => {
        if (initialCredPending) {
          initialCredPending = false
          return opened.credential
        }
        if (!this.control) {
          throw new PairingError(
            "device_offline",
            "Remote devices require signing in to a control server."
          )
        }
        const refreshed = await this.control.openTunnel({ deviceId: device.id })
        if (pooledRef) {
          pooledRef.tunnelId = refreshed.tunnel_id
          pooledRef.expiresAtMs = Date.parse(refreshed.expires_at) || Date.now() + 3600_000
        }
        return refreshed.credential
      }
      const mesh = new Mesh(new Router(remoteRouterUrl), {
        tunnel: tunnelSource,
      })
      try {
        await mesh.connect()
      } catch (err) {
        await mesh.close().catch(() => undefined)
        throw err
      }
      if (this.connectGen.get(device.id) !== gen) {
        await mesh.close().catch(() => undefined)
        const replacement = this.pool.get(device.id)
        if (replacement) return replacement
        throw new UnavailableError("Tunnel was closed while connecting", { retryable: true })
      }
      const pooled: PooledTunnel = {
        deviceId: device.id,
        mode: "normal",
        tunnelId: opened.tunnel_id,
        expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
        mesh,
      }
      pooledRef = pooled
      this.pool.set(device.id, pooled)
      return pooled
    })()

    const slot = { promise: task, forced: forceRefresh }
    this.connecting.set(device.id, slot)
    try {
      return await task
    } finally {
      if (this.connecting.get(device.id) === slot) this.connecting.delete(device.id)
    }
  }

  private async handlePossibleRevocation(
    device: TunnelDeviceTarget,
    pooled: PooledTunnel,
    err: unknown
  ): Promise<never> {
    if (
      pooled.mode === "encrypted" &&
      isClientRevokedRpcError(err, {
        devicePubHint: device.e2e_public_key_hint,
        pinnedPub: pooled.pinnedPub,
      })
    ) {
      await this.evict(device.id, pooled)
      this.emitClientRevoked(device.id)
      throw new PairingError(
        "tunnel_revoked",
        inspectRpcError(err).message || "Client pairing was revoked by the device."
      )
    }
    throw err
  }

  private withClientPlatform(mesh: MeshCallRpc): MeshCallRpc {
    if (typeof mesh.withOptions !== "function") return mesh
    const metadata: Record<string, string> = {
      [CLIENT_PLATFORM_METADATA_KEY]: detectClientAuthorPlatform(),
    }
    const displayName = this.getUserDisplayName?.()?.trim()
    if (displayName) {
      metadata[CLIENT_USER_NAME_METADATA_KEY] = displayName.slice(0, 64)
    }
    return mesh.withOptions({ metadata })
  }

  private async withRefresh<T>(
    device: TunnelDeviceTarget,
    fn: (mesh: MeshCallRpc) => Promise<T>
  ): Promise<T> {
    let pooled = await this.openTunnelForDevice(device, false)
    try {
      return await fn(this.withClientPlatform(pooled.mesh))
    } catch (err) {
      if (pooled.mode !== "bridge" && this.isTunnelRefreshableError(err, pooled)) {
        pooled = await this.openTunnelForDevice(device, true, pooled)
        try {
          return await fn(this.withClientPlatform(pooled.mesh))
        } catch (retryErr) {
          return this.handlePossibleRevocation(device, pooled, retryErr)
        }
      }
      return this.handlePossibleRevocation(device, pooled, err)
    }
  }

  private async *streamWithRefresh<T>(
    device: TunnelDeviceTarget,
    open: (mesh: MeshCallRpc) => AsyncIterable<T>,
    signal?: AbortSignal
  ): AsyncGenerator<T, void, void> {
    if (signal?.aborted) return
    let pooled = await this.openTunnelForDevice(device, false)
    if (signal?.aborted) return
    let yielded = false
    try {
      for await (const item of open(this.withClientPlatform(pooled.mesh))) {
        if (signal?.aborted) return
        yielded = true
        yield item
      }
      return
    } catch (err) {
      if (signal?.aborted) return
      if (pooled.mode === "bridge" || !this.isTunnelRefreshableError(err, pooled)) {
        await this.handlePossibleRevocation(device, pooled, err)
      }
      if (yielded) {
        await this.evict(device.id, pooled)
        throw err
      }
    }
    if (signal?.aborted) return
    pooled = await this.openTunnelForDevice(device, true, pooled)
    if (signal?.aborted) return
    try {
      yield* open(this.withClientPlatform(pooled.mesh))
    } catch (retryErr) {
      if (signal?.aborted) return
      await this.handlePossibleRevocation(device, pooled, retryErr)
    }
  }

  private bridgeKey(deviceId: string, sessionId: string): string {
    return `${deviceId}::${sessionId}`
  }

  // ── First-Party AAP v0.1 (`aap.v1.Agents` + `aap.v1.Sessions`) ──

  async listSessions(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    limit?: number
  ): Promise<SessionListPayload> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const devClient = new DeviceClient(mesh, device.id)
      const [sessionsRes, projectsRes] = await Promise.all([
        aap.getSessions({ ...(limit != null ? { limit } : {}), summary_only: true }),
        devClient.list_projects(false).catch(() => ({ projects: [] })),
      ])
      const sessions = sessionsRes.sessions.map((s) => mapAapSessionSummary(s, device.id))
      const projectCwds = new Set<string>()
      for (const p of projectsRes.projects) projectCwds.add(p.cwd)
      for (const s of sessions) if (s.cwd) projectCwds.add(s.cwd)
      return { sessions, projects: [...projectCwds] }
    })
  }

  async *watchDeviceSessions(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    signal?: AbortSignal
  ): AsyncGenerator<SessionsWatchEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) => connectAapWeb(mesh, { instance: device.id }).watchSessions({ summary_only: true }, { signal }),
      signal
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  async prepareSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: { agent: string; cwd?: string; draft_selections?: Record<string, SelectionValue> }
  ): Promise<PreparedAgent> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const hasDraftSelections =
        payload.draft_selections !== undefined && Object.keys(payload.draft_selections).length > 0
      const ctx = await aap.inspectContext(
        {
          agent: payload.agent,
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          ...(hasDraftSelections ? { draft_selections: payload.draft_selections } : {}),
        },
        { timeoutMs: 60_000 }
      )
      return mapInspectContextToPrepared(ctx, payload.cwd)
    })
  }

  async getAapAgents(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<AgentDescriptor[]> {
    return this.withRefresh(device, async (mesh) => {
      const res = await connectAapWeb(mesh, { instance: device.id }).getAgents()
      return res.agents
    })
  }

  async createSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    payload: {
      agent: string
      cwd?: string
      config?: Record<string, SelectionValue>
      prepared_id?: string
      initial_send?: {
        client_msg_id: string
        content?: string
        command?: CommandInvocation
        delivery?: "auto" | "steer" | "queue"
        attachments?: { path: string; name?: string; mime?: string; size?: number }[]
        file_refs?: { path: string; label?: string; start_line?: number; end_line?: number }[]
      }
    }
  ): Promise<Session> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      let initialSend: {
        client_msg_id: string
        parts: ContentPart[]
        command?: CommandInvocation
        delivery?: "auto" | "steer" | "queue"
      } | undefined
      if (payload.initial_send) {
        const parts = buildAapContentParts(payload.initial_send)
        initialSend = {
          client_msg_id: payload.initial_send.client_msg_id,
          parts,
          ...(payload.initial_send.command ? { command: payload.initial_send.command } : {}),
          ...(payload.initial_send.delivery ? { delivery: payload.initial_send.delivery } : {}),
        }
      }
      const res = await aap.createSession({
        client_request_id: `req_${randomUuid()}`,
        agent: payload.agent,
        ...(payload.cwd ? { cwd: payload.cwd } : {}),
        ...(payload.config && Object.keys(payload.config).length > 0
          ? { selections: payload.config }
          : {}),
        ...(initialSend ? { initial_send: initialSend } : {}),
      })
      return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
    })
  }

  async renameSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    id: string,
    title: string
  ): Promise<Session> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const res = await aap.renameSession(id, title)
      return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
    })
  }

  async deleteSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<{ ok: true }> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).deleteSession(id)
    )
  }

  async *watchSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    sessionId: string,
    signal?: AbortSignal
  ): AsyncGenerator<WatchEvent, void, void> {
    const bridge = createAapSessionBridgeState()
    const key = this.bridgeKey(device.id, sessionId)
    this.sessionBridges.set(key, bridge)

    const deviceInfo = { id: device.id, name: device.name ?? device.id }
    const stream = this.streamWithRefresh(
      device,
      (mesh) =>
        connectAapWeb(mesh, { instance: device.id }).watchSession(
          {
            session_id: sessionId,
            max_turns: INITIAL_WATCH_MAX_TURNS,
            include_commands: false,
            slot_kinds: ["timeline", "checklist"],
          },
          { signal }
        ),
      signal
    )

    try {
      for await (const aapEvent of stream) {
        if (signal?.aborted) break
        const uiEvents = reduceAapWatchEventToUiEvents(bridge, aapEvent, deviceInfo)
        for (const uiEv of uiEvents) {
          yield uiEv
        }
      }
    } finally {
      if (this.sessionBridges.get(key) === bridge) {
        this.sessionBridges.delete(key)
      }
    }
  }

  async listMessages(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params: { id: string; before_seq?: number; limit?: number }
  ): Promise<{ messages: Message[]; has_more: boolean } | undefined> {
    const key = this.bridgeKey(device.id, params.id)
    const bridge = this.sessionBridges.get(key)
    const snapshotVersion = bridge?.snapshotVersion
    const epoch = bridge?.view?.epoch
    const isCurrent = () => this.sessionBridges.get(key) === bridge && bridge?.snapshotVersion === snapshotVersion
    try {
      return await this.withRefresh(device, async (mesh) => {
        if (!isCurrent()) return
        const aap = connectAapWeb(mesh, { instance: device.id })
        const beforeTurnSeq =
          params.before_seq != null ? turnSeqFromGlobalSeq(params.before_seq) : undefined
        const slice = await aap.getTimeline({
          session_id: params.id,
          ...(epoch !== undefined ? { epoch } : {}),
          ...(beforeTurnSeq != null ? { before_turn_seq: beforeTurnSeq } : {}),
          max_turns: Math.max(1, Math.min(params.limit ?? HISTORY_PAGE_MAX_TURNS, HISTORY_PAGE_MAX_TURNS_CAP)),
        })
        if (!isCurrent() || (epoch !== undefined && slice.epoch !== epoch)) return
        const sessionMeta: AapSession =
          bridge?.view?.session ?? (await aap.getSession(params.id)).session
        if (!isCurrent()) return
        if (bridge && slice.turns.length > 0) {
          const olderIds: string[] = []
          for (const turn of slice.turns) {
            if (!bridge.turnIds.includes(turn.id)) olderIds.push(turn.id)
            bridge.turnIdByMessageId.set(turn.id, turn.id)
            for (const item of turn.items) {
              bridge.turnIdByMessageId.set(item.id, turn.id)
            }
          }
          if (olderIds.length > 0) {
            bridge.turnIds = [...olderIds, ...bridge.turnIds]
          }
        }
        const messages = mapAapTurnsToMessages(slice.turns, {
          session: sessionMeta,
          slots: bridge?.view?.slots ?? [],
        })
        return { messages, has_more: slice.has_more }
      })
    } catch (err) {
      if (!isCurrent() || (err instanceof AapClientError && err.code === "epoch_mismatch")) return
      throw err
    }
  }

  async sendMessage(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: {
      id: string
      client_msg_id: string
      content?: string
      command?: CommandInvocation
      delivery?: "auto" | "steer" | "queue"
      attachments?: { path: string; name?: string; mime?: string; size?: number }[]
      file_refs?: { path: string; label?: string; start_line?: number; end_line?: number }[]
    }
  ): Promise<{ message_id: string; session_id: string; delivered: "started" | "steered" | "queued" }> {
    clearSessionInterrupted(device.id, payload.id)
    const parts = buildAapContentParts(payload)

    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const res = await aap.send({
        session_id: payload.id,
        client_msg_id: payload.client_msg_id,
        parts,
        ...(payload.command ? { command: payload.command } : {}),
        ...(payload.delivery ? { delivery: payload.delivery } : {}),
      })
      if (res.outcome === "queued") {
        const bridge = this.sessionBridges.get(this.bridgeKey(device.id, payload.id))
        bridge?.queueIdByClientMsgId.set(payload.client_msg_id, res.queue_id)
        return { message_id: res.queue_id, session_id: payload.id, delivered: "queued" }
      }
      return {
        message_id: res.item_id,
        session_id: payload.id,
        delivered: res.outcome,
      }
    })
  }

  async runSessionCommand(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    commandId: string,
    args?: string
  ): Promise<{ notice?: string }> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).runCommand({
        session_id: sessionId,
        command_id: commandId,
        ...(args ? { args } : {}),
      })
    )
  }

  async interactSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: { session_id: string; interaction_id: string; action_id: string; input?: unknown }
  ): Promise<{ resolved: boolean }> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).interact(payload)
    )
  }

  async stopSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<{ ok: true }> {
    // Arm local suppression BEFORE the RPC returns so fast `running -> idle` events stay silent.
    markSessionInterrupted(device.id, id)
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).interrupt(id)
    )
  }

  async stopSlot(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    slotId: string
  ): Promise<{ ok: true }> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).interrupt(sessionId, slotId)
    )
  }

  async setSessionConfig(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    id: string,
    configId: string,
    value: SelectionValue
  ): Promise<Session> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      await aap.setSelections(id, { [configId]: value })
      const { session } = await aap.getSession(id)
      return mapAapSession(session, { id: device.id, name: device.name ?? device.id })
    })
  }

  async rewindSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    messageId: string,
    content?: string,
    mode: "conversation" | "files" | "both" = "conversation"
  ): Promise<{ message_id?: string }> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const bridge = this.sessionBridges.get(this.bridgeKey(device.id, id))
      const afterTurnId = resolveRewindAfterTurnId(bridge, messageId)
      await aap.rewindSession({ session_id: id, after_turn_id: afterTurnId, mode })
      if (content) {
        const sent = await aap.send({
          session_id: id,
          client_msg_id: `msg_${randomUuid()}`,
          parts: [{ type: "text", text: content }],
          delivery: "auto",
        })
        return { message_id: sent.outcome === "queued" ? sent.queue_id : sent.item_id }
      }
      return {}
    })
  }

  async forkSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    id: string,
    messageId: string,
    title?: string
  ): Promise<Session> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      const bridge = this.sessionBridges.get(this.bridgeKey(device.id, id))
      const uptoTurnId = bridge?.turnIdByMessageId.get(messageId) ?? messageId
      const res = await aap.forkSession({
        session_id: id,
        upto_turn_id: uptoTurnId,
        ...(title ? { title } : {}),
      })
      return mapAapSession(res.session, { id: device.id, name: device.name ?? device.id })
    })
  }

  async cancelQueued(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    clientMsgId: string
  ): Promise<{ ok: true }> {
    const bridge = this.sessionBridges.get(this.bridgeKey(device.id, id))
    const queueId = bridge?.queueIdByClientMsgId.get(clientMsgId) ?? clientMsgId
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).cancelQueued(id, queueId)
    )
  }

  async compactSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    instructions?: string
  ): Promise<{ message_id: string }> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      await aap.runCommand({
        session_id: id,
        command_id: "compact",
        ...(instructions ? { args: instructions } : {}),
      })
      return { message_id: `compact_${Date.now()}` }
    })
  }

  async reloadSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> & { name?: string },
    id: string,
    options?: { silent?: boolean }
  ): Promise<{ session?: Session; notice?: string }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await connectAapWeb(mesh, { instance: device.id }).runSessionAction(
        {
          session_id: id,
          action_id: "reload",
          ...(options?.silent ? { input: "poll" } : {}),
        },
        { timeoutMs: options?.silent ? 15_000 : 60_000 }
      )
      return {
        ...(res.session
          ? { session: mapAapSession(res.session, { id: device.id, name: device.name ?? device.id }) }
          : {}),
        ...(res.notice ? { notice: res.notice } : {}),
      }
    })
  }

  async steerQueued(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    clientMsgId: string
  ): Promise<{ delivered: "steered" }> {
    const bridge = this.sessionBridges.get(this.bridgeKey(device.id, id))
    const queueId = bridge?.queueIdByClientMsgId.get(clientMsgId) ?? clientMsgId
    await this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).promoteQueued({
        session_id: id,
        queue_id: queueId,
        mode: "steer",
      })
    )
    return { delivered: "steered" }
  }

  async getSessionCommands(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<CommandDescriptor[]> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      try {
        const res = await aap.getCommands(sessionId, { signal })
        return res.commands
      } catch (err) {
        if (
          err instanceof AapClientError &&
          (err.meshCode === "method_not_found" || err.code === "unsupported_capability")
        ) {
          const { session } = await aap.getSession(sessionId, { signal })
          return session.commands ?? []
        }
        throw err
      }
    })
  }

  async getSessionSlots(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    kinds?: SlotKind[],
    signal?: AbortSignal
  ): Promise<SlotSummary[]> {
    return this.withRefresh(device, async (mesh) => {
      const aap = connectAapWeb(mesh, { instance: device.id })
      try {
        const res = await aap.getSlots(
          { session_id: sessionId, ...(kinds ? { kinds } : {}) },
          { signal }
        )
        return res.slots
      } catch (err) {
        if (isUnsupportedSlotsMethodError(err)) {
          return []
        }
        throw err
      }
    })
  }

  async *watchSessionSlots(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    kinds?: SlotKind[],
    signal?: AbortSignal
  ): AsyncGenerator<SlotsWatchEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) =>
        connectAapWeb(mesh, { instance: device.id }).watchSlots(
          { session_id: sessionId, ...(kinds ? { kinds } : {}) },
          { signal }
        ),
      signal
    )
    try {
      for await (const ev of stream) {
        if (signal?.aborted) break
        yield ev
      }
    } catch (err) {
      if (isUnsupportedSlotsMethodError(err)) {
        // Older Connector or legacy DSH bridge without `watch_slots`: keep the generator open until
        // the caller aborts so panel overview does not treat EOF as a disconnect reconnect loop.
        if (signal && !signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
        }
        return
      }
      throw err
    }
  }

  getSlot(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    slotId: string,
    maxTurns?: number
  ): Promise<SlotSnapshot> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).getSlot({
        session_id: sessionId,
        slot_id: slotId,
        max_turns: maxTurns ?? SLOT_WATCH_MAX_TURNS,
      })
    )
  }

  async *watchSlot(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    slotId: string,
    signal?: AbortSignal
  ): AsyncGenerator<SlotWatchEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) =>
        connectAapWeb(mesh, { instance: device.id }).watchSlot(
          { session_id: sessionId, slot_id: slotId, max_turns: SLOT_WATCH_MAX_TURNS },
          { signal }
        ),
      signal
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  // ── aa.v3.Device (info, settings, projects, session meta, FS, git, transfers, paired clients) ──

  getDeviceInfo(device: TunnelDeviceTarget): Promise<DeviceInfo> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).info())
  }

  /**
   * Query local direct peers attached to an owned host device (`aa.v3.Device/lan_list_peers`).
   * Gracefully returns `[]` when talking to older `<= 3.0.0-beta.8` Connectors that do not implement LAN mode.
   */
  async listDeviceLanPeers(
    hostDevice: TunnelDeviceTarget,
    includeDisabled = false
  ): Promise<{ supported: boolean; peers: LanRelayedPeerInfo[] }> {
    try {
      const res = await this.withRefresh(hostDevice, (mesh) =>
        new DeviceClient(mesh, hostDevice.id).lan_list_peers(includeDisabled ? true : undefined)
      )
      return { supported: true, peers: res.peers ?? [] }
    } catch (err) {
      const info = inspectRpcError(err)
      if (
        info.code === "unimplemented" ||
        info.code === "not_found" ||
        info.reason === "collaborator_forbidden" ||
        info.reason === "lan_scope_forbidden" ||
        info.reason === "lan_relay_hop_limit" ||
        /unknown (?:unary |stream )?method|not.?found|unimplemented/i.test(info.message)
      ) {
        return { supported: false, peers: [] }
      }
      throw err
    }
  }

  /**
   * Toggle whether other devices may remotely access a local direct peer through an owned host device.
   */
  async setDeviceLanPeerRelay(
    hostDevice: TunnelDeviceTarget,
    peerDeviceId: string,
    allowRelay: boolean
  ): Promise<LanRelayedPeerInfo> {
    const res = await this.withRefresh(hostDevice, (mesh) =>
      new DeviceClient(mesh, hostDevice.id).lan_set_peer_relay(peerDeviceId, allowRelay)
    )
    return res.peer
  }

  /**
   * Live host load (`aa.v3.Device/watch_load`, about every two seconds). Connectors older than this method
   * answer `method_not_found`; callers hide the load card then.
   */
  async *watchDeviceLoad(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    signal?: AbortSignal
  ): AsyncGenerator<DeviceLoadSample, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) => new DeviceClient(mesh, device.id).watch_load(signal ? { signal } : undefined),
      signal
    )
    for await (const sample of stream) {
      if (signal?.aborted) break
      yield sample
    }
  }

  async *watchDevice(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    signal?: AbortSignal
  ): AsyncGenerator<DeviceWatchEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) => new DeviceClient(mesh, device.id).watch(signal ? { signal } : undefined),
      signal
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  async getDeviceStatus(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<DeviceStatus> {
    return this.withRefresh(device, async (mesh) => {
      const [info, agentsRes] = await Promise.all([
        new DeviceClient(mesh, device.id).info(),
        new AgentsClient(mesh, device.id).list().catch(() => ({ agents: [] })),
      ])
      const runtimes = agentsRes.agents
        .filter((a) => a.installed && a.enabled)
        .map((a) => ({ id: a.agent_id, name: a.name, ...(a.usage_supported ? { usage: true } : {}) }))
      const agentScratchDirs: Record<string, string[]> = {}
      for (const a of agentsRes.agents) {
        agentScratchDirs[a.agent_id] = a.scratch_dirs ?? []
      }
      return {
        device_id: info.device_id,
        device_name: info.device_name,
        platform: info.platform,
        hostname: info.hostname,
        cwd: info.settings.default_cwd ?? "~",
        arch: info.arch,
        node_version: info.node_version ?? info.os_release,
        connector_version: info.connector_version,
        uptime_seconds: info.uptime_seconds ?? 0,
        mode: info.mode ?? device.mode_hint,
        allow_mcp: info.allow_mcp,
        allow_local_mcp: typeof info.allow_local_mcp === "boolean" ? info.allow_local_mcp : info.allow_mcp,
        allow_cloud_mcp:
          (info.mode ?? device.mode_hint) === "encrypted"
            ? false
            : typeof info.allow_cloud_mcp === "boolean"
              ? info.allow_cloud_mcp
              : info.allow_mcp,
        scratch_root: info.scratch_root,
        ...(Object.keys(agentScratchDirs).length > 0 ? { agent_scratch_dirs: agentScratchDirs } : {}),
        runtimes,
      }
    })
  }

  async getDeviceSettings(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<DeviceSettings> {
    return this.withRefresh(device, async (mesh) => {
      const info = await new DeviceClient(mesh, device.id).info()
      const effectiveMode = info.mode ?? device.mode_hint
      return {
        mode: effectiveMode,
        allow_mcp: info.allow_mcp,
        allow_local_mcp: typeof info.allow_local_mcp === "boolean" ? info.allow_local_mcp : info.allow_mcp,
        allow_cloud_mcp:
          effectiveMode === "encrypted"
            ? false
            : typeof info.allow_cloud_mcp === "boolean"
              ? info.allow_cloud_mcp
              : info.allow_mcp,
        require_pairing_confirm: true,
        max_rpc_file_bytes: info.max_rpc_file_bytes ?? DEFAULT_MAX_RPC_FILE_BYTES,
        device_name: info.device_name,
        device_color: info.device_color ?? info.settings.device_color ?? null,
        idle_sleep_seconds: info.settings.idle_sleep_seconds,
        sort_mode: info.settings.sort_mode,
        default_cwd: info.settings.default_cwd,
        terminal_proxy: info.settings.terminal_proxy ?? { mode: "system", url: null, no_proxy: null },
      }
    })
  }

  async updateDeviceSettings(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    patch: Partial<DeviceSettings>
  ): Promise<DeviceSettings> {
    return this.withRefresh(device, async (mesh) => {
      const devClient = new DeviceClient(mesh, device.id)
      await devClient.update_settings(
        patch.idle_sleep_seconds,
        patch.sort_mode,
        patch.default_cwd,
        patch.device_name,
        patch.device_color,
        patch.terminal_proxy
      )
      return this.getDeviceSettings(device)
    })
  }

  getDeviceUpdateState(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<import("@/lib/types/v3").DeviceRemoteUpdateState> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).get_update_state())
  }

  checkDeviceUpdate(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<import("@/lib/types/v3").DeviceRemoteUpdateState> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).check_update())
  }

  startDeviceUpdate(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<import("@/lib/types/v3").DeviceRemoteUpdateState> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).start_update())
  }

  cancelDeviceUpdate(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<import("@/lib/types/v3").DeviceRemoteUpdateState> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).cancel_update())
  }

  installDeviceUpdate(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<{ accepted: true; state: import("@/lib/types/v3").DeviceRemoteUpdateState }> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).install_update())
  }

  listProjects(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    includeArchived = false,
    sortMode?: "recent" | "manual"
  ): Promise<{ projects: ProjectRecord[] }> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).list_projects(includeArchived, sortMode)
    )
  }

  ensureProject(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    cwd: string,
    name?: string
  ): Promise<ProjectRecord> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).ensure_project(cwd, name)
    )
  }

  updateProject(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean }
  ): Promise<ProjectRecord> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).update_project(id, patch.name, patch.pinned, patch.archived)
    )
  }

  reorderProject(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    prevId?: string | null,
    nextId?: string | null
  ): Promise<ProjectRecord> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).reorder_project(id, prevId, nextId)
    )
  }

  deleteProject(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<{ id: string; deleted: boolean }> {
    return this.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).delete_project(id))
  }

  setSessionPinned(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    pinned: boolean
  ): Promise<WorkbenchSessionMeta> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).set_session_pinned(sessionId, pinned)
    )
  }

  /** Hide or restore a conversation in AA metadata without touching the underlying agent session. */
  setSessionHidden(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    hidden: boolean,
    opts?: { unpin?: boolean }
  ): Promise<WorkbenchSessionMeta> {
    return this.withRefresh(device, async (mesh) => {
      const client = new DeviceClient(mesh, device.id)
      if (hidden && opts?.unpin) {
        await client.set_session_pinned(sessionId, false).catch(() => undefined)
      }
      return client.set_session_archived(sessionId, hidden, false)
    })
  }

  /** Save the conversation's side panel tabs on the device (legacy whole-layout fallback; active focus stays client-local). */
  setSessionLayout(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    layout: SessionLayout
  ): Promise<WorkbenchSessionMeta> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).set_session_layout(sessionId, layout)
    )
  }

  private isLegacyLayoutFallback(err: unknown): boolean {
    const info = inspectRpcError(err)
    return info.code === "method_not_found"
  }

  /** Atomically open (or deduplicate / replace in place) one conversation side-panel tab on the device. */
  async openSessionTab(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    tab: SessionLayoutTab,
    options?: {
      insertAfterId?: string
      index?: number
      replaceTabId?: string
      fallbackTabs?: readonly PanelTabSpec[]
    }
  ): Promise<WorkbenchSessionMeta> {
    try {
      return await this.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).open_session_tab(
          sessionId,
          tab,
          options?.insertAfterId,
          options?.index,
          options?.replaceTabId
        )
      )
    } catch (err) {
      if (options?.fallbackTabs && this.isLegacyLayoutFallback(err)) {
        return this.setSessionLayout(device, sessionId, toSessionLayout(options.fallbackTabs))
      }
      throw err
    }
  }

  /** Atomically update one side-panel tab's reconstruction metadata (kind, terminal_id, path, subagent_id, url, title). */
  async updateSessionTab(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    tabId: string,
    patch: SessionLayoutTabPatch,
    options?: { fallbackTabs?: readonly PanelTabSpec[] }
  ): Promise<WorkbenchSessionMeta> {
    try {
      return await this.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).update_session_tab(sessionId, tabId, patch)
      )
    } catch (err) {
      if (options?.fallbackTabs && this.isLegacyLayoutFallback(err)) {
        return this.setSessionLayout(device, sessionId, toSessionLayout(options.fallbackTabs))
      }
      throw err
    }
  }

  /** Atomically close one or more conversation side-panel tabs on the device. */
  async closeSessionTabs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    tabIds: readonly string[],
    options?: { fallbackTabs?: readonly PanelTabSpec[] }
  ): Promise<WorkbenchSessionMeta> {
    try {
      return await this.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).close_session_tabs(sessionId, [...tabIds])
      )
    } catch (err) {
      if (options?.fallbackTabs && this.isLegacyLayoutFallback(err)) {
        return this.setSessionLayout(device, sessionId, toSessionLayout(options.fallbackTabs))
      }
      throw err
    }
  }

  /** Atomically reorder conversation side-panel tabs on the device while preserving concurrently opened tabs. */
  async reorderSessionTabs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    orderedTabIds: readonly string[],
    options?: { fallbackTabs?: readonly PanelTabSpec[] }
  ): Promise<WorkbenchSessionMeta> {
    try {
      return await this.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).reorder_session_tabs(sessionId, [...orderedTabIds])
      )
    } catch (err) {
      if (options?.fallbackTabs && this.isLegacyLayoutFallback(err)) {
        return this.setSessionLayout(device, sessionId, toSessionLayout(options.fallbackTabs))
      }
      throw err
    }
  }

  reorderSession(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null
  ): Promise<WorkbenchSessionMeta> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).reorder_session(sessionId, prevId, nextId)
    )
  }

  markSessionRead(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    sessionId: string,
    unread = false
  ): Promise<WorkbenchSessionMeta> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).mark_session_read(sessionId, unread)
    )
  }

  // ── aa.v3.Agents (17 methods) ──

  async listAgents(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<{ agents: AgentEntry[] }> {
    return this.withRefresh(device, async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      const res = await client.list()
      return { agents: res.agents.map((a) => mapGeneratedAgentToEntry(a)) }
    })
  }

  async *watchAgents(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    signal?: AbortSignal
  ): AsyncGenerator<AgentsEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) => new AgentsClient(mesh, device.id).watch(signal ? { signal } : undefined),
      signal
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  async refreshAgents(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<{ agents: AgentEntry[] }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).refresh_scan({ timeoutMs: 30_000 })
      return { agents: res.agents.map((a) => mapGeneratedAgentToEntry(a)) }
    })
  }

  refreshAgentSessions(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId?: string
  ): Promise<{ refreshed: string[]; skipped: Record<string, string> }> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).refresh_sessions(agentId, { timeoutMs: 30_000 })
    )
  }

  getAgentSettings(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string
  ): Promise<GeneratedAgentSettings> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).get_settings(agentId)
    )
  }

  async installAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    method: string
  ): Promise<{ result: InstallAgentResponse; entry: AgentEntry | null }> {
    return this.withRefresh(device, async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      const result = await client.install(
        id,
        method as "script" | "npm" | "brew" | "winget" | "uv",
        { timeoutMs: 30 * 60_000 }
      )
      const list = await client.refresh_scan({ timeoutMs: 30_000 })
      const found = list.agents.find((a) => a.agent_id === id)
      return {
        result,
        entry: found ? mapGeneratedAgentToEntry(found) : null,
      }
    })
  }

  async checkAgentUpdates(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    options?: { agentId?: string; force?: boolean }
  ): Promise<import("@/lib/types/v3").AgentUpdateInfo[]> {
    return this.withRefresh(device, async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      const res = await client.check_updates(options?.agentId, options?.force, { timeoutMs: 30_000 })
      return res.updates
    })
  }

  async updateAgentPackage(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string
  ): Promise<{
    result: import("@/lib/types/v3").UpdateAgentPackageResult
    entry: AgentEntry | null
  }> {
    return this.withRefresh(device, async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      const result = await client.update(agentId, { timeoutMs: 30 * 60_000 })
      const list = await client.list({ timeoutMs: 30_000 }).catch(() => null)
      const found = list?.agents.find((a) => a.agent_id === agentId)
      return {
        result,
        entry: found ? mapGeneratedAgentToEntry(found) : null,
      }
    })
  }

  async addAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agent: NewAgent
  ): Promise<AgentEntry> {
    return this.withRefresh(device, async (mesh) => {
      const info = await new AgentsClient(mesh, device.id).add_custom(
        agent.agent_id ?? slugAgentId(agent.name),
        agent.name,
        agent.protocol ?? "acp",
        agent.command,
        agent.args,
        agent.env,
        agent.enabled ?? false,
        agent.proxy
      )
      return mapGeneratedAgentToEntry(info)
    })
  }

  async removeAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    force = false
  ): Promise<{ removed: boolean }> {
    void force
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).remove_custom(id, { timeoutMs: 30_000 })
      return { removed: res.removed }
    })
  }

  async updateAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    update: AgentUpdate
  ): Promise<AgentEntry> {
    return this.withRefresh(device, async (mesh) => {
      const client = new AgentsClient(mesh, device.id)
      let latestInfo: AgentsListResponseAgentInfo | undefined
      let latestSettings: GeneratedAgentSettings | undefined

      if (update.reset) {
        const existingKeys =
          update.existing_env_keys ??
          (await client.get_settings(update.id).then((s) => s.env_keys).catch(() => []))
        // Reset only launch overrides (command, args, env_keys); never wipe CC Switch provider or scratch dirs.
        const res = await client.update_settings(
          update.id,
          undefined,
          null,
          null,
          undefined,
          existingKeys.length > 0 ? existingKeys : undefined,
          update.restart_if_running ?? true,
          undefined
        )
        latestSettings = res.settings
      } else {
        const envSet: Record<string, string> = {}
        const envRemove: string[] = []
        if (update.env) {
          for (const [k, v] of Object.entries(update.env)) {
            if (v === null) envRemove.push(k)
            else envSet[k] = v
          }
        }
        const hasSettingsPatch =
          update.name !== undefined ||
          update.command !== undefined ||
          update.args !== undefined ||
          update.scratch_dirs !== undefined ||
          update.agy_app_data_dir !== undefined ||
          update.auto_title !== undefined ||
          update.proxy !== undefined ||
          Object.keys(envSet).length > 0 ||
          envRemove.length > 0

        if (hasSettingsPatch) {
          const res = await client.update_settings(
            update.id,
            update.name,
            update.command,
            update.args,
            Object.keys(envSet).length > 0 ? envSet : undefined,
            envRemove.length > 0 ? envRemove : undefined,
            update.restart_if_running ?? false,
            update.scratch_dirs,
            update.agy_app_data_dir,
            update.auto_title,
            update.proxy
          )
          latestSettings = res.settings
        }
      }

      if (update.enabled === true) {
        latestInfo = await client.enable(update.id, { timeoutMs: 60_000 })
      } else if (update.enabled === false) {
        latestInfo = await client.disable(update.id, { timeoutMs: 30_000 })
      }

      if (!latestInfo) {
        const list = await client.list()
        latestInfo = list.agents.find((a) => a.agent_id === update.id)
      }
      if (!latestInfo) throw new Error(`Agent ${update.id} not found`)
      return mapGeneratedAgentToEntry(latestInfo, latestSettings)
    })
  }

  async restartAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<AgentEntry> {
    return this.withRefresh(device, async (mesh) => {
      const info = await new AgentsClient(mesh, device.id).restart(id, { timeoutMs: 60_000 })
      return mapGeneratedAgentToEntry(info)
    })
  }

  async signInAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    method: string,
    input?: Record<string, string>
  ): Promise<SignInResult> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).sign_in(id, method, input, {
        timeoutMs: 120_000,
      })
    )
  }

  async cancelSignIn(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<{ agent_id: string; cancelled: boolean }> {
    return this.withRefresh(device, (mesh) => new AgentsClient(mesh, device.id).cancel_sign_in(id))
  }

  async getAgentAuthStatus(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ) {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).auth_status(id, { timeoutMs: 15_000 })
    )
  }

  async signOutAgent(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ) {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).sign_out(id, { timeoutMs: 30_000 })
    )
  }

  async signInTerminal(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    method: string
  ): Promise<TerminalInfo> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).sign_in(id, method || "aa:program")
      // The device answers with the program that signs in; running anything else (a bare shell) would leave the
      // reader at a prompt that never signs in, and its exit code is what says the sign-in worked.
      if (res.status !== "terminal" || !res.terminal) {
        throw new Error(`${id} has no terminal sign-in`)
      }
      const { command, args } = res.terminal
      const term = await new TerminalsClient(mesh, device.id).create(
        undefined,
        100,
        30,
        command,
        undefined,
        `Sign in: ${[command, ...args].join(" ")}`,
        "user",
        args
      )
      return mapGeneratedTerminalInfo(term)
    })
  }

  async listProviders(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<ProviderList> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).list_providers(id)
      return {
        app: res.agent_id,
        available: res.available,
        ...(res.proxy_active !== undefined ? { proxy_active: res.proxy_active } : {}),
        providers: res.providers.map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.base_url ? { base_url: p.base_url } : {}),
          ...(p.api_format ? { api_format: p.api_format } : {}),
          ...(p.model ? { model: p.model } : {}),
          ...(p.models && p.models.length > 0 ? { models: p.models } : {}),
          ...(p.model_specs && p.model_specs.length > 0 ? { model_specs: p.model_specs } : {}),
          has_key: p.has_key,
          official: p.official,
          current: p.current,
          ...(p.website ? { website: p.website } : {}),
          ...(p.source_provider_id !== undefined ? { source_provider_id: p.source_provider_id } : {}),
          ...(p.source_format !== undefined ? { source_format: p.source_format } : {}),
          ...(p.applied_hash !== undefined ? { applied_hash: p.applied_hash } : {}),
          ...(p.applied_summary !== undefined ? { applied_summary: p.applied_summary } : {}),
          ...(p.applied_at !== undefined ? { applied_at: p.applied_at } : {}),
        })),
        ...(res.selected_provider_id ? { selected: res.selected_provider_id } : {}),
        ...(res.capabilities !== undefined ? { capabilities: res.capabilities } : {}),
      }
    })
  }

  async listProviderBindings(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<DeviceProviderBindings> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).list_provider_bindings()
      return {
        bindings: res.bindings,
        agents: res.agents,
      }
    })
  }

  async saveProvider(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    input: ProviderInput
  ): Promise<ModelProvider> {
    return this.withRefresh(device, async (mesh) => {
      const p = await new AgentsClient(mesh, device.id).save_provider(
        input.id,
        input.provider_id,
        input.name,
        input.base_url,
        input.api_key,
        input.model,
        input.api_format,
        input.models,
        input.model_specs,
        input.source_provider_id,
        input.source_format,
        input.applied_hash,
        input.applied_summary
      )
      return {
        id: p.id,
        name: p.name,
        ...(p.base_url ? { base_url: p.base_url } : {}),
        ...(p.api_format ? { api_format: p.api_format } : {}),
        ...(p.model ? { model: p.model } : {}),
        ...(p.models && p.models.length > 0 ? { models: p.models } : {}),
        ...(p.model_specs && p.model_specs.length > 0 ? { model_specs: p.model_specs } : {}),
        has_key: p.has_key,
        official: p.official,
        current: p.current,
        ...(p.website ? { website: p.website } : {}),
        ...(p.source_provider_id !== undefined ? { source_provider_id: p.source_provider_id } : {}),
        ...(p.source_format !== undefined ? { source_format: p.source_format } : {}),
        ...(p.applied_hash !== undefined ? { applied_hash: p.applied_hash } : {}),
        ...(p.applied_summary !== undefined ? { applied_summary: p.applied_summary } : {}),
        ...(p.applied_at !== undefined ? { applied_at: p.applied_at } : {}),
      }
    })
  }

  async removeProvider(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    providerId: string
  ): Promise<{ ok: true }> {
    await this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).remove_provider(id, providerId)
    )
    return { ok: true }
  }

  async switchProvider(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    providerId: string | null,
    restartIfRunning = true
  ): Promise<{ provider_id: string | null; restart_required: boolean; restarted: boolean }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).switch_provider(id, providerId, restartIfRunning)
      return {
        provider_id: res.provider_id,
        restart_required: res.restart_required,
        restarted: res.restarted,
      }
    })
  }

  async subscriptionUsage(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    refresh = false
  ): Promise<SubscriptionUsage> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new AgentsClient(mesh, device.id).subscription_usage(id, refresh, {
        timeoutMs: 60_000,
      })
      if (!res.usage) {
        return {
          status: "error",
          windows: [],
          error: res.supported ? "No subscription usage data available" : "Unsupported for this agent",
          queried_at: Date.now(),
          cached: res.cached,
        }
      }
      return {
        status: res.usage.status,
        ...(res.usage.plan ? { plan: res.usage.plan } : {}),
        windows: res.usage.windows.map((w) => ({
          name: w.name,
          used_percent: w.used_percent,
          ...(w.resets_at ? { resets_at: w.resets_at } : {}),
        })),
        ...(res.usage.extra
          ? {
              extra: {
                enabled: res.usage.extra.enabled,
                ...(res.usage.extra.monthly_limit != null ? { monthly_limit: res.usage.extra.monthly_limit } : {}),
                ...(res.usage.extra.used != null ? { used: res.usage.extra.used } : {}),
                ...(res.usage.extra.currency ? { currency: res.usage.extra.currency } : {}),
              },
            }
          : {}),
        ...(res.usage.credits != null ? { credits: res.usage.credits } : {}),
        ...(res.usage.error ? { error: res.usage.error } : {}),
        queried_at: res.usage.queried_at,
        cached: res.cached,
      }
    })
  }

  // ── Native Agent Configuration & Local Profiles (`aa.v3.Agents/*_agent_config`, `*_local_profile*`) ──

  async listAgentConfigs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentIds?: string[]
  ): Promise<ListAgentConfigsResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).list_agent_configs(agentIds)
    )
  }

  async inspectAgentConfig(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string
  ): Promise<AgentConfigInspection> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).inspect_agent_config(agentId)
    )
  }

  async listLocalProfiles(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<ListLocalProfilesResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).list_local_profiles()
    )
  }

  async upsertLocalProfile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    input: {
      id?: string
      name: string
      default_api_key?: string | null
      endpoints: ProfileEndpointInput[]
      models?: AgentConfigModelSpec[]
    }
  ): Promise<LocalProfileSummary> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).upsert_local_profile(
        input.id,
        input.name,
        input.default_api_key,
        input.endpoints,
        input.models
      )
    )
  }

  async deleteLocalProfile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    profileId: string
  ): Promise<DeleteLocalProfileResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).delete_local_profile(profileId)
    )
  }

  async diffAgentConfig(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string,
    input: {
      profile_id?: string | null
      profile_name?: string | null
      base_url?: string | null
      api_key?: string | null
      api_format?: ProviderApiFormat | null
      endpoints?: ProfileEndpointInput[] | null
      models?: AgentConfigModelSpec[] | null
      default_model?: string | null
      vendors?: ("anthropic" | "openai" | "google" | "deepseek" | "moonshot" | "minimax" | "qwen" | "zhipu" | "other")[] | null
      model_ids?: string[] | null
      best_only?: boolean
    }
  ): Promise<DiffAgentConfigResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).diff_agent_config(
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
        input.best_only
      )
    )
  }

  async applyAgentConfig(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string,
    input: {
      profile_id?: string | null
      profile_name?: string | null
      base_url?: string | null
      api_key?: string | null
      api_format?: ProviderApiFormat | null
      endpoints?: ProfileEndpointInput[] | null
      models?: AgentConfigModelSpec[] | null
      default_model?: string | null
      vendors?: ("anthropic" | "openai" | "google" | "deepseek" | "moonshot" | "minimax" | "qwen" | "zhipu" | "other")[] | null
      model_ids?: string[] | null
      best_only?: boolean
    },
    restartIfRunning = true
  ): Promise<ApplyAgentConfigResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).apply_agent_config(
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
        restartIfRunning,
        { timeoutMs: 30_000 }
      )
    )
  }

  async restoreAgentConfig(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    agentId: string,
    restartIfRunning = true
  ): Promise<RestoreAgentConfigResponse> {
    return this.withRefresh(device, (mesh) =>
      new AgentsClient(mesh, device.id).restore_agent_config(agentId, restartIfRunning, {
        timeoutMs: 30_000,
      })
    )
  }

  // ── FS, Git, Transfers, Paired Clients (`aa.v3.Device`) ──

  async listDirs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    dirPath?: string,
    showHidden = false
  ): Promise<ListDirsResult> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fs_list(
        dirPath && dirPath.trim() ? dirPath : "~",
        showHidden
      )
      return {
        path: res.path,
        parent: res.parent,
        entries: res.entries.map((e) => ({
          name: e.name,
          path: e.path,
          is_dir: e.is_dir,
          is_symlink: e.is_symlink,
          size: e.size_bytes,
          mtime: e.mtime,
        })),
        truncated: res.truncated,
      }
    })
  }

  /** Files and folders whose name matches `query` under `cwd` on the device (bounded on the device side). */
  async searchFiles(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    cwd: string,
    query: string
  ): Promise<{ root: string; entries: { name: string; path: string; is_dir: boolean; size: number }[]; truncated: boolean }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fs_search(cwd, query)
      return {
        root: res.root,
        entries: res.entries.map((e) => ({
          name: e.name,
          path: e.path,
          is_dir: e.is_dir,
          size: e.size_bytes,
        })),
        truncated: res.truncated,
      }
    })
  }

  async statFile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    filePath: string,
    includeSha256 = false,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{
    path: string
    name: string
    kind: "dir" | "file" | "symlink" | "other"
    is_dir: boolean
    is_file: boolean
    size: number
    mtime: string
    sha256: string | null
  }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fs_stat(filePath, includeSha256, options)
      return {
        path: res.path,
        name: res.name,
        kind: res.kind,
        is_dir: res.is_dir,
        is_file: res.is_file,
        size: res.size_bytes,
        mtime: res.mtime,
        sha256: res.sha256,
      }
    })
  }

  async readFile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    filePath: string,
    options?: { offsetBytes?: number; maxBytes?: number }
  ): Promise<ReadFileResult> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fs_read(
        filePath,
        options?.maxBytes,
        options?.offsetBytes
      )
      return {
        path: res.path,
        size: res.size_bytes,
        offset: res.offset_bytes,
        bytes_read: res.bytes_read,
        eof: res.eof,
        encoding: res.encoding,
        content: res.content,
        mtime: res.mtime,
      }
    })
  }

  writeFile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    filePath: string,
    content: string,
    encoding: "utf8" | "base64" = "utf8"
  ): Promise<FsWriteResponse> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).fs_write(filePath, content, encoding)
    )
  }

  makeDir(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    dirPath: string,
    recursive = false
  ): Promise<FsMkdirResponse> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).fs_mkdir(dirPath, recursive)
    )
  }

  gitStatus(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    cwd: string
  ): Promise<{
    is_repo: boolean
    branch: string | null
    clean: boolean
    staged: string[]
    modified: string[]
    untracked: string[]
    conflicted: string[]
    [k: string]: unknown
  }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).git_status(cwd)
      return res as unknown as {
        is_repo: boolean
        branch: string | null
        clean: boolean
        staged: string[]
        modified: string[]
        untracked: string[]
        conflicted: string[]
        [k: string]: unknown
      }
    })
  }

  gitDiff(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    cwd: string,
    options?: { filePath?: string; staged?: boolean }
  ): Promise<{ is_repo: boolean; diff?: string; truncated?: boolean; bytes?: number }> {
    return this.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).git_diff(cwd, options?.filePath, options?.staged)
    )
  }

  async saveAttachment(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: { name: string; base64: string; mime?: string; session_id?: string; cwd?: string },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ id: string; path: string; name: string; mime: string; size: number }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).save_attachment(
        payload.name,
        payload.base64,
        payload.session_id,
        payload.cwd,
        options
      )
      return {
        id: res.sha256.slice(0, 16),
        path: res.path,
        name: payload.name,
        mime: payload.mime ?? "application/octet-stream",
        size: res.size_bytes,
      }
    })
  }

  async fetchDriveFile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: {
      session_id: string
      file_id: string
      name: string
      mime?: string
      sha256?: string
      file_key?: string
      download_url?: string
      iv_base64url?: string
      aad?: string
    },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ path: string; name: string; mime: string; size: number }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fetch_drive_file(
        payload.download_url ?? payload.file_id,
        payload.name,
        payload.sha256,
        payload.file_key,
        payload.iv_base64url,
        payload.aad,
        options
      )
      return {
        path: res.path,
        name: payload.name,
        mime: payload.mime ?? "application/octet-stream",
        size: res.size_bytes,
      }
    })
  }

  async pushDriveFile(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    payload: {
      filePath: string
      uploadUrl: string
      headers?: Record<string, string>
      fileId?: string
      expectedSha256?: string
    },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ path: string; size_bytes: number; sha256: string; etag: string | null }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).push_drive_file(
        payload.filePath,
        payload.uploadUrl,
        payload.headers,
        payload.fileId,
        payload.expectedSha256,
        options
      )
      return {
        path: res.path,
        size_bytes: res.size_bytes,
        sha256: res.sha256,
        etag: res.etag,
      }
    })
  }

  async listPairedClients(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<{ clients: PairedClientEntry[] }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).list_paired_clients()
      return {
        clients: res.clients.map((c) => ({
          client_pub: c.client_pub_key,
          label: c.client_label,
          platform: (c.platform as PairedClientEntry["platform"]) ?? "web",
          paired_at: c.paired_at,
          ...(c.last_seen_at ? { last_seen_at: c.last_seen_at } : {}),
          ...(c.role ? { role: c.role } : {}),
          ...(c.share_id !== undefined ? { share_id: c.share_id } : {}),
          ...(c.user_id !== undefined ? { user_id: c.user_id } : {}),
          ...(c.user_display_name !== undefined ? { user_display_name: c.user_display_name } : {}),
        })),
      }
    })
  }

  async revokePairedClient(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    clientPub: string
  ): Promise<{ ok: true; revoked: boolean }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).revoke_paired_client(clientPub)
      return { ok: true, revoked: res.revoked }
    })
  }

  // ── aa.v3.Terminals ──

  async listTerminals(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<{ terminals: TerminalInfo[] }> {
    return this.withRefresh(device, async (mesh) => {
      const res = await new TerminalsClient(mesh, device.id).list()
      return { terminals: res.terminals.map(mapGeneratedTerminalInfo) }
    })
  }

  async createTerminal(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    options?: { cwd?: string; shell?: string; args?: string[]; cols?: number; rows?: number; title?: string }
  ): Promise<TerminalInfo> {
    return this.withRefresh(device, async (mesh) => {
      const info = await new TerminalsClient(mesh, device.id).create(
        options?.cwd,
        options?.cols,
        options?.rows,
        options?.shell,
        undefined,
        options?.title,
        "user",
        options?.args
      )
      return mapGeneratedTerminalInfo(info)
    })
  }

  async resizeTerminal(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string,
    cols: number,
    rows: number
  ): Promise<TerminalInfo> {
    return this.withRefresh(device, async (mesh) => {
      const info = await new TerminalsClient(mesh, device.id).resize(id, cols, rows)
      return mapGeneratedTerminalInfo(info)
    })
  }

  async closeTerminal(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    id: string
  ): Promise<{ ok: true }> {
    await this.withRefresh(device, (mesh) => new TerminalsClient(mesh, device.id).close(id))
    return { ok: true }
  }

  async attachTerminal(
    device: TunnelDeviceTarget,
    request: TerminalAttachRequest,
    signal?: AbortSignal
  ): Promise<RpcDuplex<TerminalInputFrame, TerminalOutputFrame>> {
    if (this.bridgeTransport) {
      return this.bridgeTransport.attachTerminal(device, request, signal)
    }
    const pooled = await this.openTunnelForDevice(device, false)
    const client = new TerminalsClient(this.withClientPlatform(pooled.mesh), device.id)
    const duplex = client.attach(
      request.id,
      request.mode,
      request.cols,
      request.rows,
      request.resume_seq,
      request.label,
      signal ? { signal } : undefined
    )
    const handleStreamError = async (err: unknown): Promise<never> => {
      if (this.isTunnelRefreshableError(err, pooled)) {
        await this.evict(device.id, pooled)
        throw err
      }
      return this.handlePossibleRevocation(device, pooled, err)
    }
    const wrapped: RpcDuplex<TerminalInputFrame, TerminalOutputFrame> = {
      get trailers() {
        return duplex.trailers
      },
      send: async (item) => {
        try {
          return await duplex.send(
            item.type === "input"
              ? { ...item, data: terminalUtf8Decoder.decode(base64ToBytes(item.data)) }
              : item
          )
        } catch (err) {
          return handleStreamError(err)
        }
      },
      closeSend: () => duplex.closeSend(),
      cancel: (reason) => duplex.cancel(reason),
      next: async () => {
        try {
          const res = await duplex.next()
          if (res.done) return { done: true, value: undefined }
          return { done: false, value: mapGeneratedTerminalFrame(res.value) }
        } catch (err) {
          return handleStreamError(err)
        }
      },
      return: async (value?: unknown): Promise<IteratorResult<TerminalOutputFrame, unknown>> => {
        if (duplex.return) await duplex.return(value)
        return { done: true, value: undefined }
      },
      [Symbol.asyncIterator]() {
        return wrapped
      },
    }
    return wrapped
  }

  // ── aa.v3.Logs ──

  listLogs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params?: { limit?: number; before_seq?: number; min_level?: "debug" | "info" | "warn" | "error"; source?: string }
  ): Promise<LogsListResponse> {
    return this.withRefresh(device, (mesh) =>
      new LogsClient(mesh, device.id).list(
        params?.limit,
        params?.before_seq,
        params?.min_level,
        params?.source
      )
    )
  }

  async *watchLogs(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params?: { tail?: number; after_seq?: number; min_level?: "debug" | "info" | "warn" | "error"; source?: string },
    signal?: AbortSignal
  ): AsyncGenerator<LogEntry, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) =>
        new LogsClient(mesh, device.id).watch(
          params?.tail,
          params?.after_seq,
          params?.min_level,
          params?.source,
          signal ? { signal } : undefined
        ),
      signal
    )
    for await (const entry of stream) {
      if (signal?.aborted) break
      yield entry
    }
  }

  // ── aa.v3.Previews ──

  listPreviews(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">
  ): Promise<PreviewListResponse> {
    return this.withRefresh(device, (mesh) => new PreviewsClient(mesh, device.id).list())
  }

  listListeningPorts(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params?: { min_port?: number; max_port?: number }
  ): Promise<ListeningPortsResponse> {
    return this.withRefresh(device, (mesh) =>
      new PreviewsClient(mesh, device.id).list_ports(params?.min_port, params?.max_port)
    )
  }

  openPreview(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params: {
      local_port: number
      local_host?: string
      visibility?: "private" | "public"
      ttl_minutes?: number
      title?: string
    }
  ): Promise<PreviewInfo> {
    return this.withRefresh(device, (mesh) =>
      new PreviewsClient(mesh, device.id).open(
        params.local_port,
        params.local_host,
        params.visibility,
        params.ttl_minutes,
        params.title
      )
    )
  }

  updatePreview(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    params: { preview_id: string; visibility?: "private" | "public"; title?: string }
  ): Promise<PreviewInfo> {
    return this.withRefresh(device, (mesh) =>
      new PreviewsClient(mesh, device.id).update(params.preview_id, params.visibility, params.title)
    )
  }

  closePreview(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    previewId: string
  ): Promise<{ preview_id: string; closed: boolean }> {
    return this.withRefresh(device, (mesh) =>
      new PreviewsClient(mesh, device.id).close(previewId)
    )
  }

  async *watchPreviews(
    device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
    signal?: AbortSignal
  ): AsyncGenerator<PreviewEvent, void, void> {
    const stream = this.streamWithRefresh(
      device,
      (mesh) => new PreviewsClient(mesh, device.id).watch(signal ? { signal } : undefined),
      signal
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  private async evict(deviceId: string, pooled: PooledTunnel): Promise<void> {
    if (this.pool.get(deviceId) !== pooled) return
    this.pool.delete(deviceId)
    await pooled.mesh.close?.().catch(() => undefined)
  }
}
