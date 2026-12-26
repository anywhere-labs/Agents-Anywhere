package dev.agentsanywhere.v3.platform

import android.app.Application
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.update.ApkDownloadResult
import dev.agentsanywhere.v3.core.update.ApkPackageDownloader
import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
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
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Android platform driver for [ApkPackageDownloader]:
 * - Streams APK payloads via OkHttp into a unique per-attempt `.part` sibling file.
 * - Computes SHA-256 on the fly and atomically moves verified payloads into place.
 * - Immediately cancels active OkHttp socket reads on coroutine cancellation or `scope.onAbort`,
 *   cleaning up ONLY the cancelled attempt's `.part` file.
 * - Delegates package/certificate verification and stale-APK cleanup to [AppUpdateManager].
 */
class AndroidApkDownloader(
    private val httpClient: OkHttpClient,
    private val clock: ClockService,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val allowInsecureLocalhost: Boolean = false,
    private val targetFileForVersion: (version: String) -> File,
    private val signatureVerifier: suspend (File) -> ApkSignatureVerdict = { ApkSignatureVerdict.Valid },
    private val staleApkCleaner: suspend (currentVersion: String, keepFile: File) -> Unit = { _, _ -> },
) : ApkPackageDownloader {

    override suspend fun downloadAndVerify(
        version: String,
        downloadUrl: String,
        expectedSha256: String,
        scope: Scope?,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit,
    ): ApkDownloadResult {
        val targetFile = targetFileForVersion(version)
        val saved = downloadAndVerifyFile(
            downloadUrl = downloadUrl,
            expectedSha256 = expectedSha256,
            targetFile = targetFile,
            scope = scope,
            onProgress = onProgress,
        )
        return ApkDownloadResult(localPath = saved.absolutePath, byteSize = saved.length())
    }

    override suspend fun verifyExistingCached(
        version: String,
        expectedSha256: String,
    ): ApkDownloadResult? = withContext(ioDispatcher) {
        val candidateFile = targetFileForVersion(version)
        if (!candidateFile.isFile || candidateFile.length() <= 0L) return@withContext null
        val hashMatches = runCatching {
            computeFileSha256(candidateFile).equals(expectedSha256.trim(), ignoreCase = true)
        }.getOrDefault(false)
        if (!hashMatches) {
            runCatching { candidateFile.delete() }
            return@withContext null
        }
        when (signatureVerifier(candidateFile)) {
            ApkSignatureVerdict.Valid -> ApkDownloadResult(
                localPath = candidateFile.absolutePath,
                byteSize = candidateFile.length(),
            )

            is ApkSignatureVerdict.Invalid -> {
                runCatching { candidateFile.delete() }
                null
            }
        }
    }

    override suspend fun verifySignature(packagePath: String): ApkSignatureVerdict =
        signatureVerifier(File(packagePath))

    override suspend fun deletePackage(packagePath: String) {
        withContext(ioDispatcher) {
            runCatching { File(packagePath).delete() }
        }
    }

    override suspend fun cleanupAfterReady(currentVersion: String, keepPath: String) {
        staleApkCleaner(currentVersion, File(keepPath))
    }

    suspend fun downloadAndVerifyFile(
        downloadUrl: String,
        expectedSha256: String,
        targetFile: File,
        scope: Scope? = null,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit = { _, _, _ -> },
    ): File = withContext(ioDispatcher) {
        if (scope?.isDisposed == true) {
            throw CancellationException("Download scope is disposed")
        }
        AppUpdateClient.validateUpdateUrl(downloadUrl, allowInsecureLocalhost = allowInsecureLocalhost)
        val normalizedExpected = AppUpdateClient.validateExpectedSha256(expectedSha256)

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
        val attemptToken = UUID.randomUUID().toString().replace("-", "")
        val partFile = File(targetFile.parentFile, "${targetFile.name}.$attemptToken.part")
        runCatching { partFile.delete() }

        val req = Request.Builder()
            .url(downloadUrl)
            .header("Accept", "application/vnd.android.package-archive, application/octet-stream, */*")
            .header("User-Agent", AppUpdateClient.USER_AGENT)
            .get()
            .build()

        val call = httpClient.newCall(req)
        val abortedByScope = AtomicBoolean(false)
        val detachAbort = scope?.onAbort {
            abortedByScope.set(true)
            call.cancel()
        }
        try {
            if (abortedByScope.get() || scope?.isDisposed == true) {
                call.cancel()
                throw CancellationException("Download scope was disposed")
            }
            withCancellableCall(call) {
                coroutineContext.ensureActive()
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
                    val startedAtMs = clock.monotonicMs()
                    var hasEmittedProgress = false
                    var lastEmitMs = startedAtMs

                    body.byteStream().use { input ->
                        FileOutputStream(partFile).use { output ->
                            while (true) {
                                coroutineContext.ensureActive()
                                if (abortedByScope.get() || scope?.isDisposed == true) {
                                    throw CancellationException("Download scope was disposed")
                                }
                                val read = input.read(buffer)
                                if (read < 0) break
                                if (read == 0) continue
                                coroutineContext.ensureActive()
                                output.write(buffer, 0, read)
                                digest.update(buffer, 0, read)
                                downloaded += read
                                val now = clock.monotonicMs()
                                if (
                                    !hasEmittedProgress ||
                                    now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS ||
                                    (totalBytes != null && downloaded >= totalBytes)
                                ) {
                                    hasEmittedProgress = true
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
                    if (abortedByScope.get() || scope?.isDisposed == true) {
                        throw CancellationException("Download scope was disposed")
                    }
                    if (downloaded <= 0L) {
                        throw AppUpdateException.Network("下载的安装包为空")
                    }

                    val actualHex = digest.digest().joinToString("") { "%02x".format(it) }
                    if (!actualHex.equals(normalizedExpected, ignoreCase = true)) {
                        runCatching { partFile.delete() }
                        throw AppUpdateException.ChecksumMismatch(expected = normalizedExpected, actual = actualHex)
                    }

                    coroutineContext.ensureActive()
                    movePartFileIntoTarget(partFile, targetFile)
                    val finalSize = targetFile.length()
                    onProgress(finalSize, finalSize, null)
                    targetFile
                }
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
            if (
                abortedByScope.get() ||
                scope?.isDisposed == true ||
                !coroutineContext.isActive ||
                coroutineContext[Job]?.isCancelled == true
            ) {
                throw CancellationException("Download cancelled", err)
            }
            throw AppUpdateException.Network(err.message ?: "下载安装包时发生网络错误", err)
        } finally {
            detachAbort?.invoke()
            if (partFile.exists()) {
                runCatching { partFile.delete() }
            }
        }
    }

    private suspend inline fun <T> withCancellableCall(
        call: Call,
        crossinline block: suspend () -> T,
    ): T = coroutineScope {
        val completed = AtomicBoolean(false)
        val watcher = launch(Dispatchers.Unconfined) {
            suspendCancellableCoroutine<Unit> { cont ->
                cont.invokeOnCancellation {
                    if (!completed.get()) {
                        call.cancel()
                    }
                }
            }
        }
        try {
            block()
        } finally {
            completed.set(true)
            watcher.cancel()
        }
    }

    private fun movePartFileIntoTarget(partFile: File, targetFile: File) {
        val moved = runCatching {
            Files.move(
                partFile.toPath(),
                targetFile.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            true
        }.getOrDefault(false)
        if (!moved) {
            if (targetFile.exists()) targetFile.delete()
            if (!partFile.renameTo(targetFile)) {
                partFile.copyTo(targetFile, overwrite = true)
                partFile.delete()
            }
        }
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
        private const val PROGRESS_EMIT_INTERVAL_MS = 180L

        fun forApplication(
            app: Application,
            httpClient: OkHttpClient,
            clock: ClockService,
            ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        ): AndroidApkDownloader = AndroidApkDownloader(
            httpClient = httpClient,
            clock = clock,
            ioDispatcher = ioDispatcher,
            targetFileForVersion = { version -> AppUpdateManager.apkFileForVersion(app, version) },
            signatureVerifier = { apkFile ->
                when (
                    val verdict = withContext(ioDispatcher) {
                        AppUpdateManager.verifyApkPackageAndSignature(app, apkFile)
                    }
                ) {
                    ApkVerificationResult.Valid -> ApkSignatureVerdict.Valid
                    is ApkVerificationResult.Invalid -> ApkSignatureVerdict.Invalid(verdict.message)
                }
            },
            staleApkCleaner = { currentVersion, keepFile ->
                withContext(ioDispatcher) {
                    runCatching {
                        AppUpdateManager.cleanupStaleApks(
                            context = app,
                            currentVersion = currentVersion,
                            keepFile = keepFile,
                            deletePartFiles = false,
                        )
                    }
                }
            },
        )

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
    }
}
