package dev.agentsanywhere.v3.core

import com.sun.net.httpserver.HttpServer
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.DriveControlHttpTransport
import dev.agentsanywhere.v3.core.mesh.DriveProgressReportPayload
import dev.agentsanywhere.v3.core.mesh.DriveTransferProgressPhase
import dev.agentsanywhere.v3.core.mesh.DriveTransferSourceKind
import dev.agentsanywhere.v3.core.mesh.DriveUploadAbortReason
import dev.agentsanywhere.v3.core.mesh.DriveUploadProtocol
import dev.agentsanywhere.v3.core.mesh.ThrottledDriveProgressReporter
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.OkHttpService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.OkHttpClient
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DriveUploadProgressTest {

    @Test
    fun createUploadPayloadEnforcesSourceKindAndEncryptedZeroPlaintextRedline() {
        // 1. Plaintext large attachment
        val plainAttachment = DriveUploadProtocol.buildCreateUploadPayload(
            sizeBytes = 12_345_678L,
            sha256Hex = "a".repeat(64),
            filename = "report.pdf",
            mimeType = "application/pdf",
            folder = "/Transfers",
            encryptionMode = "none",
            sourceKind = DriveTransferSourceKind.ATTACHMENT,
            sourceDeviceId = "dev-mac-1",
            sourceDeviceName = "  " + "M".repeat(200) + "  ",
        )
        assertEquals("transfer", plainAttachment["purpose"]?.jsonPrimitive?.content)
        assertEquals("attachment", plainAttachment["source_kind"]?.jsonPrimitive?.content)
        assertEquals("dev-mac-1", plainAttachment["source_device_id"]?.jsonPrimitive?.content)
        assertEquals("M".repeat(128), plainAttachment["source_device_name"]?.jsonPrimitive?.content)
        assertEquals("report.pdf", plainAttachment["filename"]?.jsonPrimitive?.content)
        assertEquals("application/pdf", plainAttachment["mime_type"]?.jsonPrimitive?.content)
        assertEquals("none", plainAttachment["encryption_mode"]?.jsonPrimitive?.content)
        assertNull(plainAttachment["encryption_nonce"])

        // 2. E2EE large attachment: MUST omit filename, mime_type, source_path!
        val encryptedAttachment = DriveUploadProtocol.buildCreateUploadPayload(
            sizeBytes = 12_345_694L,
            sha256Hex = "b".repeat(64),
            filename = "secret-salary.xlsx",
            mimeType = "application/vnd.ms-excel",
            folder = "/Transfers",
            encryptionMode = "ephemeral_key",
            encryptionNonce = "abcdefghijklmnop",
            sourceKind = DriveTransferSourceKind.ATTACHMENT,
            sourceDeviceId = "dev-enc-2",
            sourceDeviceName = "Private Laptop",
            sourcePath = "/Users/alice/secret-salary.xlsx",
        )
        assertEquals("transfer", encryptedAttachment["purpose"]?.jsonPrimitive?.content)
        assertEquals("ephemeral_key", encryptedAttachment["encryption_mode"]?.jsonPrimitive?.content)
        assertEquals("abcdefghijklmnop", encryptedAttachment["encryption_nonce"]?.jsonPrimitive?.content)
        assertEquals("attachment", encryptedAttachment["source_kind"]?.jsonPrimitive?.content)
        assertEquals("dev-enc-2", encryptedAttachment["source_device_id"]?.jsonPrimitive?.content)
        assertEquals("Private Laptop", encryptedAttachment["source_device_name"]?.jsonPrimitive?.content)
        assertFalse(encryptedAttachment.containsKey("filename"), "Encrypted upload MUST NOT leak plaintext filename")
        assertFalse(encryptedAttachment.containsKey("mime_type"), "Encrypted upload MUST NOT leak plaintext mime_type")
        assertFalse(encryptedAttachment.containsKey("source_path"), "Encrypted upload MUST NOT leak plaintext source_path")

        // 3. Native direct Cloud Drive upload
        val mobileUpload = DriveUploadProtocol.buildCreateUploadPayload(
            sizeBytes = 4096L,
            sha256Hex = "c".repeat(64),
            filename = "photo.jpg",
            mimeType = "image/jpeg",
            folder = "/Photos",
            encryptionMode = "none",
            sourceKind = DriveTransferSourceKind.MOBILE,
        )
        assertEquals("transfer", mobileUpload["purpose"]?.jsonPrimitive?.content)
        assertEquals("mobile", mobileUpload["source_kind"]?.jsonPrimitive?.content)
        assertEquals("photo.jpg", mobileUpload["filename"]?.jsonPrimitive?.content)
        assertEquals("/Photos", mobileUpload["folder"]?.jsonPrimitive?.content)
    }

    @Test
    fun deletePathsEncodeCancelledAndFailedReasonsWith500CharLimit() {
        assertEquals(
            "/drive/files/drv_abc?reason=cancelled",
            DriveUploadProtocol.deletePath("drv_abc", DriveUploadAbortReason.CANCELLED, error = "should be ignored"),
        )

        val longErr = "S3 PUT 失败: " + "x".repeat(600)
        val failedPath = DriveUploadProtocol.deletePath("drv_abc", DriveUploadAbortReason.FAILED, error = longErr)
        assertTrue(failedPath.startsWith("/drive/files/drv_abc?reason=failed&error="))
        val encodedErr = failedPath.substringAfter("&error=")
        val decodedErr = URLDecoder.decode(encodedErr, Charsets.UTF_8.name())
        assertEquals(500, decodedErr.length)
        assertTrue(decodedErr.startsWith("S3 PUT 失败: "))

        assertEquals(
            "/drive/files/drv_abc?reason=failed",
            DriveUploadProtocol.deletePath("drv_abc", DriveUploadAbortReason.FAILED, error = "   "),
        )
    }

    @Test
    fun throttledProgressReporterEnforcesOneSecondIntervalInFlightDedupErrorIsolationAndStop() = runBlocking {
        val fakeClock = FakeClockService(initialNowMs = 10_000L, initialMonotonicMs = 10_000L)
        fun setClockMs(targetMs: Long) {
            fakeClock.advanceBy(targetMs - fakeClock.monotonicMs())
        }
        val received = Collections.synchronizedList(mutableListOf<DriveProgressReportPayload>())
        val errors = Collections.synchronizedList(mutableListOf<Throwable>())
        val gate = CompletableDeferred<Unit>()
        val firstStarted = CompletableDeferred<Unit>()
        val secondDone = CompletableDeferred<Unit>()
        val thirdDone = CompletableDeferred<Unit>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        try {
            var callIndex = 0
            val reporter = ThrottledDriveProgressReporter(
                totalBytes = 5_000_000L,
                scope = scope,
                clock = fakeClock,
                intervalMs = 1000L,
                onError = { errors.add(it) },
                send = { payload ->
                    val idx = ++callIndex
                    received.add(payload)
                    when (idx) {
                        1 -> {
                            firstStarted.complete(Unit)
                            gate.await()
                        }
                        2 -> {
                            secondDone.complete(Unit)
                            error("control plane transient 502")
                        }
                        3 -> {
                            thirdDone.complete(Unit)
                        }
                    }
                },
            )

            // Under 1000ms: throttled
            setClockMs(10_400L)
            reporter.report(200_000L)
            setClockMs(10_999L)
            reporter.report(400_000L)
            assertEquals(0, received.size)

            // At 1000ms: first request fires with 500_000 B/s
            setClockMs(11_000L)
            reporter.report(500_000L)
            firstStarted.await()
            assertEquals(1, received.size)
            assertEquals("uploading", received[0].phase)
            assertEquals(500_000L, received[0].transferredBytes)
            assertEquals(5_000_000L, received[0].totalBytes)
            assertEquals(500_000L, received[0].bytesPerSecond)

            // While request #1 is STILL in flight, ticks at 12_000ms and 13_000ms must be skipped!
            setClockMs(12_000L)
            reporter.report(1_000_000L)
            setClockMs(13_000L)
            reporter.report(1_500_000L)
            assertEquals(1, received.size)

            // Release request #1 -> allow inFlight flag to clear
            gate.complete(Unit)
            delay(40)

            // Next tick at 14_000ms fires request #2, which throws -> silently routed to onError, does NOT crash
            setClockMs(14_000L)
            reporter.report(2_000_000L)
            secondDone.await()
            delay(40)
            assertEquals(2, received.size)
            assertEquals(1, errors.size)

            // After error, request #3 still succeeds
            setClockMs(15_000L)
            reporter.report(3_000_000L, DriveTransferProgressPhase.COMPLETING)
            thirdDone.await()
            delay(40)
            assertEquals(3, received.size)
            assertEquals("completing", received[2].phase)
            assertEquals(3_000_000L, received[2].transferredBytes)

            // After stop(), no further requests may be sent
            reporter.stop()
            setClockMs(20_000L)
            reporter.report(5_000_000L)
            reporter.flush()
            delay(40)
            assertEquals(3, received.size)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun uploadToDriveFolderStreamsProgressHandlesProgressFailureAndCleansUpOnFailureAndCancel() = runBlocking {
        // Real loopback HTTP server simulating presigned S3 PUT targets
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val stallStarted = CountDownLatch(1)
        val stallRelease = CountDownLatch(1)
        server.createContext("/put-ok") { ex ->
            ex.requestBody.readBytes()
            ex.responseHeaders.add("ETag", "\"etag-mobile-1\"")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }
        server.createContext("/put-500") { ex ->
            ex.requestBody.readBytes()
            ex.sendResponseHeaders(500, -1)
            ex.close()
        }
        server.createContext("/put-stall") { ex ->
            stallStarted.countDown()
            // Hold open until test cancels or releases
            runCatching {
                ex.requestBody.read()
                stallRelease.await(5, TimeUnit.SECONDS)
            }
            runCatching { ex.close() }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val fakeNow = AtomicLong(1_000L)

            // ── Case 1: Happy path with /progress returning HTTP 503 (must NOT break PUT or /complete) ──
            data class RecordedReq(val method: String, val path: String, val body: String?)
            val calls1 = Collections.synchronizedList(mutableListOf<RecordedReq>())
            val transport1 = DriveControlHttpTransport { method, path, _, body ->
                val text = body?.toString(Charsets.UTF_8)
                calls1.add(RecordedReq(method, path, text))
                when {
                    method == "POST" && path == "/drive/uploads" -> ProxiedHttpResponse(
                        status = 201,
                        headers = emptyMap(),
                        body = """{"file":{"id":"drv_ok_1"},"upload":{"url":"$baseUrl/put-ok","headers":{"Content-Type":"application/octet-stream"}}}"""
                            .toByteArray(Charsets.UTF_8),
                    )
                    method == "POST" && path == "/drive/uploads/drv_ok_1/progress" -> ProxiedHttpResponse(
                        status = 503,
                        headers = emptyMap(),
                        body = """{"detail":"temporary unavailable"}""".toByteArray(Charsets.UTF_8),
                    )
                    method == "POST" && path == "/drive/files/drv_ok_1/complete" -> ProxiedHttpResponse(
                        status = 200,
                        headers = emptyMap(),
                        body = """{"id":"drv_ok_1","status":"ready"}""".toByteArray(Charsets.UTF_8),
                    )
                    else -> ProxiedHttpResponse(200, emptyMap(), ByteArray(0))
                }
            }

            val tickingClock = object : dev.agentsanywhere.v3.core.services.ClockService {
                override fun nowMs(): Long = fakeNow.addAndGet(60L)
                override fun monotonicMs(): Long = fakeNow.get()
                override suspend fun sleep(ms: Long, scope: dev.agentsanywhere.v3.core.scope.Scope?) = Unit
            }
            val uploadScope = dev.agentsanywhere.v3.core.scope.Scope.root("upload-test", dispatcher = Dispatchers.IO)
            val svc1 = AttachmentTransferService(
                controlHttp = transport1,
                tunnels = null,
                httpService = MockHttpService { req ->
                    assertEquals("PUT", req.method)
                    HttpResponse(status = 200, headers = mapOf("ETag" to "\"etag-mobile-1\""))
                },
                clock = tickingClock,
                ownerScope = uploadScope,
                progressIntervalMs = 50L,
                chunkSizeBytes = 8 * 1024,
            )
            val fileId = svc1.uploadToDriveFolder(
                filename = "demo.bin",
                mimeType = "application/octet-stream",
                data = ByteArray(32 * 1024) { 0x42 },
                folder = "/Mobile",
            )
            assertEquals("drv_ok_1", fileId)
            delay(50)

            val initReq = calls1.first { it.path == "/drive/uploads" }
            val initJson = Json.parseToJsonElement(assertNotNull(initReq.body)).jsonObject
            assertEquals("transfer", initJson["purpose"]?.jsonPrimitive?.content)
            assertEquals("mobile", initJson["source_kind"]?.jsonPrimitive?.content)
            assertEquals("demo.bin", initJson["filename"]?.jsonPrimitive?.content)
            assertTrue(calls1.any { it.path == "/drive/uploads/drv_ok_1/progress" }, "Should have reported progress during PUT")
            val progressReq = calls1.first { it.path == "/drive/uploads/drv_ok_1/progress" }
            val progressJson = Json.parseToJsonElement(assertNotNull(progressReq.body)).jsonObject
            assertEquals("uploading", progressJson["phase"]?.jsonPrimitive?.content)
            assertEquals(32 * 1024L, progressJson["total_bytes"]?.jsonPrimitive?.long)
            assertTrue(calls1.any { it.path == "/drive/files/drv_ok_1/complete" })
            assertFalse(calls1.any { it.method == "DELETE" })

            // ── Case 2: S3 PUT returns HTTP 500 -> DELETE /drive/files/{id}?reason=failed&error=... ──
            val calls2 = Collections.synchronizedList(mutableListOf<RecordedReq>())
            val transport2 = DriveControlHttpTransport { method, path, _, body ->
                calls2.add(RecordedReq(method, path, body?.toString(Charsets.UTF_8)))
                if (method == "POST" && path == "/drive/uploads") {
                    ProxiedHttpResponse(
                        201,
                        emptyMap(),
                        """{"file":{"id":"drv_fail_2"},"upload":{"url":"$baseUrl/put-500","headers":{}}}""".toByteArray(),
                    )
                } else {
                    ProxiedHttpResponse(200, emptyMap(), """{"ok":true}""".toByteArray())
                }
            }
            val svc2 = AttachmentTransferService(
                controlHttp = transport2,
                tunnels = null,
                httpService = MockHttpService { HttpResponse(status = 500) },
                clock = FakeClockService(initialNowMs = 1_000L),
                ownerScope = uploadScope,
            )
            assertFailsWith<ControlHttpException> {
                svc2.uploadToDriveFolder("bad.bin", null, ByteArray(16 * 1024), "/")
            }
            val delFailed = calls2.firstOrNull { it.method == "DELETE" }
            assertNotNull(delFailed, "Failed PUT must trigger DELETE cleanup")
            assertTrue(delFailed.path.startsWith("/drive/files/drv_fail_2?reason=failed&error="), "Got ${delFailed.path}")
            assertFalse(calls2.any { it.path.endsWith("/complete") })

            // ── Case 3: Coroutine cancelled mid-PUT -> DELETE /drive/files/{id}?reason=cancelled ──
            val calls3 = Collections.synchronizedList(mutableListOf<RecordedReq>())
            val transport3 = DriveControlHttpTransport { method, path, _, body ->
                calls3.add(RecordedReq(method, path, body?.toString(Charsets.UTF_8)))
                if (method == "POST" && path == "/drive/uploads") {
                    ProxiedHttpResponse(
                        201,
                        emptyMap(),
                        """{"file":{"id":"drv_cancel_3"},"upload":{"url":"$baseUrl/put-stall","headers":{}}}""".toByteArray(),
                    )
                } else {
                    ProxiedHttpResponse(200, emptyMap(), """{"ok":true}""".toByteArray())
                }
            }
            val svc3 = AttachmentTransferService(
                controlHttp = transport3,
                tunnels = null,
                httpService = OkHttpService(OkHttpClient()),
                clock = FakeClockService(initialNowMs = 1_000L),
                ownerScope = uploadScope,
            )
            val job = launch(Dispatchers.IO) {
                svc3.uploadToDriveFolder("cancel.bin", null, ByteArray(16 * 1024), "/")
            }
            assertTrue(stallStarted.await(3, TimeUnit.SECONDS), "Stalled PUT should start promptly")
            job.cancel(CancellationException("user aborted"))
            job.join()
            stallRelease.countDown()

            val delCancelled = calls3.firstOrNull { it.method == "DELETE" }
            assertNotNull(delCancelled, "Cancelled PUT must trigger NonCancellable DELETE cleanup")
            assertEquals("/drive/files/drv_cancel_3?reason=cancelled", delCancelled.path)
            assertFalse(calls3.any { it.path.endsWith("/complete") })
        } finally {
            stallRelease.countDown()
            server.stop(0)
        }
    }
}
