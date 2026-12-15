package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType
import okhttp3.RequestBody
import okio.BufferedSink
import java.net.URLEncoder
import kotlin.math.roundToLong

/** Progress phase values accepted by `POST /drive/uploads/{file_id}/progress`. */
enum class DriveTransferProgressPhase(val wire: String) {
    HASHING("hashing"),
    UPLOADING("uploading"),
    COMPLETING("completing"),
}

/** Source origin values accepted by `POST /drive/uploads` (`source_kind`). */
enum class DriveTransferSourceKind(val wire: String) {
    BROWSER("browser"),
    DEVICE("device"),
    ATTACHMENT("attachment"),
    MCP("mcp"),
    MOBILE("mobile"),
}

/** Terminal abort reasons accepted by `DELETE /drive/files/{file_id}?reason=...`. */
enum class DriveUploadAbortReason(val wire: String) {
    CANCELLED("cancelled"),
    FAILED("failed"),
}

/** JSON body for `POST /drive/uploads/{file_id}/progress` (server uses `extra="forbid"`). */
@Serializable
data class DriveProgressReportPayload(
    val phase: String = DriveTransferProgressPhase.UPLOADING.wire,
    @SerialName("transferred_bytes") val transferredBytes: Long,
    @SerialName("total_bytes") val totalBytes: Long,
    @SerialName("bytes_per_second") val bytesPerSecond: Long? = null,
) {
    fun encodeJson(): ByteArray =
        AAJsonWithDefaults.encodeToString(serializer(), this).toByteArray(Charsets.UTF_8)
}

/** Pure wire-contract helpers for PR #1070 Cloud Drive unified transfers. */
object DriveUploadProtocol {
    const val MAX_ERROR_QUERY_LENGTH: Int = 500
    const val MAX_SOURCE_DEVICE_NAME_LENGTH: Int = 128
    const val MAX_SOURCE_DEVICE_ID_LENGTH: Int = 128

    /**
     * Builds the `POST /drive/uploads` JSON body enforcing:
     * - Valid `purpose = "transfer"`
     * - E2EE zero-plaintext redline: when `encryptionMode != "none"` (e.g. `"ephemeral_key"`),
     *   NEVER emits `filename`, `mime_type`, or `source_path` so the server records
     *   `encrypted: true, name: null` ("加密附件").
     */
    fun buildCreateUploadPayload(
        sizeBytes: Long,
        sha256Hex: String,
        filename: String?,
        mimeType: String?,
        folder: String? = null,
        onConflict: String? = "rename",
        encryptionMode: String = "none",
        encryptionNonce: String? = null,
        sourceKind: DriveTransferSourceKind? = null,
        sourceDeviceId: String? = null,
        sourceDeviceName: String? = null,
        sourcePath: String? = null,
    ): JsonObject {
        val isEncrypted = encryptionMode != "none"
        return buildJsonObject {
            put("purpose", "transfer")
            put("size_bytes", sizeBytes)
            put("sha256", sha256Hex)
            if (!isEncrypted) {
                filename?.trim()?.takeIf { it.isNotEmpty() }?.let { put("filename", it) }
                put("mime_type", mimeType?.trim()?.takeIf { it.isNotEmpty() } ?: "application/octet-stream")
                sourcePath?.trim()?.takeIf { it.isNotEmpty() }?.let { put("source_path", it) }
            }
            folder?.trim()?.takeIf { it.isNotEmpty() }?.let { put("folder", it) }
            onConflict?.trim()?.takeIf { it.isNotEmpty() }?.let { put("on_conflict", it) }
            put("encryption_mode", encryptionMode)
            if (isEncrypted) {
                encryptionNonce?.trim()?.takeIf { it.isNotEmpty() }?.let { put("encryption_nonce", it) }
            }
            sourceKind?.let { put("source_kind", it.wire) }
            sourceDeviceId?.trim()?.takeIf { it.isNotEmpty() }
                ?.take(MAX_SOURCE_DEVICE_ID_LENGTH)
                ?.let { put("source_device_id", it) }
            sourceDeviceName?.trim()?.takeIf { it.isNotEmpty() }
                ?.take(MAX_SOURCE_DEVICE_NAME_LENGTH)
                ?.let { put("source_device_name", it) }
        }
    }

    fun progressPath(fileId: String): String {
        val encoded = URLEncoder.encode(fileId, Charsets.UTF_8.name())
        return "/drive/uploads/$encoded/progress"
    }

    fun completePath(fileId: String): String {
        val encoded = URLEncoder.encode(fileId, Charsets.UTF_8.name())
        return "/drive/files/$encoded/complete"
    }

    fun downloadUrlPath(fileId: String): String {
        val encoded = URLEncoder.encode(fileId, Charsets.UTF_8.name())
        return "/drive/files/$encoded/download-url"
    }

    /**
     * Builds `DELETE /drive/files/{file_id}` path with optional `reason` (`cancelled` | `failed`)
     * and URL-encoded `error` summary truncated to 500 characters.
     */
    fun deletePath(
        fileId: String,
        reason: DriveUploadAbortReason? = null,
        error: String? = null,
    ): String {
        val encodedId = URLEncoder.encode(fileId, Charsets.UTF_8.name())
        if (reason == null) return "/drive/files/$encodedId"
        val query = StringBuilder("reason=").append(reason.wire)
        if (reason == DriveUploadAbortReason.FAILED) {
            val cleanError = error?.trim()?.take(MAX_ERROR_QUERY_LENGTH)?.takeIf { it.isNotEmpty() }
            if (cleanError != null) {
                query.append("&error=").append(URLEncoder.encode(cleanError, Charsets.UTF_8.name()))
            }
        }
        return "/drive/files/$encodedId?$query"
    }
}

/**
 * Throttled 1-second progress reporter for native Android Cloud Drive uploads
 * (mirrored 1:1 from `web-v3/lib/drive/progress-reporter.ts`):
 * - Throttles outgoing `POST /drive/uploads/{file_id}/progress` calls to at most once per [intervalMs] (default 1000ms).
 * - Drops ticks while a previous `/progress` request is still in flight (prevents slow-network request pileup).
 * - Dispatches asynchronously on [scope] so progress HTTP hiccups NEVER block or break the S3 PUT.
 * - Stops immediately upon [stop] (upload completion, failure, or cancellation).
 */
class ThrottledDriveProgressReporter(
    totalBytes: Long,
    private val scope: CoroutineScope,
    private val send: suspend (DriveProgressReportPayload) -> Unit,
    intervalMs: Long = DEFAULT_INTERVAL_MS,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val onError: (Throwable) -> Unit = {},
) {
    private val intervalMs: Long = intervalMs.coerceAtLeast(50L)
    private val totalBytes: Long = totalBytes.coerceAtLeast(0L)
    private val lock = Any()

    private val startedAt: Long = nowMs()
    private var lastEmitAt: Long = startedAt
    private var lastEmitBytes: Long = 0L
    private var latestBytes: Long = 0L
    private var latestPhase: DriveTransferProgressPhase = DriveTransferProgressPhase.UPLOADING
    private var dirty: Boolean = false
    private var inFlight: Boolean = false
    private var stopped: Boolean = false
    private var activeJob: Job? = null

    fun report(
        sentBytes: Long,
        phase: DriveTransferProgressPhase = DriveTransferProgressPhase.UPLOADING,
    ) {
        val payload = synchronized(lock) {
            if (stopped) return
            val next = sentBytes.coerceAtLeast(0L)
            if (next != latestBytes || phase != latestPhase) {
                latestBytes = maxOf(latestBytes, next)
                latestPhase = phase
                dirty = true
            }
            maybePrepareTickLocked(force = false)
        } ?: return
        dispatch(payload)
    }

    fun flush() {
        val payload = synchronized(lock) {
            if (stopped || !dirty) return
            maybePrepareTickLocked(force = true)
        } ?: return
        dispatch(payload)
    }

    fun stop() {
        val jobToCancel = synchronized(lock) {
            if (stopped) return
            stopped = true
            val job = activeJob
            activeJob = null
            job
        }
        jobToCancel?.cancel()
    }

    private fun maybePrepareTickLocked(force: Boolean): DriveProgressReportPayload? {
        if (stopped || inFlight) return null
        val now = nowMs()
        val elapsed = now - lastEmitAt
        if (!force && elapsed < intervalMs) return null
        if (!force && !dirty && latestBytes == lastEmitBytes) return null

        val clamped = if (totalBytes > 0L) {
            latestBytes.coerceIn(0L, totalBytes)
        } else {
            latestBytes.coerceAtLeast(0L)
        }
        val deltaBytes = clamped - lastEmitBytes
        val bytesPerSecond: Long? = when {
            elapsed > 0L && deltaBytes > 0L -> ((deltaBytes * 1000.0) / elapsed).roundToLong().coerceAtLeast(0L)
            now > startedAt && clamped > 0L -> ((clamped * 1000.0) / (now - startedAt)).roundToLong().coerceAtLeast(0L)
            else -> null
        }

        lastEmitAt = now
        lastEmitBytes = clamped
        dirty = false
        inFlight = true
        return DriveProgressReportPayload(
            phase = latestPhase.wire,
            transferredBytes = clamped,
            totalBytes = totalBytes,
            bytesPerSecond = bytesPerSecond,
        )
    }

    private fun dispatch(payload: DriveProgressReportPayload) {
        val job = scope.launch {
            try {
                send(payload)
            } catch (err: Throwable) {
                if (err !is CancellationException) {
                    runCatching { onError(err) }
                }
            } finally {
                synchronized(lock) {
                    inFlight = false
                    if (activeJob === coroutineContext[Job]) {
                        activeJob = null
                    }
                }
            }
        }
        synchronized(lock) {
            if (stopped) {
                job.cancel()
            } else {
                activeJob = job
            }
        }
    }

    companion object {
        const val DEFAULT_INTERVAL_MS: Long = 1000L
    }
}

/**
 * Chunked OkHttp [RequestBody] that streams [bytes] in [chunkSizeBytes] slices and invokes
 * [onBytesWritten] monotonically after each chunk so presigned S3 PUT progress can be reported live.
 */
class ProgressReportingRequestBody(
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

    companion object {
        const val DEFAULT_CHUNK_SIZE_BYTES: Int = 32 * 1024
    }
}
