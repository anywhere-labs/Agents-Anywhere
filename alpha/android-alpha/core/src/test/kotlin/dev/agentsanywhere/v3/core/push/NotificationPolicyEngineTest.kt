package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.kernel.AppKernelDrivers
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeLanDiscoveryService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemoryCacheStorage
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Pure JVM headless unit tests for Core [NotificationPolicyEngine] (0 Android Context, 0 UI, 0 sleep).
 *
 * 1:1 symmetric with iOS `AAClientCoreTests/NotificationPolicyEngineTests.swift`.
 */
class NotificationPolicyEngineTest {

    private class FakePushTokenProvider(
        private var currentToken: String? = "jpush-reg-123",
    ) : PushTokenProvider {
        override val isConfigured: Boolean = true
        val activateCount = AtomicInteger(0)
        override fun activateAfterConsent(): String? {
            activateCount.incrementAndGet()
            return currentToken
        }

        override fun currentRegistrationId(): String? = currentToken
    }

    private data class Harness(
        val http: MockHttpService,
        val clock: FakeClockService,
        val appRuntime: FakeAppRuntimeService,
        val notification: FakeNotificationService,
        val pushProvider: FakePushTokenProvider,
        val kernel: AppKernel,
    )

    private fun createHarness(
        pushToken: String? = "jpush-reg-123",
    ): Harness {
        val http = MockHttpService()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val appRuntime = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.BACKGROUND,
            initialNetwork = NetworkConnectivityState.WIFI,
        )
        val notification = FakeNotificationService(clock = clock)
        val pushProvider = FakePushTokenProvider(pushToken)
        val kernel = AppKernel(
            drivers = AppKernelDrivers(
                http = http,
                secretStore = InMemorySecretStoreService(),
                secureStore = InMemorySecureStore(),
                clock = clock,
                kvStorage = InMemoryKvStorage(),
                appRuntime = appRuntime,
                lanDiscovery = FakeLanDiscoveryService(),
                cacheStorage = InMemoryCacheStorage(),
                notification = notification,
                pushTokenProvider = pushProvider,
                mainDispatcher = Dispatchers.Unconfined,
                ioDispatcher = Dispatchers.Unconfined,
            ),
        )
        return Harness(http, clock, appRuntime, notification, pushProvider, kernel)
    }

    private fun tokenResponse(userId: String, email: String): HttpResponse = HttpResponse(
        status = 200,
        body = """
            {
              "access_token": "at-$userId",
              "refresh_token": "rt-$userId",
              "expires_in": 300,
              "client_id": "android-notif-test",
              "user": {
                "id": "$userId",
                "email": "$email",
                "display_name": "$userId",
                "role": "admin"
              }
            }
        """.trimIndent().encodeToByteArray(),
    )

    private fun sampleDevice(
        id: String,
        name: String,
        modeHint: String = "normal",
        ownership: String = "owned",
    ): ListDevicesResponseDeviceRecord = ListDevicesResponseDeviceRecord(
        id = id,
        name = name,
        platform = "macos",
        connectorVersion = "3.0.0",
        modeHint = modeHint,
        presence = "online",
        createdAt = "2026-01-01T00:00:00Z",
        lastSeenAt = "2026-01-01T00:00:00Z",
        ownership = ownership,
    )

    @Test
    fun `1 JPush privacy consent redline never activates while signed out or before consent`() = runBlocking {
        val h = createHarness()
        try {
            // While signed out, syncPush() never activates JPush.
            h.kernel.notificationEngine.syncPush()
            assertEquals(0, h.pushProvider.activateCount.get())

            // Sign in without privacy consent: /push/config returns jpush, STILL must NOT activate JPush.
            h.http.enqueue(tokenResponse("u-priv", "priv@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "priv@example.com", "pw")

            // Route push HTTP endpoints deterministically by URL path.
            h.http.setHandler { req ->
                when {
                    req.url.contains("/push/config") ->
                        HttpResponse(status = 200, body = """{"android_route":"jpush"}""".encodeToByteArray())
                    req.url.contains("/push/token") && req.method.equals("DELETE", ignoreCase = true) ->
                        HttpResponse(status = 200, body = """{"ok":true,"removed":true}""".encodeToByteArray())
                    req.url.contains("/push/token") ->
                        HttpResponse(status = 200, body = """{"ok":true,"client_id":"android-notif-test","platform":"android"}""".encodeToByteArray())
                    else ->
                        HttpResponse(status = 200, body = "{}".encodeToByteArray())
                }
            }
            h.kernel.notificationEngine.syncPush()
            assertEquals(0, h.pushProvider.activateCount.get(), "JPush must NEVER activate before privacy consent")

            // Grant privacy consent -> activates JPush and uploads token.
            h.kernel.notificationEngine.grantPrivacyConsent()

            assertTrue(h.kernel.notificationEngine.snapshot.privacyConsented)
            assertTrue(h.pushProvider.activateCount.get() >= 1, "JPush must activate after sign-in + privacy consent")
            assertEquals("jpush-reg-123", h.kernel.pushCoordinator.state.value.registeredToken)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `2 PUT push preferences handles 404 silent degrade, 500 rollback, and drops stale rollback after account switch`() = runBlocking {
        val h = createHarness()
        try {
            val events = CopyOnWriteArrayList<NotificationPolicyEvent>()
            h.kernel.notificationEngine.watchEvents(h.kernel.appScope) { events += it }

            h.http.enqueue(tokenResponse("u-a", "a@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "a@example.com", "pw")
            val scopeA = h.kernel.accountSession.currentAccountScope!!
            h.kernel.bindAccountResources("https://control.example::u-a", "https://control.example::u-a", scopeA)

            // 1) Older server returns 404 -> silently preserves optimistic toggle without toast.
            h.http.enqueue(HttpResponse(status = 404, body = """{"error":"not_found"}""".encodeToByteArray()))
            h.kernel.notificationEngine.updateNotifySharedActivity(true)
            assertTrue(h.kernel.notificationEngine.snapshot.notifySharedActivity)
            assertFalse(events.any { it is NotificationPolicyEvent.ToastMessage })

            // 2) Real 500 error -> rolls back to previous value and emits error toast.
            h.http.enqueue(HttpResponse(status = 500, body = """{"error":"boom"}""".encodeToByteArray()))
            h.kernel.notificationEngine.updateNotifySharedActivity(false)
            assertTrue(h.kernel.notificationEngine.snapshot.notifySharedActivity, "500 failure must roll back preference")
            assertTrue(events.any { it is NotificationPolicyEvent.ToastMessage && it.tone == "danger" })

            // 3) Stale failure dropped when account switches while PUT /push/preferences is in flight.
            val putStarted = CompletableDeferred<Unit>()
            val releasePut = CompletableDeferred<HttpResponse>()
            h.http.enqueueHandler { req ->
                if (req.url.contains("/push/preferences")) {
                    putStarted.complete(Unit)
                    releasePut.await()
                } else {
                    tokenResponse("u-b", "b@example.com")
                }
            }
            h.kernel.notificationEngine.updateNotifySharedActivity(false)
            putStarted.await()

            // Switch to Account B while Account A's PUT is still pending.
            h.http.enqueue(tokenResponse("u-b", "b@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "b@example.com", "pw")
            val scopeB = h.kernel.accountSession.currentAccountScope!!
            h.kernel.bindAccountResources("https://control.example::u-b", "https://control.example::u-b", scopeB)
            h.kernel.notificationEngine.loadLocalNotificationPreferencesForCurrentAccount()
            assertFalse(h.kernel.notificationEngine.snapshot.notifySharedActivity)

            val toastCountBefore = events.count { it is NotificationPolicyEvent.ToastMessage }
            releasePut.complete(HttpResponse(status = 500, body = """{"error":"late-boom"}""".encodeToByteArray()))

            // Late failure from Account A must NOT overwrite Account B or emit a toast.
            assertFalse(h.kernel.notificationEngine.snapshot.notifySharedActivity)
            assertEquals(toastCountBefore, events.count { it is NotificationPolicyEvent.ToastMessage })
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `3 GET push preferences drops late response after account switch`() = runBlocking {
        val h = createHarness()
        try {
            h.http.enqueue(tokenResponse("u-a", "a@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "a@example.com", "pw")
            val scopeA = h.kernel.accountSession.currentAccountScope!!
            h.kernel.bindAccountResources("https://control.example::u-a", "https://control.example::u-a", scopeA)

            val getStarted = CompletableDeferred<Unit>()
            val releaseGet = CompletableDeferred<HttpResponse>()
            h.http.enqueueHandler { req ->
                if (req.url.contains("/push/preferences")) {
                    getStarted.complete(Unit)
                    releaseGet.await()
                } else {
                    tokenResponse("u-b", "b@example.com")
                }
            }

            h.kernel.notificationEngine.syncPushPreferencesFromServer(force = true)
            getStarted.await()

            // Switch to Account B before Account A's GET resolves.
            h.http.enqueue(tokenResponse("u-b", "b@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "b@example.com", "pw")
            val scopeB = h.kernel.accountSession.currentAccountScope!!
            h.kernel.bindAccountResources("https://control.example::u-b", "https://control.example::u-b", scopeB)
            h.kernel.notificationEngine.loadLocalNotificationPreferencesForCurrentAccount()
            assertFalse(h.kernel.notificationEngine.snapshot.notifySharedActivity)

            releaseGet.complete(
                HttpResponse(
                    status = 200,
                    body = """{"notify_shared_activity":true,"notify_on_approval":true,"notify_on_question":true,"notify_on_complete":true,"notify_on_error":true,"notify_sound":true}""".encodeToByteArray(),
                ),
            )

            // Account B must NOT absorb Account A's late response.
            assertFalse(h.kernel.notificationEngine.snapshot.notifySharedActivity)
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `4 Cloud E2EE redacts local banner while LAN direct preserves real session titles and deep links`() = runBlocking {
        val h = createHarness()
        try {
            // Mount one direct LAN peer first (while signed out), then test Cloud E2EE device alongside it.
            val lanEp = LanEndpoint(host = "192.168.1.5", port = 17420)
            val validLanPubKey = Base64Url.encode(ByteArray(32) { 7 })
            h.kernel.lanTopology.upsertPairedPeer(
                record = LanPeerRecord(
                    peerDeviceId = "dev-lan",
                    name = "Local Mac",
                    platform = "macos",
                    e2ePublicKey = validLanPubKey,
                    endpoints = listOf(lanEp),
                ),
                endpoint = lanEp,
                hello = LanHelloPayload(
                    protocolVersion = 1,
                    deviceId = "dev-lan",
                    deviceName = "Local Mac",
                    platform = "macos",
                    connectorVersion = "3.0.0",
                    e2ePublicKey = validLanPubKey,
                    endpoints = listOf(lanEp),
                ),
                verifyTunnel = false,
            )

            // Seed initial running state -> transition to waiting_interaction on LAN-direct device.
            fun session(id: String, title: String, status: String) = AapSession(
                id = id,
                agent = AapAgentRef(id = "codex"),
                title = title,
                status = status,
                cwd = "/repo",
                createdAt = "2026-01-01T00:00:00Z",
                updatedAt = "2026-01-01T00:00:01Z",
            )

            assertFalse(h.kernel.notificationEngine.requiresCloudE2eeRedaction("dev-lan"))
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-lan",
                AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(session("s-lan", "Refactor Parser", "running"))),
            )
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-lan",
                AapSessionsWatchEvent(type = "session_upsert", session = session("s-lan", "Refactor Parser", "waiting_interaction")),
            )

            // Now sign in to Cloud and verify Cloud E2EE device redacts local banner.
            h.http.enqueue(tokenResponse("u-sec", "sec@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "sec@example.com", "pw")

            val e2eeDev = sampleDevice(id = "dev-e2ee", name = "Secret Studio", modeHint = "encrypted")
            h.kernel.lanTopology.setCloudDevices(listOf(e2eeDev))
            h.kernel.tunnels.updateDeviceHint("dev-e2ee", "encrypted")
            h.kernel.lanTopology.recomputeUnifiedDevices()

            assertTrue(h.kernel.notificationEngine.requiresCloudE2eeRedaction("dev-e2ee"))
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-e2ee",
                AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(session("s-e2ee", "Top Secret Prompt", "running"))),
            )
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-e2ee",
                AapSessionsWatchEvent(type = "session_upsert", session = session("s-e2ee", "Top Secret Prompt", "waiting_interaction")),
            )

            val delivered = h.notification.deliveredEvents
            assertEquals(2, delivered.size)

            val e2eeBanner = delivered.first { it.deviceId == "dev-e2ee" }
            assertTrue(e2eeBanner.encryptedDevice)
            assertNull(e2eeBanner.sessionId, "Cloud E2EE banner must omit plaintext sessionId")
            assertFalse(e2eeBanner.body.contains("Top Secret Prompt"), "Cloud E2EE banner must never leak session title")

            val lanBanner = delivered.first { it.deviceId == "dev-lan" }
            assertFalse(lanBanner.encryptedDevice)
            assertEquals("s-lan", lanBanner.sessionId, "LAN-direct banner must preserve sessionId deep link")
            assertTrue(lanBanner.body.contains("Refactor Parser"), "LAN-direct banner should show real session title")
        } finally {
            h.kernel.dispose()
        }
    }

    @Test
    fun `5 shared device silencing, manual interrupt suppression, watchPushToken, and dispose zero-leak`() = runBlocking {
        val h = createHarness()
        try {
            h.http.enqueue(tokenResponse("u-own", "own@example.com"))
            h.kernel.accountSession.signInLocal("https://control.example", "own@example.com", "pw")

            h.kernel.lanTopology.setCloudDevices(
                listOf(
                    sampleDevice(id = "dev-shared", name = "Team Box", ownership = "shared"),
                    sampleDevice(id = "dev-mine", name = "My Mac", ownership = "owned"),
                ),
            )
            h.kernel.lanTopology.recomputeUnifiedDevices()

            // Shared device is silenced when notifySharedActivity is false.
            assertTrue(h.kernel.notificationEngine.isDeviceSharedWithMe("dev-shared"))
            assertTrue(h.kernel.notificationEngine.isSessionSilencedBySharedPref("dev-shared", "owner", "other"))
            assertFalse(h.kernel.notificationEngine.isSessionSilencedBySharedPref("dev-mine", "owner", "u-own"))

            // Manual interrupt suppresses completion alert within 15s window.
            fun s(status: String) = AapSession(
                id = "s-int",
                agent = AapAgentRef(id = "claude"),
                title = "Interrupted Task",
                status = status,
                cwd = "/repo",
                createdAt = "2026-01-01T00:00:00Z",
                updatedAt = "2026-01-01T00:00:01Z",
            )
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-mine",
                AapSessionsWatchEvent(type = "snapshot", sessions = listOf(s("running"))),
            )
            h.kernel.notificationEngine.manualInterrupts.markInterrupted("dev-mine", "s-int")
            h.kernel.notificationEngine.observeWatchSessionNotification(
                "dev-mine",
                AapSessionsWatchEvent(type = "session_upsert", session = s("idle")),
            )
            assertTrue(h.notification.deliveredEvents.isEmpty(), "Manual interrupt must suppress spurious completion banner")

            // Push token emitted via NotificationService reaches PushCoordinator.
            h.notification.emitPushToken(PushTokenUpdate(PushTokenProviderKind.JPUSH, "fresh-jpush-token"))

            val snapCounter = AtomicInteger(0)
            h.kernel.notificationEngine.watch(h.kernel.appScope, emitCurrent = true) { snapCounter.incrementAndGet() }
            assertEquals(1, h.kernel.notificationEngine.activeWatcherCount)

            h.kernel.dispose()
            assertEquals(0, h.kernel.notificationEngine.activeWatcherCount)
            val before = snapCounter.get()
            h.kernel.notificationEngine.updateNotifySound(false)
            assertEquals(before, snapCounter.get())
        } finally {
            h.kernel.dispose()
        }
    }
}
