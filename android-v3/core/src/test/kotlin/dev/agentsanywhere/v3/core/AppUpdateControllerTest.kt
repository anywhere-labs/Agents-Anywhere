package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateController
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.agentsanywhere.v3.core.update.ReleaseFeedEntry
import dev.agentsanywhere.v3.core.update.ResolvedUpdateCandidate
import dev.agentsanywhere.v3.core.update.UpdateCheckResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okio.Buffer
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppUpdateControllerTest {
    private lateinit var server: MockWebServer
    private lateinit var tempDir: File

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        tempDir = Files.createTempDirectory("aa-update-ctrl-test").toFile()
    }

    @AfterTest
    fun tearDown() {
        server.close()
        tempDir.deleteRecursively()
    }

    private fun baseUrl(): String = server.url("/").toString().trimEnd('/')

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun betaEntry(version: String = "3.0.0-beta.12"): ReleaseFeedEntry = ReleaseFeedEntry(
        tag = "v$version",
        version = version,
        title = "Agents Anywhere v$version",
        releaseDate = "2026-12-19T00:00:00Z",
        releaseNotes = "### Highlights\n• Reliability fixes",
        htmlUrl = "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v$version",
    )

    @Test
    fun cancelDownloadAndImmediateRestartSucceedsWithoutDeletingSecondAttemptPartFile() = runBlocking {
        val payload = ByteArray(96 * 1024) { (it % 251).toByte() }
        val goodHash = sha256Hex(payload)
        val firstStarted = CompletableDeferred<Unit>()
        val requestCounter = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val n = requestCounter.incrementAndGet()
                return if (n == 1) {
                    firstStarted.complete(Unit)
                    // First attempt streams slowly / stalls so we cancel mid-flight
                    MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "application/vnd.android.package-archive")
                        .throttleBody(1024, 2, TimeUnit.SECONDS)
                        .body(Buffer().write(payload))
                        .build()
                } else {
                    // Second attempt streams immediately
                    MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "application/vnd.android.package-archive")
                        .body(Buffer().write(payload))
                        .build()
                }
            }
        }

        val client = AppUpdateClient(allowInsecureLocalhost = true)
        val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.12-android.apk")

        try {
            val controller = AppUpdateController(
                scope = scope,
                initialState = AppUpdateState(
                    currentVersion = "3.0.0-beta.11",
                    channel = InstallChannel.DIRECT_APK,
                    status = AppUpdateStatus.AVAILABLE,
                    latestVersion = "3.0.0-beta.12",
                    latestTag = "v3.0.0-beta.12",
                    apkUrl = "${baseUrl()}/app.apk",
                    expectedSha256 = goodHash,
                    autoDownload = false,
                ),
                checkForUpdate = { _, _, _ -> UpdateCheckResult.UpToDate },
                downloadAndVerifyApk = { url, sha, file, onProgress ->
                    client.downloadAndVerifyApk(url, sha, file, onProgress)
                },
                apkFileForVersion = { targetApk },
                verifyDownloadedApkSignature = { ApkSignatureVerdict.Valid },
            )

            // Start attempt 1 and wait until HTTP request 1 is in flight
            controller.downloadUpdate()
            withTimeout(3_000L) { firstStarted.await() }
            delay(80)
            assertEquals(AppUpdateStatus.DOWNLOADING, controller.state.status)

            // Cancel attempt 1 and IMMEDIATELY start attempt 2 for the exact same version/targetFile!
            controller.cancelDownload()
            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
            controller.downloadUpdate()
            assertEquals(AppUpdateStatus.DOWNLOADING, controller.state.status)

            // Wait for attempt 2 to complete and reach READY cleanly
            withTimeout(5_000L) {
                while (controller.state.status != AppUpdateStatus.READY) {
                    assertFalse(
                        controller.state.status == AppUpdateStatus.ERROR,
                        "Download 2 must NOT fail with missing .part file: ${controller.state.errorMessage}",
                    )
                    delay(20)
                }
            }

            assertEquals(AppUpdateStatus.READY, controller.state.status)
            assertEquals(targetApk.absolutePath, controller.state.downloadedApkPath)
            assertTrue(targetApk.isFile)
            assertEquals(goodHash, AppUpdateClient.computeFileSha256(targetApk))

            // Give attempt 1's cancellation cleanup a moment to settle and confirm zero `.part` files left
            delay(150)
            val lingeringParts = tempDir.listFiles().orEmpty().filter { it.name.endsWith(".part") }
            assertTrue(lingeringParts.isEmpty(), "Expected no lingering .part files, found: $lingeringParts")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun lateProgressAndErrorCallbacksFromCancelledDownloadAttemptNeverPolluteNewerAttempt() = runBlocking {
        val attempt1Started = CompletableDeferred<Unit>()
        val releaseAttempt1 = CompletableDeferred<Unit>()
        val attempt2Started = CompletableDeferred<Unit>()
        val releaseAttempt2 = CompletableDeferred<Unit>()
        val attemptCalls = AtomicInteger(0)
        val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.12-android.apk")
        val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                scope = scope,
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
                downloadAndVerifyApk = { _, _, file, onProgress ->
                    val id = attemptCalls.incrementAndGet()
                    if (id == 1) {
                        attempt1Started.complete(Unit)
                        try {
                            releaseAttempt1.await()
                        } catch (_: CancellationException) {
                            // Simulate late progress & non-cancellation error escaping from old attempt
                            onProgress(999_999L, 1_000_000L, 123_456L)
                            throw IllegalStateException("late failure from cancelled attempt 1")
                        }
                        file
                    } else {
                        attempt2Started.complete(Unit)
                        onProgress(1024L, 4096L, 512L)
                        releaseAttempt2.await()
                        file.writeBytes(byteArrayOf(1, 2, 3, 4))
                        file
                    }
                },
                apkFileForVersion = { targetApk },
                verifyDownloadedApkSignature = { ApkSignatureVerdict.Valid },
            )

            controller.downloadUpdate()
            withTimeout(2_000L) { attempt1Started.await() }

            controller.cancelDownload()
            controller.downloadUpdate()
            withTimeout(2_000L) { attempt2Started.await() }
            delay(80)

            // Attempt 1's late progress (999_999) and late error MUST be ignored
            assertEquals(AppUpdateStatus.DOWNLOADING, controller.state.status)
            assertEquals(1024L, controller.state.downloadedBytes)
            assertNull(controller.state.errorMessage)

            releaseAttempt2.complete(Unit)
            withTimeout(2_000L) {
                while (controller.state.status != AppUpdateStatus.READY) delay(15)
            }
            assertEquals(AppUpdateStatus.READY, controller.state.status)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun turningAllowPrereleaseOffDuringInFlightCheckDiscardsStaleBetaCandidate() = runBlocking {
        val check1Entered = CompletableDeferred<Unit>()
        val releaseCheck1 = CompletableDeferred<Unit>()
        val check2Done = CompletableDeferred<Unit>()
        val checkCalls = AtomicInteger(0)
        val seenAllowFlags = mutableListOf<Boolean>()
        val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                scope = scope,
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
                        // Even if an uncooperative check ignores cancellation and returns a beta candidate,
                        // the controller's generation + allowPrerelease guard MUST discard it!
                        try {
                            releaseCheck1.await()
                        } catch (_: CancellationException) {
                            // Intentionally return stale beta result to prove generation guard catches it even without CancellationException propagation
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
                downloadAndVerifyApk = { _, _, _, _ -> error("must not download stale beta") },
                apkFileForVersion = { File(tempDir, "unused.apk") },
            )

            // 1. Start check while allowPrerelease = true
            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { check1Entered.await() }

            // 2. While check #1 is in flight, user toggles allowPrerelease OFF
            controller.setAllowPrerelease(allow = false, triggerRecheck = true)
            releaseCheck1.complete(Unit)

            // 3. Wait for check #2 (stable-only) to settle
            withTimeout(3_000L) { check2Done.await() }
            withTimeout(3_000L) {
                while (controller.state.status == AppUpdateStatus.CHECKING) delay(15)
            }

            assertFalse(controller.state.allowPrerelease)
            assertEquals(AppUpdateStatus.UP_TO_DATE, controller.state.status)
            assertNull(controller.state.latestVersion, "Stale beta candidate MUST NOT be committed after turning allowPrerelease off")
            assertEquals(listOf(true, false), seenAllowFlags)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun missingChecksumReturnsPackageUnavailableWithoutAutoDownloadOrFalseUpToDate() = runBlocking {
        val downloadAttempts = AtomicInteger(0)
        val toasts = mutableListOf<String>()
        var sheetOpened = false
        val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                scope = scope,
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
                downloadAndVerifyApk = { _, _, _, _ ->
                    downloadAttempts.incrementAndGet()
                    error("Must NEVER start direct download without verified SHA-256")
                },
                apkFileForVersion = { File(tempDir, "unused.apk") },
                onShowToast = { msg, _, _, _ -> toasts.add(msg) },
                onOpenUpdateSheet = { sheetOpened = true },
            )

            controller.checkForUpdates(manual = true)
            withTimeout(3_000L) {
                while (controller.state.status == AppUpdateStatus.CHECKING) delay(15)
            }

            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.latestVersion)
            assertNull(controller.state.apkUrl)
            assertNull(controller.state.expectedSha256)
            assertFalse(controller.state.hasVerifiedDirectApk)
            assertFalse(controller.state.showsSidebarIndicator)
            assertTrue(sheetOpened, "Manual check should open update sheet to show honest unavailable notice + Releases link")
            assertTrue(toasts.none { it.contains("已是最新版本") }, "Must NEVER falsely toast UpToDate")
            assertEquals(0, downloadAttempts.get(), "autoDownload must NEVER run for PACKAGE_UNAVAILABLE")

            // Direct download call on PACKAGE_UNAVAILABLE is also rejected cleanly
            controller.downloadUpdate()
            delay(50)
            assertEquals(0, downloadAttempts.get())
            assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)

            // Turning allowPrerelease OFF clears the held beta PACKAGE_UNAVAILABLE candidate too
            controller.setAllowPrerelease(allow = false, triggerRecheck = false)
            assertEquals(AppUpdateStatus.IDLE, controller.state.status)
            assertNull(controller.state.latestVersion)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun ignoringAvailableVersionDuringFailingBackgroundCheckPreservesIgnoredVersionAndIsIgnored() = runBlocking {
        val checkEntered = CompletableDeferred<Unit>()
        val releaseCheck = CompletableDeferred<Unit>()
        val persistedIgnored = mutableListOf<String?>()
        val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)

        try {
            val controller = AppUpdateController(
                scope = scope,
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
                downloadAndVerifyApk = { _, _, _, _ -> error("must not download") },
                apkFileForVersion = { File(tempDir, "unused.apk") },
                onPersistIgnoredVersion = { persistedIgnored.add(it) },
            )

            assertFalse(controller.state.isIgnored)
            assertTrue(controller.state.showsSidebarIndicator)

            // 1. Background check starts while AVAILABLE update beta.12 is displayed
            controller.checkForUpdates(manual = false)
            withTimeout(2_000L) { checkEntered.await() }
            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)

            // 2. While background check is in flight, user clicks "忽略此版本"
            controller.ignoreUpdate()
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored)
            assertFalse(controller.state.showsSidebarIndicator)
            assertEquals(listOf<String?>("3.0.0-beta.12"), persistedIgnored)

            // 3. Background check now fails / times out
            releaseCheck.complete(Unit)
            withTimeout(2_000L) {
                while (controller.isCheckActive) delay(15)
            }

            // 4. Recovery MUST preserve ignoredVersion + isIgnored = true (never pop ignored version back up!)
            assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
            assertEquals("3.0.0-beta.12", controller.state.latestVersion)
            assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
            assertTrue(controller.state.isIgnored, "isIgnored MUST remain true after failing background check")
            assertFalse(controller.state.showsSidebarIndicator, "Sidebar indicator MUST stay hidden after ignore")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun midFlightIgnoreSurvivesManualCheckFailureAndSuccessfulBackgroundCheckWithoutAutoDownload() = runBlocking {
        // Case A: Manual check fails after user ignored beta.12 mid-flight -> ERROR state preserves ignoredVersion
        run {
            val checkEntered = CompletableDeferred<Unit>()
            val releaseCheck = CompletableDeferred<Unit>()
            val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val controller = AppUpdateController(
                    scope = scope,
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
                    downloadAndVerifyApk = { _, _, _, _ -> error("must not download") },
                    apkFileForVersion = { File(tempDir, "unused.apk") },
                )

                controller.checkForUpdates(manual = true)
                withTimeout(2_000L) { checkEntered.await() }
                controller.ignoreUpdate()
                releaseCheck.complete(Unit)
                withTimeout(2_000L) {
                    while (controller.isCheckActive) delay(15)
                }

                assertEquals(AppUpdateStatus.ERROR, controller.state.status)
                assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
                assertTrue(controller.state.isIgnored)
            } finally {
                scope.cancel()
            }
        }

        // Case B: Background check SUCCEEDS after user ignored beta.12 mid-flight -> stays ignored and does NOT autoDownload or reopen sheet
        run {
            val checkEntered = CompletableDeferred<Unit>()
            val releaseCheck = CompletableDeferred<Unit>()
            val downloadCalls = AtomicInteger(0)
            var sheetOpenedCount = 0
            val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val controller = AppUpdateController(
                    scope = scope,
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
                    downloadAndVerifyApk = { _, _, _, _ ->
                        downloadCalls.incrementAndGet()
                        error("must not auto-download ignored version")
                    },
                    apkFileForVersion = { File(tempDir, "unused.apk") },
                    onOpenUpdateSheet = { sheetOpenedCount += 1 },
                )

                controller.checkForUpdates(manual = false)
                withTimeout(2_000L) { checkEntered.await() }
                controller.ignoreUpdate()
                releaseCheck.complete(Unit)
                withTimeout(2_000L) {
                    while (controller.isCheckActive) delay(15)
                }

                assertEquals(AppUpdateStatus.AVAILABLE, controller.state.status)
                assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
                assertTrue(controller.state.isIgnored)
                assertFalse(controller.state.showsSidebarIndicator)
                assertEquals(0, downloadCalls.get(), "Must NEVER auto-download a version ignored mid-flight")
                assertEquals(0, sheetOpenedCount)
            } finally {
                scope.cancel()
            }
        }

        // Case C: PACKAGE_UNAVAILABLE background check fails after ignore -> stays PACKAGE_UNAVAILABLE with ignoredVersion preserved
        run {
            val checkEntered = CompletableDeferred<Unit>()
            val releaseCheck = CompletableDeferred<Unit>()
            val scope = kotlinx.coroutines.CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val controller = AppUpdateController(
                    scope = scope,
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
                    downloadAndVerifyApk = { _, _, _, _ -> error("must not download") },
                    apkFileForVersion = { File(tempDir, "unused.apk") },
                )

                controller.checkForUpdates(manual = false)
                withTimeout(2_000L) { checkEntered.await() }
                assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
                controller.ignoreUpdate()
                releaseCheck.complete(Unit)
                withTimeout(2_000L) {
                    while (controller.isCheckActive) delay(15)
                }

                assertEquals(AppUpdateStatus.PACKAGE_UNAVAILABLE, controller.state.status)
                assertEquals("3.0.0-beta.12", controller.state.ignoredVersion)
                assertTrue(controller.state.isIgnored)
            } finally {
                scope.cancel()
            }
        }
    }
}
