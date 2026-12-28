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
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.OkHttpService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.OkHttpClient
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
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

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun throttledProgressReporterEnforcesOneSecondIntervalInFlightDedupErrorIsolationAndStop() = runTest {
        val fakeClock = FakeClockService(initialNowMs = 10_000L, initialMonotonicMs = 10_000L)
        fun setClockMs(targetMs: Long) {
            fakeClock.advanceBy(targetMs - fakeClock.monotonicMs())
        }
        val received = mutableListOf<DriveProgressReportPayload>()
        val errors = mutableListOf<Throwable>()
        val gate = CompletableDeferred<Unit>()
        val reporter = ThrottledDriveProgressReporter(
            totalBytes = 5_000_000L,
            scope = this,
            clock = fakeClock,
            intervalMs = 1000L,
            onError = { errors.add(it) },
            send = { payload ->
                received.add(payload)
                when (received.size) {
                    1 -> gate.await()
                    2 -> error("control plane transient 502")
                }
            },
        )

        // Drain queued sends before each assertion, including the negative checks.
        setClockMs(10_400L)
        reporter.report(200_000L)
        setClockMs(10_999L)
        reporter.report(400_000L)
        runCurrent()
        assertEquals(0, received.size)

        setClockMs(11_000L)
        reporter.report(500_000L)
        runCurrent()
        assertEquals(1, received.size)
        assertEquals("uploading", received[0].phase)
        assertEquals(500_000L, received[0].transferredBytes)
        assertEquals(5_000_000L, received[0].totalBytes)
        assertEquals(500_000L, received[0].bytesPerSecond)

        // The first send stays in flight across two otherwise eligible ticks.
        setClockMs(12_000L)
        reporter.report(1_000_000L)
        setClockMs(13_000L)
        reporter.report(1_500_000L)
        runCurrent()
        assertEquals(1, received.size)

        gate.complete(Unit)
        runCurrent() // Let the first send's finally clear inFlight.
        setClockMs(14_000L)
        reporter.report(2_000_000L)
        runCurrent()
        assertEquals(2, received.size)
        assertEquals("control plane transient 502", errors.single().message)

        // After the error, the next send still succeeds.
        setClockMs(15_000L)
        reporter.report(3_000_000L, DriveTransferProgressPhase.COMPLETING)
        runCurrent()
        assertEquals(3, received.size)
        assertEquals("completing", received[2].phase)
        assertEquals(3_000_000L, received[2].transferredBytes)

        reporter.stop()
        setClockMs(20_000L)
        reporter.report(5_000_000L)
        reporter.flush()
        runCurrent()
        assertEquals(3, received.size)
        assertEquals(1, errors.size)
    }

    private data class RecordedReq(val method: String, val path: String, val body: String?, val status: Int)

    private class UploadControl(private val id: String, private val putUrl: String) : DriveControlHttpTransport {
        val calls = CopyOnWriteArrayList<RecordedReq>()

        override suspend fun proxyAuthenticatedHttp(
            method: String,
            relativePath: String,
            headers: Map<String, String>,
            body: ByteArray?,
        ): ProxiedHttpResponse {
            // Like a real HTTP call, cleanup must still be able to run after the caller was cancelled.
            currentCoroutineContext().ensureActive()
            fun respond(status: Int, json: String) = ProxiedHttpResponse(status, emptyMap(), json.toByteArray())
            val response = when {
                method == "POST" && relativePath == "/drive/uploads" -> respond(
                    201,
                    """{"file":{"id":"$id"},"upload":{"url":"$putUrl","headers":{"Content-Type":"application/octet-stream"}}}""",
                )
                method == "POST" && relativePath == "/drive/uploads/$id/progress" ->
                    respond(503, """{"detail":"temporarily unavailable"}""")
                method == "POST" && relativePath == "/drive/files/$id/complete" ->
                    respond(200, """{"id":"$id","status":"ready"}""")
                method == "DELETE" -> respond(200, """{"ok":true}""")
                else -> respond(404, "{}")
            }
            calls.add(RecordedReq(method, relativePath, body?.toString(Charsets.UTF_8), response.status))
            return response
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun uploadToDriveFolderReportsProgressBeforePutReturnsAndCompletesAfter503() = runTest {
        val control = UploadControl("drv_ok_1", "https://storage.test/put-ok")
        val clock = FakeClockService()
        val uploadScope = Scope.root("upload-test", dispatcher = StandardTestDispatcher(testScheduler))
        val putResponse = CompletableDeferred<HttpResponse>()
        val http = MockHttpService { putResponse.await() }
        try {
            val service = AttachmentTransferService(
                controlHttp = control,
                tunnels = null,
                httpService = http,
                clock = clock,
                ownerScope = uploadScope,
                chunkSizeBytes = 8 * 1024,
            )
            val upload = async {
                service.uploadToDriveFolder(
                    filename = "demo.bin",
                    mimeType = "application/octet-stream",
                    data = ByteArray(32 * 1024) { 0x42 },
                    folder = "/Mobile",
                    onUploadProgress = { sent, _ -> if (sent == 8 * 1024L) clock.advanceBy(1_000L) },
                )
            }

            // PUT must stay open while the reporter runs. Returning now would let stop() cancel it.
            runCurrent()
            assertEquals("PUT", http.recordedRequests.single().method)
            assertFalse(upload.isCompleted)
            val initReq = control.calls.first()
            assertEquals("/drive/uploads", initReq.path)
            val initJson = Json.parseToJsonElement(assertNotNull(initReq.body)).jsonObject
            assertEquals("transfer", initJson["purpose"]?.jsonPrimitive?.content)
            assertEquals("mobile", initJson["source_kind"]?.jsonPrimitive?.content)
            assertEquals("demo.bin", initJson["filename"]?.jsonPrimitive?.content)

            val progress = assertNotNull(
                control.calls.singleOrNull { it.path == "/drive/uploads/drv_ok_1/progress" },
                "Expected one progress report while PUT was pending, got ${control.calls.map { it.path }}",
            )
            assertEquals("POST", progress.method)
            assertEquals(503, progress.status)
            val progressJson = Json.parseToJsonElement(assertNotNull(progress.body)).jsonObject
            assertEquals("uploading", progressJson["phase"]?.jsonPrimitive?.content)
            assertEquals(8 * 1024L, progressJson["transferred_bytes"]?.jsonPrimitive?.long)
            assertEquals(32 * 1024L, progressJson["total_bytes"]?.jsonPrimitive?.long)
            assertFalse(control.calls.any { it.path.endsWith("/complete") })

            putResponse.complete(HttpResponse(status = 200, headers = mapOf("ETag" to "\"etag-mobile-1\"")))
            assertEquals("drv_ok_1", upload.await())
            val complete = control.calls.single { it.path == "/drive/files/drv_ok_1/complete" }
            assertEquals("POST", complete.method)
            val completeJson = Json.parseToJsonElement(assertNotNull(complete.body)).jsonObject
            assertEquals("\"etag-mobile-1\"", completeJson["etag"]?.jsonPrimitive?.content)
            assertFalse(control.calls.any { it.method == "DELETE" })
            assertEquals(0, uploadScope.abortListenerCountForTest)
        } finally {
            putResponse.cancel()
            uploadScope.dispose()
        }
    }

    @Test
    fun failedPutDeletesReservationWithFailureReasonWithoutCompleting() = runTest {
        val control = UploadControl("drv_fail_2", "https://storage.test/put-500")
        val uploadScope = Scope.root("failed-upload", dispatcher = StandardTestDispatcher(testScheduler))
        try {
            val service = AttachmentTransferService(
                controlHttp = control,
                tunnels = null,
                httpService = MockHttpService { HttpResponse(status = 500) },
                clock = FakeClockService(),
                ownerScope = uploadScope,
            )
            val failure = assertFailsWith<ControlHttpException> {
                service.uploadToDriveFolder("bad.bin", null, ByteArray(16 * 1024), "/")
            }
            assertEquals(500, failure.statusCode)
            assertEquals("presigned_put_failed", failure.errorCode)
            val delete = control.calls.single { it.method == "DELETE" }
            assertTrue(delete.path.startsWith("/drive/files/drv_fail_2?reason=failed&error="), "Got ${delete.path}")
            assertEquals(failure.message, URLDecoder.decode(delete.path.substringAfter("&error="), Charsets.UTF_8.name()))
            assertFalse(control.calls.any { it.path.endsWith("/complete") })
            assertEquals(0, uploadScope.abortListenerCountForTest)
        } finally {
            uploadScope.dispose()
        }
    }

    @Test
    fun cancellingInFlightPutDeletesReservationWithoutCompleting() = runBlocking {
        // Keep the real OkHttp cancellation path, with the server holding the response until teardown.
        val stallStarted = CompletableDeferred<String>()
        val stallRelease = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val client = OkHttpClient()
        val uploadScope = Scope.root("cancel-upload")
        try {
            server.createContext("/put-stall") { exchange ->
                exchange.use {
                    it.requestBody.readBytes()
                    stallStarted.complete(it.requestMethod)
                    stallRelease.await()
                }
            }
            server.start()
            val control = UploadControl("drv_cancel_3", "http://127.0.0.1:${server.address.port}/put-stall")
            val service = AttachmentTransferService(
                controlHttp = control,
                tunnels = null,
                httpService = OkHttpService(client),
                clock = FakeClockService(),
                ownerScope = uploadScope,
            )
            val job = launch {
                service.uploadToDriveFolder("cancel.bin", null, ByteArray(16 * 1024), "/")
            }
            withTimeout(3_000) {
                assertEquals("PUT", stallStarted.await())
                job.cancelAndJoin()
            }
            assertTrue(job.isCancelled)
            val delete = control.calls.single { it.method == "DELETE" }
            assertEquals("/drive/files/drv_cancel_3?reason=cancelled", delete.path)
            assertFalse(control.calls.any { it.path.endsWith("/complete") })
            assertEquals(0, uploadScope.abortListenerCountForTest)
        } finally {
            stallRelease.countDown()
            server.stop(0)
            uploadScope.dispose()
            client.dispatcher.executorService.shutdown()
            client.connectionPool.evictAll()
        }
    }
}
