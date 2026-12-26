package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.update.ApkDownloadResult
import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateController
import dev.agentsanywhere.v3.core.update.AppUpdateException
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.FakeApkPackageDownloader
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.agentsanywhere.v3.core.update.ReleaseFeedEntry
import dev.agentsanywhere.v3.core.update.ResolvedUpdateCandidate
import dev.agentsanywhere.v3.core.update.UpdateCheckResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppUpdateControllerTest {

    private suspend fun awaitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!predicate()) {
                yield()
            }
        }
    }

    private fun betaEntry(version: String = "3.0.0-beta.12"): ReleaseFeedEntry = ReleaseFeedEntry(
        tag = "v$version",
        version = version,
        title = "Agents Anywhere v$version",
        releaseDate = "2026-12-19T00:00:00Z",
        releaseNotes = "### Highlights\n• Reliability fixes",
        htmlUrl = "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v$version",
    )

    @Test
    fun cancelDownloadDisposesAttemptScopeAndImmediateRestartReachesReadyCleanly() = runBlocking {
        val goodHash = "a".repeat(64)
        val attempt1Started = CompletableDeferred<Unit>()
        val attempt1Aborted = CompletableDeferred<Unit>()
        val attempt1Finished = CompletableDeferred<Unit>()
        val attempt1ScopeRef = AtomicReference<Scope?>(null)
        val attemptCounter = AtomicInteger(0)
        val expectedPath = "/virtual/updates/AgentsAnywhere-3.0.0-beta.12-android.apk"

        val downloader = FakeApkPackageDownloader(
            onDownload = { _, _, _, attemptScope, onProgress ->
                val attempt = attemptCounter.incrementAndGet()
                if (attempt == 1) {
                    attempt1ScopeRef.set(attemptScope)
                    val detach = attemptScope?.onAbort { attempt1Aborted.complete(Unit) }
                    try {
                        onProgress(1024L, 96_000L, 1024L)
                        attempt1Started.complete(Unit)
                        CompletableDeferred<Unit>().await()
                        ApkDownloadResult(expectedPath, 96_000L)
                    } finally {
                        detach?.invoke()
                        attempt1Finished.complete(Unit)
                    }
                } else {
                    onProgress(48_000L, 96_000L, 48_000L)
                    onProgress(96_000L, 96_000L, 96_000L)
                    ApkDownloadResult(expectedPath, 96_000L)
                }
            },
        )

        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://updates.example.test/app.apk",
                    expectedSha256 = goodHash,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ -> UpdateCheckResult.UpToDate },
                downloader = downloader,
            )

            controller.downloadUpdate()
            withTimeout(2_000L) { attempt1Started.await() }
            assertEquals(AppUpdateStatus.DOWNLOADING, controller.state.status)

            // Cancel attempt 1 and immediately start attempt 2 for the same version.
            controller.cancelDownload()
            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
            withTimeout(2_000L) { attempt1Aborted.await() }
            assertTrue(attempt1ScopeRef.get()?.isDisposed == true)

            controller.downloadUpdate()
            awaitUntil(3_000L) {
                assertFalse(
                    controller.state.status == AppUpdateStatus.ERROR,
                    "Download 2 must NOT fail: ${controller.state.errorMessage}",
                )
                controller.state.status == AppUpdateStatus.READY
            }

            withTimeout(2_000L) { attempt1Finished.await() }
            assertEquals(expectedPath, controller.state.downloadedApkPath)
            assertEquals(96_000L, controller.state.downloadedBytes)
            assertEquals(listOf("3.0.0-beta.11" to expectedPath), downloader.cleanedUpCalls)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun checksumFailureAndInvalidSignatureDeleteRejectedPackageAndAllowRetryRecovery() = runBlocking {
        val goodHash = "b".repeat(64)
        val attempt = AtomicInteger(0)
        val badPath = "/virtual/updates/bad-sig.apk"
        val goodPath = "/virtual/updates/good-sig.apk"

        val downloader = FakeApkPackageDownloader(
            onDownload = { _, _, _, _, onProgress ->
                when (attempt.incrementAndGet()) {
                    1 -> throw AppUpdateException.ChecksumMismatch(expected = goodHash, actual = "0".repeat(64))
                    2 -> {
                        onProgress(2048L, 2048L, 2048L)
                        ApkDownloadResult(badPath, 2048L)
                    }
                    else -> {
                        onProgress(4096L, 4096L, 4096L)
                        ApkDownloadResult(goodPath, 4096L)
                    }
                }
            },
            onVerifySignature = { path ->
                if (path == badPath) {
                    ApkSignatureVerdict.Invalid("安装包签名与当前应用不一致，无法覆盖安装。")
                } else {
                    ApkSignatureVerdict.Valid
                }
            },
        )

        val scope = Scope.root("update-ctrl-recovery-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://updates.example.test/app.apk",
                    expectedSha256 = goodHash,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ -> UpdateCheckResult.UpToDate },
                downloader = downloader,
            )

            // 1. Checksum mismatch transitions cleanly to ERROR.
            controller.downloadUpdate()
            awaitUntil { controller.state.status == AppUpdateStatus.ERROR }
            assertNotNull(controller.state.errorMessage)
            assertNull(controller.state.downloadedApkPath)

            // 2. Signature invalid deletes rejected package via downloader.deletePackage() and enters ERROR.
            controller.downloadUpdate()
            awaitUntil { controller.state.status == AppUpdateStatus.ERROR && downloader.deletedPaths.contains(badPath) }
            assertEquals("安装包签名与当前应用不一致，无法覆盖安装。", controller.state.errorMessage)
            assertNull(controller.state.downloadedApkPath)

            // 3. Subsequent retry recovers cleanly to READY.
            controller.downloadUpdate()
            awaitUntil { controller.state.status == AppUpdateStatus.READY }
            assertEquals(goodPath, controller.state.downloadedApkPath)
            assertEquals(4096L, controller.state.downloadedBytes)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun checkForUpdatesReusesVerifiedCachedApkDirectlyAsReady() = runBlocking {
        val goodHash = "c".repeat(64)
        val cachedPath = "/virtual/updates/cached-beta12.apk"
        val downloader = FakeApkPackageDownloader(
            onVerifyCached = { version, sha ->
                if (version == "3.0.0-beta.12" && sha == goodHash) {
                    ApkDownloadResult(localPath = cachedPath, byteSize = 8192L)
                } else {
                    null
                }
            },
        )
        val scope = Scope.root("update-ctrl-cached-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    allowPrerelease = true,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ ->
                    UpdateCheckResult.UpdateAvailable(
                        ResolvedUpdateCandidate(
                            entry = betaEntry("3.0.0-beta.12"),
                            apkAssetName = "AgentsAnywhere-3.0.0-beta.12-android.apk",
                            apkUrl = "https://updates.example.test/beta12.apk",
                            expectedSha256 = goodHash,
                        ),
                    )
                },
                downloader = downloader,
            )

            controller.checkForUpdates(manual = false)
            awaitUntil { controller.state.status == AppUpdateStatus.READY }
            assertEquals(cachedPath, controller.state.downloadedApkPath)
            assertEquals(8192L, controller.state.downloadedBytes)
            assertTrue(downloader.downloadCalls.isEmpty())
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun lateProgressAndErrorCallbacksFromCancelledDownloadAttemptNeverPolluteNewerAttempt() = runBlocking {
        val attempt1Started = CompletableDeferred<Unit>()
        val attempt1EmittedLateFailure = CompletableDeferred<Unit>()
        val releaseAttempt1 = CompletableDeferred<Unit>()
        val attempt2Started = CompletableDeferred<Unit>()
        val releaseAttempt2 = CompletableDeferred<Unit>()
        val attemptCalls = AtomicInteger(0)
        val targetPath = "/virtual/updates/AgentsAnywhere-3.0.0-beta.12-android.apk"
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)

        try {
            val downloader = FakeApkPackageDownloader(
                onDownload = { _, _, _, _, onProgress ->
                    val id = attemptCalls.incrementAndGet()
                    if (id == 1) {
                        attempt1Started.complete(Unit)
                        try {
                            releaseAttempt1.await()
                        } catch (_: CancellationException) {
                            onProgress(999_999L, 1_000_000L, 123_456L)
                            attempt1EmittedLateFailure.complete(Unit)
                            throw IllegalStateException("late failure from cancelled attempt 1")
                        }
                        ApkDownloadResult(targetPath, 4L)
                    } else {
                        attempt2Started.complete(Unit)
                        onProgress(1024L, 4096L, 512L)
                        releaseAttempt2.await()
                        ApkDownloadResult(targetPath, 4096L)
                    }
                },
            )
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://example.com/app.apk",
                    expectedSha256 = "a".repeat(64),
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ -> UpdateCheckResult.UpToDate },
                downloader = downloader,
            )

            controller.downloadUpdate()
            withTimeout(2_000L) { attempt1Started.await() }

            controller.cancelDownload()
            controller.downloadUpdate()
            withTimeout(2_000L) {
                attempt2Started.await()
                attempt1EmittedLateFailure.await()
            }
            awaitUntil(2_000L) { controller.state.downloadedBytes == 1024L }

            // Attempt 1's late progress (999_999) and late error MUST be ignored.
            assertEquals(AppUpdateStatus.DOWNLOADING, controller.state.status)
            assertEquals(1024L, controller.state.downloadedBytes)
            assertNull(controller.state.errorMessage)

            releaseAttempt2.complete(Unit)
            awaitUntil(2_000L) { controller.state.status == AppUpdateStatus.READY }
            assertEquals(AppUpdateStatus.READY, controller.state.status)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun turningAllowPrereleaseOffDuringInFlightCheckDiscardsStaleBetaCandidate() = runBlocking {
        val check1Entered = CompletableDeferred<Unit>()
        val releaseCheck1 = CompletableDeferred<Unit>()
        val check2Done = CompletableDeferred<Unit>()
        val checkCalls = AtomicInteger(0)
        val seenAllowFlags = mutableListOf<Boolean>()
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    allowPrerelease = true,
                    autoDownload = false,
                ),
                checkForUpdate = { _, allowPrerelease, _ ->
                    synchronized(seenAllowFlags) { seenAllowFlags.add(allowPrerelease) }
                    val n = checkCalls.incrementAndGet()
                    if (n == 1) {
                        check1Entered.complete(Unit)
                        try {
                            releaseCheck1.await()
                        } catch (_: CancellationException) {
                            // Intentionally return stale beta result to prove generation guard catches it
                        }
                        UpdateCheckResult.UpdateAvailable(
                            ResolvedUpdateCandidate(
                                entry = betaEntry("3.0.0-beta.12"),
                                apkAssetName = "AgentsAnywhere-3.0.0-beta.12-android.apk",
                                apkUrl = "https://example.com/beta12.apk",
                                expectedSha256 = "b".repeat(64),
                            ),
                        )
                    } else {
                        check2Done.complete(Unit)
                        UpdateCheckResult.UpToDate
                    }
                },
                downloader = FakeApkPackageDownloader(
                    onDownload = { _, _, _, _, _ -> error("must not download stale beta") },
                ),
            )

            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { check1Entered.await() }

            controller.setAllowPrerelease(allow = false, triggerRecheck = true)
            releaseCheck1.complete(Unit)

            withTimeout(3_000L) { check2Done.await() }
            awaitUntil(3_000L) { controller.state.status != AppUpdateStatus.CHECKING }

            assertFalse(controller.state.allowPrerelease)
            assertEquals(AppUpdateStatus.UP_TO_DATE, controller.state.status)
            assertNull(controller.state.latestVersion, "Stale beta candidate MUST NOT be committed after turning allowPrerelease off")
            assertEquals(listOf(true, false), seenAllowFlags)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun missingChecksumReturnsPackageUnavailableWithoutAutoDownloadOrFalseUpToDate() = runBlocking {
        val downloadAttempts = AtomicInteger(0)
        val toasts = mutableListOf<String>()
        var sheetOpened = false
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    allowPrerelease = true,
                    autoDownload = true,
                ),
                checkForUpdate = { _, _, _ ->
                    UpdateCheckResult.PackageUnavailable(
                        ResolvedUpdateCandidate(
                            entry = betaEntry("3.0.0-beta.12"),
                            apkAssetName = "AgentsAnywhere-3.0.0-beta.12-android.apk",
                            apkUrl = null,
                            expectedSha256 = null,
                        ),
                    )
                },
                downloader = FakeApkPackageDownloader(
                    onDownload = { _, _, _, _, _ ->
                        downloadAttempts.incrementAndGet()
                        error("Must NEVER start direct download without verified SHA-256")
                    },
                ),
                onShowToast = { msg, _, _, _ -> toasts.add(msg) },
                onOpenUpdateSheet = { sheetOpened = true },
            )

            controller.checkForUpdates(manual = true)
            awaitUntil(3_000L) { controller.state.status != AppUpdateStatus.CHECKING }

            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.latestVersion)
            assertNull(controller.state.apkUrl)
            assertNull(controller.state.expectedSha256)
            assertFalse(controller.state.hasVerifiedDirectApk)
            assertFalse(controller.state.showsSidebarIndicator)
            assertTrue(sheetOpened, "Manual check should open update sheet to show honest unavailable notice + Releases link")
            assertTrue(toasts.none { it.contains("已是最新版本") }, "Must NEVER falsely toast UpToDate")
            assertEquals(0, downloadAttempts.get(), "autoDownload must NEVER run for PACKAGE_UNAVAILABLE")

            controller.downloadUpdate()
            yield()
            assertEquals(0, downloadAttempts.get())
            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)

            controller.setAllowPrerelease(allow = false, triggerRecheck = false)
            assertEquals(AppUpdateStatus.IDLE, controller.state.status)
            assertNull(controller.state.latestVersion)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun ignoringAvailableVersionDuringFailingBackgroundCheckPreservesIgnoredVersionAndIsIgnored() = runBlocking {
        val checkEntered = CompletableDeferred<Unit>()
        val releaseCheck = CompletableDeferred<Unit>()
        val persistedIgnored = mutableListOf<String?>()
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://example.com/beta12.apk",
                    expectedSha256 = "c".repeat(64),
                    allowPrerelease = true,
                    autoDownload = false,
                    ignoredVersion = null,
                ),
                checkForUpdate = { _, _, _ ->
                    checkEntered.complete(Unit)
                    releaseCheck.await()
                    throw IllegalStateException("background network timeout")
                },
                downloader = FakeApkPackageDownloader(onDownload = { _, _, _, _, _ -> error("must not download") }),
                onPersistIgnoredVersion = { persistedIgnored.add(it) },
            )

            assertFalse(controller.state.isIgnored)
            assertTrue(controller.state.showsSidebarIndicator)

            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { checkEntered.await() }
            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)

            controller.ignoreUpdate()
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored)
            assertFalse(controller.state.showsSidebarIndicator)
            assertEquals(listOf<String?>("3.0.0-beta.12"), persistedIgnored)

            releaseCheck.complete(Unit)
            awaitUntil(2_000L) { !controller.isCheckActive }

            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.latestVersion)
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored, "isIgnored MUST remain true after failing background check")
            assertFalse(controller.state.showsSidebarIndicator, "Sidebar indicator MUST stay hidden after ignore")
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun midFlightIgnorePreservesIgnoredVersionWhenManualCheckFails() = runBlocking {
        val checkEntered = CompletableDeferred<Unit>()
        val releaseCheck = CompletableDeferred<Unit>()
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://example.com/beta12.apk",
                    expectedSha256 = "d".repeat(64),
                    allowPrerelease = true,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ ->
                    checkEntered.complete(Unit)
                    releaseCheck.await()
                    throw IllegalStateException("offline")
                },
                downloader = FakeApkPackageDownloader(onDownload = { _, _, _, _, _ -> error("must not download") }),
            )

            controller.checkForUpdates(manual = true)
            withTimeout(2_000L) { checkEntered.await() }
            controller.ignoreUpdate()
            releaseCheck.complete(Unit)
            awaitUntil(2_000L) { !controller.isCheckActive }

            assertEquals(AppUpdateStatus.ERROR, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun midFlightIgnorePreventsAutoDownloadAndSheetWhenBackgroundCheckSucceeds() = runBlocking {
        val checkEntered = CompletableDeferred<Unit>()
        val releaseCheck = CompletableDeferred<Unit>()
        val downloadCalls = AtomicInteger(0)
        var sheetOpenedCount = 0
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "https://example.com/beta12.apk",
                    expectedSha256 = "e".repeat(64),
                    allowPrerelease = true,
                    autoDownload = true,
                ),
                checkForUpdate = { _, _, _ ->
                    checkEntered.complete(Unit)
                    releaseCheck.await()
                    UpdateCheckResult.UpdateAvailable(
                        ResolvedUpdateCandidate(
                            entry = betaEntry("3.0.0-beta.12"),
                            apkAssetName = "AgentsAnywhere-3.0.0-beta.12-android.apk",
                            apkUrl = "https://example.com/beta12.apk",
                            expectedSha256 = "e".repeat(64),
                        ),
                    )
                },
                downloader = FakeApkPackageDownloader(
                    onDownload = { _, _, _, _, _ ->
                        downloadCalls.incrementAndGet()
                        error("must not auto-download ignored version")
                    },
                ),
                onOpenUpdateSheet = { sheetOpenedCount += 1 },
            )

            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { checkEntered.await() }
            controller.ignoreUpdate()
            releaseCheck.complete(Unit)
            awaitUntil(2_000L) { !controller.isCheckActive }

            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored)
            assertFalse(controller.state.showsSidebarIndicator)
            assertEquals(0, downloadCalls.get(), "Must NEVER auto-download a version ignored mid-flight")
            assertEquals(0, sheetOpenedCount)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun midFlightIgnorePreservesPackageUnavailableAndIgnoredVersionOnBackgroundCheckFailure() = runBlocking {
        val checkEntered = CompletableDeferred<Unit>()
        val releaseCheck = CompletableDeferred<Unit>()
        val scope = Scope.root("update-ctrl-test", dispatcher = Dispatchers.Default)
        try {
            val controller = AppUpdateController(
                clock = FakeClockService(),
                ownerScope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.PACKAGE_UNAVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    allowPrerelease = true,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ ->
                    checkEntered.complete(Unit)
                    releaseCheck.await()
                    throw IllegalStateException("timeout")
                },
                downloader = FakeApkPackageDownloader(onDownload = { _, _, _, _, _ -> error("must not download") }),
            )

            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { checkEntered.await() }
            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
            controller.ignoreUpdate()
            releaseCheck.complete(Unit)
            awaitUntil(2_000L) { !controller.isCheckActive }

            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored)
        } finally {
            scope.dispose()
        }
    }
}
