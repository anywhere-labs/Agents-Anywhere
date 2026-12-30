/*
 * Connection pool & route multiplexer for cloud tunnels (normal + Noise_IK E2EE), direct LAN
 * Noise_IK tunnels, and 1-hop relayed `LanRelayedMeshCallRpc` views (zero duplicate sockets).
 *
 * Invariants:
 * - Anti-downgrade: locally pinned (`requireE2ee`) or `"encrypted"`-hinted devices are ONLY reached
 *   over `Noise_IK_25519_AESGCM_SHA256` with the pinned `device_pub`; `isClientRevokedError` never
 *   silently clears a pin when `mode_hint == "normal"` (downgrade) or on mismatched public key.
 * - Single-flight open: concurrent callers coalesce behind a per-device `CompletableDeferred`
 *   guarded by a monotonic `generation` counter outside caller cancellation scope so cancelling
 *   caller #1 never aborts caller #2's handshake; proactive renewal opens new before closing old.
 *
 * Gotchas:
 * - Never retry app-level `client_revoked` / `client_not_paired` / `agent_auth_required`.
 * - Invalidating a relayed view (`<hostTunnelId>:relay:<peerId>`) delegates to the jump-host tunnel;
 *   `DeviceBusinessServices` allowlist gates WebView `rpc.unary` / `rpc.stream.open`.
 */
package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.aap.AapAgentsClient
import dev.agentsanywhere.v3.core.aap.AapCommandInvocation
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapCreateSessionResponse
import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSendResult
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsClient
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.generated.AgentsClient
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.LogsClient
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.generated.PreviewsClient
import dev.agentsanywhere.v3.core.generated.TerminalsClient
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanProbeOptions
import dev.agentsanywhere.v3.core.lan.LanProbeResult
import dev.agentsanywhere.v3.core.lan.LanRelayedMeshCallRpc
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.E2EIdentity
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import dev.agentsanywhere.v3.core.services.ClockService
import okhttp3.OkHttpClient
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet

data class DeviceTunnelInfo(
    val deviceId: String,
    val encrypted: Boolean,
    val tunnelId: String,
    val expiresAtMs: Long,
    val pinnedPub: String? = null,
    val isLan: Boolean = false,
    val activeLanEndpoint: String? = null,
    val relayedViaHostId: String? = null,
)

/** Route descriptor resolved by [LanDeviceRouteResolver] for direct LAN or 1-hop relayed peers. */
sealed interface LanDeviceRoute {
    data class Direct(val record: LanPeerRecord) : LanDeviceRoute
    data class Relayed(val entry: LanRelayedPeerEntry) : LanDeviceRoute
}

/**
 * Pluggable LAN route resolver owned by app state so [DeviceTunnelPool] can transparently open
 * direct LAN `Noise_IK` tunnels and 1-hop relayed `LanRelayedMeshCallRpc` views without requiring
 * a signed-in cloud account.
 */
interface LanDeviceRouteResolver {
    fun resolve(deviceId: String): LanDeviceRoute?
    fun onDirectLanConnected(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
    ) {}
    fun onDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {}
}

/** Strict allowlist of the 7 Connector v3 device business services permitted over `aa.native/3`. */
object DeviceBusinessServices {
    val allowed: Set<String> = setOf(
        "aap.v1.Agents",
        "aap.v1.Sessions",
        "aa.v3.Agents",
        "aa.v3.Device",
        "aa.v3.Terminals",
        "aa.v3.Logs",
        "aa.v3.Previews",
    )

    fun isAllowed(service: String): Boolean = service in allowed

    private val idempotentMethodsByService: Map<String, Set<String>> = mapOf(
        "aap.v1.Agents" to setOf(
            "get_agents",
            "inspect_context",
        ),
        "aap.v1.Sessions" to setOf(
            "get_sessions",
            "get_session",
            "get_snapshot",
            "get_timeline",
            "get_commands",
            "get_slot",
            "rename",
            "delete",
            "cancel_queued",
            "set_selections",
        ),
        "aa.v3.Device" to setOf(
            "info",
            "list_projects",
            "ensure_project",
            "update_project",
            "reorder_project",
            "delete_project",
            "update_settings",
            "set_session_pinned",
            "reorder_session",
            "mark_session_read",
            "set_session_layout",
            "update_session_tab",
            "close_session_tabs",
            "reorder_session_tabs",
            "rename_session",
            "set_session_archived",
            "export_session_context",
            "fs_list",
            "fs_search",
            "fs_stat",
            "fs_read",
            "git_status",
            "git_diff",
            "get_update_state",
            "check_update",
            "get_orches_setup_status",
            "lan_list_peers",
            "lan_set_peer_relay",
            "lan_get_info",
            "lan_list_paired_clients",
            "list_paired_clients",
        ),
        "aa.v3.Agents" to setOf(
            "list",
            "get_config",
            "get_settings",
            "auth_status",
            "subscription_usage",
            "check_updates",
            "probe_models",
            "list_providers",
            "list_provider_bindings",
            "list_agent_configs",
            "inspect_agent_config",
            "list_local_profiles",
            "diff_agent_config",
        ),
        "aa.v3.Logs" to setOf(
            "list",
            "read",
            "tail",
            "get",
            "query",
        ),
        "aa.v3.Previews" to setOf(
            "list",
            "list_ports",
            "get",
        ),
        "aa.v3.Terminals" to setOf(
            "list",
            "get",
            "read_output",
            "resize",
        ),
    )

    /**
     * Single source of truth for whether a generic unary device RPC is safe to auto-retry after
     * transport dispatch on [UnavailableException] (1:1 aligned with iOS
     * `DeviceBusinessServices.isPostDispatchRetrySafe`). Defaults to `false` (pre-dispatch retry
     * only) so non-idempotent mutations (`aap.v1.Sessions/interact`, `interrupt`, `fork`, `create`,
     * `run_command`, `promote_queued`, `Terminals/create`, `Terminals/exec_command`,
     * `Agents/install`, `Agents/update`, `Device/fs_write`, `Device/fs_mkdir`, `Previews/open`,
     * etc.) are never blindly executed twice.
     */
    fun isPostDispatchRetrySafe(
        service: String,
        method: String,
        payload: JsonElement? = null,
        options: CallOptions = CallOptions.DEFAULT,
    ): Boolean {
        if (options.idempotent || !options.idempotencyKey.isNullOrBlank()) {
            return true
        }
        val obj = payload as? JsonObject
        if (service == AapSessionsClient.SERVICE_NAME) {
            if (method == "send") {
                val clientMsgId = (obj?.get("client_msg_id") as? JsonPrimitive)
                    ?.takeIf { it.isString }
                    ?.content
                return !clientMsgId.isNullOrBlank()
            }
            if (method == "run_action") {
                val actionId = (obj?.get("action_id") as? JsonPrimitive)
                    ?.takeIf { it.isString }
                    ?.content
                    .orEmpty()
                return DeviceTunnelPool.isIdempotentAapSessionAction(actionId)
            }
        }
        return idempotentMethodsByService[service]?.contains(method) == true
    }
}

/**
 * Pooled MeshCall device tunnel manager covering all 7 Connector v3 business services.
 *
 * Security & concurrency invariants (aligned with iOS `a46cf8752` & `next-architecture-proposal.md`):
 * 1. A device pinned locally (`requireE2ee = true`) or hinted `"encrypted"` is ONLY reached via
 *    `Noise_IK_25519_AESGCM_SHA256` using the pinned `device_pub` and Keystore X25519 identity.
 * 2. Generic WebView bridge RPC calls are strictly restricted to [DeviceBusinessServices.allowed].
 * 3. Every pooled tunnel carries a unique [PooledTunnel.id]; [invalidate] with `ifMatching` NEVER
 *    closes a replacement tunnel opened concurrently by another caller or while `checkAllConnections`
 *    was probing an older instance.
 * 4. Concurrent opens coalesce behind a per-device single-flight [CompletableDeferred] guarded by
 *    a monotonic [generation] counter; proactive renewal opens the new tunnel before closing old.
 * 5. [withTunnel] / `with*Client` provide single-retry stale-tunnel rotation (`preDispatchOnly = true`
 *    for non-idempotent `sessions.create`).
 */
class DeviceTunnelPool(
    private val issuer: TunnelIssuer,
    private val trustStore: TrustStore,
    private val identityStore: ClientIdentityStore,
    private val clock: ClockService,
    internal val ownerScope: Scope,
    private val okHttpClient: OkHttpClient? = null,
    private val meshFactory: ((String, MeshOptions) -> Mesh)? = null,
    private val userDisplayNameProvider: () -> String? = { null },
    private val lanRouteResolver: LanDeviceRouteResolver? = null,
    private val lanHttpClient: LanHttpClient? = null,
    private val lanProber: LanEndpointProber? = null,
    private val lanMeshHttpClient: OkHttpClient? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val onConnectionResult: ((connection: String, outcome: String, latencyMs: Long, error: Throwable?) -> Unit)? = null,
) {
    private fun nowMs(): Long = clock.nowMs()
    data class PooledTunnel(
        val id: String = UUID.randomUUID().toString(),
        val rpc: MeshCallRpc,
        val info: DeviceTunnelInfo,
        private val closableMesh: Mesh? = rpc as? Mesh,
    ) {
        val mesh: Mesh get() = closableMesh ?: error("Relayed tunnel has no direct Mesh instance")
        val isRelayed: Boolean get() = info.relayedViaHostId != null

        fun isExpiringSoon(now: Long, marginMs: Long = TUNNEL_FRESH_MARGIN_MS): Boolean =
            info.expiresAtMs - now <= marginMs

        fun close() {
            closableMesh?.close()
        }

        suspend fun checkConnection(timeoutMs: Long): Boolean =
            closableMesh?.checkConnection(timeoutMs) ?: true
    }

    private val stateMutex = Mutex()
    internal val connectScope: Scope =
        if (ownerScope.isLive) ownerScope.fork("tunnel-pool", dispatcher = ioDispatcher) else ownerScope
    private val pool = HashMap<String, PooledTunnel>()
    private val opening = HashMap<String, Pair<String, Deferred<PooledTunnel>>>()
    private val generation = HashMap<String, Long>()
    private val modeHints = ConcurrentHashMap<String, String>()
    private val pubKeyHints = ConcurrentHashMap<String, String>()
    private val verifyingPairingDevices = ConcurrentHashMap.newKeySet<String>()
    private val clientRevokedListeners = CopyOnWriteArraySet<(String) -> Unit>()
    private val reportedRelayedTunnelIds = ConcurrentHashMap.newKeySet<String>()

    init {
        ownerScope.effect {
            withContext(ioDispatcher) { closeAll() }
        }
    }

    /** Test-only override to supply deterministic fake [PooledTunnel] instances without real sockets. */
    @Volatile
    internal var tunnelOpenerForTest: (suspend (String) -> PooledTunnel)? = null

    /**
     * Subscribes to remote client-revocation events detected on encrypted tunnels
     * (`client_revoked`, `client_not_paired`, or server `e2e_handshake_failed` with unchanged device pubkey).
     * Returns an unsubscribe handle.
     */
    fun addClientRevokedListener(listener: (String) -> Unit): () -> Unit {
        clientRevokedListeners.add(listener)
        return { clientRevokedListeners.remove(listener) }
    }

    private fun emitClientRevoked(deviceId: String) {
        for (listener in clientRevokedListeners) {
            runCatching { listener(deviceId) }
        }
    }

    /** Records server-advertised hints (can only tighten E2EE enforcement, never loosen a local pin). */
    fun updateDeviceHints(devices: List<ListDevicesResponseDeviceRecord>) {
        for (d in devices) {
            modeHints[d.id] = d.modeHint
            val hint = d.e2ePublicKeyHint
            if (hint != null) {
                pubKeyHints[d.id] = hint
            } else {
                pubKeyHints.remove(d.id)
            }
        }
    }

    fun updateDeviceHint(deviceId: String, modeHint: String, e2ePublicKeyHint: String? = null) {
        modeHints[deviceId] = modeHint
        if (e2ePublicKeyHint != null) {
            pubKeyHints[deviceId] = e2ePublicKeyHint
        } else {
            pubKeyHints.remove(deviceId)
        }
    }

    fun removeDeviceHints(deviceId: String) {
        modeHints.remove(deviceId)
        pubKeyHints.remove(deviceId)
    }

    fun requiresE2ee(deviceId: String): Boolean =
        lanRouteResolver?.resolve(deviceId) != null ||
            trustStore.record(deviceId)?.requireE2ee == true ||
            modeHints[deviceId] == "encrypted"

    suspend fun tunnelInfo(deviceId: String): DeviceTunnelInfo? {
        val route = lanRouteResolver?.resolve(deviceId)
        if (route is LanDeviceRoute.Relayed) {
            val hostInfo = stateMutex.withLock { pool[route.entry.relayHostDeviceId]?.info } ?: return null
            return DeviceTunnelInfo(
                deviceId = deviceId,
                encrypted = true,
                tunnelId = "relay:${hostInfo.tunnelId}",
                expiresAtMs = hostInfo.expiresAtMs,
                pinnedPub = route.entry.e2ePublicKey,
                isLan = true,
                relayedViaHostId = route.entry.relayHostDeviceId,
            )
        }
        return stateMutex.withLock { pool[deviceId]?.info }
    }

    /**
     * Acquires a fresh pooled device tunnel for [deviceId].
     *
     * For 1-hop relayed LAN peers (`LanDeviceRoute.Relayed`), returns a lightweight [LanRelayedMeshCallRpc]
     * bound directly to the jump host's pooled direct LAN tunnel (when `viaCloud == false`) or owned
     * cloud host tunnel (when `viaCloud == true`), strictly enforcing 1 hop with zero duplicate sockets.
     *
     * Runs the actual handshake inside pool-owned [connectScope] (matching iOS Swift's unstructured
     * `Task { try await self.openTunnel(deviceID: deviceID) }`): cancelling Caller #1 NEVER aborts
     * the shared single-flight handshake or leaks `CancellationException("StandaloneCoroutine was cancelled")`
     * to Caller #2 awaiting the same device tunnel.
     */
    suspend fun tunnel(deviceId: String, forceRefresh: Boolean = false): PooledTunnel {
        val route = lanRouteResolver?.resolve(deviceId)
        if (route is LanDeviceRoute.Relayed) {
            val startMs = nowMs()
            try {
                val hostId = route.entry.relayHostDeviceId
                val hostRoute = lanRouteResolver.resolve(hostId)
                if (hostRoute is LanDeviceRoute.Relayed) {
                    throw PermissionDeniedException("Strict 1-hop limit: jump host '$hostId' cannot itself be a relayed device (lan_relay_hop_limit)")
                }
                if (route.entry.viaCloud) {
                    if (hostRoute != null) {
                        throw PermissionDeniedException("Strict 1-hop limit: cloud-relayed jump host '$hostId' must be a direct owned cloud device (lan_relay_hop_limit)")
                    }
                } else if (hostRoute !is LanDeviceRoute.Direct) {
                    throw PermissionDeniedException("Strict 1-hop limit: jump host '$hostId' must be a directly connected LAN device (lan_relay_hop_limit)")
                }
                val hostTunnel = tunnel(hostId, forceRefresh = forceRefresh)
                val relayedId = "${hostTunnel.id}:relay:$deviceId"
                if (reportedRelayedTunnelIds.size > 256) {
                    reportedRelayedTunnelIds.clear()
                }
                if (reportedRelayedTunnelIds.add(relayedId)) {
                    runCatching {
                        onConnectionResult?.invoke("lan_relay", "ok", (nowMs() - startMs).coerceAtLeast(0L), null)
                    }
                }
                return PooledTunnel(
                    id = relayedId,
                    rpc = LanRelayedMeshCallRpc(
                        hostRpc = hostTunnel.rpc,
                        relayHostDeviceId = hostId,
                        peerDeviceId = deviceId,
                    ),
                    info = DeviceTunnelInfo(
                        deviceId = deviceId,
                        encrypted = true,
                        tunnelId = "relay:${hostTunnel.info.tunnelId}",
                        expiresAtMs = hostTunnel.info.expiresAtMs,
                        pinnedPub = route.entry.e2ePublicKey,
                        isLan = true,
                        relayedViaHostId = hostId,
                    ),
                    closableMesh = null,
                )
            } catch (err: Throwable) {
                if (err !is kotlinx.coroutines.CancellationException) {
                    runCatching {
                        onConnectionResult?.invoke("lan_relay", "error", (nowMs() - startMs).coerceAtLeast(0L), err)
                    }
                }
                throw err
            }
        }

        val deferredToAwait: Deferred<PooledTunnel> = stateMutex.withLock {
            val now = nowMs()
            val existing = pool[deviceId]
            if (!forceRefresh && existing != null && !existing.isExpiringSoon(now)) {
                return existing
            }
            if (!forceRefresh) {
                val inFlight = opening[deviceId]
                if (inFlight != null) {
                    return@withLock inFlight.second
                }
            }
            val staleToRetireAfterOpen = pool.remove(deviceId)
            if (forceRefresh) {
                generation[deviceId] = (generation[deviceId] ?: 0L) + 1L
            }
            if (connectScope.isDisposed) {
                throw CancellationException("DeviceTunnelPool ownerScope \"${ownerScope.name}\" is disposed")
            }
            val startGen = generation[deviceId] ?: 0L
            val opId = UUID.randomUUID().toString()
            val created = connectScope.coroutineScope.async(ioDispatcher) {
                val opened = try {
                    openTunnelNetwork(deviceId).also {
                        staleToRetireAfterOpen?.let { old -> retireAsync(old) }
                    }
                } catch (err: Throwable) {
                    stateMutex.withLock {
                        if (opening[deviceId]?.first == opId) {
                            opening.remove(deviceId)
                        }
                    }
                    throw err
                }

                var superseded = false
                stateMutex.withLock {
                    if (opening[deviceId]?.first == opId) {
                        opening.remove(deviceId)
                    }
                    if ((generation[deviceId] ?: 0L) != startGen) {
                        superseded = true
                    } else {
                        val previous = pool[deviceId]
                        if (previous != null && previous.id != opened.id) {
                            retireAsync(previous)
                        }
                        pool[deviceId] = opened
                    }
                }

                if (superseded) {
                    retireAsync(opened)
                    tunnel(deviceId, forceRefresh = false)
                } else {
                    opened
                }
            }
            opening[deviceId] = opId to created
            created
        }

        return deferredToAwait.await()
    }

    /** Verifies a freshly pinned SAS pairing by establishing a `Noise_IK` tunnel and calling `aa.v3.Device/info`. */
    suspend fun verifyPairedConnection(deviceId: String): Pair<DeviceTunnelInfo, DeviceInfo> {
        verifyingPairingDevices.add(deviceId)
        return try {
            val pooled = tunnel(deviceId, forceRefresh = true)
            try {
                val info = DeviceClient(pooled.rpc, deviceId).withOptions(clientCallOptions()).info()
                pooled.info to info
            } catch (err: Throwable) {
                invalidate(deviceId, ifMatching = pooled.id)
                if (err is PairingException) throw err
                throw PairingException(
                    PairingErrorCode.E2E_HANDSHAKE_FAILED,
                    "End-to-end encrypted verification failed: ${err.message}",
                    err,
                )
            }
        } finally {
            verifyingPairingDevices.remove(deviceId)
        }
    }

    private suspend fun openTunnelNetwork(deviceId: String): PooledTunnel {
        tunnelOpenerForTest?.let { return it(deviceId) }
        val lanRoute = lanRouteResolver?.resolve(deviceId)
        val connectionKind = if (lanRoute is LanDeviceRoute.Direct) "lan" else "cloud"
        val startMs = nowMs()
        return try {
            val opened = if (lanRoute is LanDeviceRoute.Direct) {
                openDirectLanTunnel(lanRoute.record)
            } else {
                openCloudTunnel(deviceId)
            }
            runCatching {
                onConnectionResult?.invoke(connectionKind, "ok", (nowMs() - startMs).coerceAtLeast(0L), null)
            }
            opened
        } catch (err: Throwable) {
            if (err !is kotlinx.coroutines.CancellationException) {
                runCatching {
                    onConnectionResult?.invoke(connectionKind, "error", (nowMs() - startMs).coerceAtLeast(0L), err)
                }
            }
            throw err
        }
    }

    private suspend fun openCloudTunnel(deviceId: String): PooledTunnel {

        val pinned = trustStore.record(deviceId)
        val hintMode = modeHints[deviceId]
        val hintPub = pubKeyHints[deviceId]

        if (pinned?.requireE2ee == true && hintMode == "normal") {
            throw PairingException(
                PairingErrorCode.E2E_REQUIRED_LOCALLY,
                "Device reports normal mode, but a pinned E2EE key is stored locally. Clear the pinned key in Settings to reconnect.",
            )
        }
        if (pinned != null && hintPub != null && pinned.devicePub != hintPub) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                "Device advertised a different public key than the one pinned locally.",
            )
        }

        val requireE2ee = pinned?.requireE2ee == true || hintMode == "encrypted"
        if (requireE2ee && pinned == null) {
            throw PairingException(
                PairingErrorCode.E2E_NOT_PAIRED,
                "This encrypted device is not paired yet; complete 8-character SAS pairing first.",
            )
        }

        val granted: OpenTunnelResponse = issuer.openTunnel(deviceId = deviceId, e2eKey = pinned?.devicePub)
        val isE2eCredential = granted.credential.startsWith("mtun_e2e.") || granted.credential.startsWith("mtun_e2e_")
        val routerUrl = ControlPlaneClient.toWebSocketUrl(granted.routerUrl)
        val expiresAtMs = runCatching { Instant.parse(granted.expiresAt).toEpochMilli() }
            .getOrElse { nowMs() + 3_600_000L }

        if (requireE2ee) {
            val trust = pinned ?: throw PairingException(
                PairingErrorCode.E2E_NOT_PAIRED,
                "Missing pinned device public key",
            )
            if (!isE2eCredential) {
                throw PairingException(
                    PairingErrorCode.E2E_REQUIRED_LOCALLY,
                    "Control plane returned a plaintext tunnel for a locally locked encrypted device.",
                )
            }
            val options = MeshOptions(
                tunnel = granted.credential,
                e2eKey = trust.devicePub,
                e2eIdentity = E2EIdentity(privateKey = identityStore.privateKey(), instanceId = deviceId),
                httpClient = okHttpClient,
            )
            val mesh = createAndConnect(deviceId, routerUrl, options)
            return PooledTunnel(
                rpc = mesh,
                info = DeviceTunnelInfo(
                    deviceId = deviceId,
                    encrypted = true,
                    tunnelId = granted.tunnelId,
                    expiresAtMs = expiresAtMs,
                    pinnedPub = trust.devicePub,
                ),
            )
        }

        if (isE2eCredential) {
            throw PairingException(
                PairingErrorCode.E2E_NOT_PAIRED,
                "Device requires end-to-end encryption; complete 8-character SAS pairing first.",
            )
        }

        val options = MeshOptions(
            tunnel = granted.credential,
            httpClient = okHttpClient,
        )
        val mesh = createAndConnect(deviceId, routerUrl, options)
        return PooledTunnel(
            rpc = mesh,
            info = DeviceTunnelInfo(
                deviceId = deviceId,
                encrypted = false,
                tunnelId = granted.tunnelId,
                expiresAtMs = expiresAtMs,
            ),
        )
    }

    private suspend fun openDirectLanTunnel(record: LanPeerRecord): PooledTunnel {
        val http = requireNotNull(lanHttpClient) {
            "LanHttpClient must be injected into DeviceTunnelPool when direct LAN routing is used"
        }
        val prober = lanProber ?: LanEndpointProber(http)
        val deviceId = record.peerDeviceId
        val probe = prober.probe(
            endpoints = record.endpoints,
            options = LanProbeOptions(
                lastGoodEndpoint = record.lastGoodEndpoint,
                pinnedEndpoint = record.pinnedEndpoint,
                expectedDeviceId = deviceId,
                expectedE2ePublicKey = record.e2ePublicKey,
            ),
        )
        val hit = when (probe) {
            is LanProbeResult.Success -> probe
            is LanProbeResult.Failure -> {
                val err = if (probe.mismatchDetected) {
                    PairingException(
                        PairingErrorCode.DEVICE_PUB_MISMATCH,
                        l10n("内网地址返回的设备指纹与已配对设备不符（{0}）。", probe.error),
                    )
                } else {
                    UnavailableException(l10n("无法连接内网设备「{0}」（{1}）", record.name, probe.error))
                }
                lanRouteResolver?.onDirectLanFailed(deviceId, err, revoked = false)
                throw err
            }
        }

        val rawOffset = hit.hello.serverTimeMs - nowMs()
        val initialClockOffset = if (hit.hello.serverTimeMs > 0L && kotlin.math.abs(rawOffset) > LanConstants.CLOCK_SKEW_PREAPPLY_THRESHOLD_MS) {
            rawOffset
        } else {
            0L
        }
        val keyPair = identityStore.getOrCreateKeyPair()
        val opened = try {
            http.openTunnel(
                endpoint = hit.endpoint,
                deviceId = deviceId,
                peerPublicKey = record.e2ePublicKey,
                clientPrivateKey = keyPair.privateKey,
                clientPublicKey = keyPair.publicKey,
                initialClockOffsetMs = initialClockOffset,
            )
        } catch (err: Throwable) {
            val revoked = (err as? PairingException)?.code == PairingErrorCode.TUNNEL_REVOKED
            lanRouteResolver?.onDirectLanFailed(deviceId, err, revoked = revoked)
            if (revoked && deviceId !in verifyingPairingDevices) {
                emitClientRevoked(deviceId)
            }
            throw err
        }

        val expiresAtMs = runCatching { Instant.parse(opened.response.expiresAt).toEpochMilli() }
            .getOrElse { nowMs() + 4 * 3_600_000L }
        val options = MeshOptions(
            tunnel = opened.response.credential,
            e2eKey = record.e2ePublicKey,
            e2eIdentity = E2EIdentity(privateKey = keyPair.privateKey, instanceId = deviceId),
            httpClient = lanMeshHttpClient ?: okHttpClient,
        )
        val mesh = try {
            createAndConnect(deviceId, opened.wsUrl, options)
        } catch (err: Throwable) {
            val revoked = (err as? PairingException)?.code == PairingErrorCode.TUNNEL_REVOKED
            lanRouteResolver?.onDirectLanFailed(deviceId, err, revoked = revoked)
            throw err
        }

        lanRouteResolver?.onDirectLanConnected(
            peerDeviceId = deviceId,
            winningEndpoint = hit.endpoint,
            latencyMs = hit.latencyMs,
            hello = hit.hello,
            opened = opened,
        )
        return PooledTunnel(
            rpc = mesh,
            info = DeviceTunnelInfo(
                deviceId = deviceId,
                encrypted = true,
                tunnelId = opened.response.tunnelId.ifBlank { "lan_${UUID.randomUUID()}" },
                expiresAtMs = expiresAtMs,
                pinnedPub = record.e2ePublicKey,
                isLan = true,
                activeLanEndpoint = hit.endpointKey,
            ),
        )
    }

    private suspend fun createAndConnect(deviceId: String, routerUrl: String, options: MeshOptions): Mesh {
        val mesh = meshFactory?.invoke(routerUrl, options) ?: Mesh(Router(routerUrl), options)
        return try {
            mesh.connect()
            mesh
        } catch (err: Throwable) {
            runCatching { mesh.close() }
            if (options.e2eKey != null) {
                if (deviceId !in verifyingPairingDevices && isClientRevokedError(err, deviceId, pinnedPubOverride = options.e2eKey)) {
                    emitClientRevoked(deviceId)
                    throw PairingException(
                        PairingErrorCode.TUNNEL_REVOKED,
                        err.message?.takeIf { it.isNotBlank() } ?: "Client pairing was revoked by the device.",
                        err,
                    )
                }
                throw PairingException(
                    PairingErrorCode.E2E_HANDSHAKE_FAILED,
                    "End-to-end encrypted tunnel handshake failed: ${err.message}",
                    err,
                )
            }
            throw err
        }
    }

    internal fun isRefreshableTunnelError(err: Throwable, pooled: PooledTunnel): Boolean {
        if (pooled.info.encrypted && isClientRevokedError(err, pooled.info.deviceId, pooled.info.pinnedPub)) {
            return false
        }
        return when (err) {
            is UnauthenticatedException ->
                // Router refusal (`source == "router"`) indicates expired/invalid tunnel token;
                // never retry app-level `client_revoked` / `client_not_paired` / `agent_auth_required`.
                err.source == "router" || (!pooled.info.encrypted && err.source == null)
            is UnavailableException -> true
            is DeadlineExceededException -> pooled.isExpiringSoon(nowMs())
            else -> false
        }
    }

    private suspend fun handlePossibleRevocation(
        deviceId: String,
        pooled: PooledTunnel,
        err: Throwable,
    ): Nothing {
        if (!pooled.isRelayed && pooled.info.encrypted && isClientRevokedError(err, deviceId, pooled.info.pinnedPub)) {
            invalidate(deviceId, ifMatching = pooled.id)
            emitClientRevoked(deviceId)
            throw PairingException(
                PairingErrorCode.TUNNEL_REVOKED,
                err.message?.takeIf { it.isNotBlank() } ?: "Client pairing was revoked by the device.",
                err,
            )
        }
        throw err
    }

    /**
     * Checks an error raised on an active stream/duplex for [deviceId]; if it signals remote E2EE
     * client revocation, evicts [pooledId], notifies revocation listeners, and returns [PairingException].
     */
    suspend fun handleActiveStreamError(
        deviceId: String,
        pooledId: String,
        err: Throwable,
        encrypted: Boolean = requiresE2ee(deviceId),
        pinnedPub: String? = trustStore.record(deviceId)?.devicePub,
    ): Throwable {
        val isRelayed = pooledId.contains(":relay:")
        if (!isRelayed && encrypted && isClientRevokedError(err, deviceId, pinnedPub)) {
            invalidate(deviceId, ifMatching = pooledId)
            emitClientRevoked(deviceId)
            return PairingException(
                PairingErrorCode.TUNNEL_REVOKED,
                err.message?.takeIf { it.isNotBlank() } ?: "Client pairing was revoked by the device.",
                err,
            )
        }
        return err
    }

    // ── Auto-Refreshing Tunnel Execution (Safe Concurrent Retry) ──

    /**
     * Executes [operation] on a pooled tunnel, rotating ONLY the exact failed instance via
     * `invalidate(deviceId, ifMatching = first.id)` and retrying once on refreshable errors.
     * For non-idempotent writes (`sessions.create`), pass `preDispatchOnly = true`.
     */
    suspend fun <T> withTunnel(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (PooledTunnel) -> T,
    ): T {
        val first = tunnel(deviceId)
        return try {
            operation(first)
        } catch (err: Throwable) {
            if (!first.isRelayed && first.info.encrypted && isClientRevokedError(err, deviceId, first.info.pinnedPub)) {
                handlePossibleRevocation(deviceId, first, err)
            }
            val retry = if (preDispatchOnly) {
                isPreDispatchTunnelError(err)
            } else {
                isRefreshableTunnelError(err, first)
            }
            if (!retry) {
                // Evict dead pooled socket on post-dispatch transport failures even when we must NOT
                // re-execute a non-idempotent operation, so subsequent calls open a fresh tunnel.
                if (preDispatchOnly && isRefreshableTunnelError(err, first)) {
                    invalidate(deviceId, ifMatching = first.id)
                }
                handlePossibleRevocation(deviceId, first, err)
            }
            invalidate(deviceId, ifMatching = first.id)
            val fresh = tunnel(deviceId)
            try {
                operation(fresh)
            } catch (retryErr: Throwable) {
                handlePossibleRevocation(deviceId, fresh, retryErr)
            }
        }
    }

    suspend fun <T> withAapAgents(deviceId: String, operation: suspend (AapAgentsClient) -> T): T =
        withTunnel(deviceId) { pooled ->
            operation(AapAgentsClient(pooled.rpc.withOptions(clientCallOptions()), deviceId))
        }

    suspend fun <T> withAapSessions(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (AapSessionsClient) -> T,
    ): T = withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
        operation(AapSessionsClient(pooled.rpc.withOptions(clientCallOptions()), deviceId))
    }

    /**
     * Single source of truth for sending a chat message over `aap.v1.Sessions/send`:
     * generates ONE stable `clientMsgId` BEFORE entering the tunnel retry closure so any retry
     * across `unavailable` reuses the exact same `client_msg_id` and hits Connector deduplication.
     */
    suspend fun sendAapMessage(
        deviceId: String,
        sessionId: String,
        parts: List<AapContentPart>,
        delivery: String? = null,
        command: AapCommandInvocation? = null,
        slotId: String? = null,
        clientMsgId: String = UUID.randomUUID().toString(),
    ): AapSendResult {
        val stableClientMsgId = clientMsgId.ifBlank { UUID.randomUUID().toString() }
        return withAapSessions(deviceId, preDispatchOnly = false) { sessions ->
            sessions.send(
                sessionId = sessionId,
                parts = parts,
                delivery = delivery,
                command = command,
                slotId = slotId,
                clientMsgId = stableClientMsgId,
            )
        }
    }

    /**
     * Single source of truth for `aap.v1.Sessions/create`:
     * strictly `preDispatchOnly = true`, and pins a single stable `clientRequestId` (and
     * `initialClientMsgId` when `initialParts` is present) across any confirmed pre-dispatch retry.
     */
    suspend fun createAapSession(
        deviceId: String,
        agent: String? = null,
        cwd: String? = null,
        title: String? = null,
        selections: Map<String, AapSelectionUpdate>? = null,
        initialParts: List<AapContentPart>? = null,
        clientRequestId: String = UUID.randomUUID().toString(),
        initialClientMsgId: String? = if (!initialParts.isNullOrEmpty()) UUID.randomUUID().toString() else null,
    ): AapCreateSessionResponse {
        val stableRequestId = clientRequestId.ifBlank { UUID.randomUUID().toString() }
        val stableInitialMsgId = if (!initialParts.isNullOrEmpty()) {
            initialClientMsgId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        } else {
            null
        }
        return withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
            sessions.create(
                agent = agent,
                cwd = cwd,
                title = title,
                selections = selections,
                initialParts = initialParts,
                clientRequestId = stableRequestId,
                initialClientMsgId = stableInitialMsgId,
            )
        }
    }

    /**
     * Non-idempotent `aap.v1.Sessions/fork` lacks an idempotency key: strictly `preDispatchOnly = true`
     * so post-dispatch `unavailable` never creates duplicate forked conversations.
     */
    suspend fun forkAapSession(
        deviceId: String,
        sessionId: String,
        uptoTurnId: String? = null,
        title: String? = null,
    ): AapSession = withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
        sessions.fork(sessionId = sessionId, uptoTurnId = uptoTurnId, title = title)
    }

    /**
     * Centralized retry policy for `aap.v1.Sessions/run_action`:
     * only explicitly idempotent actions (e.g. `"reload"`) retry post-dispatch `unavailable`;
     * session-creating or mutating actions like `"continue_with_provider"` and `"compact"` use
     * `preDispatchOnly = true` to avoid duplicate execution.
     */
    suspend fun runAapSessionAction(
        deviceId: String,
        sessionId: String,
        actionId: String,
        input: String? = null,
        idempotent: Boolean = isIdempotentAapSessionAction(actionId),
    ): JsonElement = withAapSessions(deviceId, preDispatchOnly = !idempotent) { sessions ->
        sessions.runAction(sessionId = sessionId, actionId = actionId, input = input)
    }

    /** Non-idempotent `aap.v1.Sessions/run_command`: strictly `preDispatchOnly = true`. */
    suspend fun runAapSessionCommand(
        deviceId: String,
        sessionId: String,
        commandId: String,
        args: String? = null,
    ): String? = withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
        sessions.runCommand(sessionId = sessionId, commandId = commandId, args = args)
    }

    /** Non-idempotent `aap.v1.Sessions/promote_queued`: strictly `preDispatchOnly = true`. */
    suspend fun promoteQueuedAapMessage(
        deviceId: String,
        sessionId: String,
        queueId: String,
        mode: String = "steer",
    ): AapSendResult = withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
        sessions.promoteQueued(sessionId = sessionId, queueId = queueId, mode = mode)
    }

    /** Non-idempotent `aap.v1.Sessions/interact`: strictly `preDispatchOnly = true`. */
    suspend fun interactAapSession(
        deviceId: String,
        sessionId: String,
        interactionId: String,
        actionId: String,
        input: JsonElement? = null,
    ): Boolean = withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
        sessions.interact(
            sessionId = sessionId,
            interactionId = interactionId,
            actionId = actionId,
            input = input,
        )
    }

    /**
     * Session-ID-only `aap.v1.Sessions/interrupt`: strictly `preDispatchOnly = true`.
     * Retrying after an ambiguous post-dispatch disconnect could interrupt a newly started
     * subsequent/queued turn if the original stop request had already succeeded on the device.
     */
    suspend fun interruptAapSession(
        deviceId: String,
        sessionId: String,
        slotId: String? = null,
    ) = withAapSessions(deviceId, preDispatchOnly = true) { sessions ->
        sessions.interrupt(
            sessionId = sessionId,
            slotId = slotId,
        )
    }

    suspend fun <T> withDeviceClient(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (DeviceClient) -> T,
    ): T = withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
        operation(DeviceClient(pooled.rpc, deviceId).withOptions(clientCallOptions()))
    }

    suspend fun <T> withAgentsClient(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (AgentsClient) -> T,
    ): T = withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
        operation(AgentsClient(pooled.rpc, deviceId).withOptions(clientCallOptions()))
    }

    suspend fun <T> withTerminalsClient(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (TerminalsClient) -> T,
    ): T = withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
        operation(TerminalsClient(pooled.rpc, deviceId).withOptions(clientCallOptions()))
    }

    // ── Direct Typed Accessors (prefer `with*` for unary calls; streams use these directly) ──

    /**
     * Returns a standard [MeshCallRpc] bound to [deviceId] backed by this tunnel pool
     * (with transparent stale-tunnel refresh, anti-downgrade, and revocation enforcement).
     */
    fun deviceRpc(deviceId: String): MeshCallRpc = TunnelDeviceRpc(this, deviceId)

    suspend fun aapAgents(deviceId: String): AapAgentsClient =
        AapAgentsClient(tunnel(deviceId).rpc.withOptions(clientCallOptions()), deviceId)

    suspend fun aapSessions(deviceId: String): AapSessionsClient =
        AapSessionsClient(tunnel(deviceId).rpc.withOptions(clientCallOptions()), deviceId)

    suspend fun deviceClient(deviceId: String): DeviceClient =
        DeviceClient(tunnel(deviceId).rpc, deviceId).withOptions(clientCallOptions())

    suspend fun agentsClient(deviceId: String): AgentsClient =
        AgentsClient(tunnel(deviceId).rpc, deviceId).withOptions(clientCallOptions())

    suspend fun terminalsClient(deviceId: String): TerminalsClient =
        TerminalsClient(tunnel(deviceId).rpc, deviceId).withOptions(clientCallOptions())

    suspend fun logsClient(deviceId: String): LogsClient =
        LogsClient(tunnel(deviceId).rpc, deviceId).withOptions(clientCallOptions())

    suspend fun previewsClient(deviceId: String): PreviewsClient =
        PreviewsClient(tunnel(deviceId).rpc, deviceId).withOptions(clientCallOptions())

    /** Opens `aa.v3.Device/watch` returning `(tunnelInstanceId, stream)` so callers can invalidate exact failed tunnels. */
    suspend fun openDeviceWatchStream(deviceId: String): Pair<String, Flow<DeviceWatchEvent>> {
        val pooled = tunnel(deviceId)
        val flow = DeviceClient(pooled.rpc, deviceId).withOptions(clientCallOptions()).watch()
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    /** Opens `aa.v3.Agents/watch` returning `(tunnelInstanceId, stream)`. */
    suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> {
        val pooled = tunnel(deviceId)
        val flow = AgentsClient(pooled.rpc, deviceId).withOptions(clientCallOptions()).watch()
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    /** Opens `aap.v1.Sessions/watch_sessions` returning `(tunnelInstanceId, stream)`. */
    suspend fun openAapSessionsWatchStream(
        deviceId: String,
        summaryOnly: Boolean = true,
    ): Pair<String, Flow<AapSessionsWatchEvent>> {
        val pooled = tunnel(deviceId)
        val flow = AapSessionsClient(pooled.rpc.withOptions(clientCallOptions()), deviceId)
            .watchSessions(summaryOnly = summaryOnly)
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    /**
     * Opens `aap.v1.Sessions/watch` for a single conversation returning `(tunnelInstanceId, stream)`
     * so callers can invalidate ONLY the failed tunnel instance on EOF / transport error.
     */
    suspend fun openAapSessionWatchStream(
        deviceId: String,
        sessionId: String,
        maxTurns: Int? = AapSessionsClient.DEFAULT_INITIAL_MAX_TURNS,
        includeCommands: Boolean? = null,
        slotKinds: List<String>? = null,
    ): Pair<String, Flow<AapRawWatchEnvelope>> {
        val pooled = tunnel(deviceId)
        val flow = AapSessionsClient(pooled.rpc.withOptions(clientCallOptions()), deviceId)
            .watch(
                sessionId = sessionId,
                maxTurns = maxTurns,
                includeCommands = includeCommands,
                slotKinds = slotKinds,
            )
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    // ── Whitelisted Generic Bridge Forwarding (`aa.native/3`) ──

    suspend fun invokeWhitelistedUnary(
        deviceId: String,
        service: String,
        method: String,
        payload: JsonElement,
        options: CallOptions = CallOptions.DEFAULT,
    ): JsonElement {
        if (!DeviceBusinessServices.isAllowed(service)) {
            throw PermissionDeniedException("Service '$service' is not permitted over the mobile bridge")
        }
        val baseOpts = mergePlatformMetadata(options).let { opts ->
            if (opts.timeoutMs == null && service == "aa.v3.Agents") {
                when (method) {
                    "subscription_usage" -> opts.withTimeoutMs(60_000L)
                    "apply_agent_config", "restore_agent_config" -> opts.withTimeoutMs(30_000L)
                    else -> opts
                }
            } else {
                opts
            }
        }
        val callOpts = if (baseOpts.instance == null) baseOpts.withInstance(deviceId) else baseOpts
        val preDispatchOnly = isPreDispatchOnlyUnary(service, method, payload, callOpts)
        return withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
            pooled.rpc.unary(service, method, payload, callOpts)
        }
    }

    suspend fun openWhitelistedServerStream(
        deviceId: String,
        service: String,
        method: String,
        payload: JsonElement,
        options: CallOptions = CallOptions.DEFAULT,
    ): Flow<JsonElement> {
        if (!DeviceBusinessServices.isAllowed(service)) {
            throw PermissionDeniedException("Service '$service' is not permitted over the mobile bridge")
        }
        val baseOpts = mergePlatformMetadata(options).let { opts ->
            if (opts.timeoutMs == null && service == "aa.v3.Agents") {
                when (method) {
                    "subscription_usage" -> opts.withTimeoutMs(60_000L)
                    "apply_agent_config", "restore_agent_config" -> opts.withTimeoutMs(30_000L)
                    else -> opts
                }
            } else {
                opts
            }
        }
        val callOpts = if (baseOpts.instance == null) baseOpts.withInstance(deviceId) else baseOpts
        val pooled = tunnel(deviceId)
        return pooled.rpc.serverStream(service, method, payload, callOpts)
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
    }

    /**
     * True when an E2EE RPC/stream/handshake error indicates this client's pairing was revoked on the device
     * (mirrors `web-v3/lib/mesh/device-tunnel.ts` `isClientRevokedRpcError`):
     * - Guarded against `mode_hint == "normal"` (which is downgrade protection, never silent pin clear).
     * - Excludes Router refusals (`source == "router"`).
     * - Matches explicit Connector revocation (`reason == "client_revoked"` or `"client_not_paired"`).
     * - Matches fresh Noise_IK handshake refusal (`source == "server"` & `reason == "e2e_handshake_failed"`)
     *   when the device still advertises the exact same public key as locally pinned (`hintPub == pinnedPub`).
     */
    fun isClientRevokedError(
        err: Throwable,
        deviceId: String,
        pinnedPubOverride: String? = null,
    ): Boolean {
        if (modeHints[deviceId] == "normal") return false
        var cur: Throwable? = err
        var depth = 0
        var rpc: MeshCallException? = null
        while (cur != null && depth < 6) {
            if (cur is PairingException && cur.code == PairingErrorCode.TUNNEL_REVOKED) return true
            if (cur is MeshCallException && rpc == null) {
                rpc = cur
            }
            cur = cur.cause
            depth += 1
        }
        val mce = rpc ?: return false
        if (mce.source == "router") return false
        if (mce.reason == "client_revoked" || mce.reason == "client_not_paired") return true
        val pinnedPub = pinnedPubOverride ?: trustStore.record(deviceId)?.devicePub
        val hintPub = pubKeyHints[deviceId]
        return mce.source == "server" &&
            mce.reason == "e2e_handshake_failed" &&
            pinnedPub != null &&
            hintPub != null &&
            pinnedPub == hintPub
    }

    // ── Lifecycle ──

    /**
     * Probes every pooled tunnel, pruning ONLY the exact tunnel instance that failed or is expiring
     * soon so a replacement tunnel opened concurrently during the probe is never closed.
     */
    suspend fun checkAllConnections(timeoutMs: Long = 3_000L): Set<String> = coroutineScope {
        val snapshot = stateMutex.withLock { pool.entries.map { it.key to it.value } }
        val results = snapshot.map { (deviceId, entry) ->
            async {
                val alive = if (entry.isExpiringSoon(nowMs())) {
                    false
                } else {
                    runCatching { entry.checkConnection(timeoutMs) }.getOrDefault(false)
                }
                Triple(deviceId, entry.id, alive)
            }
        }.awaitAll()

        val pruned = LinkedHashSet<String>()
        for ((deviceId, tunnelId, alive) in results) {
            if (!alive && invalidate(deviceId, ifMatching = tunnelId)) {
                pruned.add(deviceId)
            }
        }
        pruned
    }

    /**
     * Invalidates the pooled tunnel for [deviceId]. When [ifMatching] is non-null, only evicts and
     * closes the tunnel if the currently pooled instance still has that exact ID.
     * For 1-hop relayed views (`<hostTunnelId>:relay:<peerId>`), delegates invalidation to the jump host.
     */
    suspend fun invalidate(deviceId: String, ifMatching: String? = null): Boolean {
        val route = lanRouteResolver?.resolve(deviceId)
        if (route is LanDeviceRoute.Relayed) {
            val hostId = route.entry.relayHostDeviceId
            val hostMatch = ifMatching?.substringBefore(":relay:")?.takeIf { ifMatching.contains(":relay:") }
            return invalidate(hostId, ifMatching = hostMatch)
        }

        val evicted: PooledTunnel? = stateMutex.withLock {
            if (ifMatching != null) {
                val existing = pool[deviceId]
                if (existing != null && existing.id == ifMatching) {
                    pool.remove(deviceId)
                } else {
                    null
                }
            } else {
                generation[deviceId] = (generation[deviceId] ?: 0L) + 1L
                opening.remove(deviceId)
                pool.remove(deviceId)
            }
        }
        if (evicted != null) {
            runCatching { evicted.close() }
            return true
        }
        return false
    }

    suspend fun closeAll() {
        val entries: List<PooledTunnel>
        stateMutex.withLock {
            for (deviceId in pool.keys + opening.keys) {
                generation[deviceId] = (generation[deviceId] ?: 0L) + 1L
            }
            opening.clear()
            entries = pool.values.toList()
            pool.clear()
            reportedRelayedTunnelIds.clear()
        }
        for (entry in entries) {
            runCatching { entry.close() }
        }
    }

    private fun retireAsync(pooled: PooledTunnel) {
        if (connectScope.isLive) {
            runCatching {
                connectScope.launch(ioDispatcher) { runCatching { pooled.close() } }
            }.onFailure {
                runCatching { pooled.close() }
            }
        } else {
            runCatching { pooled.close() }
        }
    }

    /** Builds standard MeshCall client metadata (`aa-client-platform` + `aa-client-user-name` <= 64 chars). */
    fun clientMetadata(): Map<String, String> = buildMap {
        put(CLIENT_PLATFORM_METADATA_KEY, CLIENT_PLATFORM_METADATA_VALUE)
        val userName = userDisplayNameProvider()?.trim()?.takeIf { it.isNotEmpty() }?.take(MAX_USER_NAME_LENGTH)
        if (userName != null) {
            put(CLIENT_USER_NAME_METADATA_KEY, userName)
        }
    }

    fun clientCallOptions(): CallOptions = CallOptions.DEFAULT.withMetadata(clientMetadata())

    private fun mergePlatformMetadata(options: CallOptions): CallOptions {
        val current = options.metadata
        val defaults = clientMetadata()
        val needsPlatform = current == null || !current.containsKey(CLIENT_PLATFORM_METADATA_KEY)
        val defaultUserName = defaults[CLIENT_USER_NAME_METADATA_KEY]
        val needsUserName = defaultUserName != null && (current == null || !current.containsKey(CLIENT_USER_NAME_METADATA_KEY))
        if (!needsPlatform && !needsUserName) {
            return options
        }
        val merged = buildMap {
            if (current != null) putAll(current)
            if (needsPlatform) put(CLIENT_PLATFORM_METADATA_KEY, CLIENT_PLATFORM_METADATA_VALUE)
            if (needsUserName) put(CLIENT_USER_NAME_METADATA_KEY, defaultUserName)
        }
        return options.withMetadata(merged)
    }

    companion object {
        const val CLIENT_PLATFORM_METADATA_KEY = "aa-client-platform"
        const val CLIENT_PLATFORM_METADATA_VALUE = "android"
        const val CLIENT_USER_NAME_METADATA_KEY = "aa-client-user-name"
        const val MAX_USER_NAME_LENGTH = 64
        private const val TUNNEL_FRESH_MARGIN_MS = 60_000L

        /** Errors guaranteed to happen before the server ever received the RPC (safe for non-idempotent writes). */
        fun isPreDispatchTunnelError(err: Throwable): Boolean = when (err) {
            is UnauthenticatedException ->
                err.source == "router" || (err.source == null && err.reason != "client_revoked" && err.reason != "client_not_paired")
            is UnavailableException -> err.message?.contains("client is closed", ignoreCase = true) == true
            else -> false
        }

        /** Single source of truth for whether an `aap.v1.Sessions/run_action` action is safe to retry post-dispatch. */
        fun isIdempotentAapSessionAction(actionId: String): Boolean = actionId == "reload"

        /**
         * Single source of truth for whether a bridged unary RPC must restrict retries to confirmed
         * pre-dispatch tunnel errors (`preDispatchOnly = true`). Safe by default across all 7
         * device services via [DeviceBusinessServices.isPostDispatchRetrySafe].
         */
        fun isPreDispatchOnlyUnary(
            service: String,
            method: String,
            payload: JsonElement,
            options: CallOptions = CallOptions.DEFAULT,
        ): Boolean = !DeviceBusinessServices.isPostDispatchRetrySafe(
            service = service,
            method = method,
            payload = payload,
            options = options,
        )
    }
}
