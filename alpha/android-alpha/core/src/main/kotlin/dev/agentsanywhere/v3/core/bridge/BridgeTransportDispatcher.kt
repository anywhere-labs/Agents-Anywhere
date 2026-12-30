package dev.agentsanywhere.v3.core.bridge

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.auth.RelativePathValidator
import dev.agentsanywhere.v3.core.mesh.DeviceBusinessServices
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.nowIso
import dev.agentsanywhere.v3.core.services.BridgeTransportDomain
import dev.agentsanywhere.v3.core.str
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.ResourceExhaustedException
import io.github.t4wefan.meshcall.UnauthenticatedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/** Minimal bidirectional terminal session abstraction (backed by MeshCall [DuplexCall] in production). */
interface BridgeTerminalDuplex {
    val output: Flow<JsonElement>
    suspend fun send(frame: JsonElement)
    suspend fun closeSend()
    fun cancel()
}

private class MeshCallTerminalDuplex(
    private val call: DuplexCall<JsonElement, JsonElement>,
    override val output: Flow<JsonElement> = call.output,
) : BridgeTerminalDuplex {
    override suspend fun send(frame: JsonElement) = call.send(frame)
    override suspend fun closeSend() = call.closeSend()
    override fun cancel() = call.cancel()
}

data class TerminalAttachParams(
    val deviceId: String,
    val terminalId: String,
    val mode: String? = null,
    val cols: Long? = null,
    val rows: Long? = null,
    val resumeSeq: Long? = null,
    val label: String? = null,
)

/**
 * Executes `aa.native/3` Channel-2 transport proxy calls (`rpc.unary`, `rpc.unary.cancel`,
 * `rpc.stream.open`, `rpc.stream.cancel`, `http.request`, `http.cancel`, and `term.*` duplex)
 * under a two-tier `cordis-lite` [Scope] hierarchy:
 * - [bridgeScope] owns long-lived `term.*` terminal duplex sessions (survives main-route switches).
 * - Internal child `routeScope = bridgeScope.fork("route")` owns per-route `rpc.unary`,
 *   `rpc.stream.*`, and `http.request` jobs; [resetRouteScope] atomically cancels old-route
 *   in-flight requests without disturbing active terminals.
 * - Disposing [bridgeScope] (or its parent `accountScope`) cascades teardown to `routeScope`,
 *   all tracked RPC/stream/HTTP jobs, and all active terminal duplexes.
 */
class BridgeTransportDispatcher(
    private val bridgeScope: Scope,
    private val sendToWeb: (NativeToWebMessage) -> Unit,
    private val invokeUnary: suspend (deviceId: String, service: String, method: String, payload: JsonElement) -> JsonElement,
    private val openStream: suspend (deviceId: String, service: String, method: String, payload: JsonElement) -> Flow<JsonElement>,
    private val proxyHttp: suspend (method: String, relativePath: String, headers: Map<String, String>, body: ByteArray?) -> ProxiedHttpResponse,
    private val attachTerminal: (suspend (TerminalAttachParams) -> BridgeTerminalDuplex)? = null,
    private val registerHttpBlob: ((bytes: ByteArray, mimeType: String) -> String)? = null,
    private val defaultDeviceId: () -> String? = { null },
    private val onActiveTerminalsChanged: ((Boolean) -> Unit)? = null,
) : BridgeTransportDomain {
    private class RouteJob(
        val ownerScope: Scope,
        val job: Job,
    )

    private class ActiveTerminal(
        val terminalId: String,
    ) {
        val duplexRef = AtomicReference<BridgeTerminalDuplex?>(null)
        @Volatile var job: Job? = null
        @Volatile var detachedLocally: Boolean = false
        val pendingInputs = ArrayDeque<JsonObject>()
    }

    private val routeLock = Any()
    @Volatile
    private var routeScope: Scope? = forkRouteScopeOrNull()

    private val activeUnaryRpcs = ConcurrentHashMap<String, RouteJob>()
    private val activeStreams = ConcurrentHashMap<String, RouteJob>()
    private val activeHttpRequests = ConcurrentHashMap<String, RouteJob>()
    private val activeTerminals = ConcurrentHashMap<String, ActiveTerminal>()

    val hasActiveTerminals: Boolean get() = activeTerminals.isNotEmpty()

    init {
        bridgeScope.onAbort { cancelAll(includeTerminals = true) }
        bridgeScope.effect { cancelAll(includeTerminals = true) }
    }

    constructor(
        bridgeScope: Scope,
        sendToWeb: (NativeToWebMessage) -> Unit,
        tunnelPool: DeviceTunnelPool,
        authSession: AuthSession,
        registerHttpBlob: ((bytes: ByteArray, mimeType: String) -> String)? = null,
        defaultDeviceId: () -> String? = { null },
        onActiveTerminalsChanged: ((Boolean) -> Unit)? = null,
    ) : this(
        bridgeScope = bridgeScope,
        sendToWeb = sendToWeb,
        invokeUnary = { deviceId, service, method, payload ->
            tunnelPool.invokeWhitelistedUnary(deviceId, service, method, payload)
        },
        openStream = { deviceId, service, method, payload ->
            tunnelPool.openWhitelistedServerStream(deviceId, service, method, payload)
        },
        proxyHttp = { method, path, headers, body ->
            authSession.proxyAuthenticatedHttp(method, path, headers, body)
        },
        attachTerminal = { params ->
            val (pooled, call) = tunnelPool.withTunnel(params.deviceId) { p ->
                val client = dev.agentsanywhere.v3.core.generated.TerminalsClient(p.rpc, params.deviceId)
                    .withOptions(tunnelPool.clientCallOptions())
                p to client.attach(
                    terminalId = params.terminalId,
                    mode = params.mode,
                    cols = params.cols,
                    rows = params.rows,
                    resumeSeq = params.resumeSeq,
                    label = params.label,
                )
            }
            val guardedOutput = call.output.catch { err ->
                throw tunnelPool.handleActiveStreamError(
                    deviceId = params.deviceId,
                    pooledId = pooled.id,
                    err = err,
                    encrypted = pooled.info.encrypted,
                    pinnedPub = pooled.info.pinnedPub,
                )
            }
            MeshCallTerminalDuplex(call, guardedOutput)
        },
        registerHttpBlob = registerHttpBlob,
        defaultDeviceId = defaultDeviceId,
        onActiveTerminalsChanged = onActiveTerminalsChanged,
    )

    /**
     * Atomically swaps the child `routeScope`, cancelling every in-flight `rpc.unary`, `rpc.stream`,
     * and `http.request` belonging to the previous route while keeping [activeTerminals] on
     * [bridgeScope] completely untouched.
     */
    override fun resetRouteScope() {
        val previous: Scope?
        synchronized(routeLock) {
            previous = routeScope
            routeScope = forkRouteScopeOrNull()
        }
        if (previous != null) {
            previous.disposeAsync()
            cancelRouteEntriesForScope(activeUnaryRpcs, previous)
            cancelRouteEntriesForScope(activeStreams, previous)
            cancelRouteEntriesForScope(activeHttpRequests, previous)
        }
    }

    override fun handle(message: WebToNativeMessage): Boolean = when (message) {
        is WebToNativeMessage.RpcUnary -> {
            dispatchRpcUnary(message)
            true
        }
        is WebToNativeMessage.RpcUnaryCancel -> {
            activeUnaryRpcs.remove(message.id)?.job?.cancel()
            true
        }
        is WebToNativeMessage.RpcStreamOpen -> {
            dispatchRpcStreamOpen(message)
            true
        }
        is WebToNativeMessage.RpcStreamCancel -> {
            activeStreams.remove(message.streamId)?.job?.cancel()
            true
        }
        is WebToNativeMessage.HttpRequest -> {
            dispatchHttpRequest(message)
            true
        }
        is WebToNativeMessage.HttpCancel -> {
            activeHttpRequests.remove(message.id)?.job?.cancel()
            true
        }
        is WebToNativeMessage.TermRaw -> {
            dispatchTerminal(message)
            true
        }
        else -> false
    }

    private fun forkRouteScopeOrNull(): Scope? {
        if (bridgeScope.isDisposed) return null
        return try {
            bridgeScope.fork("route")
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    private fun currentRouteScope(): Scope? {
        val current = routeScope
        if (current != null && !current.isDisposed) return current
        return synchronized(routeLock) {
            val latest = routeScope
            if (latest != null && !latest.isDisposed) {
                latest
            } else {
                val created = forkRouteScopeOrNull()
                routeScope = created
                created
            }
        }
    }

    private fun cancelRouteEntriesForScope(
        map: ConcurrentHashMap<String, RouteJob>,
        disposedScope: Scope,
    ) {
        for ((id, entry) in map.entries.toList()) {
            if (entry.ownerScope === disposedScope) {
                if (map.remove(id, entry)) {
                    entry.job.cancel()
                }
            }
        }
    }

    private inline fun launchTrackedRouteJob(
        map: ConcurrentHashMap<String, RouteJob>,
        id: String,
        crossinline block: suspend CoroutineScope.() -> Unit,
    ) {
        val targetScope = currentRouteScope() ?: return
        if (targetScope.isDisposed) return
        lateinit var entry: RouteJob
        val job = targetScope.coroutineScope.launch(start = CoroutineStart.LAZY) {
            try {
                block()
            } finally {
                map.remove(id, entry)
            }
        }
        entry = RouteJob(ownerScope = targetScope, job = job)
        map.put(id, entry)?.job?.cancel()
        if (targetScope.isDisposed) {
            map.remove(id, entry)
            job.cancel()
            return
        }
        job.start()
        if (job.isCompleted) {
            map.remove(id, entry)
        }
    }

    private fun dispatchRpcUnary(msg: WebToNativeMessage.RpcUnary) {
        if (!DeviceBusinessServices.isAllowed(msg.service)) {
            sendToWeb(
                NativeToWebMessage.RpcUnaryResult(
                    reqId = msg.reqId,
                    ok = false,
                    errorCode = "permission_denied",
                    errorMessage = "Service '${msg.service}' is not permitted over aa.native/3",
                ),
            )
            return
        }
        launchTrackedRouteJob(activeUnaryRpcs, msg.reqId) {
            try {
                val data = invokeUnary(msg.deviceId, msg.service, msg.method, msg.payload)
                ensureActive()
                sendToWeb(NativeToWebMessage.RpcUnaryResult(reqId = msg.reqId, ok = true, data = data))
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                ensureActive()
                val (code, text) = classifyError(err)
                sendToWeb(
                    NativeToWebMessage.RpcUnaryResult(
                        reqId = msg.reqId,
                        ok = false,
                        errorCode = code,
                        errorMessage = text,
                    ),
                )
            }
        }
    }

    private fun dispatchRpcStreamOpen(msg: WebToNativeMessage.RpcStreamOpen) {
        if (!DeviceBusinessServices.isAllowed(msg.service)) {
            sendToWeb(
                NativeToWebMessage.RpcStreamClose(
                    streamId = msg.streamId,
                    errorCode = "permission_denied",
                    errorMessage = "Service '${msg.service}' is not permitted over aa.native/3",
                ),
            )
            return
        }
        launchTrackedRouteJob(activeStreams, msg.streamId) {
            try {
                val flow = openStream(msg.deviceId, msg.service, msg.method, msg.payload)
                flow.collect { item ->
                    ensureActive()
                    sendToWeb(NativeToWebMessage.RpcStreamFrame(streamId = msg.streamId, item = item))
                }
                ensureActive()
                sendToWeb(NativeToWebMessage.RpcStreamClose(streamId = msg.streamId))
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                ensureActive()
                val (code, text) = classifyError(err)
                sendToWeb(
                    NativeToWebMessage.RpcStreamClose(
                        streamId = msg.streamId,
                        errorCode = code,
                        errorMessage = text,
                    ),
                )
            }
        }
    }

    private fun dispatchHttpRequest(msg: WebToNativeMessage.HttpRequest) {
        val safeMethod = try {
            RelativePathValidator.validateMethod(msg.method)
        } catch (err: IllegalArgumentException) {
            sendToWeb(NativeToWebMessage.HttpResponse(reqId = msg.reqId, status = 400, error = err.message))
            return
        }
        val safePath = try {
            RelativePathValidator.validateRelativePath(msg.path)
        } catch (err: IllegalArgumentException) {
            sendToWeb(NativeToWebMessage.HttpResponse(reqId = msg.reqId, status = 403, error = err.message))
            return
        }
        launchTrackedRouteJob(activeHttpRequests, msg.reqId) {
            val decodedBody = if (msg.bodyBase64 != null) {
                try {
                    Base64.getDecoder().decode(msg.bodyBase64)
                } catch (err: IllegalArgumentException) {
                    sendToWeb(NativeToWebMessage.HttpResponse(reqId = msg.reqId, status = 400, error = "Invalid body_base64"))
                    return@launchTrackedRouteJob
                }
            } else {
                null
            }
            try {
                val resp = proxyHttp(safeMethod, safePath, msg.headers, decodedBody)
                ensureActive()
                val contentType = resp.headers.entries
                    .firstOrNull { it.key.equals("content-type", ignoreCase = true) }
                    ?.value
                    ?.substringBefore(';')
                    ?.trim()
                    .orEmpty()
                val blobRegistrar = registerHttpBlob
                val shouldUseBlob = blobRegistrar != null &&
                    resp.body.isNotEmpty() &&
                    (resp.body.size >= BLOB_BYPASS_THRESHOLD_BYTES || isBinaryContentType(contentType))
                if (shouldUseBlob) {
                    val mime = contentType.ifEmpty { "application/octet-stream" }
                    val blobUrl = blobRegistrar(resp.body, mime)
                    ensureActive()
                    sendToWeb(
                        NativeToWebMessage.HttpResponse(
                            reqId = msg.reqId,
                            status = resp.status,
                            headers = resp.headers,
                            bodyBase64 = "",
                            bodyBlobUrl = blobUrl,
                        ),
                    )
                } else {
                    sendToWeb(
                        NativeToWebMessage.HttpResponse(
                            reqId = msg.reqId,
                            status = resp.status,
                            headers = resp.headers,
                            bodyBase64 = Base64.getEncoder().encodeToString(resp.body),
                        ),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: ControlHttpException) {
                ensureActive()
                sendToWeb(
                    NativeToWebMessage.HttpResponse(
                        reqId = msg.reqId,
                        status = err.statusCode,
                        error = err.message,
                    ),
                )
            } catch (err: Throwable) {
                ensureActive()
                sendToWeb(
                    NativeToWebMessage.HttpResponse(
                        reqId = msg.reqId,
                        status = 0,
                        error = err.message ?: err.javaClass.simpleName,
                    ),
                )
            }
        }
    }

    private fun dispatchTerminal(msg: WebToNativeMessage.TermRaw) {
        val raw = msg.raw
        val terminalId = raw["terminal_id"].str ?: raw["id"].str ?: return
        when (msg.type) {
            "term.attach" -> {
                if (bridgeScope.isDisposed) return
                val attacher = attachTerminal ?: run {
                    sendToWeb(
                        NativeToWebMessage.TermFrame(
                            type = "term.closed",
                            payload = mapOf(
                                "terminal_id" to JsonPrimitive(terminalId),
                                "fatal" to JsonPrimitive(true),
                                "error_code" to JsonPrimitive("unimplemented"),
                                "error_message" to JsonPrimitive(l10n("终端桥接未初始化")),
                            ),
                        ),
                    )
                    return
                }
                val deviceId = raw["device_id"].str?.takeIf { it.isNotBlank() } ?: defaultDeviceId()?.takeIf { it.isNotBlank() }
                if (deviceId == null) {
                    sendToWeb(
                        NativeToWebMessage.TermFrame(
                            type = "term.closed",
                            payload = mapOf(
                                "terminal_id" to JsonPrimitive(terminalId),
                                "fatal" to JsonPrimitive(true),
                                "error_code" to JsonPrimitive("invalid_argument"),
                                "error_message" to JsonPrimitive(l10n("缺少 device_id")),
                            ),
                        ),
                    )
                    return
                }
                val wasActive = activeTerminals.isNotEmpty()
                detachTerminal(terminalId)
                val entry = ActiveTerminal(terminalId = terminalId)
                activeTerminals[terminalId] = entry
                if (!wasActive) onActiveTerminalsChanged?.invoke(true)

                val safeCols = TerminalWireFrameMapper.intValue(raw["cols"])?.takeIf { it in 1..1000 }?.toLong()
                val safeRows = TerminalWireFrameMapper.intValue(raw["rows"])?.takeIf { it in 1..1000 }?.toLong()
                val safeResume = TerminalWireFrameMapper.intValue(raw["resume_seq"])?.takeIf { it >= 0 }?.toLong()
                val safeMode = raw["mode"].str?.takeIf { it == "control" || it == "view" }
                val params = TerminalAttachParams(
                    deviceId = deviceId,
                    terminalId = terminalId,
                    mode = safeMode,
                    cols = safeCols,
                    rows = safeRows,
                    resumeSeq = safeResume,
                    label = raw["label"].str?.takeIf { it.isNotBlank() } ?: "Android",
                )
                val job = try {
                    bridgeScope.launch {
                        try {
                            val duplex = attacher(params)
                            if (entry.detachedLocally || bridgeScope.isDisposed) {
                                runCatching { duplex.closeSend() }
                                duplex.cancel()
                                return@launch
                            }
                            entry.duplexRef.set(duplex)
                            // Flush any input/resize/claim frames queued while the duplex stream was opening.
                            val queued = synchronized(entry.pendingInputs) {
                                val list = entry.pendingInputs.toList()
                                entry.pendingInputs.clear()
                                list
                            }
                            for (item in queued) {
                                runCatching { duplex.send(item) }
                            }

                            duplex.output.collect { frame ->
                                if (entry.detachedLocally) return@collect
                                val translated = TerminalWireFrameMapper.inboundBridgeFrame(
                                    frame,
                                    terminalId,
                                    nowIso = { bridgeScope.get(PeripheralKeys.clock)?.nowIso() ?: "" },
                                ) ?: return@collect
                                sendToWeb(NativeToWebMessage.TermFrame(type = translated.type, payload = translated.payload))
                            }
                            if (!entry.detachedLocally) {
                                sendToWeb(
                                    NativeToWebMessage.TermFrame(
                                        type = "term.closed",
                                        payload = mapOf(
                                            "terminal_id" to JsonPrimitive(terminalId),
                                            "fatal" to JsonPrimitive(false),
                                        ),
                                    ),
                                )
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (err: Throwable) {
                            if (!entry.detachedLocally) {
                                val (code, message) = classifyError(err)
                                val fatal = err is PermissionDeniedException ||
                                    err is PairingException ||
                                    err is UnauthenticatedException ||
                                    code == "not_found"
                                val snapshotNext = err is ResourceExhaustedException || code == "resource_exhausted"
                                val closedPayload = LinkedHashMap<String, JsonElement>()
                                closedPayload["terminal_id"] = JsonPrimitive(terminalId)
                                closedPayload["fatal"] = JsonPrimitive(fatal)
                                closedPayload["snapshot_next"] = JsonPrimitive(snapshotNext)
                                closedPayload["error_code"] = JsonPrimitive(code)
                                closedPayload["error_message"] = JsonPrimitive(message)
                                sendToWeb(NativeToWebMessage.TermFrame(type = "term.closed", payload = closedPayload))
                            }
                        } finally {
                            entry.duplexRef.getAndSet(null)?.cancel()
                            if (activeTerminals.remove(terminalId, entry)) {
                                if (activeTerminals.isEmpty()) onActiveTerminalsChanged?.invoke(false)
                            }
                        }
                    }
                } catch (_: ScopeDisposedException) {
                    if (activeTerminals.remove(terminalId, entry) && activeTerminals.isEmpty()) {
                        onActiveTerminalsChanged?.invoke(false)
                    }
                    return
                }
                entry.job = job
            }
            "term.detach" -> detachTerminal(terminalId)
            "term.input", "term.resize", "term.claim", "term.release" -> {
                if (bridgeScope.isDisposed) return
                val entry = activeTerminals[terminalId] ?: return
                if (entry.detachedLocally) return
                val mapped = TerminalWireFrameMapper.outboundConnectorFrame(msg.type, raw) ?: return
                val duplex = entry.duplexRef.get()
                if (duplex != null) {
                    try {
                        bridgeScope.launch { runCatching { duplex.send(mapped) } }
                    } catch (_: ScopeDisposedException) {
                        // Bridge scope disposed concurrently.
                    }
                } else {
                    synchronized(entry.pendingInputs) {
                        if (entry.pendingInputs.size < 64) entry.pendingInputs.addLast(mapped)
                    }
                }
            }
        }
    }

    private fun detachTerminal(terminalId: String) {
        val wasActive = activeTerminals.isNotEmpty()
        val prev = activeTerminals.remove(terminalId) ?: return
        prev.detachedLocally = true
        synchronized(prev.pendingInputs) { prev.pendingInputs.clear() }
        prev.job?.cancel()
        val duplex = prev.duplexRef.getAndSet(null)
        if (duplex != null) {
            if (!bridgeScope.isDisposed) {
                try {
                    bridgeScope.launch {
                        runCatching { duplex.closeSend() }
                        duplex.cancel()
                    }
                } catch (_: ScopeDisposedException) {
                    duplex.cancel()
                }
            } else {
                duplex.cancel()
            }
        }
        if (wasActive && activeTerminals.isEmpty()) onActiveTerminalsChanged?.invoke(false)
    }

    override fun cancelAll(includeTerminals: Boolean) {
        val unaryJobs = activeUnaryRpcs.values.toList()
        activeUnaryRpcs.clear()
        unaryJobs.forEach { it.job.cancel() }

        val streamJobs = activeStreams.values.toList()
        activeStreams.clear()
        streamJobs.forEach { it.job.cancel() }

        val httpJobs = activeHttpRequests.values.toList()
        activeHttpRequests.clear()
        httpJobs.forEach { it.job.cancel() }

        if (includeTerminals) {
            val wasActive = activeTerminals.isNotEmpty()
            val terms = activeTerminals.values.toList()
            activeTerminals.clear()
            terms.forEach {
                it.detachedLocally = true
                synchronized(it.pendingInputs) { it.pendingInputs.clear() }
                it.duplexRef.getAndSet(null)?.cancel()
                it.job?.cancel()
            }
            if (wasActive) onActiveTerminalsChanged?.invoke(false)
        }
    }

    fun cancelAllStreams() = cancelAll(includeTerminals = true)

    private fun classifyError(err: Throwable): Pair<String, String> = when (err) {
        is PairingException -> err.code.wire to err.message
        is MeshCallException -> (err.reason ?: err.code) to (err.message ?: err.code)
        is ControlHttpException -> err.errorCode to err.message
        else -> "internal" to (err.message ?: err.javaClass.simpleName)
    }

    companion object {
        private const val BLOB_BYPASS_THRESHOLD_BYTES = 64 * 1024

        private fun isBinaryContentType(contentType: String): Boolean {
            if (contentType.isEmpty()) return false
            val lower = contentType.lowercase()
            return lower.startsWith("image/") ||
                lower.startsWith("audio/") ||
                lower.startsWith("video/") ||
                lower == "application/pdf" ||
                lower == "application/octet-stream" ||
                lower == "application/zip"
        }
    }
}
