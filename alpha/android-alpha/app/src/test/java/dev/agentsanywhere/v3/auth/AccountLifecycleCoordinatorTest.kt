package dev.agentsanywhere.v3.auth

import dev.agentsanywhere.v3.core.auth.AccountLifecycleSnapshot
import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Application-entry behavioral regression tests exercising the real Android production
 * [AccountLifecycleCoordinator] + [AccountSessionService] + [AuthSession] + [ControlPlaneClient]
 * + [DeviceTopologyService] + [Scope] stack (zero sleeps, zero real sockets).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AccountLifecycleCoordinatorTest {

    private class FakeRpc : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        override suspend fun unary(service: String, method: String, request: JsonElement, options: CallOptions): JsonElement =
            JsonObject(emptyMap())
        override fun serverStream(service: String, method: String, request: JsonElement, options: CallOptions): Flow<JsonElement> =
            emptyFlow()
        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement = JsonObject(emptyMap())
        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("unused")
        override fun withOptions(options: CallOptions): MeshCallRpc = this
    }

    private class Harness(
        dispatcher: CoroutineDispatcher,
        initialPersistedCloudRecord: String? = null,
        initialPersistedLanFlag: Boolean = false,
    ) : AccountLifecycleHost {
        override val appScope: Scope = Scope.root("app", dispatcher = dispatcher)
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val secureStore = InMemorySecureStore().apply {
            if (initialPersistedCloudRecord != null) {
                put(AuthSession.DEFAULT_STORAGE_KEY, initialPersistedCloudRecord)
            }
        }

        init {
            mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)
        }

        override val auth: AuthSession = AuthSession.fromScope(appScope, fallbackSecureStore = secureStore)
        override val accountSessionService: AccountSessionService =
            AccountSessionService(appScope = appScope, auth = auth, clock = fakeClock)
        val deviceTopology: DeviceTopologyService =
            DeviceTopologyService(appScope = appScope, accountSession = accountSessionService) { FakeRpc() }
        val control = ControlPlaneClient(
            auth = auth,
            clock = fakeClock,
            ownerScope = appScope,
            accessTokenProvider = { force -> accountSessionService.validAccessToken(forceRefresh = force) },
        )

        override var debugDemoActive: Boolean = false
        override var accountLifecycle: AccountLifecycleSnapshot = accountSessionService.snapshot
        override var signedInProfile: AuthState.SignedIn? =
            if (accountSessionService.isSignedIn) auth.currentSignedInState() else null

        val authState: AuthState
            get() = if (accountLifecycle.status == AccountLifecycleStatus.SignedIn) {
                signedInProfile ?: AuthState.SignedOut
            } else {
                AuthState.SignedOut
            }
        val isSignedInCloud: Boolean get() = accountLifecycle.isSignedIn
        val isCloudPending: Boolean get() = accountLifecycle.isCloudPending
        val lanOnlyMode: Boolean get() = accountLifecycle.isLanMode
        val canEnterWorkspace: Boolean get() = accountLifecycle.hasActiveWorkspace

        var persistedLanFlag: Boolean = initialPersistedLanFlag
        var resetControllerCalls = 0
        var signedOutWorkspaceCalls = 0
        var cloudPendingWorkspaceCalls = 0
        var signedInWorkspaceKeys = mutableListOf<String>()
        var lanWorkspaceCalls = 0
        var pushUnregisterCalls = 0
        var beforeSignOutCalls = 0
        val tunnelPoolDisposals = AtomicInteger(0)

        val coordinator = AccountLifecycleCoordinator(this)

        override fun isPersistedLanWorkbenchEnabled(): Boolean = persistedLanFlag
        override fun persistLanWorkbenchEnabled(enabled: Boolean) {
            persistedLanFlag = enabled
        }

        override fun runOnMain(block: () -> Unit) = block()

        override fun onResetTransientControllersForScopeRotation() {
            resetControllerCalls += 1
        }

        override fun onEnterSignedOutWorkspace(accountScope: Scope) {
            signedOutWorkspaceCalls += 1
        }

        override fun onEnterCloudPendingWorkspace(accountScope: Scope) {
            cloudPendingWorkspaceCalls += 1
        }

        override fun onEnterSignedInWorkspace(accountKey: String, accountScope: Scope) {
            signedInWorkspaceKeys += accountKey
            // Mirror AppState's `accountScope.effect { newTunnelPool.closeAll() }`.
            accountScope.effect { tunnelPoolDisposals.incrementAndGet() }
        }

        override fun onEnterLanWorkspace(accountScope: Scope) {
            lanWorkspaceCalls += 1
            accountScope.effect { tunnelPoolDisposals.incrementAndGet() }
        }

        override fun onBeforeSignOut() {
            beforeSignOutCalls += 1
        }

        override suspend fun unregisterPushBeforeSignOut() {
            // Must run while credentials are still present!
            assertTrue("Expected credentials still available during push unregister", auth.isSignedIn)
            pushUnregisterCalls += 1
        }

        override fun onCompleteOnboarding() = Unit
    }

    private fun tokenJson(
        userId: String,
        email: String,
        accessToken: String,
        refreshToken: String,
        expiresIn: Long = 300L,
    ): String = """
        {
          "access_token": "$accessToken",
          "refresh_token": "$refreshToken",
          "expires_in": $expiresIn,
          "client_id": "android-app-client",
          "user": {
            "id": "$userId",
            "email": "$email",
            "display_name": "$userId",
            "role": "admin"
          }
        }
    """.trimIndent()

    @Test
    fun coldStartRestoreCoversPersistedCloudAndPersistedLan() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val cloudRecord = """
            {
              "server_url": "https://cloud.example",
              "refresh_token": "rt-saved",
              "client_id": "cid-saved",
              "user": { "id": "u-alice", "email": "alice@example.com", "display_name": "Alice", "role": "admin" }
            }
        """.trimIndent()

        // Cloud cold start overrides stale LAN preference.
        val cloudHarness = Harness(dispatcher, initialPersistedCloudRecord = cloudRecord, initialPersistedLanFlag = true)
        cloudHarness.coordinator.start()
        assertTrue(cloudHarness.isSignedInCloud)
        assertFalse(cloudHarness.lanOnlyMode)
        assertTrue(cloudHarness.canEnterWorkspace)
        assertFalse(cloudHarness.persistedLanFlag)
        assertEquals("u-alice", (cloudHarness.authState as AuthState.SignedIn).user.id)
        assertEquals(listOf("https://cloud.example::u-alice"), cloudHarness.signedInWorkspaceKeys)
        cloudHarness.appScope.dispose()

        // Signed-out cold start with persisted LAN flag enters LAN workbench directly.
        val lanHarness = Harness(dispatcher, initialPersistedCloudRecord = null, initialPersistedLanFlag = true)
        lanHarness.coordinator.start()
        assertFalse(lanHarness.isSignedInCloud)
        assertTrue(lanHarness.lanOnlyMode)
        assertTrue(lanHarness.canEnterWorkspace)
        assertEquals(AuthState.SignedOut, lanHarness.authState)
        assertEquals(1, lanHarness.lanWorkspaceCalls)
        lanHarness.appScope.dispose()
    }

    @Test
    fun qrAndDeviceFlowPendingThenEnterSignedInWorkspaceDerivesAllUiFlagsFromSingleSource() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.coordinator.start()

        h.mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/mobile-login/exchange") ->
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-qr", "qr@example.com", "acc-qr", "rt-qr").toByteArray())
                req.url.endsWith("/auth/device/poll") ->
                    HttpResponse(
                        200,
                        mapOf("content-type" to "application/json"),
                        tokenJson("u-dev", "dev@example.com", "acc-dev", "rt-dev").toByteArray(),
                    )
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        // 1) QR exchange with activateImmediately=false enters `cloud_pending`.
        h.coordinator.exchangeMobileQrLogin(
            payload = MobileLoginPayload(
                serverUrl = "https://cloud.example",
                userId = "u-qr",
                loginToken = "tok-1",
            ),
            requestSecret = "sec-1",
            activateImmediately = false,
        )
        val pendingScope = h.accountSessionService.currentAccountScope!!
        assertTrue(h.isCloudPending)
        assertFalse(h.isSignedInCloud)
        assertFalse(h.canEnterWorkspace)
        assertEquals(AuthState.SignedOut, h.authState)
        assertEquals(1, h.cloudPendingWorkspaceCalls)
        assertTrue(h.signedInWorkspaceKeys.isEmpty())

        // 2) User taps "进入工作台" -> cloud_pending transitions to signed_in and disposes pending scope.
        h.coordinator.enterSignedInWorkspace()
        assertTrue(pendingScope.isDisposed)
        assertFalse(h.isCloudPending)
        assertTrue(h.isSignedInCloud)
        assertTrue(h.canEnterWorkspace)
        assertEquals("u-qr", (h.authState as AuthState.SignedIn).user.id)
        assertEquals(listOf("https://cloud.example::u-qr"), h.signedInWorkspaceKeys)

        // 3) Sign out -> Device Flow poll -> cloud_pending -> enterSignedInWorkspace.
        h.coordinator.signOut()
        assertEquals(1, h.pushUnregisterCalls)
        assertFalse(h.isSignedInCloud)
        assertEquals(AuthState.SignedOut, h.authState)

        val outcome = h.coordinator.pollDeviceFlow(
            serverUrl = "https://cloud.example",
            deviceCode = "dc-1",
            activateImmediately = false,
        )
        assertTrue(outcome is DeviceFlowPollOutcome.Approved)
        assertTrue(h.isCloudPending)
        assertFalse(h.isSignedInCloud)
        assertEquals(AuthState.SignedOut, h.authState)

        h.coordinator.enterSignedInWorkspace()
        assertTrue(h.isSignedInCloud)
        assertEquals("u-dev", (h.authState as AuthState.SignedIn).user.id)

        h.appScope.dispose()
        assertTrue(h.appScope.isDisposed)
    }

    @Test
    fun rapidSignInSignOutSequentialAccountSwitchAnd401Vs503TeardownResourcesCleanly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.coordinator.start()

        val refreshMode = AtomicReference("503")
        h.mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") -> {
                    val body = String(req.body ?: ByteArray(0))
                    val payload = if (body.contains("bob@")) {
                        tokenJson("u-bob", "bob@example.com", "acc-b", "rt-b", 300L)
                    } else {
                        tokenJson("u-alice", "alice@example.com", "acc-a", "rt-a", 300L)
                    }
                    HttpResponse(200, mapOf("content-type" to "application/json"), payload.toByteArray())
                }
                req.url.endsWith("/auth/refresh") -> when (refreshMode.get()) {
                    "503" -> HttpResponse(503, mapOf("content-type" to "application/json"), """{"code":"unavailable"}""".toByteArray())
                    "network" -> throw IOException("offline")
                    "401" -> HttpResponse(401, mapOf("content-type" to "application/json"), """{"code":"revoked"}""".toByteArray())
                    else -> HttpResponse(404)
                }
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        // Alice signs in + attaches deviceScope.
        h.coordinator.signInLocal("https://cloud.example", "alice@example.com", "pw")
        val aliceScope = h.accountSessionService.currentAccountScope!!
        h.deviceTopology.setCloudDevices(listOf(CloudDeviceInput("alice-mac", online = true)))
        val aliceDevScope = h.deviceTopology.deviceScope("alice-mac")!!
        assertEquals("u-alice", (h.authState as AuthState.SignedIn).user.id)

        // Sequential account switch: Alice -> Bob disposes Alice's accountScope, deviceScope & tunnelPool.
        h.coordinator.signInLocal("https://cloud.example", "bob@example.com", "pw")
        val bobScope = h.accountSessionService.currentAccountScope!!
        assertNotSame(aliceScope, bobScope)
        assertTrue(aliceScope.isDisposed)
        assertTrue(aliceDevScope.isDisposed)
        assertEquals(1, h.tunnelPoolDisposals.get())
        assertEquals("u-bob", (h.authState as AuthState.SignedIn).user.id)

        h.deviceTopology.setCloudDevices(listOf(CloudDeviceInput("bob-mac", online = true)))
        val bobDevScope = h.deviceTopology.deviceScope("bob-mac")!!

        // Transient 503 & network errors preserve Bob's signed-in session and scopes.
        h.fakeClock.advanceBy(260_000L)
        refreshMode.set("503")
        var caught503 = false
        try {
            h.accountSessionService.validAccessToken()
        } catch (err: ControlHttpException) {
            caught503 = err.statusCode == 503
        }
        assertTrue(caught503)
        assertTrue(h.isSignedInCloud)
        assertSame(bobScope, h.accountSessionService.currentAccountScope)
        assertTrue(bobDevScope.isLive)

        refreshMode.set("network")
        var caughtNet = false
        try {
            h.accountSessionService.validAccessToken()
        } catch (err: ControlHttpException) {
            caughtNet = !err.isUnauthorized && err.retryable
        }
        assertTrue(caughtNet)
        assertTrue(h.isSignedInCloud)
        assertSame(bobScope, h.accountSessionService.currentAccountScope)

        // Deterministic 401 via out-of-band `auth.validAccessToken(forceRefresh = true)` tears down Bob's workspace!
        refreshMode.set("401")
        var caught401 = false
        try {
            h.auth.validAccessToken(forceRefresh = true)
        } catch (err: ControlHttpException) {
            caught401 = err.isUnauthorized
        }
        assertTrue(caught401)
        runCurrent()
        advanceUntilIdle()
        assertFalse(h.isSignedInCloud)
        assertFalse(h.canEnterWorkspace)
        assertEquals(AuthState.SignedOut, h.authState)
        assertTrue(bobScope.isDisposed)
        assertTrue(bobDevScope.isDisposed)
        assertEquals(2, h.tunnelPoolDisposals.get())

        h.appScope.dispose()
        assertTrue(h.appScope.isDisposed)
    }

    @Test
    fun cloudAndLanSingleHopTransitionsAndCleanLanExit() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.coordinator.start()

        h.mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") ->
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-alice", "alice@example.com", "acc-a", "rt-a").toByteArray())
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        // Enter LAN workbench -> persisted flag flips true, LAN scope live.
        h.coordinator.enterLanMode()
        assertTrue(h.lanOnlyMode)
        assertTrue(h.canEnterWorkspace)
        assertTrue(h.persistedLanFlag)
        val lanScope = h.accountSessionService.currentAccountScope!!
        h.deviceTopology.setDirectLanDevices(listOf(DirectLanDeviceInput("lan-studio", reachable = true)))
        val lanDevScope = h.deviceTopology.deviceScope("lan-studio")!!

        // Single-hop LAN -> Cloud login disposes LAN scope + tunnelPool + clears persisted LAN flag.
        h.coordinator.signInLocal("https://cloud.example", "alice@example.com", "pw")
        advanceUntilIdle()
        assertTrue(lanScope.isDisposed)
        assertTrue(lanDevScope.isDisposed)
        assertEquals(1, h.tunnelPoolDisposals.get())
        assertFalse(h.lanOnlyMode)
        assertFalse(h.persistedLanFlag)
        assertTrue(h.isSignedInCloud)
        assertEquals("u-alice", (h.authState as AuthState.SignedIn).user.id)

        // While signed into cloud, entering or exiting LAN is a strict noop.
        val cloudScope = h.accountSessionService.currentAccountScope!!
        h.coordinator.enterLanMode()
        h.coordinator.exitLanMode()
        assertSame(cloudScope, h.accountSessionService.currentAccountScope)
        assertTrue(h.isSignedInCloud)

        // Sign out -> enter LAN -> exit LAN -> signed_out cleanly.
        h.coordinator.signOut()
        advanceUntilIdle()
        assertTrue(cloudScope.isDisposed)
        assertEquals(2, h.tunnelPoolDisposals.get())

        h.coordinator.enterLanMode()
        assertTrue(h.lanOnlyMode)
        val lanScope2 = h.accountSessionService.currentAccountScope!!
        h.coordinator.exitLanMode()
        advanceUntilIdle()
        assertTrue(lanScope2.isDisposed)
        assertEquals(3, h.tunnelPoolDisposals.get())
        assertFalse(h.lanOnlyMode)
        assertFalse(h.canEnterWorkspace)
        assertFalse(h.persistedLanFlag)

        h.appScope.dispose()
        assertTrue(h.appScope.isDisposed)
    }
}
