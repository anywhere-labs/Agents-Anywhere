/*
 * Platform-neutral APK package downloader port for `:core/update`.
 *
 * Keeps `:core/update` 100% free of `java.io.File`, `java.nio.file`, and `okhttp3` while allowing
 * `:app/platform/AndroidApkDownloader` to own OkHttp streaming, `.part` atomic writes, SHA-256
 * file verification, and PackageManager signature verification.
 */
package dev.agentsanywhere.v3.core.update

import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CancellationException
import java.util.Collections

public data class ApkDownloadResult(
    public val localPath: String,
    public val byteSize: Long,
)

public interface ApkPackageDownloader {
    /**
     * Downloads and SHA-256-verifies the APK for [version] from [downloadUrl].
     * Implementations must honor both coroutine cancellation and [scope] disposal (`scope.onAbort`)
     * promptly, cleaning up only this attempt's temporary staging artifact.
     */
    public suspend fun downloadAndVerify(
        version: String,
        downloadUrl: String,
        expectedSha256: String,
        scope: Scope? = null,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit = { _, _, _ -> },
    ): ApkDownloadResult

    /** Checks whether a verified cached APK already exists for [version] matching [expectedSha256]. */
    public suspend fun verifyExistingCached(
        version: String,
        expectedSha256: String,
    ): ApkDownloadResult? = null

    /** Verifies package identifier and signing certificate of a downloaded package at [packagePath]. */
    public suspend fun verifySignature(packagePath: String): ApkSignatureVerdict = ApkSignatureVerdict.Valid

    /** Deletes a rejected or corrupt package at [packagePath]. */
    public suspend fun deletePackage(packagePath: String) {}

    /** Cleans up obsolete cached APKs after [keepPath] reaches READY state. */
    public suspend fun cleanupAfterReady(currentVersion: String, keepPath: String) {}
}

/**
 * Pure-memory deterministic [ApkPackageDownloader] test driver for `:core` unit tests.
 */
public class FakeApkPackageDownloader(
    private val onDownload: suspend (
        version: String,
        downloadUrl: String,
        expectedSha256: String,
        scope: Scope?,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit,
    ) -> ApkDownloadResult = { version, _, _, _, onProgress ->
        onProgress(1024L, 1024L, 1024L)
        ApkDownloadResult(localPath = "/virtual/updates/AgentsAnywhere-$version-android.apk", byteSize = 1024L)
    },
    private val onVerifyCached: suspend (version: String, expectedSha256: String) -> ApkDownloadResult? = { _, _ -> null },
    private val onVerifySignature: suspend (packagePath: String) -> ApkSignatureVerdict = { ApkSignatureVerdict.Valid },
    private val onCleanup: suspend (currentVersion: String, keepPath: String) -> Unit = { _, _ -> },
) : ApkPackageDownloader {
    public data class DownloadCall(
        val version: String,
        val downloadUrl: String,
        val expectedSha256: String,
    )

    private val recordedDownloadList = Collections.synchronizedList(mutableListOf<DownloadCall>())
    private val deletedPathList = Collections.synchronizedList(mutableListOf<String>())
    private val cleanedUpList = Collections.synchronizedList(mutableListOf<Pair<String, String>>())

    public val downloadCalls: List<DownloadCall>
        get() = synchronized(recordedDownloadList) { recordedDownloadList.toList() }

    public val deletedPaths: List<String>
        get() = synchronized(deletedPathList) { deletedPathList.toList() }

    public val cleanedUpCalls: List<Pair<String, String>>
        get() = synchronized(cleanedUpList) { cleanedUpList.toList() }

    override suspend fun downloadAndVerify(
        version: String,
        downloadUrl: String,
        expectedSha256: String,
        scope: Scope?,
        onProgress: (downloadedBytes: Long, totalBytes: Long?, bytesPerSecond: Long?) -> Unit,
    ): ApkDownloadResult {
        if (scope?.isDisposed == true) {
            throw CancellationException("Download scope disposed before start")
        }
        recordedDownloadList.add(DownloadCall(version, downloadUrl, expectedSha256))
        return onDownload(version, downloadUrl, expectedSha256, scope, onProgress)
    }

    override suspend fun verifyExistingCached(
        version: String,
        expectedSha256: String,
    ): ApkDownloadResult? = onVerifyCached(version, expectedSha256)

    override suspend fun verifySignature(packagePath: String): ApkSignatureVerdict =
        onVerifySignature(packagePath)

    override suspend fun deletePackage(packagePath: String) {
        deletedPathList.add(packagePath)
    }

    override suspend fun cleanupAfterReady(currentVersion: String, keepPath: String) {
        cleanedUpList.add(currentVersion to keepPath)
        onCleanup(currentVersion, keepPath)
    }
}
