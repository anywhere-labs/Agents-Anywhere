package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthSessionPeripheralTest {

    private fun tokenResponseJson(
        accessToken: String,
        refreshToken: String,
        expiresIn: Long = 300L,
        clientId: String = "android-test-client",
    ): String = """
        {
          "access_token": "$accessToken",
          "refresh_token": "$refreshToken",
          "expires_in": $expiresIn,
          "client_id": "$clientId",
          "user": {
            "id": "user-1",
            "email": "alice@example.com",
            "display_name": "Alice",
            "role": "admin"
          }
        }
    """.trimIndent()

    @Test
    fun `1 signInLocal persists refresh token and validAccessToken hits in-memory cache without calling refresh`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenResponseJson("acc-1", "rt-1", expiresIn = 300L))

        val session = AuthSession.fromScope(appScope)
        val signedIn = session.signInLocal("https://control.example", "alice@example.com", "pw")
        assertEquals("user-1", signedIn.user.id)
        assertTrue(session.isSignedIn)

        // Refresh token persisted in async SecretStoreService.
        val persisted = secretStore.get(AuthSession.DEFAULT_STORAGE_KEY)
        assertNotNull(persisted)
        assertTrue(persisted.contains("rt-1"))

        // Multiple validAccessToken calls within TTL hit memory cache (0 /auth/refresh requests).
        assertEquals("acc-1", session.validAccessToken())
        assertEquals("acc-1", session.validAccessToken())
        assertEquals(1, mockHttp.recordedRequests.size)
        assertTrue(mockHttp.recordedRequests[0].url.endsWith("/auth/login"))

        appScope.dispose()
    }

    @Test
    fun `2 advancing FakeClock past expiry coalesces 5 concurrent refreshes into one single-flight request`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val refreshCount = AtomicInteger(0)

        mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") ->
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenResponseJson("acc-1", "rt-1", expiresIn = 300L).toByteArray())
                req.url.endsWith("/auth/refresh") -> {
                    refreshCount.incrementAndGet()
                    refreshEntered.complete(Unit)
                    releaseRefresh.await()
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenResponseJson("acc-2", "rt-2", expiresIn = 300L).toByteArray())
                }
                else -> HttpResponse(404)
            }
        }

        val session = AuthSession.fromScope(appScope)
        session.signInLocal("https://control.example", "alice@example.com", "pw")

        // Advance FakeClock 250s (past 300s - 60s fresh margin) -> access token expired in 0ms!
        fakeClock.advanceBy(250_000L)

        val callers = (1..5).map {
            async { session.validAccessToken() }
        }
        withTimeout(3_000) { refreshEntered.await() }
        releaseRefresh.complete(Unit)

        val tokens = withTimeout(3_000) { callers.awaitAll() }
        assertEquals(List(5) { "acc-2" }, tokens)
        assertEquals(1, refreshCount.get())
        assertTrue(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY).orEmpty().contains("rt-2"))

        appScope.dispose()
    }

    @Test
    fun `3 transient HTTP 503 and network errors on refresh preserve signed-in session and refresh token`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenResponseJson("acc-1", "rt-keep", expiresIn = 300L))
        mockHttp.enqueueJson(503, """{"code":"service_unavailable","detail":"backend restarting"}""")
        mockHttp.enqueueError(IOException("temporary dns failure"))

        val session = AuthSession.fromScope(appScope)
        session.signInLocal("https://control.example", "alice@example.com", "pw")
        fakeClock.advanceBy(300_000L)

        // Transient 503 must NOT sign the user out.
        val err503 = assertFailsWith<ControlHttpException> { session.validAccessToken() }
        assertEquals(503, err503.statusCode)
        assertTrue(session.isSignedIn)
        assertTrue(session.state.value is AuthState.SignedIn)
        assertTrue(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY).orEmpty().contains("rt-keep"))

        // Transient network error must NOT sign the user out.
        val errNet = assertFailsWith<ControlHttpException> { session.validAccessToken() }
        assertEquals("network_error", errNet.errorCode)
        assertTrue(session.isSignedIn)
        assertTrue(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY).orEmpty().contains("rt-keep"))

        appScope.dispose()
    }

    @Test
    fun `4 definitive HTTP 401 on refresh clears local credentials and transitions to SignedOut`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenResponseJson("acc-1", "rt-revoked", expiresIn = 300L))
        mockHttp.enqueueJson(401, """{"code":"invalid_refresh_token","detail":"session revoked"}""")

        val session = AuthSession.fromScope(appScope)
        session.signInLocal("https://control.example", "alice@example.com", "pw")
        fakeClock.advanceBy(300_000L)

        val err401 = assertFailsWith<ControlHttpException> { session.validAccessToken() }
        assertTrue(err401.isUnauthorized)
        assertFalse(session.isSignedIn)
        assertEquals(AuthState.SignedOut, session.state.value)
        assertNull(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY))

        appScope.dispose()
    }

    @Test
    fun `5 ControlHttpClient validates relative paths and propagates Scope cancellation as CancellationException`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val client = ControlHttpClient.fromScope(appScope, "https://control.example")

        // Relative path origin isolation: reject absolute URL, protocol-relative //, and .. traversal.
        for (badPath in listOf(
            "https://evil.example/steal",
            "//evil.example/steal",
            "/drive/../admin",
            "/drive/ok\r\nX-Injected: 1",
        )) {
            assertFailsWith<IllegalArgumentException> {
                client.proxyRelativeRequest("GET", badPath, accessToken = "tok")
            }
        }
        assertTrue(mockHttp.recordedRequests.isEmpty())

        // Scope cancellation propagates CancellationException directly (never disguised as ControlHttpException).
        val pageScope = appScope.fork("page")
        val started = CompletableDeferred<Unit>()
        mockHttp.enqueueHandler {
            started.complete(Unit)
            CompletableDeferred<HttpResponse>().await()
        }

        val inFlight = async {
            assertFailsWith<CancellationException> {
                client.authConfig(scope = pageScope)
            }
        }
        withTimeout(3_000) { started.await() }
        assertEquals(1, pageScope.abortListenerCountForTest)

        pageScope.disposeAsync()
        withTimeout(3_000) { inFlight.await() }
        assertEquals(0, pageScope.abortListenerCountForTest)

        appScope.dispose()
    }

    @Test
    fun `6 fetchDriveQuota listMcpGrants and revokeMcpGrant succeed and retry once after 401 token refresh`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        // 1. Sign in -> acc-1
        mockHttp.enqueueJson(200, tokenResponseJson("acc-1", "rt-1", expiresIn = 300L))
        // 2. Normal fetchDriveQuota with acc-1
        mockHttp.enqueueJson(
            200,
            """{"enabled":true,"used_bytes":1024,"quota_bytes":1048576,"max_file_bytes":65536,"default_ttl_seconds":3600,"file_count":2}""",
        )
        // 3. listMcpGrants hits 401 -> refreshes to acc-2 -> retries listMcpGrants and succeeds
        mockHttp.enqueueJson(401, """{"code":"token_expired","detail":"access token expired"}""")
        mockHttp.enqueueJson(200, tokenResponseJson("acc-2", "rt-2", expiresIn = 300L))
        mockHttp.enqueueJson(
            200,
            """{"grants":[{"id":"grant-1","client_id":"mcp-cli","client_name":"Cursor","scopes":["devices:read"],"created_at":"2026-12-27T00:00:00Z"}]}""",
        )
        // 4. revokeMcpGrant hits 401 -> refreshes to acc-3 -> retries DELETE /mcp/grants/grant-1 and succeeds
        mockHttp.enqueueJson(401, """{"code":"token_expired","detail":"access token expired"}""")
        mockHttp.enqueueJson(200, tokenResponseJson("acc-3", "rt-3", expiresIn = 300L))
        mockHttp.enqueueJson(200, """{"ok":true}""")

        val session = AuthSession.fromScope(appScope)
        session.signInLocal("https://control.example", "alice@example.com", "pw")

        val quota = session.fetchDriveQuota()
        assertTrue(quota.enabled)
        assertEquals(1024L, quota.usedBytes)
        assertEquals(1048576L, quota.quotaBytes)
        assertEquals(2, quota.fileCount)

        val grants = session.listMcpGrants()
        assertEquals(1, grants.size)
        assertEquals("grant-1", grants[0].id)
        assertEquals("Cursor", grants[0].clientName)

        session.revokeMcpGrant("grant-1")

        // Verify exact bearer tokens on initial attempts vs retried attempts.
        val recorded = mockHttp.recordedRequests
        assertEquals(8, recorded.size)
        assertEquals("Bearer acc-1", recorded[1].headers["Authorization"])
        assertTrue(recorded[1].url.endsWith("/drive/quota"))
        assertEquals("Bearer acc-1", recorded[2].headers["Authorization"])
        assertTrue(recorded[2].url.endsWith("/mcp/grants"))
        assertTrue(recorded[3].url.endsWith("/auth/refresh"))
        assertEquals("Bearer acc-2", recorded[4].headers["Authorization"])
        assertTrue(recorded[4].url.endsWith("/mcp/grants"))
        assertEquals("DELETE", recorded[5].method)
        assertEquals("Bearer acc-2", recorded[5].headers["Authorization"])
        assertTrue(recorded[5].url.endsWith("/mcp/grants/grant-1"))
        assertTrue(recorded[6].url.endsWith("/auth/refresh"))
        assertEquals("DELETE", recorded[7].method)
        assertEquals("Bearer acc-3", recorded[7].headers["Authorization"])
        assertTrue(recorded[7].url.endsWith("/mcp/grants/grant-1"))

        appScope.dispose()
    }

    @Test
    fun `7 fetchDriveQuota retries once on 401 and propagates non-401 HTTP errors without refreshing`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenResponseJson("acc-1", "rt-1", expiresIn = 300L))
        mockHttp.enqueueJson(401, """{"code":"token_expired","detail":"expired"}""")
        mockHttp.enqueueJson(200, tokenResponseJson("acc-2", "rt-2", expiresIn = 300L))
        mockHttp.enqueueJson(200, """{"enabled":true,"used_bytes":512,"quota_bytes":2048}""")
        mockHttp.enqueueJson(503, """{"code":"service_unavailable","detail":"maintenance"}""")

        val session = AuthSession.fromScope(appScope)
        session.signInLocal("https://control.example", "alice@example.com", "pw")

        val quota = session.fetchDriveQuota()
        assertEquals(512L, quota.usedBytes)
        assertEquals(2048L, quota.quotaBytes)

        val err = assertFailsWith<ControlHttpException> { session.listMcpGrants() }
        assertEquals(503, err.statusCode)
        // Only 1 refresh occurred (for the 401 on driveQuota); 503 did NOT trigger /auth/refresh.
        assertEquals(1, mockHttp.recordedRequests.count { it.url.endsWith("/auth/refresh") })

        appScope.dispose()
    }
}
