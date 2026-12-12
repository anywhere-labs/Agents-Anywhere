package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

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
 * Symmetric attachment transfer matching unified v3 10 MiB boundary (mirrored from iOS `AttachmentTransfer.swift`):
 * - `<= 10 MiB`: inline over device tunnel via `aa.v3.Device/save_attachment`.
 * - `> 10 MiB`: presigned Cloud Drive PUT to `/Transfers` + `aa.v3.Device/fetch_drive_file`
 *   (encrypted devices seal locally with one-time AES-256-GCM; key & IV travel ONLY over Noise_IK).
 */
class AttachmentTransferService(
    private val auth: AuthSession,
    private val tunnels: DeviceTunnelPool,
    private val inlineMaxBytes: Int = DEFAULT_INLINE_MAX_BYTES,
    private val httpClient: OkHttpClient = ControlHttpClient.defaultOkHttpClient(),
) {
    suspend fun upload(
        input: AttachmentUploadInput,
        deviceId: String,
        sessionId: String? = null,
        cwd: String? = null,
    ): UploadedAttachmentRef {
        if (input.data.size <= inlineMaxBytes) {
            val saved = tunnels.withDeviceClient(deviceId) { device ->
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

        val encrypted = tunnels.requiresE2ee(deviceId)
        val uploadBytes: ByteArray
        val uploadSha: String
        val keyB64: String?
        val ivB64: String?
        val uploadName: String
        if (encrypted) {
            val sealed = AttachmentCrypto.sealOneTime(input.data)
            uploadBytes = sealed.ciphertextAndTag
            uploadSha = sealed.sha256Hex
            keyB64 = sealed.keyBase64Url
            ivB64 = sealed.ivBase64Url
            uploadName = "enc_${UUID.randomUUID().toString().replace("-", "").take(12)}.bin"
        } else {
            uploadBytes = input.data
            uploadSha = AttachmentCrypto.sha256Hex(input.data)
            keyB64 = null
            ivB64 = null
            uploadName = input.filename
        }

        val createPayload = buildJsonObject {
            put("purpose", "transfer")
            put("size_bytes", uploadBytes.size)
            put("sha256", uploadSha)
            put("filename", uploadName)
            put("mime_type", if (encrypted) "application/octet-stream" else (input.mimeType ?: "application/octet-stream"))
            put("folder", "/Transfers")
            put("on_conflict", "rename")
            put("encryption_mode", if (encrypted) "e2ee" else "none")
        }.toString().toByteArray(Charsets.UTF_8)

        val createResp = auth.proxyAuthenticatedHttp(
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
        val putHeaders = uploadObj?.get("headers").asObj?.mapNotNull { (k, v) -> v.str?.let { k to it } }?.toMap().orEmpty()

        val etag = presignedPut(putUrl, putHeaders, uploadBytes)
        val completeBody = buildJsonObject { etag?.let { put("etag", it) } }.toString().toByteArray(Charsets.UTF_8)
        val completeResp = auth.proxyAuthenticatedHttp(
            method = "POST",
            relativePath = "/drive/files/$fileId/complete",
            headers = mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
            body = completeBody,
        )
        if (completeResp.status !in 200..299) {
            throw ControlHttpException(completeResp.status, "drive_upload_complete", "确认云盘上传失败")
        }

        val dlResp = auth.proxyAuthenticatedHttp(
            method = "GET",
            relativePath = "/drive/files/$fileId/download-url",
            headers = mapOf("Accept" to "application/json"),
        )
        if (dlResp.status !in 200..299) {
            throw ControlHttpException(dlResp.status, "drive_download_url", "获取云盘下载链接失败")
        }
        val dlUrl = AAJson.parseToJsonElement(dlResp.body.toString(Charsets.UTF_8))
            .asObj?.get("download").asObj?.get("url").str
            ?: throw ControlHttpException(500, "invalid_json", "缺少下载 URL")

        val saved = tunnels.withDeviceClient(deviceId) { device ->
            device.fetchDriveFile(
                downloadUrl = dlUrl,
                filename = input.filename,
                sha256Hex = uploadSha,
                aesGcmKeyBase64url = keyB64,
                ivBase64url = ivB64,
            )
        }
        return UploadedAttachmentRef(
            path = saved.path,
            name = input.filename,
            mimeType = input.mimeType,
            sizeBytes = saved.sizeBytes,
        )
    }

    /** Uploads a local file directly into a Cloud Drive folder (1:1 iOS `uploadToDriveFolder`). */
    suspend fun uploadToDriveFolder(
        filename: String,
        mimeType: String?,
        data: ByteArray,
        folder: String,
    ): String {
        val cleanFolder = folder.trim().ifEmpty { "/" }.let { if (it.startsWith("/")) it else "/$it" }
        val sha = AttachmentCrypto.sha256Hex(data)
        val createPayload = buildJsonObject {
            put("purpose", "drive")
            put("size_bytes", data.size)
            put("sha256", sha)
            put("filename", filename)
            put("mime_type", mimeType ?: "application/octet-stream")
            put("folder", cleanFolder)
            put("on_conflict", "rename")
            put("encryption_mode", "none")
        }.toString().toByteArray(Charsets.UTF_8)

        val createResp = auth.proxyAuthenticatedHttp(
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
        val putHeaders = uploadObj?.get("headers").asObj?.mapNotNull { (k, v) -> v.str?.let { k to it } }?.toMap().orEmpty()

        val etag = presignedPut(putUrl, putHeaders, data)
        val completeBody = buildJsonObject { etag?.let { put("etag", it) } }.toString().toByteArray(Charsets.UTF_8)
        val completeResp = auth.proxyAuthenticatedHttp(
            method = "POST",
            relativePath = "/drive/files/$fileId/complete",
            headers = mapOf("Content-Type" to "application/json", "Accept" to "application/json"),
            body = completeBody,
        )
        if (completeResp.status !in 200..299) {
            throw ControlHttpException(completeResp.status, "drive_upload_complete", "确认云盘上传失败")
        }
        return fileId
    }

    private suspend fun presignedPut(url: String, headers: Map<String, String>, bytes: ByteArray): String? =
        withContext(Dispatchers.IO) {
            val reqBuilder = Request.Builder().url(url)
            headers.forEach { (k, v) -> reqBuilder.header(k, v) }
            val ct = headers.entries.firstOrNull { it.key.equals("Content-Type", ignoreCase = true) }
                ?.value?.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
            reqBuilder.put(bytes.toRequestBody(ct))
            httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw ControlHttpException(resp.code, "presigned_put_failed", "云盘直传文件失败 (${resp.code})")
                }
                resp.header("ETag")
            }
        }

    companion object {
        const val DEFAULT_INLINE_MAX_BYTES = 10 * 1024 * 1024
    }
}
