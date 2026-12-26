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
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.SasPairingRelay
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.Mesh
import io.github.t4wefan.meshcall.MeshOptions
import io.github.t4wefan.meshcall.Router
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import dev.agentsanywhere.v3.core.services.ClockService
import okhttp3.OkHttpClient
import java.time.Instant
import java.util.UUID

/** Abstraction for opening device tunnels via `aa.v3.Control/open_tunnel` (mockable in tests). */
interface TunnelIssuer {
    suspend fun openTunnel(deviceId: String, e2eKey: String? = null): OpenTunnelResponse
}

/**
 * Control-plane MeshCall client (`aa.v3.Control`).
 *
 * Hardened against concurrent close / stale-probe races (aligned with iOS `a46cf8752`):
 * - Every active connection carries a unique [ActiveControlMesh.id].
 * - [invalidate] only evicts & closes if the currently pooled instance matches `ifMatching`.
 * - Concurrent connects coalesce behind a single-flight [CompletableDeferred] guarded by [lifecycleGeneration].
 * - Expiring connections detach & close asynchronously after replacement without interrupting in-flight RPCs.
 */
class ControlPlaneClient(
    private val auth: AuthSession,
    private val clock: ClockService,
    private val ownerScope: Scope,
    private val okHttpClient: OkHttpClient? = null,
    private val tokenIssuer: (suspend () -> List<RouterTokenEntry>)? = null,
    private val meshFactory: ((List<String>, String) -> Mesh)? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val accessTokenProvider: (suspend (Boolean) -> String)? = null,
) : TunnelIssuer, SasPairingRelay {
    private fun nowMs(): Long = clock.nowMs()

    private data class ActiveControlMesh(
        val id: String,
        val mesh: Mesh,
        val client: ControlClient,
        val token: String,
        val expiresAtMs: Long,
    ) {
        fun isFresh(now: Long, marginMs: Long = TOKEN_FRESH_MARGIN_MS): Boolean =
            expiresAtMs - now > marginMs
    }

    private val stateMutex = Mutex()
    private val connectScope: Scope =
        if (ownerScope.isLive) ownerScope.fork("control-plane", dispatcher = ioDispatcher) else ownerScope
    @Volatile private var active: ActiveControlMesh? = null
    private var opening: Pair<String, Deferred<ActiveControlMesh>>? = null
    private var lifecycleGeneration: Long = 0L

    init {
        ownerScope.effect {
            withContext(ioDispatcher) { close() }
        }
    }

    /**
     * Acquires a fresh control-plane Mesh connection.
     *
     * Runs the actual handshake inside pool-owned [connectScope] (matching iOS Swift's unstructured
     * `Task { try await self.openConnection() }`): cancelling one caller (e.g. a restarting watcher)
     * NEVER aborts the shared single-flight handshake or poisons other waiting callers with
     * `CancellationException("StandaloneCoroutine was cancelled")`.
     */
    private suspend fun acquireConnection(): ActiveControlMesh {
        if (connectScope.isDisposed) {
            throw CancellationException("ControlPlaneClient ownerScope \"${ownerScope.name}\" is disposed")
        }
        // Fast path
        active?.let { current ->
            if (current.isFresh(nowMs())) return current
        }

        val deferredToAwait: Deferred<ActiveControlMesh> = stateMutex.withLock {
            if (connectScope.isDisposed) {
                throw CancellationException("ControlPlaneClient ownerScope \"${ownerScope.name}\" is disposed")
            }
            val current = active
            if (current != null && current.isFresh(nowMs())) {
                return current
            }
            if (current != null && !current.isFresh(nowMs())) {
                // Detach expiring connection; close asynchronously so in-flight RPCs can finish or retry cleanly.
                active = null
                retireAsync(current.mesh)
            }
            val inFlight = opening
            if (inFlight != null) {
                inFlight.second
            } else {
                val opId = UUID.randomUUID().toString()
                val startGen = lifecycleGeneration
                val created = connectScope.coroutineScope.async(ioDispatcher) {
                    val opened = try {
                        openConnection()
                    } catch (err: Throwable) {
                        stateMutex.withLock {
                            if (opening?.first == opId) {
                                opening = null
                            }
                        }
                        throw err
                    }
                    var rejectedByGeneration = false
                    stateMutex.withLock {
                        if (opening?.first == opId) {
                            opening = null
                        }
                        if (lifecycleGeneration != startGen) {
                            rejectedByGeneration = true
                        } else {
                            val previous = active
                            if (previous != null && previous.id != opened.id) {
                                retireAsync(previous.mesh)
                            }
                            active = opened
                        }
                    }
                    if (rejectedByGeneration) {
                        retireAsync(opened.mesh)
                        throw UnavailableException("Client is closed")
                    }
                    opened
                }
                opening = opId to created
                created
            }
        }

        return deferredToAwait.await()
    }

    private suspend fun openConnection(): ActiveControlMesh {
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
        return ActiveControlMesh(
            id = UUID.randomUUID().toString(),
            mesh = mesh,
            client = ControlClient(mesh),
            token = primary.token,
            expiresAtMs = expiresAtMs,
        )
    }

    private suspend fun invalidate(ifMatching: String): Boolean {
        val evicted: ActiveControlMesh? = stateMutex.withLock {
            val current = active
            if (current != null && current.id == ifMatching) {
                active = null
                current
            } else {
                null
            }
        }
        if (evicted != null) {
            runCatching { evicted.mesh.close() }
            return true
        }
        return false
    }

    private fun retireAsync(mesh: Mesh) {
        if (connectScope.isLive) {
            runCatching {
                connectScope.launch(ioDispatcher) { runCatching { mesh.close() } }
            }.onFailure {
                runCatching { mesh.close() }
            }
        } else {
            runCatching { mesh.close() }
        }
    }

    private suspend fun fetchRouterTokens(): List<RouterTokenEntry> {
        tokenIssuer?.let { return it() }
        val cid = auth.clientId
            ?: throw UnauthenticatedException("Not signed in to control server")
        val http = auth.httpClient()
        val fetchToken: suspend (Boolean) -> String =
            accessTokenProvider ?: { force -> auth.validAccessToken(forceRefresh = force) }
        val token = fetchToken(false)
        return try {
            http.issueRouterTokens(accessToken = token, clientId = cid, platform = "android").tokens
        } catch (err: dev.agentsanywhere.v3.core.auth.ControlHttpException) {
            if (!err.isUnauthorized) throw err
            val refreshed = fetchToken(true)
            http.issueRouterTokens(accessToken = refreshed, clientId = cid, platform = "android").tokens
        }
    }

    private fun shouldRefreshOnError(err: Throwable): Boolean =
        err is UnauthenticatedException || err is UnavailableException || err is DeadlineExceededException

    private suspend fun <T> callUnary(block: suspend (ControlClient) -> T): T {
        val first = acquireConnection()
        return try {
            block(first.client)
        } catch (err: Throwable) {
            if (!shouldRefreshOnError(err)) throw err
            invalidate(ifMatching = first.id)
            val fresh = acquireConnection()
            block(fresh.client)
        }
    }

    private fun <T> streamWithRefresh(open: (ControlClient) -> Flow<T>): Flow<T> = flow {
        val first = acquireConnection()
        var yielded = false
        try {
            open(first.client).collect { item ->
                yielded = true
                emit(item)
            }
            return@flow
        } catch (err: Throwable) {
            if (yielded || !shouldRefreshOnError(err)) throw err
        }
        invalidate(ifMatching = first.id)
        val fresh = acquireConnection()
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

    suspend fun checkConnection(timeoutMs: Long = 3_000L): Boolean {
        val current = active
        if (current == null) {
            val inFlight = stateMutex.withLock { opening?.second } ?: return false
            return withTimeoutOrNull(timeoutMs) {
                try {
                    inFlight.await().isFresh(nowMs())
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                    false
                }
            } ?: false
        }
        if (!current.isFresh(nowMs())) {
            invalidate(ifMatching = current.id)
            return false
        }
        val alive = runCatching { current.mesh.checkConnection(timeoutMs) }.getOrDefault(false)
        if (!alive) {
            invalidate(ifMatching = current.id)
        }
        return alive
    }

    suspend fun close() {
        val prev: ActiveControlMesh?
        stateMutex.withLock {
            lifecycleGeneration += 1L
            prev = active
            active = null
            opening = null
        }
        prev?.let { runCatching { it.mesh.close() } }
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
