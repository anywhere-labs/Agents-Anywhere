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
//
// Domain RPC facades, LAN relay transport, and pure protocol mappers live in `./tunnel/*`.

import { Mesh, Router, UnavailableError, type MeshCallRpc } from "meshcall/web"

import type { AapSessionBridgeState } from "@/lib/aap/timeline-adapter"
import { connectAapWeb, type SelectionValue, type SlotKind } from "@/lib/aap/web-client"
import { inspectRpcError, isRouterRefusal } from "@/lib/errors/rpc-error"
import {
  AgentsClient,
  type AgentsListResponseAgentInfo,
  type AgentSettings as GeneratedAgentSettings,
} from "@/lib/generated/agents"
import type {
  SessionLayout,
  SessionLayoutTab,
  SessionLayoutTabPatch,
} from "@/lib/generated/device"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import { PairingError } from "@/lib/mesh/pairing"
import * as agentsApi from "@/lib/mesh/tunnel/agents-api"
import * as pluginsApi from "@/lib/mesh/tunnel/plugins-api"
import * as deviceApi from "@/lib/mesh/tunnel/device-api"
import { createLocalLanRelayRpc } from "@/lib/mesh/tunnel/lan-relay"
import {
  isClientRevokedRpcError,
  mapGeneratedAgentToEntry,
  toWebSocketUrl,
} from "@/lib/mesh/tunnel/mappers"
import {
  canRetryAfterTunnelError,
  createRpcDispatchTracker,
  wrapDispatchTrackingRpc,
} from "@/lib/mesh/tunnel/retry-guard"
import * as sasPairing from "@/lib/mesh/tunnel/sas-pairing"
import * as sessionsApi from "@/lib/mesh/tunnel/sessions-api"
import type {
  AgentConfigMutationInput,
  BridgeTunnelTransport,
  CreateSessionPayload,
  CreateTerminalOptions,
  FetchDriveFilePayload,
  InteractSessionPayload,
  ListLogsParams,
  ListMessagesParams,
  LocalTunnelProvider,
  OpenPreviewParams,
  OpenSessionTabOptions,
  PendingSasPairing,
  PooledTunnel,
  PrepareSessionPayload,
  PushDriveFilePayload,
  SasPairingHost,
  SaveAttachmentPayload,
  SendMessagePayload,
  SessionTabFallbackOptions,
  TunnelDeviceNamedRef,
  TunnelDeviceRef,
  TunnelDeviceTarget,
  TunnelRpcHost,
  UpdatePreviewParams,
  UpsertLocalProfileInput,
  WatchLogsParams,
  WithRefreshOptions,
} from "@/lib/mesh/tunnel/types"
import { ensureDesktopAllowedWs } from "@/lib/platform/desktop"
import { vault } from "@/lib/storage/idb"
import { classifyErrorCode, trackConnectionResult } from "@/lib/telemetry/client-telemetry"
import type {
  AgentEntry,
  AgentUpdate,
  DeviceRecord,
  DeviceSettings,
  NewAgent,
  OpenTunnelResponse,
  ProviderInput,
  TerminalAttachRequest,
} from "@/lib/types/v3"
import {
  CLIENT_PLATFORM_METADATA_KEY,
  CLIENT_USER_NAME_METADATA_KEY,
  detectClientAuthorPlatform,
} from "@/lib/workbench/authors"

export type {
  AgentDescriptor,
  BridgeTunnelTransport,
  DeviceInfo,
  DeviceWatchEvent,
  FsListResponse,
  FsReadResponse,
  FsWriteResponse,
  InstallAgentResponse,
  LanRelayedPeerInfo,
  ListeningPortInfo,
  ListeningPortsResponse,
  LocalTunnelProvider,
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
  TunnelDeviceTarget,
  WorkbenchSessionMeta,
} from "@/lib/mesh/tunnel/types"

export { createLocalLanRelayRpc } from "@/lib/mesh/tunnel/lan-relay"
export {
  isClientRevokedRpcError,
  isUnsupportedSlotsMethodError,
  mapGeneratedAgentToEntry,
  mapGeneratedInstallJob,
  slugAgentId,
} from "@/lib/mesh/tunnel/mappers"

const TUNNEL_FRESH_MARGIN_MS = 60_000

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
  private readonly pendingPairings = new Map<string, PendingSasPairing>()
  private readonly clientRevokedListeners = new Set<(deviceId: string) => void>()
  private readonly lanPeerIds = new Set<string>()
  private readonly cloudRelayedHosts = new Map<string, TunnelDeviceTarget>()
  private readonly rpcHost: TunnelRpcHost
  private readonly pairingHost: SasPairingHost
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
    this.rpcHost = {
      withRefresh: (device, fn, options) => this.withRefresh(device, fn, options),
      streamWithRefresh: (device, open, signal) => this.streamWithRefresh(device, open, signal),
      openRawTunnel: async (device) => {
        const pooled = await this.openTunnelForDevice(device, false)
        return {
          mesh: this.withClientPlatform(pooled.mesh),
          handleStreamError: async (err: unknown): Promise<never> => {
            if (this.isTunnelRefreshableError(err, pooled)) {
              await this.evict(device.id, pooled)
              throw err
            }
            return this.handlePossibleRevocation(device, pooled, err)
          },
        }
      },
      bridgeTransport: this.bridgeTransport,
      sessionBridges: this.sessionBridges,
      bridgeKey: (deviceId, sessionId) => this.bridgeKey(deviceId, sessionId),
    }
    this.pairingHost = {
      accountId: this.accountId,
      control: this.control,
      pendingPairings: this.pendingPairings,
      isClosed: () => this.closed,
      closeDevice: (deviceId) => this.closeDevice(deviceId),
      bumpDeviceGen: (deviceId) => this.bumpDeviceGen(deviceId),
      getDeviceGen: (deviceId) => this.connectGen.get(deviceId),
      createRemoteTunnelSource: (deviceId, initialCredential, getPooled, e2eKey) =>
        this.createRemoteTunnelSource(deviceId, initialCredential, getPooled, e2eKey),
      setPooledTunnel: (deviceId, pooled) => {
        this.pool.set(deviceId, pooled)
      },
    }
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

  /** Expose the tunnel transport host for Cordis per-device RPC sub-contexts (`meshcall/cordis/web`). */
  getRpcHost(): TunnelRpcHost {
    return this.rpcHost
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
    const inspected = inspectRpcError(err)
    if (
      (err instanceof UnavailableError ||
        inspected.code === "unavailable" ||
        inspected.meshCode === "unavailable") &&
      this.isTunnelExpiringSoon(pooled)
    ) {
      return true
    }
    return false
  }

  private createRemoteTunnelSource(
    deviceId: string,
    initialCredential: string,
    getPooled: () => PooledTunnel | null,
    e2eKey?: string
  ): () => Promise<string> {
    let initialCredPending = true
    return async (): Promise<string> => {
      if (initialCredPending) {
        initialCredPending = false
        return initialCredential
      }
      if (!this.control) {
        throw new PairingError("device_offline", "Remote devices require signing in to a control server.")
      }
      const refreshed = await this.control.openTunnel({
        deviceId,
        ...(e2eKey ? { e2eKey } : {}),
      })
      if (e2eKey && !refreshed.credential.startsWith("mtun_e2e.")) {
        throw new PairingError("e2e_required_locally", "Refused plaintext tunnel for an encrypted device.")
      }
      const pooled = getPooled()
      if (pooled) {
        pooled.tunnelId = refreshed.tunnel_id
        pooled.expiresAtMs = Date.parse(refreshed.expires_at) || Date.now() + 3600_000
      }
      return refreshed.credential
    }
  }

  private async commitPooledTunnel(
    deviceId: string,
    gen: number,
    pooled: PooledTunnel,
    closedMessage: string,
    closeOnAbort = false
  ): Promise<PooledTunnel> {
    if (this.connectGen.get(deviceId) !== gen) {
      if (closeOnAbort) await pooled.mesh.close?.().catch(() => undefined)
      const replacement = this.pool.get(deviceId)
      if (replacement) return replacement
      throw new UnavailableError(closedMessage, { retryable: true })
    }
    this.pool.set(deviceId, pooled)
    return pooled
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

  startSasPairing(device: Pick<DeviceRecord, "id" | "name">, clientLabel: string) {
    return sasPairing.startSasPairing(this.pairingHost, device, clientLabel)
  }

  pollSasPairingStatus(deviceId: string, pairingId: string) {
    return sasPairing.pollSasPairingStatus(this.pairingHost, deviceId, pairingId)
  }

  completeSasPairing(params: { deviceId: string; devicePub: string; deviceNameHint?: string }) {
    return sasPairing.completeSasPairing(this.pairingHost, params)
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
      if (failedPooled && existing && existing !== failedPooled) return existing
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
          const startedAt = Date.now()
          try {
            await mesh.connect()
            trackConnectionResult({
              connection: "local",
              outcome: "ok",
              latencyMs: Date.now() - startedAt,
            })
          } catch (err) {
            trackConnectionResult({
              connection: "local",
              outcome: "error",
              latencyMs: Date.now() - startedAt,
              errorCode: classifyErrorCode(err),
            })
            await mesh.close().catch(() => undefined)
            throw err
          }
          const pooled: PooledTunnel = {
            deviceId: device.id,
            mode: "local",
            tunnelId: "local",
            expiresAtMs: Date.parse(localConn.expiresAt) || Date.now() + 3600_000,
            mesh,
          }
          pooledRef = pooled
          return this.commitPooledTunnel(device.id, gen, pooled, "Local tunnel was closed while connecting", true)
        }
      }

      // 1b. Direct LAN / VPN peer added on local Desktop Connector: route through LocalMesh `aa.v3.Device/lan_relay_*`
      //     (Connector maintains the encrypted Noise_IK tunnel to the peer; works even when signed out of cloud).
      if (this.isLanPeer(device) && localConn) {
        const startedAt = Date.now()
        try {
          const localPooled = await this.openTunnelForDevice(
            { id: localConn.deviceId, mode_hint: "normal", presence: "online" },
            forceRefresh
          )
          const pooled: PooledTunnel = {
            deviceId: device.id,
            mode: "lan",
            tunnelId: `lan:${device.id}`,
            expiresAtMs: localPooled.expiresAtMs,
            mesh: createLocalLanRelayRpc(localPooled.mesh, localConn.deviceId, device.id),
          }
          trackConnectionResult({
            connection: "lan",
            outcome: "ok",
            latencyMs: Date.now() - startedAt,
          })
          return this.commitPooledTunnel(device.id, gen, pooled, "LAN tunnel was closed while connecting")
        } catch (err) {
          trackConnectionResult({
            connection: "lan",
            outcome: "error",
            latencyMs: Date.now() - startedAt,
            errorCode: classifyErrorCode(err),
          })
          throw err
        }
      }

      // 1c. Cloud-account-relayed local direct peer (1 hop: Cloud tunnel -> owned host A -> LAN peer B).
      const cloudRelayHost = this.cloudRelayedHosts.get(device.id)
      if (cloudRelayHost) {
        const startedAt = Date.now()
        try {
          const hostPooled = await this.openTunnelForDevice(cloudRelayHost, forceRefresh)
          const pooled: PooledTunnel = {
            deviceId: device.id,
            mode: "lan",
            tunnelId: `cloud-lan:${cloudRelayHost.id}:${device.id}`,
            expiresAtMs: hostPooled.expiresAtMs,
            mesh: createLocalLanRelayRpc(hostPooled.mesh, cloudRelayHost.id, device.id),
          }
          trackConnectionResult({
            connection: "lan_relay",
            outcome: "ok",
            latencyMs: Date.now() - startedAt,
          })
          return this.commitPooledTunnel(device.id, gen, pooled, "Relayed tunnel was closed while connecting")
        } catch (err) {
          trackConnectionResult({
            connection: "lan_relay",
            outcome: "error",
            latencyMs: Date.now() - startedAt,
            errorCode: classifyErrorCode(err),
          })
          throw err
        }
      }

      if (!this.control) {
        throw new PairingError("device_offline", "Remote devices require signing in to a control server.")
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

      const cloudStartedAt = Date.now()
      let opened: OpenTunnelResponse
      try {
        opened = await this.control.openTunnel({
          deviceId: device.id,
          ...(trust ? { e2eKey: trust.device_pub } : {}),
        })
      } catch (err) {
        trackConnectionResult({
          connection: "cloud",
          outcome: "error",
          latencyMs: Date.now() - cloudStartedAt,
          errorCode: classifyErrorCode(err),
        })
        throw err
      }
      const remoteRouterUrl = toWebSocketUrl(opened.router_url)
      await ensureDesktopAllowedWs(remoteRouterUrl)

      if (requireE2ee) {
        if (!opened.credential.startsWith("mtun_e2e.")) {
          trackConnectionResult({
            connection: "cloud",
            outcome: "error",
            latencyMs: Date.now() - cloudStartedAt,
            errorCode: "e2e_handshake_failed",
          })
          throw new PairingError("e2e_required_locally", "Refused plaintext tunnel for an encrypted device.")
        }
        const identity = await vault.getOrCreateClientIdentity()
        let pooledRef: PooledTunnel | null = null
        const tunnelSource = this.createRemoteTunnelSource(
          device.id,
          opened.credential,
          () => pooledRef,
          trust!.device_pub
        )
        const mesh = new Mesh(new Router(remoteRouterUrl), {
          tunnel: tunnelSource,
          e2eKey: trust!.device_pub,
          e2eIdentity: { privateKey: identity.privateKey, instanceId: device.id },
        })
        try {
          await mesh.connect()
          trackConnectionResult({
            connection: "cloud",
            outcome: "ok",
            latencyMs: Date.now() - cloudStartedAt,
          })
        } catch (err) {
          await mesh.close().catch(() => undefined)
          if (
            isClientRevokedRpcError(err, {
              devicePubHint: device.e2e_public_key_hint,
              pinnedPub: trust?.device_pub,
            })
          ) {
            trackConnectionResult({
              connection: "cloud",
              outcome: "error",
              latencyMs: Date.now() - cloudStartedAt,
              errorCode: "permission_denied",
            })
            this.emitClientRevoked(device.id)
            throw new PairingError(
              "tunnel_revoked",
              inspectRpcError(err).message || "Client pairing was revoked by the device."
            )
          }
          trackConnectionResult({
            connection: "cloud",
            outcome: "error",
            latencyMs: Date.now() - cloudStartedAt,
            errorCode: "e2e_handshake_failed",
          })
          throw new PairingError(
            "e2e_handshake_failed",
            err instanceof Error ? err.message : "E2E Noise_IK handshake failed"
          )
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
        return this.commitPooledTunnel(device.id, gen, pooled, "Encrypted tunnel was closed while connecting", true)
      }

      let pooledRef: PooledTunnel | null = null
      const tunnelSource = this.createRemoteTunnelSource(device.id, opened.credential, () => pooledRef)
      const mesh = new Mesh(new Router(remoteRouterUrl), { tunnel: tunnelSource })
      try {
        await mesh.connect()
        trackConnectionResult({
          connection: "cloud",
          outcome: "ok",
          latencyMs: Date.now() - cloudStartedAt,
        })
      } catch (err) {
        trackConnectionResult({
          connection: "cloud",
          outcome: "error",
          latencyMs: Date.now() - cloudStartedAt,
          errorCode: classifyErrorCode(err),
        })
        await mesh.close().catch(() => undefined)
        throw err
      }
      const pooled: PooledTunnel = {
        deviceId: device.id,
        mode: "normal",
        tunnelId: opened.tunnel_id,
        expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
        mesh,
      }
      pooledRef = pooled
      return this.commitPooledTunnel(device.id, gen, pooled, "Tunnel was closed while connecting", true)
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
    fn: (mesh: MeshCallRpc) => Promise<T>,
    options?: WithRefreshOptions
  ): Promise<T> {
    // Keep healthy live WebSockets open past credential margin (avoid tearing down shared watch
    // and terminal streams), and enforce strict post-dispatch retry safety below.
    let pooled: PooledTunnel
    try {
      pooled = await this.openTunnelForDevice(device, false)
    } catch (openErr) {
      if (isRouterRefusal(openErr)) {
        pooled = await this.openTunnelForDevice(device, true)
      } else {
        throw openErr
      }
    }
    const tracker = createRpcDispatchTracker()
    try {
      return await fn(wrapDispatchTrackingRpc(this.withClientPlatform(pooled.mesh), tracker))
    } catch (err) {
      if (pooled.mode !== "bridge" && this.isTunnelRefreshableError(err, pooled)) {
        if (!canRetryAfterTunnelError(tracker, err, options)) {
          await this.evict(device.id, pooled)
          return this.handlePossibleRevocation(device, pooled, err)
        }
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

  private async evict(deviceId: string, pooled: PooledTunnel): Promise<void> {
    if (this.pool.get(deviceId) !== pooled) return
    this.pool.delete(deviceId)
    await pooled.mesh.close?.().catch(() => undefined)
  }

  // ── First-Party AAP v0.1 (`aap.v1.Agents` + `aap.v1.Sessions`) ──

  listSessions(device: TunnelDeviceRef, limit?: number) {
    return sessionsApi.listSessions(this.rpcHost, device, limit)
  }

  watchDeviceSessions(device: TunnelDeviceRef, signal?: AbortSignal) {
    return sessionsApi.watchDeviceSessions(this.rpcHost, device, signal)
  }

  prepareSession(device: TunnelDeviceRef, payload: PrepareSessionPayload) {
    return sessionsApi.prepareSession(this.rpcHost, device, payload)
  }

  getAapAgents(device: TunnelDeviceRef) {
    return sessionsApi.getAapAgents(this.rpcHost, device)
  }

  createSession(device: TunnelDeviceNamedRef, payload: CreateSessionPayload) {
    return sessionsApi.createSession(this.rpcHost, device, payload)
  }

  renameSession(device: TunnelDeviceNamedRef, id: string, title: string) {
    return sessionsApi.renameSession(this.rpcHost, device, id, title)
  }

  deleteSession(device: TunnelDeviceRef, id: string) {
    return sessionsApi.deleteSession(this.rpcHost, device, id)
  }

  readSessionPage(device: TunnelDeviceRef, sessionId: string, epoch: string, before: number, signal: AbortSignal) {
    return sessionsApi.readSessionPage(this.rpcHost, device, sessionId, epoch, before, signal)
  }

  readSessionSnapshot(device: TunnelDeviceRef, sessionId: string, signal: AbortSignal) {
    return sessionsApi.readSessionSnapshot(this.rpcHost, device, sessionId, signal)
  }

  watchSession(device: TunnelDeviceNamedRef, sessionId: string, signal?: AbortSignal) {
    return sessionsApi.watchSession(this.rpcHost, device, sessionId, {
      slot_kinds: ["timeline", "checklist"],
      signal,
    })
  }

  listMessages(device: TunnelDeviceRef, params: ListMessagesParams) {
    return sessionsApi.listMessages(this.rpcHost, device, params)
  }

  sendMessage(device: TunnelDeviceRef, payload: SendMessagePayload) {
    return sessionsApi.sendMessage(this.rpcHost, device, payload)
  }

  runSessionCommand(device: TunnelDeviceRef, sessionId: string, commandId: string, args?: string) {
    return sessionsApi.runSessionCommand(this.rpcHost, device, sessionId, commandId, args)
  }

  interactSession(device: TunnelDeviceRef, payload: InteractSessionPayload) {
    return sessionsApi.interactSession(this.rpcHost, device, payload)
  }

  stopSession(device: TunnelDeviceRef, id: string) {
    return sessionsApi.stopSession(this.rpcHost, device, id)
  }

  async stopSlot(device: TunnelDeviceRef, sessionId: string, slotId: string): Promise<{ ok: true }> {
    return this.withRefresh(device, (mesh) =>
      connectAapWeb(mesh, { instance: device.id }).interrupt(sessionId, slotId)
    )
  }

  setSessionConfig(device: TunnelDeviceNamedRef, id: string, configId: string, value: SelectionValue) {
    return sessionsApi.setSessionConfig(this.rpcHost, device, id, configId, value)
  }

  rewindSession(
    device: TunnelDeviceRef,
    id: string,
    messageId: string,
    content?: string,
    mode: "conversation" | "files" | "both" = "conversation"
  ) {
    return sessionsApi.rewindSession(this.rpcHost, device, id, messageId, content, mode)
  }

  forkSession(device: TunnelDeviceNamedRef, id: string, messageId: string, title?: string) {
    return sessionsApi.forkSession(this.rpcHost, device, id, messageId, title)
  }

  cancelQueued(device: TunnelDeviceRef, id: string, clientMsgId: string) {
    return sessionsApi.cancelQueued(this.rpcHost, device, id, clientMsgId)
  }

  compactSession(device: TunnelDeviceRef, id: string, instructions?: string) {
    return sessionsApi.compactSession(this.rpcHost, device, id, instructions)
  }

  runSessionAction(
    device: TunnelDeviceNamedRef,
    id: string,
    actionId: string,
    input?: string,
    options?: { timeoutMs?: number }
  ) {
    return sessionsApi.runSessionAction(this.rpcHost, device, id, actionId, input, options)
  }

  reloadSession(device: TunnelDeviceNamedRef, id: string, options?: { silent?: boolean }) {
    return sessionsApi.reloadSession(this.rpcHost, device, id, options)
  }

  steerQueued(device: TunnelDeviceRef, id: string, clientMsgId: string) {
    return sessionsApi.steerQueued(this.rpcHost, device, id, clientMsgId)
  }

  getSessionCommands(device: TunnelDeviceRef, sessionId: string, signal?: AbortSignal) {
    return sessionsApi.getSessionCommands(this.rpcHost, device, sessionId, signal)
  }

  getSessionSlots(device: TunnelDeviceRef, sessionId: string, kinds?: SlotKind[], signal?: AbortSignal) {
    return sessionsApi.getSessionSlots(this.rpcHost, device, sessionId, kinds, signal)
  }

  watchSessionSlots(device: TunnelDeviceRef, sessionId: string, kinds?: SlotKind[], signal?: AbortSignal) {
    return sessionsApi.watchSessionSlots(this.rpcHost, device, sessionId, kinds, signal)
  }

  getSlot(device: TunnelDeviceRef, sessionId: string, slotId: string, maxTurns?: number) {
    return sessionsApi.getSlot(this.rpcHost, device, sessionId, slotId, maxTurns)
  }

  watchSlot(device: TunnelDeviceRef, sessionId: string, slotId: string, signal?: AbortSignal) {
    return sessionsApi.watchSlot(this.rpcHost, device, sessionId, slotId, signal)
  }

  // ── aa.v3.Device (info, LAN peers, settings, updates, projects, session meta) ──

  getDeviceInfo(device: TunnelDeviceTarget) {
    return deviceApi.getDeviceInfo(this.rpcHost, device)
  }

  listDeviceLanPeers(hostDevice: TunnelDeviceTarget, includeDisabled = false) {
    return deviceApi.listDeviceLanPeers(this.rpcHost, hostDevice, includeDisabled)
  }

  setDeviceLanPeerRelay(hostDevice: TunnelDeviceTarget, peerDeviceId: string, allowRelay: boolean) {
    return deviceApi.setDeviceLanPeerRelay(this.rpcHost, hostDevice, peerDeviceId, allowRelay)
  }

  watchDevice(device: TunnelDeviceRef, signal?: AbortSignal) {
    return deviceApi.watchDevice(this.rpcHost, device, signal)
  }

  getDeviceStatus(device: TunnelDeviceRef) {
    return deviceApi.getDeviceStatus(this.rpcHost, device)
  }

  getDeviceSettings(device: TunnelDeviceRef) {
    return deviceApi.getDeviceSettings(this.rpcHost, device)
  }

  updateDeviceSettings(device: TunnelDeviceRef, patch: Partial<DeviceSettings>) {
    return deviceApi.updateDeviceSettings(this.rpcHost, device, patch)
  }

  getDeviceUpdateState(device: TunnelDeviceRef) {
    return deviceApi.getDeviceUpdateState(this.rpcHost, device)
  }

  checkDeviceUpdate(device: TunnelDeviceRef) {
    return deviceApi.checkDeviceUpdate(this.rpcHost, device)
  }

  startDeviceUpdate(device: TunnelDeviceRef) {
    return deviceApi.startDeviceUpdate(this.rpcHost, device)
  }

  cancelDeviceUpdate(device: TunnelDeviceRef) {
    return deviceApi.cancelDeviceUpdate(this.rpcHost, device)
  }

  installDeviceUpdate(device: TunnelDeviceRef) {
    return deviceApi.installDeviceUpdate(this.rpcHost, device)
  }

  getOrchesSetupStatus(device: TunnelDeviceTarget) {
    return deviceApi.getOrchesSetupStatus(this.rpcHost, device)
  }

  installOrchesCli(device: TunnelDeviceTarget) {
    return deviceApi.installOrchesCli(this.rpcHost, device)
  }

  uninstallOrchesCli(device: TunnelDeviceTarget) {
    return deviceApi.uninstallOrchesCli(this.rpcHost, device)
  }

  installOrchesSkills(device: TunnelDeviceTarget, targets?: string[]) {
    return deviceApi.installOrchesSkills(this.rpcHost, device, targets)
  }

  listProjects(device: TunnelDeviceRef, includeArchived = false, sortMode?: "recent" | "manual") {
    return deviceApi.listProjects(this.rpcHost, device, includeArchived, sortMode)
  }

  ensureProject(device: TunnelDeviceRef, cwd: string, name?: string) {
    return deviceApi.ensureProject(this.rpcHost, device, cwd, name)
  }

  updateProject(device: TunnelDeviceRef, id: string, patch: { name?: string; pinned?: boolean; archived?: boolean }) {
    return deviceApi.updateProject(this.rpcHost, device, id, patch)
  }

  reorderProject(device: TunnelDeviceRef, id: string, prevId?: string | null, nextId?: string | null) {
    return deviceApi.reorderProject(this.rpcHost, device, id, prevId, nextId)
  }

  deleteProject(device: TunnelDeviceRef, id: string) {
    return deviceApi.deleteProject(this.rpcHost, device, id)
  }

  setSessionPinned(device: TunnelDeviceRef, sessionId: string, pinned: boolean) {
    return deviceApi.setSessionPinned(this.rpcHost, device, sessionId, pinned)
  }

  setSessionHidden(device: TunnelDeviceRef, sessionId: string, hidden: boolean, opts?: { unpin?: boolean }) {
    return deviceApi.setSessionHidden(this.rpcHost, device, sessionId, hidden, opts)
  }

  setSessionLayout(device: TunnelDeviceRef, sessionId: string, layout: SessionLayout) {
    return deviceApi.setSessionLayout(this.rpcHost, device, sessionId, layout)
  }

  exportSessionContext(
    device: TunnelDeviceRef,
    params: deviceApi.ExportSessionContextParams,
    signal?: AbortSignal
  ) {
    return deviceApi.exportSessionContext(this.rpcHost, device, params, signal)
  }

  openSessionTab(device: TunnelDeviceRef, sessionId: string, tab: SessionLayoutTab, options?: OpenSessionTabOptions) {
    return deviceApi.openSessionTab(this.rpcHost, device, sessionId, tab, options)
  }

  updateSessionTab(
    device: TunnelDeviceRef,
    sessionId: string,
    tabId: string,
    patch: SessionLayoutTabPatch,
    options?: SessionTabFallbackOptions
  ) {
    return deviceApi.updateSessionTab(this.rpcHost, device, sessionId, tabId, patch, options)
  }

  closeSessionTabs(
    device: TunnelDeviceRef,
    sessionId: string,
    tabIds: readonly string[],
    options?: SessionTabFallbackOptions
  ) {
    return deviceApi.closeSessionTabs(this.rpcHost, device, sessionId, tabIds, options)
  }

  reorderSessionTabs(
    device: TunnelDeviceRef,
    sessionId: string,
    orderedTabIds: readonly string[],
    options?: SessionTabFallbackOptions
  ) {
    return deviceApi.reorderSessionTabs(this.rpcHost, device, sessionId, orderedTabIds, options)
  }

  reorderSession(device: TunnelDeviceRef, sessionId: string, prevId?: string | null, nextId?: string | null) {
    return deviceApi.reorderSession(this.rpcHost, device, sessionId, prevId, nextId)
  }

  markSessionRead(device: TunnelDeviceRef, sessionId: string, unread = false) {
    return deviceApi.markSessionRead(this.rpcHost, device, sessionId, unread)
  }

  // ── aa.v3.Agents ──

  listAgents(device: TunnelDeviceRef) {
    return agentsApi.listAgents(this.rpcHost, device)
  }

  watchAgents(device: TunnelDeviceRef, signal?: AbortSignal) {
    return agentsApi.watchAgents(this.rpcHost, device, signal)
  }

  refreshAgents(device: TunnelDeviceRef) {
    return agentsApi.refreshAgents(this.rpcHost, device)
  }

  refreshAgentSessions(device: TunnelDeviceRef, agentId?: string) {
    return agentsApi.refreshAgentSessions(this.rpcHost, device, agentId)
  }

  getAgentSettings(device: TunnelDeviceRef, agentId: string) {
    return agentsApi.getAgentSettings(this.rpcHost, device, agentId)
  }

  installAgent(device: TunnelDeviceRef, id: string, method: string) {
    return agentsApi.installAgent(this.rpcHost, device, id, method)
  }

  setAgentProgram(device: TunnelDeviceRef, id: string, command: string) {
    return agentsApi.setAgentProgram(this.rpcHost, device, id, command)
  }

  checkAgentUpdates(device: TunnelDeviceRef, options?: { agentId?: string; force?: boolean }) {
    return agentsApi.checkAgentUpdates(this.rpcHost, device, options)
  }

  updateAgentPackage(device: TunnelDeviceRef, agentId: string) {
    return agentsApi.updateAgentPackage(this.rpcHost, device, agentId)
  }

  addAgent(device: TunnelDeviceRef, agent: NewAgent) {
    return agentsApi.addAgent(this.rpcHost, device, agent)
  }

  removeAgent(device: TunnelDeviceRef, id: string, force = false) {
    return agentsApi.removeAgent(this.rpcHost, device, id, force)
  }

  async updateAgent(device: TunnelDeviceRef, update: AgentUpdate): Promise<AgentEntry> {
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
          update.agy_transport !== undefined ||
          update.codex_desktop_bridge !== undefined ||
          update.auto_title !== undefined ||
          update.proxy !== undefined ||
          update.settings !== undefined ||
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
            update.proxy,
            undefined,
            update.agy_transport,
            update.codex_desktop_bridge,
            update.settings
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

  restartAgent(device: TunnelDeviceRef, id: string) {
    return agentsApi.restartAgent(this.rpcHost, device, id)
  }

  signInAgent(device: TunnelDeviceRef, id: string, method: string, input?: Record<string, string>) {
    return agentsApi.signInAgent(this.rpcHost, device, id, method, input)
  }

  cancelSignIn(device: TunnelDeviceRef, id: string) {
    return agentsApi.cancelSignIn(this.rpcHost, device, id)
  }

  getAgentAuthStatus(device: TunnelDeviceRef, id: string) {
    return agentsApi.getAgentAuthStatus(this.rpcHost, device, id)
  }

  signOutAgent(device: TunnelDeviceRef, id: string) {
    return agentsApi.signOutAgent(this.rpcHost, device, id)
  }

  signInTerminal(device: TunnelDeviceRef, id: string, method: string) {
    return agentsApi.signInTerminal(this.rpcHost, device, id, method)
  }

  listProviders(device: TunnelDeviceRef, id: string) {
    return agentsApi.listProviders(this.rpcHost, device, id)
  }

  listProviderBindings(device: TunnelDeviceRef) {
    return agentsApi.listProviderBindings(this.rpcHost, device)
  }

  saveProvider(device: TunnelDeviceRef, input: ProviderInput) {
    return agentsApi.saveProvider(this.rpcHost, device, input)
  }

  removeProvider(device: TunnelDeviceRef, id: string, providerId: string) {
    return agentsApi.removeProvider(this.rpcHost, device, id, providerId)
  }

  switchProvider(device: TunnelDeviceRef, id: string, providerId: string | null, restartIfRunning = true) {
    return agentsApi.switchProvider(this.rpcHost, device, id, providerId, restartIfRunning)
  }

  subscriptionUsage(device: TunnelDeviceRef, id: string, refresh = false) {
    return agentsApi.subscriptionUsage(this.rpcHost, device, id, refresh)
  }

  getDesktopIntegrationStatus(device: TunnelDeviceRef, id: string) {
    return agentsApi.getDesktopIntegrationStatus(this.rpcHost, device, id)
  }

  installAgySidecar(device: TunnelDeviceRef) {
    return agentsApi.installAgySidecar(this.rpcHost, device)
  }

  installCodexBridge(device: TunnelDeviceRef) {
    return agentsApi.installCodexBridge(this.rpcHost, device)
  }

  uninstallCodexBridge(device: TunnelDeviceRef) {
    return agentsApi.uninstallCodexBridge(this.rpcHost, device)
  }

  restoreCodexDesktopConfig(device: TunnelDeviceRef) {
    return agentsApi.restoreCodexDesktopConfig(this.rpcHost, device)
  }

  getAgentIcons(device: TunnelDeviceRef, agentIds: readonly string[]) { return pluginsApi.getAgentIcons(this.rpcHost, device, agentIds) }
  invokeAgentAction(device: TunnelDeviceRef, agentId: string, actionId: string, input?: Record<string, unknown>) { return pluginsApi.invokeAgentAction(this.rpcHost, device, agentId, actionId, input) }
  listPlugins(device: TunnelDeviceRef) { return pluginsApi.listPlugins(this.rpcHost, device) }
  installPlugin(device: TunnelDeviceRef, input: pluginsApi.InstallPluginInput) { return pluginsApi.installPlugin(this.rpcHost, device, input) }
  uninstallPlugin(device: TunnelDeviceRef, pluginId: string) { return pluginsApi.uninstallPlugin(this.rpcHost, device, pluginId) }
  enablePlugin(device: TunnelDeviceRef, pluginId: string) { return pluginsApi.enablePlugin(this.rpcHost, device, pluginId) }
  disablePlugin(device: TunnelDeviceRef, pluginId: string) { return pluginsApi.disablePlugin(this.rpcHost, device, pluginId) }
  reloadPlugin(device: TunnelDeviceRef, pluginId: string) { return pluginsApi.reloadPlugin(this.rpcHost, device, pluginId) }
  exitSafeMode(device: TunnelDeviceRef) { return pluginsApi.exitSafeMode(this.rpcHost, device) }

  listAgentConfigs(device: TunnelDeviceRef, agentIds?: string[]) {
    return agentsApi.listAgentConfigs(this.rpcHost, device, agentIds)
  }

  inspectAgentConfig(device: TunnelDeviceRef, agentId: string) {
    return agentsApi.inspectAgentConfig(this.rpcHost, device, agentId)
  }

  listLocalProfiles(device: TunnelDeviceRef) {
    return agentsApi.listLocalProfiles(this.rpcHost, device)
  }

  upsertLocalProfile(device: TunnelDeviceRef, input: UpsertLocalProfileInput) {
    return agentsApi.upsertLocalProfile(this.rpcHost, device, input)
  }

  deleteLocalProfile(device: TunnelDeviceRef, profileId: string) {
    return agentsApi.deleteLocalProfile(this.rpcHost, device, profileId)
  }

  diffAgentConfig(device: TunnelDeviceRef, agentId: string, input: AgentConfigMutationInput) {
    return agentsApi.diffAgentConfig(this.rpcHost, device, agentId, input)
  }

  applyAgentConfig(
    device: TunnelDeviceRef,
    agentId: string,
    input: AgentConfigMutationInput,
    restartIfRunning = true
  ) {
    return agentsApi.applyAgentConfig(this.rpcHost, device, agentId, input, restartIfRunning)
  }

  restoreAgentConfig(device: TunnelDeviceRef, agentId: string, restartIfRunning = true) {
    return agentsApi.restoreAgentConfig(this.rpcHost, device, agentId, restartIfRunning)
  }

  // ── FS, Git, Transfers, Paired Clients (`aa.v3.Device`) ──

  listDirs(device: TunnelDeviceRef, dirPath?: string, showHidden = false) {
    return deviceApi.listDirs(this.rpcHost, device, dirPath, showHidden)
  }

  searchFiles(device: TunnelDeviceRef, cwd: string, query: string) {
    return deviceApi.searchFiles(this.rpcHost, device, cwd, query)
  }

  statFile(
    device: TunnelDeviceRef,
    filePath: string,
    includeSha256 = false,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) {
    return deviceApi.statFile(this.rpcHost, device, filePath, includeSha256, options)
  }

  readFile(device: TunnelDeviceRef, filePath: string, options?: { offsetBytes?: number; maxBytes?: number; signal?: AbortSignal }) {
    return deviceApi.readFile(this.rpcHost, device, filePath, options)
  }

  writeFile(device: TunnelDeviceRef, filePath: string, content: string, encoding: "utf8" | "base64" = "utf8") {
    return deviceApi.writeFile(this.rpcHost, device, filePath, content, encoding)
  }

  makeDir(device: TunnelDeviceRef, dirPath: string, recursive = false) {
    return deviceApi.makeDir(this.rpcHost, device, dirPath, recursive)
  }

  gitStatus(device: TunnelDeviceRef, cwd: string, options?: { signal?: AbortSignal }) {
    return deviceApi.gitStatus(this.rpcHost, device, cwd, options)
  }

  gitDiff(device: TunnelDeviceRef, cwd: string, options?: { filePath?: string; staged?: boolean; signal?: AbortSignal }) {
    return deviceApi.gitDiff(this.rpcHost, device, cwd, options)
  }

  saveAttachment(
    device: TunnelDeviceRef,
    payload: SaveAttachmentPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) {
    return deviceApi.saveAttachment(this.rpcHost, device, payload, options)
  }

  fetchDriveFile(
    device: TunnelDeviceRef,
    payload: FetchDriveFilePayload,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) {
    return deviceApi.fetchDriveFile(this.rpcHost, device, payload, options)
  }

  pushDriveFile(
    device: TunnelDeviceRef,
    payload: PushDriveFilePayload,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) {
    return deviceApi.pushDriveFile(this.rpcHost, device, payload, options)
  }

  listPairedClients(device: TunnelDeviceRef) {
    return deviceApi.listPairedClients(this.rpcHost, device)
  }

  revokePairedClient(device: TunnelDeviceRef, clientPub: string) {
    return deviceApi.revokePairedClient(this.rpcHost, device, clientPub)
  }

  // ── aa.v3.Terminals ──

  listTerminals(device: TunnelDeviceRef) {
    return deviceApi.listTerminals(this.rpcHost, device)
  }

  createTerminal(device: TunnelDeviceRef, options?: CreateTerminalOptions) {
    return deviceApi.createTerminal(this.rpcHost, device, options)
  }

  resizeTerminal(device: TunnelDeviceRef, id: string, cols: number, rows: number) {
    return deviceApi.resizeTerminal(this.rpcHost, device, id, cols, rows)
  }

  closeTerminal(device: TunnelDeviceRef, id: string) {
    return deviceApi.closeTerminal(this.rpcHost, device, id)
  }

  attachTerminal(device: TunnelDeviceTarget, request: TerminalAttachRequest, signal?: AbortSignal) {
    return deviceApi.attachTerminal(this.rpcHost, device, request, signal)
  }

  // ── aa.v3.Logs ──

  listLogs(device: TunnelDeviceRef, params?: ListLogsParams) {
    return deviceApi.listLogs(this.rpcHost, device, params)
  }

  watchLogs(device: TunnelDeviceRef, params?: WatchLogsParams, signal?: AbortSignal) {
    return deviceApi.watchLogs(this.rpcHost, device, params, signal)
  }

  // ── aa.v3.Previews ──

  listPreviews(device: TunnelDeviceRef) {
    return deviceApi.listPreviews(this.rpcHost, device)
  }

  listListeningPorts(device: TunnelDeviceRef, params?: { min_port?: number; max_port?: number }) {
    return deviceApi.listListeningPorts(this.rpcHost, device, params)
  }

  openPreview(device: TunnelDeviceRef, params: OpenPreviewParams) {
    return deviceApi.openPreview(this.rpcHost, device, params)
  }

  updatePreview(device: TunnelDeviceRef, params: UpdatePreviewParams) {
    return deviceApi.updatePreview(this.rpcHost, device, params)
  }

  closePreview(device: TunnelDeviceRef, previewId: string) {
    return deviceApi.closePreview(this.rpcHost, device, previewId)
  }

  watchPreviews(device: TunnelDeviceRef, signal?: AbortSignal) {
    return deviceApi.watchPreviews(this.rpcHost, device, signal)
  }
}
