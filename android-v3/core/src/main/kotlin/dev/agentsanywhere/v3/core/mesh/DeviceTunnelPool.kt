package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.aap.AapAgentsClient
import dev.agentsanywhere.v3.core.aap.AapRawWatchEnvelope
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
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.TrustStore
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.E2EIdentity
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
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
)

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
    private val okHttpClient: OkHttpClient? = null,
    private val meshFactory: ((String, MeshOptions) -> Mesh)? = null,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val userDisplayNameProvider: () -> String? = { null },
) {
    data class PooledTunnel(
        val id: String = UUID.randomUUID().toString(),
        val mesh: Mesh,
        val info: DeviceTunnelInfo,
    ) {
        fun isExpiringSoon(now: Long, marginMs: Long = TUNNEL_FRESH_MARGIN_MS): Boolean =
            info.expiresAtMs - now <= marginMs
    }

    private val stateMutex = Mutex()
    private val connectScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pool = HashMap<String, PooledTunnel>()
    private val opening = HashMap<String, Pair<String, Deferred<PooledTunnel>>>()
    private val generation = HashMap<String, Long>()
    private val modeHints = ConcurrentHashMap<String, String>()
    private val pubKeyHints = ConcurrentHashMap<String, String>()
    private val verifyingPairingDevices = ConcurrentHashMap.newKeySet<String>()
    private val clientRevokedListeners = CopyOnWriteArraySet<(String) -> Unit>()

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
        trustStore.record(deviceId)?.requireE2ee == true || modeHints[deviceId] == "encrypted"

    suspend fun tunnelInfo(deviceId: String): DeviceTunnelInfo? =
        stateMutex.withLock { pool[deviceId]?.info }

    /**
     * Acquires a fresh pooled device tunnel for [deviceId].
     *
     * Runs the actual handshake inside pool-owned [connectScope] (matching iOS Swift's unstructured
     * `Task { try await self.openTunnel(deviceID: deviceID) }`): cancelling Caller #1 NEVER aborts
     * the shared single-flight handshake or leaks `CancellationException("StandaloneCoroutine was cancelled")`
     * to Caller #2 awaiting the same device tunnel.
     */
    suspend fun tunnel(deviceId: String, forceRefresh: Boolean = false): PooledTunnel {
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
            val startGen = generation[deviceId] ?: 0L
            val opId = UUID.randomUUID().toString()
            val created = connectScope.async {
                val opened = try {
                    openTunnelNetwork(deviceId).also {
                        staleToRetireAfterOpen?.let { old -> retireAsync(old.mesh) }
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
                            retireAsync(previous.mesh)
                        }
                        pool[deviceId] = opened
                    }
                }

                if (superseded) {
                    retireAsync(opened.mesh)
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
                val info = DeviceClient(pooled.mesh, deviceId).withOptions(clientCallOptions()).info()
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
        val isE2eCredential = granted.credential.startsWith("mtun_e2e.")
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
                mesh = mesh,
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
            mesh = mesh,
            info = DeviceTunnelInfo(
                deviceId = deviceId,
                encrypted = false,
                tunnelId = granted.tunnelId,
                expiresAtMs = expiresAtMs,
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

    private fun isRefreshableTunnelError(err: Throwable, pooled: PooledTunnel): Boolean {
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
        if (pooled.info.encrypted && isClientRevokedError(err, deviceId, pooled.info.pinnedPub)) {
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
        if (encrypted && isClientRevokedError(err, deviceId, pinnedPub)) {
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
            if (first.info.encrypted && isClientRevokedError(err, deviceId, first.info.pinnedPub)) {
                handlePossibleRevocation(deviceId, first, err)
            }
            val retry = if (preDispatchOnly) {
                isPreDispatchTunnelError(err)
            } else {
                isRefreshableTunnelError(err, first)
            }
            if (!retry) handlePossibleRevocation(deviceId, first, err)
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
            operation(AapAgentsClient(pooled.mesh.withOptions(clientCallOptions()), deviceId))
        }

    suspend fun <T> withAapSessions(
        deviceId: String,
        preDispatchOnly: Boolean = false,
        operation: suspend (AapSessionsClient) -> T,
    ): T = withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
        operation(AapSessionsClient(pooled.mesh.withOptions(clientCallOptions()), deviceId))
    }

    suspend fun <T> withDeviceClient(deviceId: String, operation: suspend (DeviceClient) -> T): T =
        withTunnel(deviceId) { pooled ->
            operation(DeviceClient(pooled.mesh, deviceId).withOptions(clientCallOptions()))
        }

    suspend fun <T> withAgentsClient(deviceId: String, operation: suspend (AgentsClient) -> T): T =
        withTunnel(deviceId) { pooled ->
            operation(AgentsClient(pooled.mesh, deviceId).withOptions(clientCallOptions()))
        }

    suspend fun <T> withTerminalsClient(deviceId: String, operation: suspend (TerminalsClient) -> T): T =
        withTunnel(deviceId) { pooled ->
            operation(TerminalsClient(pooled.mesh, deviceId).withOptions(clientCallOptions()))
        }

    // ── Direct Typed Accessors (prefer `with*` for unary calls; streams use these directly) ──

    suspend fun aapAgents(deviceId: String): AapAgentsClient =
        AapAgentsClient(tunnel(deviceId).mesh.withOptions(clientCallOptions()), deviceId)

    suspend fun aapSessions(deviceId: String): AapSessionsClient =
        AapSessionsClient(tunnel(deviceId).mesh.withOptions(clientCallOptions()), deviceId)

    suspend fun deviceClient(deviceId: String): DeviceClient =
        DeviceClient(tunnel(deviceId).mesh, deviceId).withOptions(clientCallOptions())

    suspend fun agentsClient(deviceId: String): AgentsClient =
        AgentsClient(tunnel(deviceId).mesh, deviceId).withOptions(clientCallOptions())

    suspend fun terminalsClient(deviceId: String): TerminalsClient =
        TerminalsClient(tunnel(deviceId).mesh, deviceId).withOptions(clientCallOptions())

    suspend fun logsClient(deviceId: String): LogsClient =
        LogsClient(tunnel(deviceId).mesh, deviceId).withOptions(clientCallOptions())

    suspend fun previewsClient(deviceId: String): PreviewsClient =
        PreviewsClient(tunnel(deviceId).mesh, deviceId).withOptions(clientCallOptions())

    /** Opens `aa.v3.Device/watch` returning `(tunnelInstanceId, stream)` so callers can invalidate exact failed tunnels. */
    suspend fun openDeviceWatchStream(deviceId: String): Pair<String, Flow<DeviceWatchEvent>> {
        val pooled = tunnel(deviceId)
        val flow = DeviceClient(pooled.mesh, deviceId).withOptions(clientCallOptions()).watch()
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    /** Opens `aa.v3.Agents/watch` returning `(tunnelInstanceId, stream)`. */
    suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> {
        val pooled = tunnel(deviceId)
        val flow = AgentsClient(pooled.mesh, deviceId).withOptions(clientCallOptions()).watch()
            .catch { err -> handlePossibleRevocation(deviceId, pooled, err) }
        return pooled.id to flow
    }

    /** Opens `aap.v1.Sessions/watch_sessions` returning `(tunnelInstanceId, stream)`. */
    suspend fun openAapSessionsWatchStream(
        deviceId: String,
        summaryOnly: Boolean = true,
    ): Pair<String, Flow<AapSessionsWatchEvent>> {
        val pooled = tunnel(deviceId)
        val flow = AapSessionsClient(pooled.mesh.withOptions(clientCallOptions()), deviceId)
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
        val flow = AapSessionsClient(pooled.mesh.withOptions(clientCallOptions()), deviceId)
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
        return withTunnel(deviceId) { pooled ->
            pooled.mesh.unary(service, method, payload, callOpts)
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
        return pooled.mesh.serverStream(service, method, payload, callOpts)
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
                    runCatching { entry.mesh.checkConnection(timeoutMs) }.getOrDefault(false)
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
     */
    suspend fun invalidate(deviceId: String, ifMatching: String? = null): Boolean {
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
            runCatching { evicted.mesh.close() }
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
        }
        for (entry in entries) {
            runCatching { entry.mesh.close() }
        }
    }

    private fun retireAsync(mesh: Mesh) {
        connectScope.launch { runCatching { mesh.close() } }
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

        /** Errors guaranteed to happen before the server ever received the RPC (safe for `sessions.create`). */
        fun isPreDispatchTunnelError(err: Throwable): Boolean = when (err) {
            is UnauthenticatedException ->
                err.source == "router" || (err.source == null && err.reason != "client_revoked" && err.reason != "client_not_paired")
            is UnavailableException -> err.message?.contains("client is closed", ignoreCase = true) == true
            else -> false
        }
    }
}
