package dev.agentsanywhere.v3.core.update

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

sealed class AppUpdateException(message: String, cause: Throwable? = null) : Exception(message, cause) {
    class Network(message: String, cause: Throwable? = null) : AppUpdateException(message, cause)
    class ChecksumMissing(message: String) : AppUpdateException(message)
    class ChecksumMismatch(val expected: String, val actual: String) :
        AppUpdateException("安装包完整性校验失败，请重新下载。")
    class InvalidUrl(message: String) : AppUpdateException(message)
}

data class ResolvedUpdateCandidate(
    val entry: ReleaseFeedEntry,
    val apkAssetName: String,
    val apkUrl: String?,
    val expectedSha256: String?,
)

sealed interface UpdateCheckResult {
    data object UpToDate : UpdateCheckResult
    data class UpdateAvailable(val candidate: ResolvedUpdateCandidate) : UpdateCheckResult
}

/**
 * Pure JVM update feed fetcher and streaming SHA-256-verified APK downloader.
 * Zero Android dependencies so every network/hash/cancellation branch is unit-tested with MockWebServer.
 */
class AppUpdateClient(
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val atomUrl: String = GitHubReleaseFeed.DEFAULT_ATOM_URL,
    private val downloadBaseUrl: String = GitHubReleaseFeed.DEFAULT_DOWNLOAD_BASE_URL,
    private val releasesWebUrl: String = GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL,
    private val allowInsecureLocalhost: Boolean = false,
) {
    suspend fun checkForUpdate(
        currentVersion: String,
        allowPrerelease: Boolean,
        requireDirectApkAsset: Boolean,
    ): UpdateCheckResult = withContext(Dispatchers.Default) {
        val xml = fetchText(atomUrl)
        val entries = GitHubReleaseFeed.parseReleasesAtom(xml, releasesWebUrl = releasesWebUrl)
        val candidates = GitHubReleaseFeed.rankCandidateUpdates(
            entries = entries,
            currentVersion = currentVersion,
            allowPrerelease = allowPrerelease,
        )
        if (candidates.isEmpty()) return@withContext UpdateCheckResult.UpToDate

        if (!requireDirectApkAsset) {
            val best = candidates.first()
            return@withContext UpdateCheckResult.UpdateAvailable(
                ResolvedUpdateCandidate(
                    entry = best,
                    apkAssetName = GitHubReleaseFeed.apkAssetName(best.version),
                    apkUrl = null,
                    expectedSha256 = null,
                ),
            )
        }

        // For direct APK installs, verify that `SHA256SUMS.txt` exists and lists the Android APK
        // so we never advertise a release whose Android build is missing or still uploading.
        var lastChecksumError: Throwable? = null
        for (entry in candidates.take(MAX_RELEASE_CANDIDATES_TO_PROBE)) {
            val assetName = GitHubReleaseFeed.apkAssetName(entry.version)
            val sumsUrl = GitHubReleaseFeed.sha256SumsUrl(entry.tag, downloadBaseUrl = downloadBaseUrl)
            val sumsText = try {
                fetchTextOrNullOn404(sumsUrl)
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                lastChecksumError = err
                continue
            }
            if (sumsText == null) continue
            val sums = GitHubReleaseFeed.parseSha256Sums(sumsText)
            val expectedHash = sums[assetName]
            if (expectedHash != null) {
                return@withContext UpdateCheckResult.UpdateAvailable(
                    ResolvedUpdateCandidate(
                        entry = entry,
                        apkAssetName = assetName,
                        apkUrl = GitHubReleaseFeed.apkDownloadUrl(entry.tag, entry.version, downloadBaseUrl = downloadBaseUrl),
                        expectedSha256 = expectedHash,
                    ),
                )
            }
        }
        if (lastChecksumError != null) {
            throw lastChecksumError
        }
        UpdateCheckResult.UpToDate
    }

    /**
     * Streams [downloadUrl] to a `.part` sibling of [targetFile], computes SHA-256 on the fly,
     * validates against [expectedSha256], and atomically moves into [targetFile].
     * Cancelling the coroutine aborts the HTTP call immediately and removes the partial file.
     */
    suspend fun downloadAndVerifyApk(
        downloadUrl: String,
        expectedSha256: String,
        targetFile: File,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit = { _, _, _ -> },
    ): File = withContext(Dispatchers.IO) {
        validateUpdateUrl(downloadUrl)
        val normalizedExpected = expectedSha256.trim().lowercase()
        if (normalizedExpected.length != 64 || !normalizedExpected.all { it in '0'..'9' || it in 'a'..'f' }) {
            throw AppUpdateException.ChecksumMissing("缺少有效的 SHA-256 校验值。")
        }

        // Reuse already-downloaded APK if its SHA-256 matches exactly.
        if (targetFile.isFile && targetFile.length() > 0L) {
            val existingHash = computeFileSha256(targetFile)
            if (existingHash.equals(normalizedExpected, ignoreCase = true)) {
                val len = targetFile.length()
                onProgress(len, len, null)
                return@withContext targetFile
            }
            runCatching { targetFile.delete() }
        }

        targetFile.parentFile?.mkdirs()
        val partFile = File(targetFile.parentFile, "${targetFile.name}.part")
        runCatching { partFile.delete() }

        val req = Request.Builder()
            .url(downloadUrl)
            .header("Accept", "application/vnd.android.package-archive, application/octet-stream, */*")
            .header("User-Agent", USER_AGENT)
            .get()
            .build()

        val call = httpClient.newCall(req)
        val cancelHandle = coroutineContext[Job]?.invokeOnCompletion { cause ->
            if (cause is CancellationException) {
                call.cancel()
            }
        }
        try {
            val response = call.awaitResponse()
            response.use { resp ->
                if (!resp.isSuccessful) {
                    throw AppUpdateException.Network("下载失败（HTTP ${resp.code}）")
                }
                val body = resp.body
                val contentType = resp.header("Content-Type").orEmpty().lowercase()
                if (contentType.contains("text/html")) {
                    throw AppUpdateException.Network("下载链接返回了非安装包内容")
                }
                val totalBytes = body.contentLength().takeIf { it > 0L }
                val digest = MessageDigest.getInstance("SHA-256")
                val buffer = ByteArray(32 * 1024)
                var downloaded = 0L
                val startedAtMs = System.currentTimeMillis()
                var lastEmitMs = 0L

                body.byteStream().use { input ->
                    FileOutputStream(partFile).use { output ->
                        while (true) {
                            coroutineContext.ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            downloaded += read
                            val now = System.currentTimeMillis()
                            if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS || (totalBytes != null && downloaded >= totalBytes)) {
                                lastEmitMs = now
                                val elapsedMs = (now - startedAtMs).coerceAtLeast(1L)
                                val bps = if (elapsedMs >= 200L) (downloaded * 1000L) / elapsedMs else null
                                onProgress(downloaded, totalBytes, bps)
                            }
                        }
                        output.fd.sync()
                    }
                }

                coroutineContext.ensureActive()
                if (downloaded <= 0L) {
                    throw AppUpdateException.Network("下载的安装包为空")
                }

                val actualHex = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actualHex.equals(normalizedExpected, ignoreCase = true)) {
                    runCatching { partFile.delete() }
                    throw AppUpdateException.ChecksumMismatch(expected = normalizedExpected, actual = actualHex)
                }

                if (targetFile.exists()) targetFile.delete()
                if (!partFile.renameTo(targetFile)) {
                    partFile.copyTo(targetFile, overwrite = true)
                    partFile.delete()
                }
                val finalSize = targetFile.length()
                onProgress(finalSize, finalSize, null)
                targetFile
            }
        } catch (err: CancellationException) {
            call.cancel()
            runCatching { partFile.delete() }
            throw err
        } catch (err: AppUpdateException) {
            runCatching { partFile.delete() }
            throw err
        } catch (err: Throwable) {
            runCatching { partFile.delete() }
            if (coroutineContext[Job]?.isCancelled == true) {
                throw CancellationException("Download cancelled", err)
            }
            throw AppUpdateException.Network(err.message ?: "下载安装包时发生网络错误", err)
        } finally {
            cancelHandle?.dispose()
        }
    }

    private suspend fun fetchText(url: String): String = withContext(Dispatchers.IO) {
        validateUpdateUrl(url)
        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/atom+xml, text/plain, */*")
            .header("User-Agent", USER_AGENT)
            .get()
            .build()
        try {
            httpClient.newCall(req).awaitResponse().use { resp ->
                if (!resp.isSuccessful) {
                    throw AppUpdateException.Network("检查更新失败（HTTP ${resp.code}）")
                }
                resp.body.string()
            }
        } catch (err: CancellationException) {
            throw err
        } catch (err: AppUpdateException) {
            throw err
        } catch (err: Throwable) {
            throw AppUpdateException.Network(err.message ?: "无法连接到更新服务", err)
        }
    }

    private suspend fun fetchTextOrNullOn404(url: String): String? = withContext(Dispatchers.IO) {
        validateUpdateUrl(url)
        val req = Request.Builder()
            .url(url)
            .header("Accept", "text/plain, */*")
            .header("User-Agent", USER_AGENT)
            .get()
            .build()
        try {
            httpClient.newCall(req).awaitResponse().use { resp ->
                if (resp.code == 404) return@withContext null
                if (!resp.isSuccessful) {
                    throw AppUpdateException.Network("获取校验信息失败（HTTP ${resp.code}）")
                }
                resp.body.string()
            }
        } catch (err: CancellationException) {
            throw err
        } catch (err: AppUpdateException) {
            throw err
        } catch (err: Throwable) {
            throw AppUpdateException.Network(err.message ?: "无法获取安装包校验信息", err)
        }
    }

    private fun validateUpdateUrl(raw: String) {
        val uri = runCatching { URI(raw) }.getOrNull()
            ?: throw AppUpdateException.InvalidUrl("更新地址无效")
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase().orEmpty()
        val isLocal = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        if (scheme == "https") return
        if (scheme == "http" && allowInsecureLocalhost && isLocal) return
        throw AppUpdateException.InvalidUrl("仅允许通过 HTTPS 获取更新")
    }

    private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) cont.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    if (cont.isActive) {
                        cont.resume(response)
                    } else {
                        response.close()
                    }
                }
            },
        )
    }

    companion object {
        const val USER_AGENT = "AgentsAnywhere-Android/3"
        private const val MAX_RELEASE_CANDIDATES_TO_PROBE = 5
        private const val PROGRESS_EMIT_INTERVAL_MS = 180L

        fun computeFileSha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(32 * 1024)
            file.inputStream().use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    digest.update(buf, 0, n)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }
}
