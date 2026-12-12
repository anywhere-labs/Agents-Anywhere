package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.ControlHttpClient
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.RelativePathValidator
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthAndHttpTest {
    private lateinit var server: MockWebServer

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @AfterTest
    fun tearDown() {
        server.close()
    }

    private fun baseUrl(): String = server.url("/").toString().trimEnd('/')

    @Test
    fun localLoginOidcAndSingleFlightRefresh() = runTest {
        val refreshCalls = AtomicInteger(0)
        var loginPlatform = ""
        var oidcPlatform = ""
        var sawStrippedCallerAuth = true

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.target
                val body = request.body?.utf8().orEmpty()
                return when {
                    path == "/auth/config" -> MockResponse(
                        code = 200,
                        body = """{"auth_mode":"local","needs_bootstrap":false,"registration_open":true,"oauth_enabled":true,"server_time":"2026-12-11T00:00:00Z"}""",
                    )
                    path == "/auth/login" -> {
                        loginPlatform = AAJson.parseToJsonElement(body).asObj?.get("client_platform").str.orEmpty()
                        MockResponse(
                            code = 200,
                            body = """{"user":{"id":"u1","email":"a@b.c","display_name":"Alice","role":"user","created_at":"2026-12-01T00:00:00Z"},"access_token":"acc-1","refresh_token":"ref-1111111111111111","expires_in":1,"client_id":"cid-1"}""",
                        )
                    }
                    path == "/auth/refresh" -> {
                        val n = refreshCalls.incrementAndGet()
                        MockResponse(
                            code = 200,
                            body = """{"user":{"id":"u1","email":"a@b.c","display_name":"Alice","role":"user","created_at":"2026-12-01T00:00:00Z"},"access_token":"acc-refreshed-$n","refresh_token":"ref-2222222222222222","expires_in":3600,"client_id":"cid-1"}""",
                        )
                    }
                    path.startsWith("/auth/oauth/start?") -> MockResponse(
                        code = 200,
                        body = """{"authorize_url":"https://idp.example/auth?state=st-1","state":"st-1"}""",
                    )
                    path == "/auth/oauth/callback" -> {
                        oidcPlatform = AAJson.parseToJsonElement(body).asObj?.get("client_platform").str.orEmpty()
                        MockResponse(
                            code = 200,
                            body = """{"user":{"id":"u2","email":"oidc@b.c","display_name":"Bob","role":"user","created_at":"2026-12-01T00:00:00Z"},"access_token":"acc-oidc","refresh_token":"ref-oidc-1111111111","expires_in":3600,"client_id":"cid-2"}""",
                        )
                    }
                    path == "/drive/list?path=%2F" -> {
                        val auth = request.headers["Authorization"]
                        if (auth == "Bearer forged") sawStrippedCallerAuth = false
                        if (auth == "Bearer acc-1") {
                            MockResponse(code = 401, body = """{"detail":"expired"}""")
                        } else {
                            MockResponse(code = 200, body = """{"entries":[]}""")
                        }
                    }
                    else -> MockResponse(code = 404, body = """{"detail":"not found"}""")
                }
            }
        }

        val secure = InMemorySecureStore()
        var clock = 1_000_000L
        val auth = AuthSession(secure, nowMs = { clock })

        val cfg = auth.probeConfig(baseUrl())
        assertEquals("local", cfg.authMode)
        assertTrue(cfg.oauthEnabled)

        val signedIn = auth.signInLocal(baseUrl(), "a@b.c", "secret")
        assertEquals("android", loginPlatform)
        assertEquals("u1", signedIn.user.id)
        // Access token MUST NOT be persisted to SecureStore!
        val rawStored = secure.get(AuthSession.DEFAULT_STORAGE_KEY).orEmpty()
        assertFalse(rawStored.contains("acc-1"), "access_token must stay strictly in memory")
        assertTrue(rawStored.contains("ref-1111111111111111"))

        // Advance clock past access expiry so 5 concurrent callers trigger ONE single-flight refresh.
        clock += 120_000L
        val tokens = (1..5).map { async { auth.validAccessToken() } }.awaitAll()
        assertEquals(1, refreshCalls.get(), "Concurrent token refreshes must coalesce into one request")
        assertTrue(tokens.all { it == "acc-refreshed-1" })

        // Proxied relative HTTP strips forged Authorization and injects real Bearer token.
        val proxied = auth.proxyAuthenticatedHttp(
            method = "GET",
            relativePath = "/drive/list?path=%2F",
            headers = mapOf("Authorization" to "Bearer forged"),
        )
        assertEquals(200, proxied.status)
        assertTrue(sawStrippedCallerAuth)

        // OIDC flow sends client_platform = "android".
        val oauthStart = auth.startOidc(baseUrl())
        assertEquals("st-1", oauthStart.state)
        val oidcSigned = auth.completeOidc(baseUrl(), code = "c1", state = "st-1")
        assertEquals("android", oidcPlatform)
        assertEquals("u2", oidcSigned.user.id)
    }

    @Test
    fun transientRefreshErrorKeepsSessionWhile401ClearsIt() = runTest {
        var nextRefreshCode = 503
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.target) {
                "/auth/login" -> MockResponse(
                    code = 200,
                    body = """{"user":{"id":"u1","display_name":"Alice","role":"user"},"access_token":"acc-1","refresh_token":"ref-1111111111111111","expires_in":1,"client_id":"cid-1"}""",
                )
                "/auth/refresh" -> MockResponse(code = nextRefreshCode, body = """{"detail":"status $nextRefreshCode"}""")
                else -> MockResponse(code = 404)
            }
        }

        val secure = InMemorySecureStore()
        var clock = 1_000_000L
        val auth = AuthSession(secure, nowMs = { clock })
        auth.signInLocal(baseUrl(), "a@b.c", "pw")
        clock += 120_000L

        // 503 must NOT sign the user out.
        val err503 = assertFailsWith<ControlHttpException> { auth.validAccessToken() }
        assertEquals(503, err503.statusCode)
        assertTrue(auth.isSignedIn)

        // Definitive 401 MUST clear credentials and transition to SignedOut.
        nextRefreshCode = 401
        val err401 = assertFailsWith<ControlHttpException> { auth.validAccessToken() }
        assertEquals(401, err401.statusCode)
        assertFalse(auth.isSignedIn)
        assertEquals(AuthState.SignedOut, auth.state.value)
        assertNull(secure.get(AuthSession.DEFAULT_STORAGE_KEY))
    }

    @Test
    fun callerCancellationDuringRefreshStillPersistsRotatedRefreshToken() = runTest {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.target) {
                "/auth/login" -> MockResponse(
                    code = 200,
                    body = """{"user":{"id":"u1","display_name":"Alice","role":"user"},"access_token":"acc-1","refresh_token":"ref-old","expires_in":1,"client_id":"cid-1"}""",
                )
                "/auth/refresh" -> {
                    Thread.sleep(150)
                    MockResponse(
                        code = 200,
                        body = """{"user":{"id":"u1","display_name":"Alice","role":"user"},"access_token":"acc-2","refresh_token":"ref-rotated-new","expires_in":3600,"client_id":"cid-1"}""",
                    )
                }
                else -> MockResponse(code = 404)
            }
        }

        val secure = InMemorySecureStore()
        var clock = 1_000_000L
        val auth = AuthSession(secure, nowMs = { clock })
        auth.signInLocal(baseUrl(), "a@b.c", "pw")
        clock += 120_000L

        val job = launch(Dispatchers.IO) { auth.validAccessToken() }
        Thread.sleep(40)
        job.cancelAndJoin()

        val persisted = secure.get(AuthSession.DEFAULT_STORAGE_KEY).orEmpty()
        assertTrue(persisted.contains("ref-rotated-new"), "Rotated refresh token must survive caller cancellation")
        assertTrue(auth.isSignedIn)
    }

    @Test
    fun relativePathValidatorRejectsHostStealingAndTraversal() {
        assertEquals("/drive/list?path=%2F", RelativePathValidator.validateRelativePath("/drive/list?path=%2F"))
        assertEquals("POST", RelativePathValidator.validateMethod("post"))

        val forbidden = listOf(
            "https://evil.example/steal",
            "http://127.0.0.1/steal",
            "//evil.example/steal",
            "drive/list",
            "/drive/../admin/users",
            "/drive/%2e%2e/secret",
            "/drive\\evil",
            "/drive/list\r\nX-Injected: 1",
        )
        for (bad in forbidden) {
            assertFailsWith<IllegalArgumentException>("Expected rejection for '$bad'") {
                RelativePathValidator.validateRelativePath(bad)
            }
        }
        assertFailsWith<IllegalArgumentException> { RelativePathValidator.validateMethod("TRACE") }
    }
}
