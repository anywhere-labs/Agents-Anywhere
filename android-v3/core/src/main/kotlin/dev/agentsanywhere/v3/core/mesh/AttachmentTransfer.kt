package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.coroutineContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class AttachmentUploadInput(
    val filename: String,
    val mimeType: String? = null,
    val data: ByteArray,
)

data class UploadedAttachmentRef(
    val path: String,
    val name: String,
    val mimeType: String?,
    val sizeBytes: Long,
) {
    fun toAapContentPart(): AapContentPart =
        AapContentPart.attachment(path = path, mediaType = mimeType, name = name, sizeBytes = sizeBytes)
}

data class SealedAttachmentPayload(
    val ciphertextAndTag: ByteArray,
    val keyBase64Url: String,
    val ivBase64Url: String,
    val sha256Hex: String,
)

/** Minimal authenticated control-plane HTTP port for Cloud Drive transfers (injectable for unit tests). */
fun interface DriveControlHttpTransport {
    suspend fun proxyAuthenticatedHttp(
        method: String,
        relativePath: String,
        headers: Map<String, String>,
        body: ByteArray?,
    ): ProxiedHttpResponse
}

/** One-time 256-bit AES-GCM sealing matching `connector-v3`'s `fetchDriveFile` (`ciphertext || 16-byte tag`). */
object AttachmentCrypto {
    private val rng = SecureRandom()

    fun sha256Hex(data: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

    fun sealOneTime(plaintext: ByteArray): SealedAttachmentPayload {
        val key = ByteArray(32).also(rng::nextBytes)
        val iv = ByteArray(12).also(rng::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        val sealed = cipher.doFinal(plaintext)
        return SealedAttachmentPayload(
            ciphertextAndTag = sealed,
            keyBase64Url = Base64Url.encode(key),
            ivBase64Url = Base64Url.encode(iv),
            sha256Hex = sha256Hex(sealed),
        )
    }

    fun openOneTime(ciphertextAndTag: ByteArray, keyBase64Url: String, ivBase64Url: String): ByteArray {
        val key = Base64Url.decode(keyBase64Url)
        val iv = Base64Url.decode(ivBase64Url)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertextAndTag)
    }
}

/**
 * Symmetric attachment transfer matching unified v3 10 MiB boundary (mirrored from iOS & Web v3 PR #1070):
 * - `<= 10 MiB`: inline over device tunnel via `aa.v3.Device/save_attachment`.
 * - `> 10 MiB`: presigned Cloud Drive PUT to `/Transfers` with 1-second progress reporting +
 *   `aa.v3.Device/fetch_drive_file` (encrypted devices seal locally with one-time AES-256-GCM using
 *   `encryption_mode = "ephemeral_key"` and omit plaintext `filename`/`mime_type`/`source_path`;
 *   key & IV travel ONLY over Noise_IK).
 * - Direct Cloud Drive uploads (`uploadToDriveFolder`): tagged `source_kind = "mobile"` with 1-second
 *   progress reporting and failure/cancellation cleanup via `DELETE /drive/files/{file_id}?reason=...`.
 */
class AttachmentTransferService(
    private val controlHttp: DriveControlHttpTransport,
    private val tunnels: DeviceTunnelPool?,
    private val inlineMaxBytes: Int = DEFAULT_INLINE_MAX_BYTES,
    private val httpClient: OkHttpClient = ControlHttpClient.defaultOkHttpClient(),
    private val progressScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val progressIntervalMs: Long = ThrottledDriveProgressReporter.DEFAULT_INTERVAL_MS,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val chunkSizeBytes: Int = ProgressReportingRequestBody.DEFAULT_CHUNK_SIZE_BYTES,
    private val onProgressError: (Throwable) -> Unit = {},
) {
    constructor(
        auth: AuthSession,
        tunnels: DeviceTunnelPool,
        inlineMaxBytes: Int = DEFAULT_INLINE_MAX_BYTES,
        httpClient: OkHttpClient = ControlHttpClient.defaultOkHttpClient(),
        onProgressError: (Throwable) -> Unit = {},
    ) : this(
        controlHttp = DriveControlHttpTransport { method, relativePath, headers, body ->
            auth.proxyAuthenticatedHttp(method, relativePath, headers, body)
        },
        tunnels = tunnels,
        inlineMaxBytes = inlineMaxBytes,
        httpClient = httpClient,
        onProgressError = onProgressError,
    )

    suspend fun upload(
        input: AttachmentUploadInput,
        deviceId: String,
        sessionId: String? = null,
        cwd: String? = null,
        sourceDeviceName: String? = null,
        onUploadProgress: ((sentBytes: Long, totalBytes: Long) -> Unit)? = null,
    ): UploadedAttachmentRef {
        val pool = requireNotNull(tunnels) { "DeviceTunnelPool is required for device attachment uploads" }
        if (input.data.size <= inlineMaxBytes) {
            val saved = pool.withDeviceClient(deviceId) { device ->
                device.saveAttachment(
                    filename = input.filename,
                    dataBase64 = Base64.getEncoder().encodeToString(input.data),
                    sessionId = sessionId,
                    cwd = cwd,
                )
            }
            return UploadedAttachmentRef(
                path = saved.path,
                name = input.filename,
                mimeType = input.mimeType,
                sizeBytes = saved.sizeBytes,
            )
        }

        val encrypted = pool.requiresE2ee(deviceId)
        val uploadBytes: ByteArray
        val uploadSha: String
        val keyB64: String?
        val ivB64: String?
        if (encrypted) {
            val sealed = AttachmentCrypto.sealOneTime(input.data)
            uploadBytes = sealed.ciphertextAndTag
            uploadSha = sealed.sha256Hex
            keyB64 = sealed.keyBase64Url
            ivB64 = sealed.ivBase64Url
        } else {
            uploadBytes = input.data
            uploadSha = AttachmentCrypto.sha256Hex(input.data)
            keyB64 = null
            ivB64 = null
        }

        val createPayload = DriveUploadProtocol.buildCreateUploadPayload(
            sizeBytes = uploadBytes.size.toLong(),
            sha256Hex = uploadSha,
            filename = if (encrypted) null else input.filename,
            mimeType = if (encrypted) null else (input.mimeType ?: "application/octet-stream"),
            folder = "/Transfers",
            onConflict = "rename",
            encryptionMode = if (encrypted) "ephemeral_key" else "none",
            encryptionNonce = ivB64,
            sourceKind = DriveTransferSourceKind.ATTACHMENT,
            sourceDeviceId = deviceId,
            sourceDeviceName = sourceDeviceName,
        ).toString().toByteArray(Charsets.UTF_8)

        val (fileId, putUrl, putHeaders) = initDriveUpload(createPayload)
        val reporter = newProgressReporter(fileId = fileId, totalBytes = uploadBytes.size.toLong())
        val dlUrl: String
        try {
            val etag = presignedPut(putUrl, putHeaders, uploadBytes) { sent ->
                onUploadProgress?.invoke(sent, uploadBytes.size.toLong())
                reporter.report(sent, DriveTransferProgressPhase.UPLOADING)
            }
            reporter.stop()
            coroutineContext.ensureActive()
            completeDriveUpload(fileId, etag)
            dlUrl = fetchDownloadUrl(fileId)
        } catch (err: Throwable) {
            reporter.stop()
            cleanupAbortedUpload(fileId, err)
            throw err
        }

        return try {
            val saved = pool.withDeviceClient(deviceId) { device ->
                device.fetchDriveFile(
                    downloadUrl = dlUrl,
                    filename = input.filename,
                    sha256Hex = uploadSha,
                    aesGcmKeyBase64url = keyB64,
                    ivBase64url = ivB64,
                )
            }
            UploadedAttachmentRef(
                path = saved.path,
                name = input.filename,
                mimeType = input.mimeType,
                sizeBytes = saved.sizeBytes,
            )
        } catch (err: Throwable) {
            cleanupAbortedUpload(fileId, err)
            throw err
        }
    }

    /** Uploads a local file directly into a Cloud Drive folder (PR #1070 unified transfers + 1s progress). */
    suspend fun uploadToDriveFolder(
        filename: String,
        mimeType: String?,
        data: ByteArray,
        folder: String,
        onUploadProgress: ((sentBytes: Long, totalBytes: Long) -> Unit)? = null,
    ): String {
        val cleanFolder = folder.trim().ifEmpty { "/" }.let { if (it.startsWith("/")) it else "/$it" }
        val sha = AttachmentCrypto.sha256Hex(data)
        val createPayload = DriveUploadProtocol.buildCreateUploadPayload(
            sizeBytes = data.size.toLong(),
            sha256Hex = sha,
            filename = filename,
            mimeType = mimeType ?: "application/octet-stream",
            folder = cleanFolder,
            onConflict = "rename",
            encryptionMode = "none",
            sourceKind = DriveTransferSourceKind.MOBILE,
        ).toString().toByteArray(Charsets.UTF_8)

        val (fileId, putUrl, putHeaders) = initDriveUpload(createPayload)
        val reporter = newProgressReporter(fileId = fileId, totalBytes = data.size.toLong())
        try {
            val etag = presignedPut(putUrl, putHeaders, data) { sent ->
                onUploadProgress?.invoke(sent, data.size.toLong())
                reporter.report(sent, DriveTransferProgressPhase.UPLOADING)
            }
            reporter.stop()
            coroutineContext.ensureActive()
            completeDriveUpload(fileId, etag)
            return fileId
        } catch (err: Throwable) {
            reporter.stop()
            cleanupAbortedUpload(fileId, err)
            throw err
        }
    }

    private data class InitUploadTarget(
        val fileId: String,
        val putUrl: String,
        val putHeaders: Map<String, String>,
    )

    private suspend fun initDriveUpload(createPayload: ByteArray): InitUploadTarget {
        val createResp = controlHttp.proxyAuthenticatedHttp(
            method = "POST",
            relativePath = "/drive/uploads",
            headers = mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
            body = createPayload,
        )
        if (createResp.status !in 200..299) {
            throw ControlHttpException(createResp.status, "drive_upload_init", "申请云盘上传地址失败")
        }
        val createdObj = AAJson.parseToJsonElement(createResp.body.toString(Charsets.UTF_8)).asObj
        val fileId = createdObj?.get("file").asObj?.get("id").str
            ?: throw ControlHttpException(500, "invalid_json", "缺少云盘文件 ID")
        val uploadObj = createdObj?.get("upload").asObj
        val putUrl = uploadObj?.get("url").str
            ?: throw ControlHttpException(500, "invalid_json", "缺少上传 URL")
        val putHeaders = uploadObj?.get("headers").asObj
            ?.mapNotNull { (k, v) -> v.str?.let { k to it } }
            ?.toMap()
            .orEmpty()
        return InitUploadTarget(fileId = fileId, putUrl = putUrl, putHeaders = putHeaders)
    }

    private suspend fun completeDriveUpload(fileId: String, etag: String?) {
        val completeBody = buildJsonObject { etag?.let { put("etag", it) } }.toString().toByteArray(Charsets.UTF_8)
        val completeResp = controlHttp.proxyAuthenticatedHttp(
            method = "POST",
            relativePath = DriveUploadProtocol.completePath(fileId),
            headers = mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
            body = completeBody,
        )
        if (completeResp.status !in 200..299) {
            throw ControlHttpException(completeResp.status, "drive_upload_complete", "确认云盘上传失败")
        }
    }

    private suspend fun fetchDownloadUrl(fileId: String): String {
        val dlResp = controlHttp.proxyAuthenticatedHttp(
            method = "GET",
            relativePath = DriveUploadProtocol.downloadUrlPath(fileId),
            headers = mapOf("Accept" to "application/json"),
            body = null,
        )
        if (dlResp.status !in 200..299) {
            throw ControlHttpException(dlResp.status, "drive_download_url", "获取云盘下载链接失败")
        }
        return AAJson.parseToJsonElement(dlResp.body.toString(Charsets.UTF_8))
            .asObj?.get("download").asObj?.get("url").str
            ?: throw ControlHttpException(500, "invalid_json", "缺少下载 URL")
    }

    private fun newProgressReporter(fileId: String, totalBytes: Long): ThrottledDriveProgressReporter =
        ThrottledDriveProgressReporter(
            totalBytes = totalBytes,
            scope = progressScope,
            intervalMs = progressIntervalMs,
            nowMs = nowMs,
            onError = onProgressError,
            send = { payload ->
                controlHttp.proxyAuthenticatedHttp(
                    method = "POST",
                    relativePath = DriveUploadProtocol.progressPath(fileId),
                    headers = mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
                    body = payload.encodeJson(),
                )
            },
        )

    /**
     * Best-effort cleanup of a pending upload reservation using `NonCancellable` so coroutine cancellation
     * still delivers `DELETE /drive/files/{file_id}?reason=cancelled` (or `reason=failed&error=...`).
     */
    private suspend fun cleanupAbortedUpload(fileId: String, err: Throwable) {
        val cancelled = err is CancellationException
        val reason = if (cancelled) DriveUploadAbortReason.CANCELLED else DriveUploadAbortReason.FAILED
        val errorSummary = if (cancelled) null else err.message?.takeIf { it.isNotBlank() } ?: err::class.simpleName
        val deletePath = DriveUploadProtocol.deletePath(fileId = fileId, reason = reason, error = errorSummary)
        withContext(NonCancellable) {
            runCatching {
                controlHttp.proxyAuthenticatedHttp(
                    method = "DELETE",
                    relativePath = deletePath,
                    headers = mapOf("Accept" to "application/json"),
                    body = null,
                )
            }
        }
    }

    private suspend fun presignedPut(
        url: String,
        headers: Map<String, String>,
        bytes: ByteArray,
        onBytesWritten: (Long) -> Unit,
    ): String? = withContext(Dispatchers.IO) {
        val reqBuilder = Request.Builder().url(url)
        headers.forEach { (k, v) ->
            if (!k.equals("Content-Length", ignoreCase = true)) {
                reqBuilder.header(k, v)
            }
        }
        val ct = headers.entries.firstOrNull { it.key.equals("Content-Type", ignoreCase = true) }
            ?.value?.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
        reqBuilder.put(
            ProgressReportingRequestBody(
                bytes = bytes,
                mediaType = ct,
                chunkSizeBytes = chunkSizeBytes,
                onBytesWritten = onBytesWritten,
            ),
        )
        val call = httpClient.newCall(reqBuilder.build())
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (cont.isActive) cont.resumeWithException(e)
                    }

                    override fun onResponse(call: Call, response: Response) {
                        response.use { resp ->
                            if (!resp.isSuccessful) {
                                if (cont.isActive) {
                                    cont.resumeWithException(
                                        ControlHttpException(
                                            resp.code,
                                            "presigned_put_failed",
                                            "云盘直传文件失败 (${resp.code})",
                                        ),
                                    )
                                }
                                return
                            }
                            if (cont.isActive) cont.resume(resp.header("ETag"))
                        }
                    }
                },
            )
        }
    }

    companion object {
        const val DEFAULT_INLINE_MAX_BYTES = 10 * 1024 * 1024
    }
}
