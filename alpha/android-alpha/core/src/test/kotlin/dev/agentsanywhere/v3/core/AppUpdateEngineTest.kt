package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateException
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.agentsanywhere.v3.core.update.InstallChannelClassifier
import dev.agentsanywhere.v3.core.update.UpdateCheckResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import okio.Buffer
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppUpdateEngineTest {
    private lateinit var server: MockWebServer
    private lateinit var tempDir: File

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        tempDir = Files.createTempDirectory("aa-update-test").toFile()
    }

    @AfterTest
    fun tearDown() {
        server.close()
        tempDir.deleteRecursively()
    }

    private fun baseUrl(): String = server.url("/").toString().trimEnd('/')

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun semverAndPrereleaseOrderingMatchesDesktopRules() {
        // Basic release ordering
        assertEquals(1, AppUpdateVersion.compare("3.0.1", "3.0.0"))
        assertEquals(-1, AppUpdateVersion.compare("2.9.9", "3.0.0"))
        assertEquals(0, AppUpdateVersion.compare("v3.0.0", "3.0.0"))
        assertEquals(0, AppUpdateVersion.compare("3.0", "3.0.0"))

        // alpha < beta < rc < stable
        assertEquals(-1, AppUpdateVersion.compare("3.0.0-alpha.1", "3.0.0-beta.1"))
        assertEquals(-1, AppUpdateVersion.compare("3.0.0-beta.9", "3.0.0-rc.1"))
        assertEquals(-1, AppUpdateVersion.compare("3.0.0-rc.2", "3.0.0"))
        assertEquals(1, AppUpdateVersion.compare("3.0.0", "3.0.0-beta.99"))
        assertEquals(-1, AppUpdateVersion.compare("3.0.0-dev.1", "3.0.0-alpha.1"))

        // Numeric prerelease segment comparison (2 < 10)
        assertEquals(-1, AppUpdateVersion.compare("3.0.0-beta.2", "3.0.0-beta.10"))
        assertEquals(1, AppUpdateVersion.compare("3.0.0-beta.10", "3.0.0-beta.9"))

        // Compact forms
        assertEquals(0, AppUpdateVersion.compare("3.0.0b7", "3.0.0-beta.7"))
        assertEquals(-1, AppUpdateVersion.compare("3.0.0a2", "3.0.0b1"))

        // Prerelease defaults & channel extraction
        assertTrue(AppUpdateVersion.defaultAllowPrerelease("3.0.0-beta.7"))
        assertTrue(AppUpdateVersion.defaultAllowPrerelease("3.0.0-rc.1"))
        assertFalse(AppUpdateVersion.defaultAllowPrerelease("3.0.0"))
        assertEquals("beta", AppUpdateVersion.prereleaseChannelOf("3.0.0-beta.7"))
        assertNull(AppUpdateVersion.prereleaseChannelOf("3.0.0"))

        // Invalid versions rejected
        assertNull(AppUpdateVersion.parse(""))
        assertNull(AppUpdateVersion.parse("not-a-version"))
        assertNull(AppUpdateVersion.compare("3.0.0", "invalid"))
    }

    @Test
    fun atomFeedParsingFiltersPrereleasesAndRanksHighestFirst() {
        val atomXml = """
            <?xml version="1.0" encoding="UTF-8"?>
            <feed xmlns="http://www.w3.org/2005/Atom">
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0-beta.10</id>
                <updated>2026-12-14T08:00:00Z</updated>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.10"/>
                <title>Agents Anywhere v3.0.0-beta.10</title>
                <content type="html">&lt;h2&gt;Android 更新&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;新增应用内自动更新&lt;/li&gt;&lt;li&gt;修复 &lt;code&gt;SHA256SUMS.txt&lt;/code&gt; 校验&lt;/li&gt;&lt;/ul&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0-beta.8</id>
                <updated>2026-12-12T08:00:00Z</updated>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.8"/>
                <title>v3.0.0-beta.8</title>
                <content type="html">&lt;p&gt;Older beta&lt;/p&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0</id>
                <updated>2026-12-10T08:00:00Z</updated>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0"/>
                <title>v3.0.0</title>
                <content type="html">&lt;p&gt;Stable release&lt;/p&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.1.0-alpha.1</id>
                <updated>2026-12-15T08:00:00Z</updated>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.1.0-alpha.1"/>
                <title>v3.1.0-alpha.1</title>
                <content type="html">&lt;p&gt;Next minor alpha&lt;/p&gt;</content>
              </entry>
            </feed>
        """.trimIndent()

        val entries = GitHubReleaseFeed.parseReleasesAtom(atomXml)
        assertEquals(4, entries.size)

        // Stable user with allowPrerelease = false sees nothing newer than 3.0.0
        assertNull(GitHubReleaseFeed.selectLatestUpdate(entries, currentVersion = "3.0.0", allowPrerelease = false))

        // Beta user on 3.0.0-beta.7 with allowPrerelease = false still gets stable 3.0.0
        val stableUpgrade = GitHubReleaseFeed.selectLatestUpdate(entries, currentVersion = "3.0.0-beta.7", allowPrerelease = false)
        assertEquals("3.0.0", stableUpgrade?.version)

        // User with allowPrerelease = true gets 3.1.0-alpha.1 first, then 3.0.0, then 3.0.0-beta.10, then 3.0.0-beta.8
        val ranked = GitHubReleaseFeed.rankCandidateUpdates(entries, currentVersion = "3.0.0-beta.7", allowPrerelease = true)
        assertEquals(listOf("3.1.0-alpha.1", "3.0.0", "3.0.0-beta.10", "3.0.0-beta.8"), ranked.map { it.version })
    }

    @Test
    fun htmlReleaseNotesSanitizationStripsAllHtmlTagsCleanly() {
        val rawAtomContent = """
            &lt;script&gt;alert('xss')&lt;/script&gt;
            &lt;style&gt;body { color: red; }&lt;/style&gt;
            &lt;h3&gt;新功能 &amp;amp; 优化&lt;/h3&gt;
            &lt;ul&gt;
              &lt;li&gt;&lt;p&gt;支持 &lt;strong&gt;Android&lt;/strong&gt; 应用内自动更新 &amp;mdash; 校验 &lt;code&gt;SHA256SUMS.txt&lt;/code&gt;&lt;/p&gt;&lt;/li&gt;
              &lt;li&gt;修复 &lt;a href="https://github.com/anywhere-labs/Agents-Anywhere/pull/1089"&gt;#1089&lt;/a&gt; 菜单点击&amp;nbsp;问题&lt;/li&gt;
            &lt;/ul&gt;
            &lt;p&gt;双转义测试 &amp;lt;img src=x onerror=alert(1)&amp;gt; 完毕。&lt;/p&gt;
        """.trimIndent()

        val cleaned = GitHubReleaseFeed.htmlToReadableMarkdown(rawAtomContent)
        assertNotNull(cleaned)
        assertFalse(cleaned.contains('<'), "Raw '<' tag leaked into release notes: $cleaned")
        assertFalse(cleaned.contains('>'), "Raw '>' tag leaked into release notes: $cleaned")
        assertFalse(cleaned.contains("alert("), "Script body leaked into release notes: $cleaned")
        assertTrue(cleaned.contains("### 新功能 & 优化"), "Heading missing: $cleaned")
        assertTrue(cleaned.contains("• 支持 **Android** 应用内自动更新 — 校验 `SHA256SUMS.txt`"), "Bullet 1 malformed: $cleaned")
        assertTrue(cleaned.contains("• 修复 #1089 菜单点击 问题"), "Bullet 2 malformed: $cleaned")
        assertTrue(cleaned.contains("双转义测试 完毕。"), "Double-escaped tag not stripped cleanly: $cleaned")

        // Empty / GitHub placeholder notes collapse to null
        assertNull(GitHubReleaseFeed.htmlToReadableMarkdown("   "))
        assertNull(GitHubReleaseFeed.htmlToReadableMarkdown("&lt;p&gt;No content.&lt;/p&gt;"))
    }

    @Test
    fun sha256SumsParserHandlesPathsBinaryMarkerAndIgnoresNoise() {
        val hashA = "a".repeat(64)
        val hashB = "B".repeat(64)
        val raw = """
            # Release checksums
            $hashA  AgentsAnywhere-3.0.0-beta.8-android.apk
            $hashB *./dist/AgentsAnywhere-3.0.0-beta.8-macos-arm64.dmg
            not-a-valid-hash  broken.apk
        """.trimIndent()

        val parsed = GitHubReleaseFeed.parseSha256Sums(raw)
        assertEquals(hashA, parsed["AgentsAnywhere-3.0.0-beta.8-android.apk"])
        assertEquals(hashB.lowercase(), parsed["dist/AgentsAnywhere-3.0.0-beta.8-macos-arm64.dmg"])
        assertEquals(hashB.lowercase(), parsed["AgentsAnywhere-3.0.0-beta.8-macos-arm64.dmg"])
        assertNull(parsed["broken.apk"])
    }

    @Test
    fun installChannelClassifierDistinguishesStoresFromDirectApk() {
        val storePackages = listOf(
            "com.android.vending" to "Google Play",
            "com.huawei.appmarket" to "华为应用市场",
            "com.hihonor.appmarket" to "荣耀应用市场",
            "com.xiaomi.market" to "小米应用商店",
            "com.heytap.market" to "OPPO 软件商店",
            "com.bbk.appstore" to "vivo 应用商店",
            "com.sec.android.app.samsungapps" to "三星应用商店",
            "org.fdroid.fdroid" to "F-Droid",
            "com.coolapk.market" to "酷安",
        )
        for ((pkg, expectedName) in storePackages) {
            val result = InstallChannelClassifier.classify(installingPackageName = pkg)
            assertEquals(InstallChannel.APP_STORE, result.channel, "Expected APP_STORE for $pkg")
            assertEquals(expectedName, result.storeDisplayName)
            assertFalse(result.supportsInAppApkUpdate)
        }

        // Fallback to initiatingPackageName when installingPackageName is package installer
        val initiatedByPlay = InstallChannelClassifier.classify(
            installingPackageName = "com.google.android.packageinstaller",
            initiatingPackageName = "com.android.vending",
        )
        assertEquals(InstallChannel.APP_STORE, initiatedByPlay.channel)
        assertEquals("Google Play", initiatedByPlay.storeDisplayName)

        // Direct APK installs
        for (pkg in listOf(null, "", "com.android.shell", "com.android.chrome", "com.google.android.packageinstaller", "com.android.documentsui")) {
            val result = InstallChannelClassifier.classify(installingPackageName = pkg)
            assertEquals(InstallChannel.DIRECT_APK, result.channel, "Expected DIRECT_APK for $pkg")
            assertTrue(result.supportsInAppApkUpdate)
        }
    }

    @Test
    fun updateStateProgressAndSidebarVisibilityRules() {
        val available = AppUpdateState(
            currentVersion = "3.0.0-beta.7",
            status = AppUpdateStatus.AVAILABLE,
            latestVersion = "3.0.0-beta.8",
        )
        assertTrue(available.showsSidebarIndicator)

        val ignored = available.copy(ignoredVersion = "3.0.0-beta.8")
        assertFalse(ignored.showsSidebarIndicator)

        val downloading = available.copy(
            status = AppUpdateStatus.DOWNLOADING,
            downloadedBytes = 250_000L,
            totalBytes = 1_000_000L,
            ignoredVersion = "3.0.0-beta.8",
        )
        assertTrue(downloading.showsSidebarIndicator)
        assertEquals(0.25f, downloading.progressFraction)
        assertEquals(25, downloading.progressPercent)

        val ready = available.copy(status = AppUpdateStatus.READY)
        assertTrue(ready.showsSidebarIndicator)
    }

    @Test
    fun checkForUpdateDirectApkSkipsReleasesMissingAndroidApkInChecksums() = runBlocking {
        val v9Hash = "1".repeat(64)
        val v8Hash = "2".repeat(64)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.target) {
                    "/releases.atom" -> MockResponse(
                        code = 200,
                        body = """
                            <feed xmlns="http://www.w3.org/2005/Atom">
                              <entry>
                                <link rel="alternate" href="${baseUrl()}/releases/tag/v3.0.0-beta.9"/>
                                <title>v3.0.0-beta.9</title>
                                <updated>2026-12-14T10:00:00Z</updated>
                                <content type="html">&lt;p&gt;Desktop only hotfix&lt;/p&gt;</content>
                              </entry>
                              <entry>
                                <link rel="alternate" href="${baseUrl()}/releases/tag/v3.0.0-beta.8"/>
                                <title>v3.0.0-beta.8</title>
                                <updated>2026-12-13T10:00:00Z</updated>
                                <content type="html">&lt;p&gt;Includes Android APK&lt;/p&gt;</content>
                              </entry>
                            </feed>
                        """.trimIndent(),
                    )
                    "/releases/download/v3.0.0-beta.9/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$v9Hash  AgentsAnywhere-3.0.0-beta.9-mac-arm64.dmg\n",
                    )
                    "/releases/download/v3.0.0-beta.8/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$v8Hash  AgentsAnywhere-3.0.0-beta.8-android.apk\n",
                    )
                    else -> MockResponse(code = 404)
                }
            }
        }

        val client = AppUpdateClient(
            httpClient = OkHttpService.defaultUpdateOkHttpClient(),
            clock = FakeClockService(),
            atomUrl = "${baseUrl()}/releases.atom",
            downloadBaseUrl = "${baseUrl()}/releases/download",
            releasesWebUrl = "${baseUrl()}/releases",
            allowInsecureLocalhost = true,
        )

        // Direct APK skips beta.9 (no Android APK) and picks beta.8 with verified checksum
        val directRes = client.checkForUpdate(
            currentVersion = "3.0.0-beta.7",
            allowPrerelease = true,
            requireDirectApkAsset = true,
        )
        val avail = assertIs<UpdateCheckResult.UpdateAvailable>(directRes)
        assertEquals("3.0.0-beta.8", avail.candidate.entry.version)
        assertEquals(v8Hash, avail.candidate.expectedSha256)
        assertEquals(
            "${baseUrl()}/releases/download/v3.0.0-beta.8/AgentsAnywhere-3.0.0-beta.8-android.apk",
            avail.candidate.apkUrl,
        )

        // App Store mode picks beta.9 immediately without requiring GitHub APK checksum
        val storeRes = client.checkForUpdate(
            currentVersion = "3.0.0-beta.7",
            allowPrerelease = true,
            requireDirectApkAsset = false,
        )
        val storeAvail = assertIs<UpdateCheckResult.UpdateAvailable>(storeRes)
        assertEquals("3.0.0-beta.9", storeAvail.candidate.entry.version)
        assertNull(storeAvail.candidate.apkUrl)
    }

    @Test
    fun downloadAndVerifyApkVerifiesSha256ReusesCacheRejectsTamperAndCleansUpOnCancel() = runBlocking {
        val payload = ByteArray(128 * 1024) { (it % 251).toByte() }
        val goodHash = sha256Hex(payload)
        val badHash = "f".repeat(64)
        val downloadCount = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.target) {
                    "/good.apk" -> {
                        downloadCount.incrementAndGet()
                        MockResponse.Builder()
                            .code(200)
                            .addHeader("Content-Type", "application/vnd.android.package-archive")
                            .body(Buffer().write(payload))
                            .build()
                    }
                    "/html-error.apk" -> MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "text/html; charset=utf-8")
                        .body("<html>Not an APK</html>")
                        .build()
                    "/slow.apk" -> MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "application/vnd.android.package-archive")
                        .throttleBody(4096, 150, TimeUnit.MILLISECONDS)
                        .body(Buffer().write(payload))
                        .build()
                    else -> MockResponse(code = 404)
                }
            }
        }

        val client = AppUpdateClient(
            httpClient = OkHttpService.defaultUpdateOkHttpClient(),
            clock = FakeClockService(),
            allowInsecureLocalhost = true,
        )
        val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.8-android.apk")
        var maxDownloaded = 0L

        // 1. Fresh download + SHA-256 verification
        val saved = client.downloadAndVerifyApk(
            downloadUrl = "${baseUrl()}/good.apk",
            expectedSha256 = goodHash,
            targetFile = targetApk,
        ) { downloaded, _, _ ->
            if (downloaded > maxDownloaded) maxDownloaded = downloaded
        }
        assertEquals(targetApk, saved)
        assertEquals(payload.size.toLong(), saved.length())
        assertEquals(payload.size.toLong(), maxDownloaded)
        assertEquals(1, downloadCount.get())
        assertFalse(File(tempDir, "${targetApk.name}.part").exists())

        // 2. Second download with same hash reuses cached verified APK without network call
        client.downloadAndVerifyApk(
            downloadUrl = "${baseUrl()}/good.apk",
            expectedSha256 = goodHash,
            targetFile = targetApk,
        )
        assertEquals(1, downloadCount.get())

        // 3. Checksum mismatch rejects tampered payload and removes partial file
        val tamperTarget = File(tempDir, "tamper.apk")
        assertFailsWith<AppUpdateException.ChecksumMismatch> {
            client.downloadAndVerifyApk(
                downloadUrl = "${baseUrl()}/good.apk",
                expectedSha256 = badHash,
                targetFile = tamperTarget,
            )
        }
        assertFalse(tamperTarget.exists())
        assertFalse(File(tempDir, "${tamperTarget.name}.part").exists())

        // 4. Rejects HTML response masquerading as APK
        assertFailsWith<AppUpdateException.Network> {
            client.downloadAndVerifyApk(
                downloadUrl = "${baseUrl()}/html-error.apk",
                expectedSha256 = goodHash,
                targetFile = File(tempDir, "html.apk"),
            )
        }

        // 5. Rejects non-HTTPS URLs in production mode
        val strictClient = AppUpdateClient(
            httpClient = OkHttpService.defaultUpdateOkHttpClient(),
            clock = FakeClockService(),
            allowInsecureLocalhost = false,
        )
        assertFailsWith<AppUpdateException.InvalidUrl> {
            strictClient.downloadAndVerifyApk(
                downloadUrl = "http://example.com/app.apk",
                expectedSha256 = goodHash,
                targetFile = File(tempDir, "insecure.apk"),
            )
        }

        // 6. Coroutine cancellation aborts stream immediately and cleans up `.part`
        val cancelTarget = File(tempDir, "cancel.apk")
        var cancelled = false
        val job = launch(Dispatchers.IO) {
            try {
                client.downloadAndVerifyApk(
                    downloadUrl = "${baseUrl()}/slow.apk",
                    expectedSha256 = goodHash,
                    targetFile = cancelTarget,
                )
            } catch (_: CancellationException) {
                cancelled = true
            }
        }
        delay(220)
        job.cancel()
        job.join()
        assertTrue(cancelled, "Expected coroutine cancellation during slow download")
        assertFalse(cancelTarget.exists())
        assertTrue(tempDir.listFiles().orEmpty().none { it.name.endsWith(".part") })
    }

    @Test
    fun checkForUpdateDirectApkReturnsPackageUnavailableInsteadOfUpToDateWhenChecksumMissing() = runBlocking {
        val macOnlyHash = "3".repeat(64)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.target) {
                    "/atom-404" -> MockResponse(
                        code = 200,
                        body = """
                            <feed xmlns="http://www.w3.org/2005/Atom">
                              <entry>
                                <link rel="alternate" href="${baseUrl()}/releases/tag/v3.0.0-beta.12"/>
                                <title>v3.0.0-beta.12</title>
                                <updated>2026-12-19T10:00:00Z</updated>
                                <content type="html">&lt;p&gt;New beta release&lt;/p&gt;</content>
                              </entry>
                            </feed>
                        """.trimIndent(),
                    )
                    "/atom-no-apk-entry" -> MockResponse(
                        code = 200,
                        body = """
                            <feed xmlns="http://www.w3.org/2005/Atom">
                              <entry>
                                <link rel="alternate" href="${baseUrl()}/releases/tag/v3.0.0-beta.13"/>
                                <title>v3.0.0-beta.13</title>
                                <updated>2026-12-19T11:00:00Z</updated>
                                <content type="html">&lt;p&gt;Desktop uploaded first&lt;/p&gt;</content>
                              </entry>
                            </feed>
                        """.trimIndent(),
                    )
                    "/releases/download/v3.0.0-beta.12/SHA256SUMS.txt" -> MockResponse(code = 404)
                    "/releases/download/v3.0.0-beta.13/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$macOnlyHash  AgentsAnywhere-3.0.0-beta.13-mac-arm64.dmg\n",
                    )
                    else -> MockResponse(code = 404)
                }
            }
        }

        // 1. SHA256SUMS.txt returns 404 -> PackageUnavailable (NOT UpToDate!)
        val client404 = AppUpdateClient(
            httpClient = OkHttpService.defaultUpdateOkHttpClient(),
            clock = FakeClockService(),
            atomUrl = "${baseUrl()}/atom-404",
            downloadBaseUrl = "${baseUrl()}/releases/download",
            releasesWebUrl = "${baseUrl()}/releases",
            allowInsecureLocalhost = true,
        )
        val res404 = client404.checkForUpdate(
            currentVersion = "3.0.0-beta.11",
            allowPrerelease = true,
            requireDirectApkAsset = true,
        )
        val unavail404 = assertIs<UpdateCheckResult.PackageUnavailable>(res404)
        assertEquals("3.0.0-beta.12", unavail404.candidate.entry.version)
        assertNull(unavail404.candidate.apkUrl)
        assertNull(unavail404.candidate.expectedSha256)

        // 2. SHA256SUMS.txt exists without Android APK entry -> PackageUnavailable (NOT UpToDate!)
        val clientNoApk = AppUpdateClient(
            httpClient = OkHttpService.defaultUpdateOkHttpClient(),
            clock = FakeClockService(),
            atomUrl = "${baseUrl()}/atom-no-apk-entry",
            downloadBaseUrl = "${baseUrl()}/releases/download",
            releasesWebUrl = "${baseUrl()}/releases",
            allowInsecureLocalhost = true,
        )
        val resNoApk = clientNoApk.checkForUpdate(
            currentVersion = "3.0.0-beta.11",
            allowPrerelease = true,
            requireDirectApkAsset = true,
        )
        val unavailNoApk = assertIs<UpdateCheckResult.PackageUnavailable>(resNoApk)
        assertEquals("3.0.0-beta.13", unavailNoApk.candidate.entry.version)
        assertNull(unavailNoApk.candidate.apkUrl)
        assertNull(unavailNoApk.candidate.expectedSha256)
    }

    @Test
    fun cancellingStalledDownloadImmediatelyAbortsOkHttpCallAndAllowsImmediateRestart() = runBlocking {
        val payload = ByteArray(64 * 1024) { (it % 239).toByte() }
        val goodHash = sha256Hex(payload)
        val stalledStarted = CompletableDeferred<Unit>()
        val capturedStalledCall = AtomicReference<okhttp3.Call?>(null)
        val requestIndex = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val idx = requestIndex.incrementAndGet()
                return if (idx == 1) {
                    stalledStarted.complete(Unit)
                    // Stream 1 byte every 30 seconds: simulates a genuinely stalled socket read!
                    MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "application/vnd.android.package-archive")
                        .throttleBody(1, 30, TimeUnit.SECONDS)
                        .body(Buffer().write(payload))
                        .build()
                } else {
                    MockResponse.Builder()
                        .code(200)
                        .addHeader("Content-Type", "application/vnd.android.package-archive")
                        .body(Buffer().write(payload))
                        .build()
                }
            }
        }

        val trackingHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                capturedStalledCall.compareAndSet(null, chain.call())
                chain.proceed(chain.request())
            }
            .build()

        val client = AppUpdateClient(
            httpClient = trackingHttpClient,
            clock = FakeClockService(),
            allowInsecureLocalhost = true,
        )
        val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.12-android.apk")

        var cancelled = false
        val job1 = launch(Dispatchers.IO) {
            try {
                client.downloadAndVerifyApk(
                    downloadUrl = "${baseUrl()}/app.apk",
                    expectedSha256 = goodHash,
                    targetFile = targetApk,
                )
            } catch (_: CancellationException) {
                cancelled = true
            }
        }

        withTimeout(3_000L) { stalledStarted.await() }
        delay(120)

        val cancelStartNs = System.nanoTime()
        job1.cancel()

        // Immediately start download 2 to the SAME targetFile while download 1 is cancelling & cleaning up!
        val job2 = async(Dispatchers.IO) {
            client.downloadAndVerifyApk(
                downloadUrl = "${baseUrl()}/app.apk",
                expectedSha256 = goodHash,
                targetFile = targetApk,
            )
        }

        withTimeout(3_000L) { job1.join() }
        val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStartNs)
        assertTrue(cancelled, "Stalled download must cancel promptly")
        assertTrue(
            cancelElapsedMs < 2_500L,
            "Expected immediate OkHttp call abort (not 30s readTimeout), took ${cancelElapsedMs}ms",
        )
        assertTrue(capturedStalledCall.get()?.isCanceled() == true, "Expected active OkHttp Call to be cancelled")

        val saved = withTimeout(5_000L) { job2.await() }
        assertEquals(targetApk, saved)
        assertEquals(goodHash, AppUpdateClient.computeFileSha256(saved))
        assertTrue(tempDir.listFiles().orEmpty().none { it.name.endsWith(".part") })
    }
}
