package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.RouterTokenEntry
import dev.agentsanywhere.v3.core.generated.ControlClient
import dev.agentsanywhere.v3.core.generated.DeviceRecord
import dev.agentsanywhere.v3.core.generated.DeviceSessionResult
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.ListSessionsOnceResponseDeviceSessionResult
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.generated.PairingStartResponse
import dev.agentsanywhere.v3.core.generated.PairingStatusResponse
import dev.agentsanywhere.v3.core.generated.RevokeTunnelResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.security.SasPairingRelay
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/** Abstraction for opening device tunnels via `aa.v3.Control/open_tunnel` (mockable in tests). */
interface TunnelIssuer {
    suspend fun openTunnel(deviceId: String, e2eKey: String? = null): OpenTunnelResponse
}

/**
 * Control-plane MeshCall client (`aa.v3.Control`).
 *
 * Because `meshcall-jvm` v0.5.1 takes a static `MeshOptions.token`, this client manages
 * single-flight router token acquisition (`POST /auth/router-token`) and transparent `Mesh`
 * rebuild when the Router restarts (4401 `UnauthenticatedException`) or rejects an expiring token.
 */
class ControlPlaneClient(
    private val auth: AuthSession,
    private val okHttpClient: OkHttpClient? = null,
    private val tokenIssuer: (suspend () -> List<RouterTokenEntry>)? = null,
    private val meshFactory: ((List<String>, String) -> Mesh)? = null,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) : TunnelIssuer, SasPairingRelay {

    private data class ActiveControlMesh(
        val mesh: Mesh,
        val client: ControlClient,
        val token: String,
        val expiresAtMs: Long,
    )

    private val connectMutex = Mutex()
    @Volatile private var active: ActiveControlMesh? = null
    private val unavailableRefreshedTokens = ConcurrentHashMap.newKeySet<String>()

    private suspend fun ensureClient(forceRefresh: Boolean = false, failedMesh: Mesh? = null): ActiveControlMesh {
        val current = active
        if (!forceRefresh && current != null) return current

        return connectMutex.withLock {
            val rechecked = active
            if (!forceRefresh && rechecked != null) return@withLock rechecked
            if (forceRefresh && failedMesh != null && rechecked != null && rechecked.mesh !== failedMesh) {
                return@withLock rechecked
            }

            rechecked?.mesh?.close()
            active = null

            val entries = fetchRouterTokens()
            require(entries.isNotEmpty()) { "Control plane returned no configured MeshCall routers" }
            val primary = entries.first()
            val urls = entries.map { toWebSocketUrl(it.routerUrl) }.distinct()
            val mesh = meshFactory?.invoke(urls, primary.token)
                ?: Mesh(
                    Router(urls),
                    MeshOptions(
                        token = primary.token,
                        httpClient = okHttpClient,
                    ),
                )
            try {
                mesh.connect()
            } catch (err: Throwable) {
                runCatching { mesh.close() }
                throw err
            }
            val expiresAtMs = runCatching { Instant.parse(primary.expiresAt).toEpochMilli() }
                .getOrElse { nowMs() + 3_600_000L }
            val next = ActiveControlMesh(
                mesh = mesh,
                client = ControlClient(mesh),
                token = primary.token,
                expiresAtMs = expiresAtMs,
            )
            active = next
            next
        }
    }

    private suspend fun fetchRouterTokens(): List<RouterTokenEntry> {
        tokenIssuer?.let { return it() }
        val cid = auth.clientId
            ?: throw UnauthenticatedException("Not signed in to control server")
        val http = auth.httpClient()
        val token = auth.validAccessToken(forceRefresh = false)
        return try {
            http.issueRouterTokens(accessToken = token, clientId = cid, platform = "android").tokens
        } catch (err: dev.agentsanywhere.v3.core.auth.ControlHttpException) {
            if (!err.isUnauthorized) throw err
            val refreshed = auth.validAccessToken(forceRefresh = true)
            http.issueRouterTokens(accessToken = refreshed, clientId = cid, platform = "android").tokens
        }
    }

    private fun shouldRefreshOnError(err: Throwable, holder: ActiveControlMesh): Boolean {
        if (err is UnauthenticatedException) return true
        if (err is UnavailableException) {
            val nearExpiry = holder.expiresAtMs - nowMs() <= TOKEN_FRESH_MARGIN_MS
            if (nearExpiry) return true
            if (unavailableRefreshedTokens.add(holder.token)) {
                if (unavailableRefreshedTokens.size > 32) unavailableRefreshedTokens.clear()
                return true
            }
        }
        return false
    }

    private suspend fun <T> callUnary(block: suspend (ControlClient) -> T): T {
        val holder = ensureClient(forceRefresh = false)
        return try {
            block(holder.client)
        } catch (err: Throwable) {
            if (!shouldRefreshOnError(err, holder)) throw err
            val fresh = ensureClient(forceRefresh = true, failedMesh = holder.mesh)
            block(fresh.client)
        }
    }

    private fun <T> streamWithRefresh(open: (ControlClient) -> Flow<T>): Flow<T> = flow {
        val holder = ensureClient(forceRefresh = false)
        var yielded = false
        try {
            open(holder.client).collect { item ->
                yielded = true
                emit(item)
            }
            return@flow
        } catch (err: Throwable) {
            if (yielded || !shouldRefreshOnError(err, holder)) throw err
        }
        val fresh = ensureClient(forceRefresh = true, failedMesh = holder.mesh)
        emitAll(open(fresh.client))
    }

    suspend fun listDevices(): List<ListDevicesResponseDeviceRecord> =
        callUnary { it.listDevices().devices }

    suspend fun getDevice(deviceId: String): DeviceRecord =
        callUnary { it.getDevice(deviceId) }

    suspend fun renameDevice(deviceId: String, name: String): DeviceRecord =
        callUnary { it.renameDevice(deviceId, name) }

    suspend fun setDeviceColor(deviceId: String, color: String?): DeviceRecord =
        callUnary { it.setDeviceColor(deviceId, color) }

    suspend fun deleteDevice(deviceId: String): Boolean =
        callUnary { it.deleteDevice(deviceId).ok == true }

    fun watchDevices(): Flow<WatchDevicesEvent> =
        streamWithRefresh { it.watchDevices() }

    fun listSessions(deviceIds: List<String>? = null, limitPerDevice: Long? = null): Flow<DeviceSessionResult> =
        streamWithRefresh { it.listSessions(deviceIds = deviceIds, limitPerDevice = limitPerDevice) }

    suspend fun listSessionsOnce(
        deviceIds: List<String>? = null,
        limitPerDevice: Long? = null,
    ): List<ListSessionsOnceResponseDeviceSessionResult> =
        callUnary { it.listSessionsOnce(deviceIds = deviceIds, limitPerDevice = limitPerDevice).results }

    override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
        callUnary { it.openTunnel(deviceId = deviceId, clientId = auth.clientId, e2eKey = e2eKey) }

    suspend fun revokeTunnel(deviceId: String, tunnelId: String): RevokeTunnelResponse =
        callUnary { it.revokeTunnel(deviceId = deviceId, tunnelId = tunnelId) }

    // ── Commit-Reveal SAS Pairing Relay (`SasPairingRelay`) ──

    override suspend fun pairingStart(
        deviceId: String,
        pairingId: String,
        cPub: String,
        clientLabel: String,
        commit: String,
        platform: String,
    ): PairingStartResponse = callUnary {
        it.pairingStart(
            deviceId = deviceId,
            pairingId = pairingId,
            cPub = cPub,
            clientLabel = clientLabel,
            commit = commit,
            platform = platform,
        )
    }

    override suspend fun pairingStatus(deviceId: String, pairingId: String): PairingStatusResponse =
        callUnary { it.pairingStatus(deviceId = deviceId, pairingId = pairingId) }

    override suspend fun pairingReveal(deviceId: String, pairingId: String, nonceC: String): PairingStatusResponse =
        callUnary { it.pairingReveal(deviceId = deviceId, pairingId = pairingId, nonceC = nonceC) }

    suspend fun checkConnection(timeoutMs: Long = 3_000L): Boolean =
        active?.mesh?.checkConnection(timeoutMs) ?: false

    suspend fun close() {
        connectMutex.withLock {
            val prev = active
            active = null
            unavailableRefreshedTokens.clear()
            prev?.mesh?.close()
        }
    }

    companion object {
        private const val TOKEN_FRESH_MARGIN_MS = 60_000L

        fun toWebSocketUrl(raw: String): String {
            val trimmed = raw.trim()
            return when {
                trimmed.startsWith("https://") -> "wss://${trimmed.removePrefix("https://")}"
                trimmed.startsWith("http://") -> "ws://${trimmed.removePrefix("http://")}"
                else -> trimmed
            }
        }
    }
}
