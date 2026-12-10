package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.aap.AapAgentsClient
import dev.agentsanywhere.v3.core.aap.AapSessionsClient
import dev.agentsanywhere.v3.core.generated.AgentsClient
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.DeviceInfo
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
import io.github.t4wefan.meshcall.E2EIdentity
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import okhttp3.OkHttpClient
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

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
 * Security invariants (`docs/v3/next-architecture-proposal.md` §1.2 & §1.9):
 * 1. A device pinned locally (`requireE2ee = true`) or hinted `"encrypted"` is ONLY reached via
 *    `Noise_IK_25519_AESGCM_SHA256` using the pinned `device_pub` and this installation's
 *    Keystore-backed X25519 identity (no `Noise_IKpsk2`, NEVER downgrades to plaintext).
 * 2. Generic WebView bridge RPC calls are strictly restricted to [DeviceBusinessServices.allowed].
 * 3. Handles `meshcall-jvm` v0.5.1 static tunnel credentials with single-flight refresh on 4401/expiry.
 */
class DeviceTunnelPool(
    private val issuer: TunnelIssuer,
    private val trustStore: TrustStore,
    private val identityStore: ClientIdentityStore,
    private val okHttpClient: OkHttpClient? = null,
    private val meshFactory: ((String, MeshOptions) -> Mesh)? = null,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    data class PooledTunnel(
        val mesh: Mesh,
        val info: DeviceTunnelInfo,
    )

    private val pool = ConcurrentHashMap<String, PooledTunnel>()
    private val deviceLocks = ConcurrentHashMap<String, Mutex>()
    private val modeHints = ConcurrentHashMap<String, String>()
    private val pubKeyHints = ConcurrentHashMap<String, String>()

    private fun lockFor(deviceId: String): Mutex = deviceLocks.computeIfAbsent(deviceId) { Mutex() }

    /** Records server-advertised hints (can only tighten E2EE enforcement, never loosen a local pin). */
    fun updateDeviceHints(devices: List<ListDevicesResponseDeviceRecord>) {
        for (d in devices) {
            modeHints[d.id] = d.modeHint
            d.e2ePublicKeyHint?.let { pubKeyHints[d.id] = it }
        }
    }

    fun updateDeviceHint(deviceId: String, modeHint: String, e2ePublicKeyHint: String? = null) {
        modeHints[deviceId] = modeHint
        if (e2ePublicKeyHint != null) {
            pubKeyHints[deviceId] = e2ePublicKeyHint
        }
    }

    fun requiresE2ee(deviceId: String): Boolean =
        trustStore.record(deviceId)?.requireE2ee == true || modeHints[deviceId] == "encrypted"

    fun tunnelInfo(deviceId: String): DeviceTunnelInfo? = pool[deviceId]?.info

    suspend fun tunnel(deviceId: String, forceRefresh: Boolean = false): PooledTunnel {
        if (!forceRefresh) {
            pool[deviceId]?.let { return it }
        }
        return lockFor(deviceId).withLock {
            if (!forceRefresh) {
                pool[deviceId]?.let { return@withLock it }
            }
            val stale = pool.remove(deviceId)
            stale?.mesh?.close()
            val opened = openTunnelLocked(deviceId)
            pool[deviceId] = opened
            opened
        }
    }

    /** Verifies a freshly pinned SAS pairing by establishing a `Noise_IK` tunnel and calling `aa.v3.Device/info`. */
    suspend fun verifyPairedConnection(deviceId: String): Pair<DeviceTunnelInfo, DeviceInfo> {
        val pooled = tunnel(deviceId, forceRefresh = true)
        return try {
            val info = DeviceClient(pooled.mesh, deviceId).info()
            pooled.info to info
        } catch (err: Throwable) {
            invalidate(deviceId)
            if (err is PairingException) throw err
            throw PairingException(
                PairingErrorCode.E2E_HANDSHAKE_FAILED,
                "End-to-end encrypted verification failed: ${err.message}",
                err,
            )
        }
    }

    private suspend fun openTunnelLocked(deviceId: String): PooledTunnel {
        val pinned = trustStore.record(deviceId)
        val hintMode = modeHints[deviceId]
        val hintPub = pubKeyHints[deviceId]

        // Strict anti-downgrade: locally pinned E2EE device rejects normal mode claims.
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
                // Pure Noise_IK mutual authentication (IKpsk2 is permanently retired in v3).
                e2eIdentity = E2EIdentity(privateKey = identityStore.privateKey(), instanceId = deviceId),
                httpClient = okHttpClient,
            )
            val mesh = createAndConnect(routerUrl, options)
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
        val mesh = createAndConnect(routerUrl, options)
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

    private suspend fun createAndConnect(routerUrl: String, options: MeshOptions): Mesh {
        val mesh = meshFactory?.invoke(routerUrl, options) ?: Mesh(Router(routerUrl), options)
        return try {
            mesh.connect()
            mesh
        } catch (err: Throwable) {
            runCatching { mesh.close() }
            if (options.e2eKey != null) {
                throw PairingException(
                    PairingErrorCode.E2E_HANDSHAKE_FAILED,
                    "End-to-end encrypted tunnel handshake failed: ${err.message}",
                    err,
                )
            }
            throw err
        }
    }

    private fun shouldRefreshOnError(err: Throwable, pooled: PooledTunnel): Boolean {
        if (err is UnauthenticatedException && err.source == "router") return true
        if (err is UnavailableException && pooled.info.expiresAtMs - nowMs() <= TUNNEL_FRESH_MARGIN_MS) return true
        return false
    }

    // ── Typed Business Service Accessors ──

    suspend fun aapAgents(deviceId: String): AapAgentsClient = AapAgentsClient(tunnel(deviceId).mesh, deviceId)
    suspend fun aapSessions(deviceId: String): AapSessionsClient = AapSessionsClient(tunnel(deviceId).mesh, deviceId)
    suspend fun deviceClient(deviceId: String): DeviceClient = DeviceClient(tunnel(deviceId).mesh, deviceId)
    suspend fun agentsClient(deviceId: String): AgentsClient = AgentsClient(tunnel(deviceId).mesh, deviceId)
    suspend fun terminalsClient(deviceId: String): TerminalsClient = TerminalsClient(tunnel(deviceId).mesh, deviceId)
    suspend fun logsClient(deviceId: String): LogsClient = LogsClient(tunnel(deviceId).mesh, deviceId)
    suspend fun previewsClient(deviceId: String): PreviewsClient = PreviewsClient(tunnel(deviceId).mesh, deviceId)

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
        val callOpts = if (options.instance == null) options.withInstance(deviceId) else options
        val pooled = tunnel(deviceId)
        return try {
            pooled.mesh.unary(service, method, payload, callOpts)
        } catch (err: Throwable) {
            if (!shouldRefreshOnError(err, pooled)) throw err
            val fresh = tunnel(deviceId, forceRefresh = true)
            fresh.mesh.unary(service, method, payload, callOpts)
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
        val callOpts = if (options.instance == null) options.withInstance(deviceId) else options
        val pooled = tunnel(deviceId)
        return pooled.mesh.serverStream(service, method, payload, callOpts)
    }

    /** True when an E2EE RPC error indicates this client was revoked from the device's `paired_clients` allowlist. */
    fun isClientRevokedError(err: Throwable, deviceId: String): Boolean {
        val rpc = err as? MeshCallException ?: return false
        if (rpc.source == "router") return false
        if (rpc.reason == "client_revoked" || rpc.reason == "client_not_paired") return true
        val pinnedPub = trustStore.record(deviceId)?.devicePub
        val hintPub = pubKeyHints[deviceId]
        return rpc.source == "server" &&
            rpc.reason == "e2e_handshake_failed" &&
            pinnedPub != null &&
            hintPub != null &&
            pinnedPub == hintPub
    }

    // ── Lifecycle ──

    suspend fun checkAllConnections(timeoutMs: Long = 3_000L) = coroutineScope {
        pool.values.map { entry ->
            async { runCatching { entry.mesh.checkConnection(timeoutMs) } }
        }.awaitAll()
    }

    suspend fun invalidate(deviceId: String) {
        lockFor(deviceId).withLock {
            pool.remove(deviceId)?.mesh?.close()
        }
    }

    suspend fun closeAll() {
        val entries = pool.values.toList()
        pool.clear()
        for (entry in entries) {
            runCatching { entry.mesh.close() }
        }
    }

    companion object {
        private const val TUNNEL_FRESH_MARGIN_MS = 60_000L
    }
}
