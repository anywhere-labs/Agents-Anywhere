/*
 * Cordis-Lite v0.3 peripheral `HttpService` contract, OkHttp production driver (`OkHttpService`),
 * and deterministic in-memory test driver (`MockHttpService`).
 *
 * Invariants:
 * - Scope cancellation: already-disposed scopes fail fast with `CancellationException` before any
 *   network call; in-flight calls bind both caller cancellation and `scope.onAbort` to `Call.cancel()`
 *   and always detach the abort listener in `finally` (zero listener leakage on long-lived scopes).
 * - Cancelled calls always surface `CancellationException`, never wrapped as network errors.
 * - OWASP hygiene: `toString()` never prints raw headers (Authorization/Cookie) or request/response bodies.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.telemetry.TELEMETRY_DEFAULT_TIMEOUT_MS
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.Proxy
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

public class HttpResponseTooLargeException(
    public val statusCode: Int,
    public val maxBytes: Int,
) : IOException("HTTP response exceeded $maxBytes bytes (HTTP $statusCode)")

public data class HttpRequest(
    public val method: String,
    public val url: String,
    public val headers: Map<String, String> = emptyMap(),
    public val body: ByteArray? = null,
    public val timeoutMs: Long? = null,
    public val followRedirects: Boolean = true,
    public val maxResponseBytes: Int? = null,
) {
    public fun header(name: String): String? =
        headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is HttpRequest) return false
        return method == other.method &&
            url == other.url &&
            headers == other.headers &&
            body.contentEquals(other.body) &&
            timeoutMs == other.timeoutMs &&
            followRedirects == other.followRedirects &&
            maxResponseBytes == other.maxResponseBytes
    }

    override fun hashCode(): Int {
        var result = method.hashCode()
        result = 31 * result + url.hashCode()
        result = 31 * result + headers.hashCode()
        result = 31 * result + (body?.contentHashCode() ?: 0)
        result = 31 * result + (timeoutMs?.hashCode() ?: 0)
        result = 31 * result + followRedirects.hashCode()
        result = 31 * result + (maxResponseBytes ?: 0)
        return result
    }

    override fun toString(): String =
        "HttpRequest(method=$method, url=$url, headerCount=${headers.size}, bodyBytes=${body?.size ?: 0})"
}

public data class HttpResponse(
    public val status: Int,
    public val headers: Map<String, String> = emptyMap(),
    public val body: ByteArray = ByteArray(0),
) {
    public val isSuccessful: Boolean
        get() = status in 200..299

    /** Case-insensitive header lookup. */
    public fun header(name: String): String? =
        headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

    public fun bodyString(): String = body.toString(Charsets.UTF_8)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is HttpResponse) return false
        return status == other.status &&
            headers == other.headers &&
            body.contentEquals(other.body)
    }

    override fun hashCode(): Int {
        var result = status
        result = 31 * result + headers.hashCode()
        result = 31 * result + body.contentHashCode()
        return result
    }

    override fun toString(): String =
        "HttpResponse(status=$status, headerCount=${headers.size}, bodyBytes=${body.size})"
}

public interface HttpService {
    public suspend fun request(req: HttpRequest, scope: Scope? = null): HttpResponse

    /**
     * Uploads [HttpRequest.body] (typically presigned `PUT`) while reporting monotonically
     * increasing bytes written to [onBytesSent]. Implementations may stream in chunks of
     * [chunkSizeBytes]; defaults to delegating to [request].
     */
    public suspend fun upload(
        req: HttpRequest,
        chunkSizeBytes: Int = DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
        onBytesSent: ((sentBytes: Long, totalBytes: Long) -> Unit)? = null,
        scope: Scope? = null,
    ): HttpResponse {
        val total = req.body?.size?.toLong() ?: 0L
        val response = request(req, scope)
        if (total > 0L) {
            onBytesSent?.invoke(total, total)
        }
        return response
    }

    public companion object {
        public const val DEFAULT_UPLOAD_CHUNK_SIZE_BYTES: Int = 32 * 1024
    }
}

/**
 * Chunked OkHttp [RequestBody] that streams [bytes] in [chunkSizeBytes] slices and invokes
 * [onBytesWritten] monotonically after each chunk so presigned S3 PUT progress can be reported live.
 */
public class ProgressReportingRequestBody(
    private val bytes: ByteArray,
    private val mediaType: MediaType?,
    private val chunkSizeBytes: Int = DEFAULT_CHUNK_SIZE_BYTES,
    private val onBytesWritten: (Long) -> Unit,
) : RequestBody() {
    override fun contentType(): MediaType? = mediaType
    override fun contentLength(): Long = bytes.size.toLong()

    override fun writeTo(sink: BufferedSink) {
        val total = bytes.size
        var offset = 0
        val step = chunkSizeBytes.coerceAtLeast(1024)
        while (offset < total) {
            val count = minOf(step, total - offset)
            sink.write(bytes, offset, count)
            sink.flush()
            offset += count
            onBytesWritten(offset.toLong())
        }
    }

    public companion object {
        public const val DEFAULT_CHUNK_SIZE_BYTES: Int = HttpService.DEFAULT_UPLOAD_CHUNK_SIZE_BYTES
    }
}

public class OkHttpService(
    private val client: OkHttpClient = defaultControlOkHttpClient(),
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : HttpService {

    override suspend fun request(req: HttpRequest, scope: Scope?): HttpResponse =
        execute(req = req, customBody = null, scope = scope)

    override suspend fun upload(
        req: HttpRequest,
        chunkSizeBytes: Int,
        onBytesSent: ((sentBytes: Long, totalBytes: Long) -> Unit)?,
        scope: Scope?,
    ): HttpResponse {
        val payload = req.body ?: ByteArray(0)
        val mediaType = req.header("Content-Type")?.toMediaTypeOrNull() ?: OCTET_STREAM_MEDIA_TYPE
        val total = payload.size.toLong()
        val body = ProgressReportingRequestBody(
            bytes = payload,
            mediaType = mediaType,
            chunkSizeBytes = chunkSizeBytes,
            onBytesWritten = { sent -> onBytesSent?.invoke(sent, total) },
        )
        return execute(req = req, customBody = body, scope = scope)
    }

    private suspend fun execute(
        req: HttpRequest,
        customBody: RequestBody?,
        scope: Scope?,
    ): HttpResponse {
        if (scope?.isDisposed == true) {
            throw CancellationException("Scope \"${scope.name}\" is disposed")
        }
        return withContext(ioDispatcher) {
            if (scope?.isDisposed == true) {
                throw CancellationException("Scope \"${scope.name}\" is disposed")
            }
            val parsedUrl = req.url.toHttpUrlOrNull()
                ?: throw IllegalArgumentException("Invalid HTTP URL: ${req.url}")

            val upperMethod = req.method.trim().uppercase()
            val reqBuilder = Request.Builder().url(parsedUrl)
            req.headers.forEach { (k, v) -> reqBuilder.header(k, v) }

            val requestBody: RequestBody? = if (customBody != null) {
                customBody
            } else {
                val mediaType = req.header("Content-Type")?.toMediaTypeOrNull()
                    ?: DEFAULT_JSON_MEDIA_TYPE
                when (upperMethod) {
                    "GET", "HEAD" -> null
                    "DELETE" -> req.body?.toRequestBody(mediaType)
                    else -> (req.body ?: ByteArray(0)).toRequestBody(mediaType)
                }
            }
            reqBuilder.method(upperMethod, requestBody)

            val effectiveClient = if (req.timeoutMs != null || !req.followRedirects) {
                client.newBuilder().apply {
                    req.timeoutMs?.let { timeout ->
                        val positive = timeout.coerceAtLeast(1L)
                        connectTimeout(positive, TimeUnit.MILLISECONDS)
                        readTimeout(positive, TimeUnit.MILLISECONDS)
                        writeTimeout(positive, TimeUnit.MILLISECONDS)
                        callTimeout(positive + 500L, TimeUnit.MILLISECONDS)
                    }
                    if (!req.followRedirects) {
                        followRedirects(false)
                        followSslRedirects(false)
                    }
                }.build()
            } else {
                client
            }

            val call = effectiveClient.newCall(reqBuilder.build())
            val cancelledByScope = AtomicBoolean(false)
            val activeCont = AtomicReference<CancellableContinuation<Response>?>(null)
            val detachAbort = scope?.onAbort {
                cancelledByScope.set(true)
                call.cancel()
                activeCont.get()?.cancel(CancellationException("Scope \"${scope.name}\" was disposed"))
            }

            val response = try {
                if (cancelledByScope.get() || scope?.isDisposed == true) {
                    call.cancel()
                    throw CancellationException("Scope \"${scope?.name}\" was disposed")
                }
                suspendCancellableCoroutine<Response> { cont ->
                    activeCont.set(cont)
                    cont.invokeOnCancellation { call.cancel() }
                    if (cancelledByScope.get() || scope?.isDisposed == true) {
                        call.cancel()
                        cont.cancel(CancellationException("Scope \"${scope?.name}\" was disposed"))
                        return@suspendCancellableCoroutine
                    }
                    call.enqueue(object : Callback {
                        override fun onFailure(call: Call, e: IOException) {
                            if (!cont.isActive) return
                            if (cancelledByScope.get() || scope?.isDisposed == true) {
                                cont.cancel(CancellationException("Scope \"${scope?.name}\" was disposed", e))
                            } else {
                                cont.resumeWithException(e)
                            }
                        }

                        override fun onResponse(call: Call, response: Response) {
                            if (cancelledByScope.get() || scope?.isDisposed == true) {
                                response.close()
                                if (cont.isActive) {
                                    cont.cancel(CancellationException("Scope \"${scope?.name}\" was disposed"))
                                }
                                return
                            }
                            if (cont.isActive) {
                                cont.resume(response)
                            } else {
                                response.close()
                            }
                        }
                    })
                }
            } finally {
                activeCont.set(null)
                detachAbort?.invoke()
            }

            response.use { resp ->
                if (scope?.isDisposed == true) {
                    throw CancellationException("Scope \"${scope.name}\" was disposed")
                }
                val respBytes = req.maxResponseBytes?.let { limit ->
                    readBounded(resp, limit)
                } ?: resp.body.bytes()
                val respHeaders = buildMap {
                    for (i in 0 until resp.headers.size) {
                        put(resp.headers.name(i).lowercase(), resp.headers.value(i))
                    }
                }
                HttpResponse(status = resp.code, headers = respHeaders, body = respBytes)
            }
        }
    }

    private fun readBounded(response: Response, maxBytes: Int): ByteArray {
        val stream = response.body.byteStream()
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (true) {
            val read = stream.read(buf)
            if (read <= 0) break
            total += read
            if (total > maxBytes) {
                throw HttpResponseTooLargeException(response.code, maxBytes)
            }
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    public companion object {
        private val DEFAULT_JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaTypeOrNull()
        private val OCTET_STREAM_MEDIA_TYPE = "application/octet-stream".toMediaTypeOrNull()

        /**
         * Enforces TLS-only for all non-loopback control-plane / cloud HTTP traffic, compensating for
         * Android `network_security_config.xml` permitting cleartext LAN/VPN private CIDR traffic.
         */
        public val cleartextControlGuardInterceptor: Interceptor = Interceptor { chain ->
            val req = chain.request()
            if (!req.url.isHttps && !ControlHttpClient.isCleartextControlHostAllowed(req.url.host)) {
                throw IOException("Cleartext HTTP is not permitted for non-loopback control server '${req.url.host}'")
            }
            chain.proceed(req)
        }

        /** Standard control-plane OkHttpClient enforcing TLS on non-loopback hosts. */
        public fun defaultControlOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .addInterceptor(cleartextControlGuardInterceptor)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()

        /**
         * Direct OkHttpClient with `Proxy.NO_PROXY` so global/system HTTP proxies never intercept
         * LAN/VPN probes, pairing, or tunnel opens.
         */
        public fun defaultDirectLanOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .connectTimeout(LanConstants.DEFAULT_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(6_000L, TimeUnit.MILLISECONDS)
            .writeTimeout(6_000L, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(false)
            .build()

        /** Direct OkHttpClient for LAN WebSocket `/mesh` tunnels (`readTimeout = 0` for long-lived WS). */
        public fun defaultDirectLanMeshOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .connectTimeout(8_000L, TimeUnit.MILLISECONDS)
            .readTimeout(0L, TimeUnit.MILLISECONDS)
            .writeTimeout(15_000L, TimeUnit.MILLISECONDS)
            .pingInterval(25L, TimeUnit.SECONDS)
            .build()

        /** Dedicated anonymous OkHttpClient for telemetry: zero cookies, zero auth interceptors, short timeouts. */
        public fun createAnonymousTelemetryOkHttpClient(
            timeoutMs: Long = TELEMETRY_DEFAULT_TIMEOUT_MS,
        ): OkHttpClient {
            val safeTimeout = timeoutMs.coerceAtLeast(500L)
            return OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .connectTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .readTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .writeTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .callTimeout(safeTimeout, TimeUnit.MILLISECONDS)
                .retryOnConnectionFailure(false)
                .build()
        }

        /** OkHttpClient configured for GitHub Releases Atom + APK streaming downloads. */
        public fun defaultUpdateOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

        public fun directLan(ioDispatcher: CoroutineDispatcher = Dispatchers.IO): OkHttpService =
            OkHttpService(client = defaultDirectLanOkHttpClient(), ioDispatcher = ioDispatcher)

        public fun anonymousTelemetry(
            timeoutMs: Long = TELEMETRY_DEFAULT_TIMEOUT_MS,
            ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        ): OkHttpService = OkHttpService(
            client = createAnonymousTelemetryOkHttpClient(timeoutMs),
            ioDispatcher = ioDispatcher,
        )
    }
}

/**
 * Pure JVM deterministic in-memory `HttpService` test driver supporting FIFO queued responses,
 * custom handlers, recorded request inspection, chunked upload progress simulation, and full
 * `Scope` cancellation parity.
 */
public class MockHttpService(
    defaultHandler: (suspend (HttpRequest) -> HttpResponse)? = null,
) : HttpService {
    private val lock = Any()
    private val queue = ArrayDeque<suspend (HttpRequest) -> HttpResponse>()
    private var fallbackHandler: (suspend (HttpRequest) -> HttpResponse)? = defaultHandler
    private val recorded = Collections.synchronizedList(mutableListOf<HttpRequest>())

    public val recordedRequests: List<HttpRequest>
        get() = synchronized(recorded) { recorded.toList() }

    public fun enqueue(response: HttpResponse) {
        synchronized(lock) { queue.addLast { response } }
    }

    public fun enqueueJson(
        status: Int = 200,
        json: String,
        headers: Map<String, String> = mapOf("Content-Type" to "application/json"),
    ) {
        enqueue(HttpResponse(status = status, headers = headers, body = json.toByteArray(Charsets.UTF_8)))
    }

    public fun enqueueError(error: Throwable) {
        synchronized(lock) { queue.addLast { throw error } }
    }

    public fun enqueueHandler(handler: suspend (HttpRequest) -> HttpResponse) {
        synchronized(lock) { queue.addLast(handler) }
    }

    public fun setHandler(handler: (suspend (HttpRequest) -> HttpResponse)?) {
        synchronized(lock) { fallbackHandler = handler }
    }

    public fun clear() {
        synchronized(lock) { queue.clear() }
        recorded.clear()
    }

    override suspend fun request(req: HttpRequest, scope: Scope?): HttpResponse {
        if (scope?.isDisposed == true) {
            throw CancellationException("Scope \"${scope.name}\" is disposed")
        }
        val handler = synchronized(lock) {
            queue.removeFirstOrNull() ?: fallbackHandler
        } ?: error("MockHttpService has no queued response or handler for ${req.method} ${req.url}")

        recorded.add(req)
        if (scope == null) {
            return handler(req)
        }
        return coroutineScope {
            val job = async(start = CoroutineStart.LAZY) { handler(req) }
            val detachAbort = scope.onAbort {
                job.cancel(CancellationException("Scope \"${scope.name}\" was disposed"))
            }
            try {
                job.await()
            } catch (err: Throwable) {
                if (scope.isDisposed && err !is CancellationException) {
                    throw CancellationException("Scope \"${scope.name}\" was disposed", err)
                }
                throw err
            } finally {
                detachAbort()
            }
        }
    }

    override suspend fun upload(
        req: HttpRequest,
        chunkSizeBytes: Int,
        onBytesSent: ((sentBytes: Long, totalBytes: Long) -> Unit)?,
        scope: Scope?,
    ): HttpResponse {
        val total = req.body?.size?.toLong() ?: 0L
        if (total > 0L && onBytesSent != null) {
            val step = chunkSizeBytes.coerceAtLeast(1024).toLong()
            var offset = 0L
            while (offset < total) {
                offset = minOf(offset + step, total)
                onBytesSent(offset, total)
            }
        }
        return request(req, scope)
    }
}
