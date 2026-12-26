package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.kernel.AppKernelDrivers
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeLanDiscoveryService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemoryCacheStorage
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Pure JVM headless unit tests for Core [AccountLifecycleEngine] (0 Android Context, 0 UI, 0 sleep).
 *
 * 1:1 symmetric with iOS `AAClientCoreTests/AccountLifecycleEngineTests.swift`.
 */
class AccountLifecycleEngineTest {

    private data class Harness(
        val http: MockHttpService,
        val clock: FakeClockService,
        val kvStorage: InMemoryKvStorage,
        val secureStore: InMemorySecureStore,
        val notification: FakeNotificationService,
        val kernel: AppKernel,
    )

    private fun createHarness(
        seedDeviceKv: Map<String, KvValue> = emptyMap(),
    ): Harness {
        val http = MockHttpService()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val kvStorage = InMemoryKvStorage().apply {
            if (seedDeviceKv.isNotEmpty()) {
                seed(LocalConfigService.DEVICE_NAMESPACE, seedDeviceKv)
            }
        }
        val secureStore = InMemorySecureStore()
        val notification = FakeNotificationService(clock = clock)
        val kernel = AppKernel(
            drivers = AppKernelDrivers(
                http = http,
                secretStore = InMemorySecretStoreService(),
                secureStore = secureStore,
                clock = clock,
                kvStorage = kvStorage,
                appRuntime = FakeAppRuntimeService(
                    initialLifecycle = AppLifecycleState.FOREGROUND,
                    initialNetwork = NetworkConnectivityState.WIFI,
                ),
                lanDiscovery = FakeLanDiscoveryService(),
                cacheStorage = InMemoryCacheStorage(),
                notification = notification,
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        return Harness(http, clock, kvStorage, secureStore, notification, kernel)
    }

    private fun tokenResponse(
        userId: String,
        email: String,
        displayName: String = userId,
        accessToken: String = "at-$userId",
        refreshToken: String = "rt-$userId",
        expiresIn: Int = 300,
    ): HttpResponse = HttpResponse(
        status = 200,
        body = """
            {
              "access_token": "$accessToken",
              "refresh_token": "$refreshToken",
              "expires_in": $expiresIn,
              "client_id": "android-lifecycle-test",
              "user": {
                "id": "$userId",
                "email": "$email",
                "display_name": "$displayName",
                "role": "admin"
              }
            }
        """.trimIndent().encodeToByteArray(),
    )

    @Test
    fun `1 cold start restores persisted cloud session and binds isolated account resources`() = runBlocking {
        // First session signs in and writes credentials into InMemorySecureStore.
        val seedSecure = InMemorySecureStore()
        val seedHttp = MockHttpService().apply {
            enqueue(tokenResponse(userId = "u-persisted", email = "p@example.com"))
        }
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val seedKernel = AppKernel(
            drivers = AppKernelDrivers(
                http = seedHttp,
                secretStore = InMemorySecretStoreService(),
                secureStore = seedSecure,
                clock = clock,
                kvStorage = InMemoryKvStorage(),
                appRuntime = FakeAppRuntimeService(),
                lanDiscovery = FakeLanDiscoveryService(),
                cacheStorage = InMemoryCacheStorage(),
                notification = FakeNotificationService(clock = clock),
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        seedKernel.accountSession.signInLocal("https://control.example", "p@example.com", "pw")
        seedKernel.dispose()

        // Boot a brand-new AppKernel over the persisted secureStore.
        val http2 = MockHttpService()
        val kernel2 = AppKernel(
            drivers = AppKernelDrivers(
                http = http2,
                secretStore = InMemorySecretStoreService(),
                secureStore = seedSecure,
                clock = clock,
                kvStorage = InMemoryKvStorage(),
                appRuntime = FakeAppRuntimeService(),
                lanDiscovery = FakeLanDiscoveryService(),
                cacheStorage = InMemoryCacheStorage(),
                notification = FakeNotificationService(clock = clock),
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        try {
            val events = CopyOnWriteArrayList<AccountLifecycleEvent>()
            kernel2.accountLifecycle.watchEvents(kernel2.appScope) { events += it }

            kernel2.accountLifecycle.start()

            val snap = kernel2.accountLifecycle.snapshot
            assertTrue(snap.hasResolvedAuth)
            assertEquals(AccountLifecycleStatus.SignedIn, snap.lifecycle.status)
            assertEquals("u-persisted", snap.currentUser?.id)
            assertNotNull(snap.boundResources)
            assertTrue(events.any { it is AccountLifecycleEvent.EnteredSignedIn })
            assertEquals(
                snap.activeAccountScopeKey,
                kernel2.localConfig.currentAccountId,
            )
        } finally {
            kernel2.dispose()
        }
    }

    @Test
    fun `2 cold start restores persisted LAN-only mode when signed out`() = runBlocking {
        val h = createHarness(
            seedDeviceKv = mapOf(
                ClientConfigKeys.connectionLanOnlyMode.id to KvValue.BoolValue(true),
            ),
        )
        try {
            val events = CopyOnWriteArrayList<AccountLifecycleEvent>()
            h.kernel.accountLifecycle.watchEvents(h.kernel.appScope) { events += it }

            h.kernel.accountLifecycle.start()

            val snap = h.kernel.accountLifecycle.snapshot
            assertTrue(snap.hasResolvedAuth)
            assertTrue(snap.lanOnlyMode)
            assertTrue(snap.canEnterWorkspace)
            assertEquals(AccountLifecycleStatus.Lan, snap.lifecycle.status)
            assertTrue(events.any { it is AccountLifecycleEvent.EnteredLan })
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `3 cloud_pending defers workspace activation until enterSignedInWorkspace`() = runBlocking {
        val h = createHarness()
        try {
            val events = CopyOnWriteArrayList<AccountLifecycleEvent>()
            h.kernel.accountLifecycle.watchEvents(h.kernel.appScope) { events += it }
            h.kernel.accountLifecycle.start()

            h.http.enqueue(tokenResponse(userId = "u-qr", email = "qr@example.com"))
            h.kernel.accountLifecycle.signInLocal(
                serverUrl = "https://control.example",
                email = "qr@example.com",
                password = "pw",
                activateImmediately = false,
            )

            val pendingSnap = h.kernel.accountLifecycle.snapshot
            assertTrue(pendingSnap.isCloudPending)
            assertFalse(pendingSnap.isSignedInCloud)
            assertFalse(pendingSnap.canEnterWorkspace)
            assertTrue(events.any { it is AccountLifecycleEvent.EnteredCloudPending })
            assertFalse(events.any { it is AccountLifecycleEvent.EnteredSignedIn })

            val decision = h.kernel.accountLifecycle.enterSignedInWorkspace()
            assertEquals(AccountLifecycleStatus.SignedIn, decision.snapshot.status)
            val activeSnap = h.kernel.accountLifecycle.snapshot
            assertTrue(activeSnap.isSignedInCloud)
            assertTrue(activeSnap.canEnterWorkspace)
            assertNotNull(activeSnap.boundResources)
            assertTrue(events.any { it is AccountLifecycleEvent.EnteredSignedIn })
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `4 rapid account switch isolates resources and sign-out tears down cleanly`() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.accountLifecycle.start()

            h.http.enqueue(tokenResponse(userId = "alice", email = "alice@example.com"))
            h.kernel.accountLifecycle.signInLocal("https://control.example", "alice@example.com", "pw")
            val scopeA = assertNotNull(h.kernel.accountSession.currentAccountScope)
            val resA = assertNotNull(h.kernel.accountLifecycle.snapshot.boundResources)
            scopeA.require(DomainKeys.localConfig).set(
                ClientConfigKeys.workspaceSharedDeviceColors,
                mapOf("dev-1" to "crimson"),
            )

            h.http.enqueue(tokenResponse(userId = "bob", email = "bob@example.com"))
            h.kernel.accountLifecycle.signInLocal("https://control.example", "bob@example.com", "pw")
            val scopeB = assertNotNull(h.kernel.accountSession.currentAccountScope)
            val resB = assertNotNull(h.kernel.accountLifecycle.snapshot.boundResources)

            assertTrue(scopeA.isDisposed, "Account A scope must cascade-dispose on switch to B")
            assertNotEquals(resA.cacheNamespace, resB.cacheNamespace)
            assertTrue(scopeB.require(DomainKeys.localConfig).get(ClientConfigKeys.workspaceSharedDeviceColors).isEmpty())

            // Sign out from Account B.
            h.http.enqueue(HttpResponse(status = 200, body = "{}".encodeToByteArray()))
            h.kernel.accountLifecycle.signOut()
            assertTrue(scopeB.isDisposed)
            assertEquals(AccountLifecycleStatus.SignedOut, h.kernel.accountLifecycle.snapshot.lifecycle.status)
            assertNull(h.kernel.accountLifecycle.snapshot.currentUser)
            assertNull(h.kernel.localConfig.currentAccountId)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `5 out-of-band HTTP 401 rotates to signed_out while transient 503 preserves active cloud scope`() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.accountLifecycle.start()

            h.http.enqueue(tokenResponse(userId = "u-401", email = "u401@example.com", expiresIn = 60))
            h.kernel.accountLifecycle.signInLocal("https://control.example", "u401@example.com", "pw")
            val scopeBefore = assertNotNull(h.kernel.accountSession.currentAccountScope)

            // Advance clock past access-token freshness window so validAccessToken hits /auth/refresh.
            h.clock.advanceBy(120_000L)

            // Transient 503 must preserve active scope.
            h.http.enqueue(HttpResponse(status = 503, body = """{"error":"unavailable"}""".encodeToByteArray()))
            val err503 = runCatching { h.kernel.accountSession.validAccessToken(forceRefresh = true) }.exceptionOrNull()
            assertNotNull(err503)
            assertFalse(scopeBefore.isDisposed, "Transient 503 must preserve active cloud accountScope")
            assertEquals(AccountLifecycleStatus.SignedIn, h.kernel.accountLifecycle.snapshot.lifecycle.status)

            // Definitive HTTP 401 must rotate to signed_out and dispose active scope.
            h.http.enqueue(HttpResponse(status = 401, body = """{"error":"invalid_refresh_token"}""".encodeToByteArray()))
            val err401 = runCatching { h.kernel.accountSession.validAccessToken(forceRefresh = true) }.exceptionOrNull()
            assertNotNull(err401)
            assertTrue(scopeBefore.isDisposed, "Definitive 401 must cascade-dispose previous accountScope")
            assertEquals(AccountLifecycleStatus.SignedOut, h.kernel.accountLifecycle.snapshot.lifecycle.status)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `6 LAN enter and exit persist mode flag and clean up on exit`() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.accountLifecycle.start()
            val enter = h.kernel.accountLifecycle.enterLanMode()
            assertEquals(AccountLifecycleStatus.Lan, enter.snapshot.status)
            assertTrue(h.kernel.localConfig.get(ClientConfigKeys.connectionLanOnlyMode))
            assertTrue(h.kernel.accountLifecycle.snapshot.lanOnlyMode)

            val exit = h.kernel.accountLifecycle.exitLanMode()
            assertEquals(AccountLifecycleStatus.SignedOut, exit.snapshot.status)
            assertFalse(h.kernel.localConfig.get(ClientConfigKeys.connectionLanOnlyMode))
            assertFalse(h.kernel.accountLifecycle.snapshot.lanOnlyMode)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `7 webOrigin probing and Help Center URL resolution strip api-control and validate slugs`() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.accountLifecycle.start()
            h.http.enqueue(tokenResponse(userId = "u-help", email = "help@example.com"))
            h.kernel.accountLifecycle.signInLocal("https://edge.example.com/api/control", "help@example.com", "pw")

            // Before probing, derived help URL strips `/api/control`.
            assertEquals("https://edge.example.com/help", h.kernel.accountLifecycle.resolveHelpCenterUrl())
            assertEquals("https://edge.example.com/help/agents/codex", h.kernel.accountLifecycle.resolveHelpCenterUrl("agents/codex"))
            // Invalid slug falls back to root /help.
            assertEquals("https://edge.example.com/help", h.kernel.accountLifecycle.resolveHelpCenterUrl("../evil"))

            // Probe `/auth/config` returning split web_origin.
            h.http.enqueue(
                HttpResponse(
                    status = 200,
                    body = """{"local_auth":true,"web_origin":"https://portal.example.com"}""".encodeToByteArray(),
                ),
            )
            h.kernel.accountLifecycle.ensureServerWebOriginLoaded("https://edge.example.com/api/control")
            assertEquals("https://portal.example.com", h.kernel.accountLifecycle.snapshot.serverWebOrigin)
            assertEquals("https://portal.example.com/help/orches", h.kernel.accountLifecycle.resolveHelpCenterUrl("orches"))
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `8 syncAccountProfile throttles by FakeClockService and refreshes on force or elapsed window`() = runBlocking {
        val h = createHarness()
        try {
            h.kernel.accountLifecycle.start()
            h.http.enqueue(tokenResponse(userId = "u-prof", email = "p@example.com", displayName = "Initial Name"))
            h.kernel.accountLifecycle.signInLocal("https://control.example", "p@example.com", "pw")
            // Sign-in triggers an initial profile sync at t0; advance past 60s throttle window first.
            h.clock.advanceBy(61_000L)
            val requestsBefore = h.http.recordedRequests.size

            // First explicit profile sync executes immediately.
            h.http.enqueue(
                HttpResponse(
                    status = 200,
                    body = """{"id":"u-prof","email":"p@example.com","display_name":"Updated Name 1","role":"admin"}""".encodeToByteArray(),
                ),
            )
            h.kernel.accountLifecycle.syncAccountProfile(force = false)
            assertEquals(requestsBefore + 1, h.http.recordedRequests.size)
            assertEquals("Updated Name 1", h.kernel.accountLifecycle.snapshot.currentUser?.displayName)

            // Within 60s window with force=false: throttled (0 extra HTTP calls).
            h.clock.advanceBy(30_000L)
            h.kernel.accountLifecycle.syncAccountProfile(force = false)
            assertEquals(requestsBefore + 1, h.http.recordedRequests.size)

            // Advancing past 60s allows next sync.
            h.clock.advanceBy(35_000L)
            h.http.enqueue(
                HttpResponse(
                    status = 200,
                    body = """{"id":"u-prof","email":"p@example.com","display_name":"Updated Name 2","role":"admin"}""".encodeToByteArray(),
                ),
            )
            h.kernel.accountLifecycle.syncAccountProfile(force = false)
            assertEquals(requestsBefore + 2, h.http.recordedRequests.size)
            assertEquals("Updated Name 2", h.kernel.accountLifecycle.snapshot.currentUser?.displayName)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `9 dispose unregisters all watchers and delivers zero late callbacks`() = runBlocking {
        val h = createHarness()
        val snapCount = AtomicInteger(0)
        val eventCount = AtomicInteger(0)

        h.kernel.accountLifecycle.watch(h.kernel.appScope, emitCurrent = true) { snapCount.incrementAndGet() }
        h.kernel.accountLifecycle.watchEvents(h.kernel.appScope) { eventCount.incrementAndGet() }
        assertEquals(2, h.kernel.accountLifecycle.activeWatcherCount)

        h.kernel.dispose()
        assertEquals(0, h.kernel.accountLifecycle.activeWatcherCount)

        val beforeSnap = snapCount.get()
        val beforeEvent = eventCount.get()
        h.kernel.accountLifecycle.recordServerWebOrigin("https://late.example", "https://late.example")
        assertEquals(beforeSnap, snapCount.get())
        assertEquals(beforeEvent, eventCount.get())
    }
}
