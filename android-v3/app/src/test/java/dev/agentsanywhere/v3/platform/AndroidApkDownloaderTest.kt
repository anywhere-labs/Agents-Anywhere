package dev.agentsanywhere.v3.platform

import com.sun.net.httpserver.HttpServer
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import dev.agentsanywhere.v3.core.update.AppUpdateException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class AndroidApkDownloaderTest {
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("aa-apk-downloader-test").toFile()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun downloadAndVerifyReusesCacheRejectsTamperHtmlAndInsecureUrls() = runBlocking {
        val payload = ByteArray(128 * 1024) { (it % 251).toByte() }
        val goodHash = sha256Hex(payload)
        val badHash = "f".repeat(64)
        val downloadCount = AtomicInteger(0)

        val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        server.executor = Executors.newCachedThreadPool()
        server.createContext("/good.apk") { exchange ->
            downloadCount.incrementAndGet()
            exchange.responseHeaders.add("Content-Type", "application/vnd.android.package-archive")
            exchange.sendResponseHeaders(200, payload.size.toLong())
            exchange.responseBody.use { it.write(payload) }
        }
        server.createContext("/html-error.apk") { exchange ->
            val body = "<html>Not an APK</html>".toByteArray()
            exchange.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.start()
        val baseUrl = "http://127.0.0.1:${server.address.port}"

        try {
            val downloader = AndroidApkDownloader(
                httpClient = OkHttpService.defaultUpdateOkHttpClient(),
                clock = FakeClockService(),
                allowInsecureLocalhost = true,
                targetFileForVersion = { v -> File(tempDir, "AgentsAnywhere-$v-android.apk") },
            )
            val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.8-android.apk")
            var maxDownloaded = 0L

            // 1. Fresh download + SHA-256 verification.
            val saved = downloader.downloadAndVerifyFile(
                downloadUrl = "$baseUrl/good.apk",
                expectedSha256 = goodHash,
                targetFile = targetApk,
            ) { downloaded, _, _ ->
                if (downloaded > maxDownloaded) maxDownloaded = downloaded
            }
            assertEquals(targetApk, saved)
            assertEquals(payload.size.toLong(), saved.length())
            assertEquals(payload.size.toLong(), maxDownloaded)
            assertEquals(1, downloadCount.get())
            assertTrue(tempDir.listFiles().orEmpty().none { it.name.endsWith(".part") })

            // 2. Second download with same hash reuses cached verified APK without network call.
            downloader.downloadAndVerifyFile(
                downloadUrl = "$baseUrl/good.apk",
                expectedSha256 = goodHash,
                targetFile = targetApk,
            )
            assertEquals(1, downloadCount.get())

            // 3. Checksum mismatch rejects tampered payload and removes partial file.
            val tamperTarget = File(tempDir, "tamper.apk")
            val tamperErr = runCatching {
                downloader.downloadAndVerifyFile(
                    downloadUrl = "$baseUrl/good.apk",
                    expectedSha256 = badHash,
                    targetFile = tamperTarget,
                )
            }.exceptionOrNull()
            assertTrue("Expected ChecksumMismatch, got $tamperErr", tamperErr is AppUpdateException.ChecksumMismatch)
            assertFalse(tamperTarget.exists())
            assertTrue(tempDir.listFiles().orEmpty().none { it.name.endsWith(".part") })

            // 4. Rejects HTML response masquerading as APK.
            val htmlErr = runCatching {
                downloader.downloadAndVerifyFile(
                    downloadUrl = "$baseUrl/html-error.apk",
                    expectedSha256 = goodHash,
                    targetFile = File(tempDir, "html.apk"),
                )
            }.exceptionOrNull()
            assertTrue("Expected Network error on HTML body, got $htmlErr", htmlErr is AppUpdateException.Network)

            // 5. Rejects non-HTTPS URLs in production mode.
            val strictDownloader = AndroidApkDownloader(
                httpClient = OkHttpService.defaultUpdateOkHttpClient(),
                clock = FakeClockService(),
                allowInsecureLocalhost = false,
                targetFileForVersion = { v -> File(tempDir, "AgentsAnywhere-$v-android.apk") },
            )
            val invalidUrlErr = runCatching {
                strictDownloader.downloadAndVerifyFile(
                    downloadUrl = "http://example.com/app.apk",
                    expectedSha256 = goodHash,
                    targetFile = File(tempDir, "insecure.apk"),
                )
            }.exceptionOrNull()
            assertTrue("Expected InvalidUrl, got $invalidUrlErr", invalidUrlErr is AppUpdateException.InvalidUrl)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun disposingAttemptScopeImmediatelyAbortsStalledDownloadAndAllowsImmediateRestart() = runBlocking {
        val payload = ByteArray(64 * 1024) { (it % 239).toByte() }
        val goodHash = sha256Hex(payload)
        val firstChunkDelivered = CompletableDeferred<Unit>()
        val capturedStalledCall = AtomicReference<okhttp3.Call?>(null)
        val requestIndex = AtomicInteger(0)
        val releaseStalledSocket = CompletableDeferred<Unit>()

        val serverSocket = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val serverThread = Thread {
            while (!serverSocket.isClosed) {
                val client = runCatching { serverSocket.accept() }.getOrNull() ?: break
                val idx = requestIndex.incrementAndGet()
                Thread {
                    client.use { sock ->
                        val input = sock.getInputStream().bufferedReader()
                        // Drain request headers.
                        while (true) {
                            val line = runCatching { input.readLine() }.getOrNull() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        val headers = buildString {
                            append("HTTP/1.1 200 OK\r\n")
                            append("Content-Type: application/vnd.android.package-archive\r\n")
                            append("Content-Length: ${payload.size}\r\n")
                            append("Connection: close\r\n\r\n")
                        }.toByteArray(Charsets.US_ASCII)
                        runCatching {
                            out.write(headers)
                            if (idx == 1) {
                                // Write 1024 bytes then intentionally stall until test tears down!
                                out.write(payload, 0, 1024)
                                out.flush()
                                firstChunkDelivered.complete(Unit)
                                runBlocking { releaseStalledSocket.await() }
                            } else {
                                out.write(payload)
                                out.flush()
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val baseUrl = "http://127.0.0.1:${serverSocket.localPort}"
        val trackingHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                capturedStalledCall.compareAndSet(null, chain.call())
                chain.proceed(chain.request())
            }
            .build()

        val downloader = AndroidApkDownloader(
            httpClient = trackingHttpClient,
            clock = FakeClockService(),
            allowInsecureLocalhost = true,
            targetFileForVersion = { v -> File(tempDir, "AgentsAnywhere-$v-android.apk") },
        )
        val targetApk = File(tempDir, "AgentsAnywhere-3.0.0-beta.12-android.apk")
        val attempt1Scope = Scope.root("apk-attempt-1")
        val attempt2Scope = Scope.root("apk-attempt-2")

        try {
            var cancelled = false
            val firstProgress = CompletableDeferred<Unit>()
            val job1 = launch(Dispatchers.IO) {
                try {
                    downloader.downloadAndVerifyFile(
                        downloadUrl = "$baseUrl/app.apk",
                        expectedSha256 = goodHash,
                        targetFile = targetApk,
                        scope = attempt1Scope,
                    ) { downloaded, _, _ ->
                        if (downloaded > 0L) firstProgress.complete(Unit)
                    }
                } catch (_: CancellationException) {
                    cancelled = true
                }
            }

            withTimeout(3_000L) {
                firstChunkDelivered.await()
                firstProgress.await()
            }

            val cancelStartNs = System.nanoTime()
            // Disposing attempt1Scope triggers `scope.onAbort` -> immediate `call.cancel()`.
            attempt1Scope.dispose()

            // Immediately start download 2 to the SAME targetFile while attempt 1 cleans up its unique `.part`!
            val job2 = async(Dispatchers.IO) {
                downloader.downloadAndVerifyFile(
                    downloadUrl = "$baseUrl/app.apk",
                    expectedSha256 = goodHash,
                    targetFile = targetApk,
                    scope = attempt2Scope,
                )
            }

            withTimeout(3_000L) { job1.join() }
            val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStartNs)
            assertTrue("Stalled download must cancel promptly", cancelled)
            assertTrue(
                "Expected immediate OkHttp abort (not 30s readTimeout), took ${cancelElapsedMs}ms",
                cancelElapsedMs < 2_500L,
            )
            assertTrue("Expected active OkHttp Call to be cancelled", capturedStalledCall.get()?.isCanceled() == true)

            val saved = withTimeout(5_000L) { job2.await() }
            assertEquals(targetApk, saved)
            assertEquals(goodHash, AndroidApkDownloader.computeFileSha256(saved))
            assertTrue(tempDir.listFiles().orEmpty().none { it.name.endsWith(".part") })
        } finally {
            releaseStalledSocket.complete(Unit)
            attempt1Scope.dispose()
            attempt2Scope.dispose()
            runCatching { serverSocket.close() }
            serverThread.join(1_000L)
        }
    }

    @Test
    fun failedApkReplacementRestoresPreviousApkWithoutPartialOverwrite() = runBlocking {
        val originalApkBytes = "ORIGINAL-SIGNED-APK-V1".toByteArray(Charsets.UTF_8)
        val incomingApkBytes = ByteArray(16 * 1024) { ((it * 31) % 251).toByte() }
        val incomingHash = sha256Hex(incomingApkBytes)

        val targetApk = File(tempDir, "AgentsAnywhere-3.0.1-android.apk")
        targetApk.writeBytes(originalApkBytes)

        val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        server.executor = Executors.newCachedThreadPool()
        server.createContext("/new.apk") { exchange ->
            exchange.responseHeaders.add("Content-Type", "application/vnd.android.package-archive")
            exchange.sendResponseHeaders(200, incomingApkBytes.size.toLong())
            exchange.responseBody.use { it.write(incomingApkBytes) }
        }
        server.start()
        val baseUrl = "http://127.0.0.1:${server.address.port}"

        val failingReplaceOps = object : FileReplaceOps {
            override fun moveAtomicReplace(source: File, target: File) {
                throw IOException("simulated atomic move failure")
            }

            override fun moveReplace(source: File, target: File) {
                if (source.name.endsWith(".bak")) {
                    DefaultFileReplaceOps.moveReplace(source, target)
                    return
                }
                throw IOException("simulated replace move failure")
            }

            override fun rename(source: File, target: File): Boolean {
                if (source.name.endsWith(".part")) return false
                return DefaultFileReplaceOps.rename(source, target)
            }

            override fun exists(file: File): Boolean = DefaultFileReplaceOps.exists(file)
            override fun delete(file: File): Boolean = DefaultFileReplaceOps.delete(file)
        }

        try {
            val downloader = AndroidApkDownloader(
                httpClient = OkHttpService.defaultUpdateOkHttpClient(),
                clock = FakeClockService(),
                allowInsecureLocalhost = true,
                targetFileForVersion = { targetApk },
                fileReplaceOps = failingReplaceOps,
            )
            val err = runCatching {
                downloader.downloadAndVerifyFile(
                    downloadUrl = "$baseUrl/new.apk",
                    expectedSha256 = incomingHash,
                    targetFile = targetApk,
                )
            }.exceptionOrNull()
            assertTrue("Expected failure when replacement fails, got $err", err != null)

            // Previous APK MUST remain intact (never deleted or partially overwritten by copyTo).
            assertTrue("Original APK must still exist", targetApk.isFile)
            assertEquals(
                originalApkBytes.toList(),
                targetApk.readBytes().toList(),
            )
            val leftovers = tempDir.listFiles().orEmpty()
                .filter { it.name.endsWith(".part") || it.name.endsWith(".bak") }
            assertTrue("Expected zero leftover .part/.bak files, found $leftovers", leftovers.isEmpty())
        } finally {
            server.stop(0)
        }
    }
}
