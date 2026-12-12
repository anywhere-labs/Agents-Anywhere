package dev.agentsanywhere.v3.core.bridge

import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.auth.RelativePathValidator
import dev.agentsanywhere.v3.core.int
import dev.agentsanywhere.v3.core.long
import dev.agentsanywhere.v3.core.mesh.DeviceBusinessServices
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.str
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.ResourceExhaustedException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

/** Minimal bidirectional terminal session abstraction (backed by MeshCall [DuplexCall] in production). */
interface BridgeTerminalDuplex {
    val output: Flow<JsonElement>
    suspend fun send(frame: JsonElement)
    suspend fun closeSend()
    fun cancel()
}

private class MeshCallTerminalDuplex(
    private val call: DuplexCall<JsonElement, JsonElement>,
) : BridgeTerminalDuplex {
    override val output: Flow<JsonElement> get() = call.output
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
 * Executes `aa.native/3` Channel-2 transport proxy calls (`rpc.unary`, `rpc.stream.open`,
 * `rpc.stream.cancel`, `http.request`, and `term.*` duplex) with strict security enforcement:
 * - Only the 7 device business services in [DeviceBusinessServices.allowed] may be called via `rpc.*`.
 * - Only validated relative paths starting with `/` may be proxied via `http.request`.
 * - Terminal duplex frames (`term.attach` / `term.input` / `term.resize` / `term.claim` /
 *   `term.release` / `term.detach`) bridge directly to `aa.v3.Terminals/attach`.
 */
class BridgeTransportDispatcher(
    private val scope: CoroutineScope,
    private val sendToWeb: (NativeToWebMessage) -> Unit,
    private val invokeUnary: suspend (deviceId: String, service: String, method: String, payload: JsonElement) -> JsonElement,
    private val openStream: suspend (deviceId: String, service: String, method: String, payload: JsonElement) -> Flow<JsonElement>,
    private val proxyHttp: suspend (method: String, relativePath: String, headers: Map<String, String>, body: ByteArray?) -> ProxiedHttpResponse,
    private val attachTerminal: (suspend (TerminalAttachParams) -> BridgeTerminalDuplex)? = null,
    private val registerHttpBlob: ((bytes: ByteArray, mimeType: String) -> String)? = null,
    private val defaultDeviceId: () -> String? = { null },
    private val onActiveTerminalsChanged: ((Boolean) -> Unit)? = null,
) {
    private class ActiveTerminal(
        val terminalId: String,
    ) {
        @Volatile var duplex: BridgeTerminalDuplex? = null
        @Volatile var job: Job? = null
        @Volatile var detachedLocally: Boolean = false
        val pendingInputs = ArrayDeque<JsonObject>()
    }

    private val activeStreams = ConcurrentHashMap<String, Job>()
    private val activeTerminals = ConcurrentHashMap<String, ActiveTerminal>()

    val hasActiveTerminals: Boolean get() = activeTerminals.isNotEmpty()

    constructor(
        scope: CoroutineScope,
        sendToWeb: (NativeToWebMessage) -> Unit,
        tunnelPool: DeviceTunnelPool,
        authSession: AuthSession,
        registerHttpBlob: ((bytes: ByteArray, mimeType: String) -> String)? = null,
        defaultDeviceId: () -> String? = { null },
        onActiveTerminalsChanged: ((Boolean) -> Unit)? = null,
    ) : this(
        scope = scope,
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
            val call = try {
                tunnelPool.withTerminalsClient(params.deviceId) { client ->
                    client.attach(
                        terminalId = params.terminalId,
                        mode = params.mode,
                        cols = params.cols,
                        rows = params.rows,
                        resumeSeq = params.resumeSeq,
                        label = params.label,
                    )
                }
            } catch (err: Throwable) {
                if (err is UnauthenticatedException || err is UnavailableException) {
                    tunnelPool.tunnel(params.deviceId, forceRefresh = true)
                    tunnelPool.withTerminalsClient(params.deviceId) { client ->
                        client.attach(
                            terminalId = params.terminalId,
                            mode = params.mode,
                            cols = params.cols,
                            rows = params.rows,
                            resumeSeq = params.resumeSeq,
                            label = params.label,
                        )
                    }
                } else {
                    throw err
                }
            }
            MeshCallTerminalDuplex(call)
        },
        registerHttpBlob = registerHttpBlob,
        defaultDeviceId = defaultDeviceId,
        onActiveTerminalsChanged = onActiveTerminalsChanged,
    )

    fun handle(message: WebToNativeMessage): Boolean = when (message) {
        is WebToNativeMessage.RpcUnary -> {
            dispatchRpcUnary(message)
            true
        }
        is WebToNativeMessage.RpcStreamOpen -> {
            dispatchRpcStreamOpen(message)
            true
        }
        is WebToNativeMessage.RpcStreamCancel -> {
            activeStreams.remove(message.streamId)?.cancel()
            true
        }
        is WebToNativeMessage.HttpRequest -> {
            dispatchHttpRequest(message)
            true
        }
        is WebToNativeMessage.TermRaw -> {
            dispatchTerminal(message)
            true
        }
        else -> false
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
        scope.launch {
            try {
                val data = invokeUnary(msg.deviceId, msg.service, msg.method, msg.payload)
                sendToWeb(NativeToWebMessage.RpcUnaryResult(reqId = msg.reqId, ok = true, data = data))
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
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
        activeStreams.remove(msg.streamId)?.cancel()
        val job = scope.launch {
            try {
                val flow = openStream(msg.deviceId, msg.service, msg.method, msg.payload)
                flow.collect { item ->
                    sendToWeb(NativeToWebMessage.RpcStreamFrame(streamId = msg.streamId, item = item))
                }
                sendToWeb(NativeToWebMessage.RpcStreamClose(streamId = msg.streamId))
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                val (code, text) = classifyError(err)
                sendToWeb(
                    NativeToWebMessage.RpcStreamClose(
                        streamId = msg.streamId,
                        errorCode = code,
                        errorMessage = text,
                    ),
                )
            } finally {
                activeStreams.remove(msg.streamId)
            }
        }
        activeStreams[msg.streamId] = job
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
        val decodedBody = if (msg.bodyBase64 != null) {
            try {
                Base64.getDecoder().decode(msg.bodyBase64)
            } catch (err: IllegalArgumentException) {
                sendToWeb(NativeToWebMessage.HttpResponse(reqId = msg.reqId, status = 400, error = "Invalid body_base64"))
                return
            }
        } else {
            null
        }

        scope.launch {
            try {
                val resp = proxyHttp(safeMethod, safePath, msg.headers, decodedBody)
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
                sendToWeb(
                    NativeToWebMessage.HttpResponse(
                        reqId = msg.reqId,
                        status = err.statusCode,
                        error = err.message,
                    ),
                )
            } catch (err: Throwable) {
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
                val attacher = attachTerminal ?: run {
                    sendToWeb(
                        NativeToWebMessage.TermFrame(
                            type = "term.closed",
                            payload = mapOf(
                                "terminal_id" to JsonPrimitive(terminalId),
                                "fatal" to JsonPrimitive(true),
                                "error_code" to JsonPrimitive("unimplemented"),
                                "error_message" to JsonPrimitive("终端桥接未初始化"),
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
                                "error_message" to JsonPrimitive("缺少 device_id"),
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
                entry.job = scope.launch {
                    try {
                        val duplex = attacher(params)
                        if (entry.detachedLocally) {
                            runCatching { duplex.closeSend() }
                            duplex.cancel()
                            return@launch
                        }
                        entry.duplex = duplex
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
                            val translated = TerminalWireFrameMapper.inboundBridgeFrame(frame, terminalId) ?: return@collect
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
                        if (activeTerminals[terminalId] === entry) {
                            activeTerminals.remove(terminalId)
                            if (activeTerminals.isEmpty()) onActiveTerminalsChanged?.invoke(false)
                        }
                    }
                }
            }
            "term.detach" -> detachTerminal(terminalId)
            "term.input", "term.resize", "term.claim", "term.release" -> {
                val entry = activeTerminals[terminalId] ?: return
                if (entry.detachedLocally) return
                val mapped = TerminalWireFrameMapper.outboundConnectorFrame(msg.type, raw) ?: return
                val duplex = entry.duplex
                if (duplex != null) {
                    scope.launch { runCatching { duplex.send(mapped) } }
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
        val duplex = prev.duplex
        prev.duplex = null
        if (duplex != null) {
            scope.launch {
                runCatching { duplex.closeSend() }
                duplex.cancel()
            }
        }
        if (wasActive && activeTerminals.isEmpty()) onActiveTerminalsChanged?.invoke(false)
    }

    fun cancelAllStreams() {
        val jobs = activeStreams.values.toList()
        activeStreams.clear()
        jobs.forEach { it.cancel() }

        val wasActive = activeTerminals.isNotEmpty()
        val terms = activeTerminals.values.toList()
        activeTerminals.clear()
        terms.forEach {
            it.detachedLocally = true
            synchronized(it.pendingInputs) { it.pendingInputs.clear() }
            it.duplex?.cancel()
            it.job?.cancel()
        }
        if (wasActive) onActiveTerminalsChanged?.invoke(false)
    }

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
