package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import java.util.Collections
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class PeripheralServicesTest {

    @Test
    fun `1 MockHttpService records requests, supports case-insensitive headers, redacts toString, and rejects disposed scope`() = runBlocking {
        val mockHttp = MockHttpService()
        mockHttp.enqueue(
            HttpResponse(
                status = 200,
                headers = mapOf("X-Request-Id" to "req-42", "Content-Type" to "application/json"),
                body = """{"ok":true}""".toByteArray(Charsets.UTF_8),
            ),
        )

        val liveScope = Scope.root("http-live")
        val req = HttpRequest(
            method = "POST",
            url = "https://control.example/api/test",
            headers = mapOf("Authorization" to "Bearer super-secret-token"),
            body = """{"password":"secret-password"}""".toByteArray(Charsets.UTF_8),
        )

        // OWASP hygiene: toString must never expose Authorization token or raw body.
        assertFalse(req.toString().contains("super-secret-token"))
        assertFalse(req.toString().contains("secret-password"))

        val resp = mockHttp.request(req, scope = liveScope)
        assertEquals(200, resp.status)
        assertTrue(resp.isSuccessful)
        assertEquals("req-42", resp.header("x-request-id"))
        assertEquals("req-42", resp.header("X-REQUEST-ID"))
        assertEquals("application/json", resp.header("content-type"))
        assertFalse(resp.toString().contains("""{"ok":true}"""))
        assertEquals(1, mockHttp.recordedRequests.size)
        assertEquals(0, liveScope.abortListenerCountForTest)

        // Already-disposed scope cancels immediately without invoking or recording handler.
        liveScope.dispose()
        mockHttp.enqueueJson(200, """{"should":"not-run"}""")
        assertFailsWith<CancellationException> {
            mockHttp.request(req, scope = liveScope)
        }
        assertEquals(1, mockHttp.recordedRequests.size)
    }

    @Test
    fun `2 OkHttpService aborts in-flight call immediately on scope disposeAsync with zero listener leaks`() = runBlocking {
        val serverReceivedHang = CompletableDeferred<Unit>()
        val releaseServerHang = CompletableDeferred<Unit>()
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.target == "/ok") {
                    return MockResponse.Builder()
                        .code(200)
                        .addHeader("X-Trace-Id", "trace-1")
                        .body("""{"ok":true}""")
                        .build()
                }
                serverReceivedHang.complete(Unit)
                // Park dispatcher thread until test finishes tearing down.
                runBlocking {
                    withTimeout(5_000) { releaseServerHang.await() }
                }
                return MockResponse.Builder().code(200).body("{}").build()
            }
        }
        server.start()

        val client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        val http = OkHttpService(client)
        val scope = Scope.root("okhttp-scope")

        try {
            // Normal call succeeds and detaches onAbort listener cleanly.
            val okResp = http.request(HttpRequest("GET", server.url("/ok").toString()), scope = scope)
            assertEquals(200, okResp.status)
            assertEquals("trace-1", okResp.header("x-trace-id"))
            assertEquals(0, scope.abortListenerCountForTest)

            // In-flight hanging request aborts immediately when scope.disposeAsync() fires.
            val hangJob = async {
                assertFailsWith<CancellationException> {
                    http.request(HttpRequest("GET", server.url("/hang").toString()), scope = scope)
                }
            }
            withTimeout(5_000) { serverReceivedHang.await() }
            assertEquals(1, scope.abortListenerCountForTest)

            scope.disposeAsync()
            withTimeout(5_000) { hangJob.await() }
            assertEquals(0, scope.abortListenerCountForTest)
        } finally {
            releaseServerHang.complete(Unit)
            scope.dispose()
            server.close()
        }
    }

    @Test
    fun `3 InMemorySecretStoreService and SecureStoreAdapter provide async get set remove consistency`() = runBlocking {
        val memoryService = InMemorySecretStoreService()
        assertNull(memoryService.get("refresh_token"))
        memoryService.set("refresh_token", "rt-secret-value")
        assertEquals("rt-secret-value", memoryService.get("refresh_token"))
        assertEquals(setOf("refresh_token"), memoryService.snapshotKeys())
        assertFalse(memoryService.toString().contains("rt-secret-value"))
        memoryService.remove("refresh_token")
        assertNull(memoryService.get("refresh_token"))

        // Adapter stays 100% consistent with underlying synchronous SecureStore.
        val legacyStore = InMemorySecureStore()
        val adapter = SecureStoreAdapter(legacyStore)
        adapter.set("k1", "v1")
        assertEquals("v1", legacyStore.get("k1"))
        assertEquals("v1", adapter.get("k1"))
        legacyStore.put("k2", "v2")
        assertEquals("v2", adapter.get("k2"))
        adapter.remove("k1")
        assertNull(legacyStore.get("k1"))
        assertNull(adapter.get("k1"))
    }

    @Test
    fun `4 FakeClockService advanceBy wakes sleeps in deadline order and scope disposeAsync aborts sleep with zero leaks`() = runBlocking {
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L, initialMonotonicMs = 10_000L)
        val wokeOrder = Collections.synchronizedList(mutableListOf<String>())
        val liveScope = Scope.root("clock-live")

        val s500 = async {
            clock.sleep(500L, liveScope)
            wokeOrder.add("500")
        }
        val s100 = async {
            clock.sleep(100L, liveScope)
            wokeOrder.add("100")
        }
        val s300 = async {
            clock.sleep(300L, liveScope)
            wokeOrder.add("300")
        }

        // Let all 3 coroutines park deterministically without wall-clock sleeps.
        while (clock.pendingSleepCount < 3) {
            kotlinx.coroutines.yield()
        }
        assertEquals(3, liveScope.abortListenerCountForTest)

        clock.advanceBy(100L)
        assertEquals(1_700_000_000_100L, clock.nowMs())
        assertEquals(10_100L, clock.monotonicMs())
        withTimeout(2_000) { s100.await() }
        assertEquals(listOf("100"), wokeOrder)
        assertEquals(2, liveScope.abortListenerCountForTest)

        clock.advanceBy(400L)
        withTimeout(2_000) {
            s300.await()
            s500.await()
        }
        assertEquals(listOf("100", "300", "500"), wokeOrder)
        assertEquals(0, clock.pendingSleepCount)
        assertEquals(0, liveScope.abortListenerCountForTest)

        // Mid-sleep scope.disposeAsync() cancels immediately with zero leak.
        val cancelScope = Scope.root("clock-cancel")
        val cancelledSleep = async {
            assertFailsWith<CancellationException> {
                clock.sleep(60_000L, cancelScope)
            }
        }
        while (clock.pendingSleepCount < 1) {
            kotlinx.coroutines.yield()
        }
        assertEquals(1, cancelScope.abortListenerCountForTest)

        cancelScope.disposeAsync()
        withTimeout(2_000) { cancelledSleep.await() }
        assertEquals(0, clock.pendingSleepCount)
        assertEquals(0, cancelScope.abortListenerCountForTest)

        // Already-disposed scope fails fast before parking.
        assertFailsWith<CancellationException> {
            clock.sleep(1_000L, cancelScope)
        }
        assertEquals(0, clock.pendingSleepCount)

        liveScope.dispose()
        cancelScope.dispose()
    }

    @Test
    fun `5 mountPeripheralServices resolves lexically across appScope and supports child accountScope shadowing`() = runBlocking {
        val appScope = Scope.root("app")
        val appHttp = MockHttpService()
        val appSecret = InMemorySecretStoreService()
        val appClock = FakeClockService(initialNowMs = 1_000L)

        val mounted = mountPeripheralServices(appScope, appHttp, appSecret, appClock)
        assertSame(appHttp, mounted.http)
        assertSame(appSecret, mounted.secretStore)
        assertSame(appClock, mounted.clock)

        val accountScope = appScope.fork("account:alice")
        assertSame(appHttp, accountScope.require(PeripheralKeys.http))
        assertSame(appSecret, accountScope.require(PeripheralKeys.secretStore))
        assertSame(appClock, accountScope.require(PeripheralKeys.clock))

        // Shadow clock on accountScope without affecting appScope.
        val childClock = FakeClockService(initialNowMs = 9_999L)
        val revokeShadow = accountScope.provide(PeripheralKeys.clock, childClock)
        assertSame(childClock, accountScope.require(PeripheralKeys.clock))
        assertSame(appClock, appScope.require(PeripheralKeys.clock))

        revokeShadow()
        assertSame(appClock, accountScope.require(PeripheralKeys.clock))

        appScope.dispose()
    }
}
