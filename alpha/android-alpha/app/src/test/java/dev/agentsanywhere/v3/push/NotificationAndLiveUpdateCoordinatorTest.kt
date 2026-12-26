package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.PushConfigResponse
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.auth.PutPushPreferencesRequest
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushTokenProvider
import dev.agentsanywhere.v3.core.push.PushTokenRegistrar
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.LocalNotificationEvent
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

/**
 * Deterministic unit tests for [NotificationAndLiveUpdateCoordinator] (zero wall-clock sleeps):
 * - Privacy & JPush deferred-initialization compliance redline (never initializes when signed out,
 *   before explicit privacy consent, or when server route != "jpush").
 * - Cross-account switch isolation for `syncPushPreferencesFromServer` and preference update rollback.
 * - Shared-device activity silencing (unread visibility, local banners, and Live Updates filtering).
 * - Cloud E2EE redaction in both local banners and multi-task Live Updates (including pinned keys).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class NotificationAndLiveUpdateCoordinatorTest {

    private class FakePushTokenProvider(
        override val isConfigured: Boolean = true,
        private val regId: String = "jpush-reg-123",
    ) : PushTokenProvider {
        val activateCount = AtomicInteger(0)
        override fun activateAfterConsent(): String? {
            activateCount.incrementAndGet()
            return regId
        }

        override fun currentRegistrationId(): String? = if (activateCount.get() > 0) regId else null
    }

    private class FakePushTokenRegistrar : PushTokenRegistrar {
        var androidRoute: String = "jpush"
        var fetchConfigCount: Int = 0
        val putTokenCalls = mutableListOf<Triple<String, String, NotificationPreferences?>>()
        val deleteTokenCalls = mutableListOf<String>()
        var onFetchPreferences: suspend () -> PushPreferencesResponse? = { null }
        var onUpdatePreferences: suspend (PutPushPreferencesRequest) -> PushPreferencesResponse? = { null }

        override suspend fun fetchPushConfig(): PushConfigResponse {
            fetchConfigCount += 1
            return PushConfigResponse(androidRoute = androidRoute)
        }

        override suspend fun putPushToken(clientId: String, token: String, label: String?) {
            putTokenCalls += Triple(clientId, token, null)
        }

        override suspend fun putPushToken(
            clientId: String,
            token: String,
            label: String?,
            preferences: NotificationPreferences?,
        ) {
            putTokenCalls += Triple(clientId, token, preferences)
        }

        override suspend fun deletePushToken(clientId: String) {
            deleteTokenCalls += clientId
        }

        override suspend fun fetchPushPreferences(): PushPreferencesResponse? = onFetchPreferences()
        override suspend fun updatePushPreferences(request: PutPushPreferencesRequest): PushPreferencesResponse? =
            onUpdatePreferences(request)
    }

    private class FakeNotificationHost(
        dispatcher: CoroutineDispatcher,
        val pushCoordinator: PushCoordinator,
    ) : NotificationAndLiveUpdateHost {
        val rootScope: Scope = Scope.root("app", dispatcher = dispatcher)
        var currentAccountScope: Scope = rootScope.fork("account:acct-a")
        override val notificationService = FakeNotificationService(clock = FakeClockService())

        override fun appScope(): Scope = rootScope
        override fun accountScope(): Scope = currentAccountScope

        override var debugDemoActive: Boolean = false
        override var isSignedInCloud: Boolean = true
        override var isAppForegrounded: Boolean = false
        override var activeAccountScopeKey: String? = "acct-a"
        override var currentAccountScopeKey: String = "acct-a"
        override var currentUserId: String? = "user-me"
        override var currentClientId: String? = "client-1"

        override var destination: PrimaryDestination = PrimaryDestination.NewSession()
        override var devices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var mergedSessions: List<MergedSessionSummary> = emptyList()
        override var visibleMergedSessions: List<MergedSessionSummary> = emptyList()
        override var activeSession: AapSession? = null
        override var activeInteractions: List<AapInteraction> = emptyList()
        override var checklistProgress: AapChecklistProgress? = null
        override var hasActiveTerminal: Boolean = false
        override var keepAliveServiceActive: Boolean = false

        override var pushEnabled: Boolean = true
        override var liveUpdatesEnabled: Boolean = true
        override var notifyOnApproval: Boolean = true
        override var notifyOnQuestion: Boolean = true
        override var notifyOnComplete: Boolean = true
        override var notifyOnError: Boolean = true
        override var notifySound: Boolean = true
        override var onlyWhenBackground: Boolean = false
        override var notifySharedActivity: Boolean = false
        override var notificationPrefsSaving: Boolean = false
        override var privacyConsented: Boolean = false
        override var pinnedLiveUpdateKey: String? = null

        override val manualInterrupts: ManualInterruptTracker = ManualInterruptTracker(clock = FakeClockService())
        override val watchNotificationTracker: SessionWatchNotificationTracker = SessionWatchNotificationTracker()

        val e2eeDeviceIds = mutableSetOf<String>()
        val persistedPrefs = mutableListOf<Pair<String, NotificationPreferences>>()
        val toasts = mutableListOf<Pair<String, String>>()
        val banners: List<LocalNotificationEvent> get() = notificationService.deliveredEvents
        val liveUpdateStates: List<LiveUpdateMultiState>
            get() = notificationService.liveActivityStates.mapNotNull { it.multiState }
        var privacyConsentPersistedCount: Int = 0
        var keepAliveEvalCount: Int = 0

        override fun resolveDeviceName(deviceId: String): String =
            devices.firstOrNull { it.id == deviceId }?.name ?: deviceId

        override fun resolveDeviceColor(deviceId: String): String? =
            devices.firstOrNull { it.id == deviceId }?.color

        override fun requiresCloudE2eeRedaction(deviceId: String): Boolean = deviceId in e2eeDeviceIds
        override fun evaluateBackgroundKeepAlive() { keepAliveEvalCount += 1 }
        override fun recordFeatureUsed(feature: String) = Unit
        override fun showToast(message: String, tone: String) { toasts += message to tone }

        override fun loadLocalNotificationPreferences(accountScope: String): NotificationPreferences =
            NotificationPreferences()

        override fun persistNotificationPreferences(preferences: NotificationPreferences, accountScope: String) {
            persistedPrefs += accountScope to preferences
        }

        override fun persistPrivacyConsented() { privacyConsentPersistedCount += 1 }
        override fun updatePushRuntimeSnapshot(snapshot: PushRuntimeSnapshot) = Unit
        override fun attachPushRuntimeBridge(
            onDestinationOpened: (PushNotificationDestination) -> Unit,
        ) = Unit
        override fun handlePushDestination(dest: PushNotificationDestination) = Unit

        override suspend fun onPushRegistrationIdReceived(regId: String) =
            pushCoordinator.onRegistrationIdReceived(regId)

        override suspend fun syncPushRegistration(
            clientId: String,
            enabledByUser: Boolean,
            privacyConsented: Boolean,
            preferences: NotificationPreferences,
        ) {
            pushCoordinator.syncRegistration(
                clientId = clientId,
                enabledByUser = enabledByUser,
                privacyConsented = privacyConsented,
                preferences = preferences,
            )
        }

        override suspend fun fetchPushPreferences(): PushPreferencesResponse? = pushCoordinator.fetchPreferences()
        override suspend fun updatePushPreferences(request: PutPushPreferencesRequest): PushPreferencesResponse? =
            pushCoordinator.updatePreferences(request)

        override fun logDebug(message: String) = Unit
        override fun logWarn(message: String) = Unit
    }

    @Test
    fun privacyRedlineNeverActivatesJpushWhenSignedOutOrBeforeConsentOrNonJpushRoute() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val provider = FakePushTokenProvider(isConfigured = true, regId = "jpush-reg-xyz")
        val registrar = FakePushTokenRegistrar()
        val pushCoordinator = PushCoordinator(registrar = registrar, tokenProvider = provider)
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        // 1) Signed out (even if privacyConsented were true): MUST NOT hit network or activate JPush.
        host.isSignedInCloud = false
        host.privacyConsented = true
        coordinator.syncPush()
        runCurrent()
        assertEquals(0, provider.activateCount.get())
        assertEquals(0, registrar.fetchConfigCount)
        assertTrue(registrar.putTokenCalls.isEmpty())

        // 2) Signed in BEFORE privacy consent: MUST NOT fetch push config or activate JPush SDK.
        host.isSignedInCloud = true
        host.privacyConsented = false
        coordinator.syncPush()
        runCurrent()
        assertEquals(0, provider.activateCount.get())
        assertEquals(0, registrar.fetchConfigCount)
        assertTrue(registrar.putTokenCalls.isEmpty())

        // 3) Privacy consent granted, but server route is "disabled": MUST NOT activate JPush SDK.
        registrar.androidRoute = "disabled"
        coordinator.grantPrivacyConsent()
        runCurrent()
        assertEquals(1, host.privacyConsentPersistedCount)
        assertTrue(host.privacyConsented)
        assertEquals(1, registrar.fetchConfigCount)
        assertEquals(0, provider.activateCount.get())
        assertTrue(registrar.putTokenCalls.isEmpty())

        // 4) Signed in + privacyConsented + server advertises android_route == "jpush": NOW activates & uploads.
        registrar.androidRoute = "jpush"
        coordinator.syncPush()
        runCurrent()
        assertEquals(1, provider.activateCount.get())
        assertEquals(1, registrar.putTokenCalls.size)
        assertEquals("jpush-reg-xyz", registrar.putTokenCalls.single().second)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun syncPushPreferencesFromServerDropsLateResponseAfterAccountSwitch() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val registrar = FakePushTokenRegistrar()
        val pushCoordinator = PushCoordinator(registrar = registrar, tokenProvider = FakePushTokenProvider())
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        val accountAFetchGate = CompletableDeferred<PushPreferencesResponse?>()
        registrar.onFetchPreferences = { accountAFetchGate.await() }

        // Account A starts fetching server preferences.
        coordinator.syncPushPreferencesFromServer(force = true)
        runCurrent()

        // Switch to Account B before Account A's HTTP response arrives.
        coordinator.onAccountScopeReset()
        val oldScopeA = host.currentAccountScope
        oldScopeA.disposeAsync()
        host.currentAccountScope = host.rootScope.fork("account:acct-b")
        host.activeAccountScopeKey = "acct-b"
        host.currentAccountScopeKey = "acct-b"
        host.notifyOnComplete = true
        host.notifySharedActivity = false
        host.notifySound = true
        host.persistedPrefs.clear()

        // Account A's delayed response arrives with opposite settings -> MUST be discarded.
        accountAFetchGate.complete(
            PushPreferencesResponse(
                notifySharedActivity = true,
                notifyOnComplete = false,
                notifySound = false,
            ),
        )
        runCurrent()

        assertTrue("Account B notifyOnComplete must remain untouched", host.notifyOnComplete)
        assertFalse("Account B notifySharedActivity must remain untouched", host.notifySharedActivity)
        assertTrue("Account B notifySound must remain untouched", host.notifySound)
        assertTrue("No preference write should occur from stale account A response", host.persistedPrefs.isEmpty())

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun updateSyncedNotificationPreferenceSkipsStaleRollbackAfterAccountSwitch() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val registrar = FakePushTokenRegistrar()
        val pushCoordinator = PushCoordinator(registrar = registrar, tokenProvider = FakePushTokenProvider())
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        val gate = CompletableDeferred<Unit>()
        registrar.onUpdatePreferences = {
            gate.await()
            throw RuntimeException("network failed on old account")
        }

        // Account A optimistically toggles notifySharedActivity from false -> true.
        host.notifySharedActivity = false
        coordinator.updateNotifySharedActivity(true)
        assertTrue(host.notificationPrefsSaving)
        runCurrent()

        // Switch to Account B mid-flight -> resets saving flag and sets Account B's notifySharedActivity = true.
        coordinator.onAccountScopeReset()
        host.currentAccountScope.disposeAsync()
        host.currentAccountScope = host.rootScope.fork("account:acct-b")
        host.activeAccountScopeKey = "acct-b"
        host.notifySharedActivity = true
        assertFalse(host.notificationPrefsSaving)
        host.toasts.clear()

        // Account A's failure resolves -> MUST NOT roll back Account B or show error toast.
        gate.complete(Unit)
        runCurrent()
        assertTrue("Account B preference must not be rolled back by Account A failure", host.notifySharedActivity)
        assertTrue("Stale account A error toast must be suppressed", host.toasts.isEmpty())

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun sharedDeviceSilencingFiltersSharedActivityWhilePreservingOwnActivity() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val pushCoordinator = PushCoordinator(registrar = FakePushTokenRegistrar(), tokenProvider = FakePushTokenProvider())
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        host.devices = listOf(
            sampleDevice("dev-owned", ownership = "owner"),
            sampleDevice("dev-shared", ownership = "shared"),
        )
        host.currentUserId = "user-me"
        host.notifySharedActivity = false
        host.isAppForegrounded = false

        val collaboratorOnOwned = sampleMergedSession(
            deviceId = "dev-owned",
            sessionId = "sess-collab",
            title = "Collaborator task",
            state = "running",
            unread = true,
            lastActorRole = "collaborator",
            lastActorUserId = "user-bob",
        )
        val ownSession = sampleMergedSession(
            deviceId = "dev-owned",
            sessionId = "sess-mine",
            title = "My task",
            state = "running",
            unread = true,
            lastActorRole = "owner",
            lastActorUserId = "user-me",
        )
        val sharedDeviceSession = sampleMergedSession(
            deviceId = "dev-shared",
            sessionId = "sess-shared-dev",
            title = "Shared host task",
            state = "running",
            unread = true,
            lastActorRole = "owner",
            lastActorUserId = "user-alice",
        )
        host.mergedSessions = listOf(collaboratorOnOwned, ownSession, sharedDeviceSession)
        host.visibleMergedSessions = host.mergedSessions

        // Shared activity classification & unread filtering across owned + shared-with-me devices.
        assertTrue(coordinator.isSessionSharedActivity("dev-owned", "collaborator", "user-bob"))
        assertTrue(coordinator.isSessionSilencedBySharedPref("dev-owned", "collaborator", "user-bob"))
        assertFalse(coordinator.isSessionUnreadVisible(collaboratorOnOwned))

        assertTrue(coordinator.isSessionSharedActivity("dev-shared", "owner", "user-alice"))
        assertTrue(coordinator.isSessionSilencedBySharedPref("dev-shared", "owner", "user-alice"))
        assertFalse(coordinator.isSessionUnreadVisible(sharedDeviceSession))

        assertFalse(coordinator.isSessionSharedActivity("dev-owned", "owner", "user-me"))
        assertFalse(coordinator.isSessionSilencedBySharedPref("dev-owned", "owner", "user-me"))
        assertTrue(coordinator.isSessionUnreadVisible(ownSession))

        // Multi-task Live Updates filters out collaborator & shared-device sessions, keeping only user-me's own task.
        coordinator.syncLiveUpdateFromMerged()
        runCurrent()
        val multiOff = host.liveUpdateStates.last()
        assertEquals(listOf("sess-mine"), multiOff.visibleSessions.map { it.sessionId })

        // Watch completion banners: collaborator on owned device & shared-device session are silenced; own session delivers banner.
        coordinator.observeWatchSessionNotification(
            "dev-owned",
            AapSessionsWatchEvent(
                type = "sessions_snapshot",
                sessions = listOf(
                    sampleAapSession("sess-collab", "running", "collaborator", "user-bob"),
                    sampleAapSession("sess-mine", "running", "owner", "user-me"),
                ),
            ),
        )
        coordinator.observeWatchSessionNotification(
            "dev-shared",
            AapSessionsWatchEvent(
                type = "sessions_snapshot",
                sessions = listOf(sampleAapSession("sess-shared-dev", "running", "owner", "user-alice")),
            ),
        )
        coordinator.observeWatchSessionNotification(
            "dev-owned",
            AapSessionsWatchEvent(
                type = "session_upsert",
                session = sampleAapSession("sess-collab", "idle", "collaborator", "user-bob"),
            ),
        )
        coordinator.observeWatchSessionNotification(
            "dev-shared",
            AapSessionsWatchEvent(
                type = "session_upsert",
                session = sampleAapSession("sess-shared-dev", "idle", "owner", "user-alice"),
            ),
        )
        coordinator.observeWatchSessionNotification(
            "dev-owned",
            AapSessionsWatchEvent(
                type = "session_upsert",
                session = sampleAapSession("sess-mine", "idle", "owner", "user-me"),
            ),
        )
        runCurrent()
        assertEquals(listOf("sess-mine"), host.banners.map { it.sessionId })

        // Enabling notifySharedActivity immediately surfaces all shared sessions in unread & Live Updates.
        host.notifySharedActivity = true
        assertTrue(coordinator.isSessionUnreadVisible(collaboratorOnOwned))
        assertTrue(coordinator.isSessionUnreadVisible(sharedDeviceSession))
        coordinator.syncLiveUpdateFromMerged()
        runCurrent()
        val multiOn = host.liveUpdateStates.last()
        assertEquals(
            setOf("sess-collab", "sess-mine", "sess-shared-dev"),
            multiOn.visibleSessions.map { it.sessionId }.toSet(),
        )

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun cloudE2eeRedactionAppliesToBothLiveUpdatesAndWatchBanners() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val pushCoordinator = PushCoordinator(registrar = FakePushTokenRegistrar(), tokenProvider = FakePushTokenProvider())
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        host.devices = listOf(
            sampleDevice("dev-e2ee", ownership = "owner"),
            sampleDevice("dev-lan", ownership = "owner"),
        )
        host.e2eeDeviceIds += "dev-e2ee"
        host.isAppForegrounded = false

        val e2eeSession = sampleMergedSession(
            deviceId = "dev-e2ee",
            sessionId = "sess-secret",
            title = "Top Secret Prompt",
            state = "running",
        )
        val lanSession = sampleMergedSession(
            deviceId = "dev-lan",
            sessionId = "sess-lan",
            title = "LAN Build",
            state = "running",
        )
        host.mergedSessions = listOf(e2eeSession, lanSession)
        host.visibleMergedSessions = host.mergedSessions

        // Pin the E2EE session -> Live Updates orders it as primary with encrypted = true and redacted key.
        coordinator.togglePinLiveUpdate("dev-e2ee", "sess-secret")
        runCurrent()
        assertTrue(coordinator.isLiveUpdatePinned("dev-e2ee", "sess-secret"))
        val multi = host.liveUpdateStates.last()
        val primary = multi.primary
        assertNotNull(primary)
        assertEquals("dev-e2ee", primary!!.deviceId)
        assertTrue(primary.encrypted)
        assertEquals(
            LiveUpdatePlanner.sessionKey("dev-e2ee", "sess-secret", encrypted = true),
            primary.canonicalKey,
        )
        assertFalse("Encrypted key must not leak plaintext sessionId", primary.canonicalKey.contains("sess-secret"))

        val lanEntry = multi.visibleSessions.first { it.deviceId == "dev-lan" }
        assertFalse(lanEntry.encrypted)

        // Watch completion banners pass encrypted=true for Cloud E2EE and encrypted=false for LAN.
        coordinator.observeWatchSessionNotification(
            "dev-e2ee",
            AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleAapSession("sess-secret", "running"))),
        )
        coordinator.observeWatchSessionNotification(
            "dev-e2ee",
            AapSessionsWatchEvent(type = "session_upsert", session = sampleAapSession("sess-secret", "idle")),
        )
        coordinator.observeWatchSessionNotification(
            "dev-lan",
            AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleAapSession("sess-lan", "running"))),
        )
        coordinator.observeWatchSessionNotification(
            "dev-lan",
            AapSessionsWatchEvent(type = "session_upsert", session = sampleAapSession("sess-lan", "idle")),
        )
        runCurrent()

        val e2eeBanner = host.banners.first { it.deviceId == "dev-e2ee" }
        val lanBanner = host.banners.first { it.deviceId == "dev-lan" }
        assertTrue("Cloud E2EE banner must enforce redaction", e2eeBanner.encryptedDevice)
        assertFalse("LAN banner keeps real details", lanBanner.encryptedDevice)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun wirePushRuntimeBridgeSubscribesToNotificationServicePushTokenAndDetachesOnScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val registrar = FakePushTokenRegistrar()
        val provider = FakePushTokenProvider(isConfigured = true, regId = "jpush-initial")
        val pushCoordinator = PushCoordinator(registrar = registrar, tokenProvider = provider)
        val host = FakeNotificationHost(dispatcher, pushCoordinator)
        host.privacyConsented = true
        val coordinator = NotificationAndLiveUpdateCoordinator(host)

        coordinator.wirePushRuntimeBridge()
        assertEquals(1, host.notificationService.activePushTokenWatcherCount)

        host.notificationService.emitPushToken(PushTokenUpdate(PushTokenProviderKind.JPUSH, "jpush-live-token-1"))
        runCurrent()
        assertEquals(1, registrar.putTokenCalls.size)
        assertEquals("jpush-live-token-1", registrar.putTokenCalls.last().second)

        // Disposing rootScope detaches push-token watcher automatically with zero late deliveries.
        host.rootScope.dispose()
        advanceUntilIdle()
        assertEquals(0, host.notificationService.activePushTokenWatcherCount)
        host.notificationService.emitPushToken(PushTokenUpdate(PushTokenProviderKind.JPUSH, "jpush-late-after-dispose"))
        runCurrent()
        assertEquals(1, registrar.putTokenCalls.size)
    }

    @Test
    fun androidNotificationServiceRollsBackDedupClaimOnDeliveryFailureAndHonorsPermissionRequester() = runTest {
        val clock = dev.agentsanywhere.v3.core.services.FakeClockService(initialNowMs = 50_000L)
        val dedup = dev.agentsanywhere.v3.core.push.NotificationEventDedup(clockService = clock)
        var shouldThrow = true
        var postedCount = 0
        var requesterInvoked = 0

        val driverWithoutRequester = AndroidNotificationService(
            context = null,
            liveUpdates = null,
            dedup = dedup,
            permissionRequester = null,
            permissionStateOverride = { dev.agentsanywhere.v3.core.services.NotificationPermissionState.DENIED },
            localPosterOverride = { _, _ -> },
        )
        // Without Activity permissionRequester, requestPermission() honestly reports current OS state.
        assertEquals(
            dev.agentsanywhere.v3.core.services.NotificationPermissionState.DENIED,
            driverWithoutRequester.requestPermission(),
        )

        val driver = AndroidNotificationService(
            context = null,
            liveUpdates = null,
            dedup = dedup,
            permissionRequester = {
                requesterInvoked += 1
                dev.agentsanywhere.v3.core.services.NotificationPermissionState.AUTHORIZED
            },
            permissionStateOverride = { dev.agentsanywhere.v3.core.services.NotificationPermissionState.AUTHORIZED },
            localPosterOverride = { _, _ ->
                if (shouldThrow) throw IllegalStateException("NotificationManager post failed")
                postedCount += 1
            },
        )
        assertEquals(
            dev.agentsanywhere.v3.core.services.NotificationPermissionState.AUTHORIZED,
            driver.requestPermission(),
        )
        assertEquals(1, requesterInvoked)

        val event = dev.agentsanywhere.v3.core.services.LocalNotificationEvent(
            eventId = "evt-android-retry-1",
            deviceId = "dev-1",
            deviceName = "Mac",
            sessionId = "sess-1",
            eventType = "activity",
            title = "回复已完成",
            body = "Done",
        )

        // 1. First attempt throws -> returns Failed and rolls back dedup claim.
        val first = driver.deliverLocal(event)
        assertTrue(first is dev.agentsanywhere.v3.core.services.NotificationDeliveryResult.Failed)
        assertEquals(0, postedCount)

        // 2. Retry with same eventId succeeds now that poster works.
        shouldThrow = false
        val second = driver.deliverLocal(event)
        assertEquals(
            dev.agentsanywhere.v3.core.services.NotificationDeliveryResult.Delivered("evt-android-retry-1"),
            second,
        )
        assertEquals(1, postedCount)

        // 3. Third attempt with same eventId is suppressed as duplicate.
        val third = driver.deliverLocal(event)
        assertEquals(
            dev.agentsanywhere.v3.core.services.NotificationDeliveryResult.Suppressed(
                dev.agentsanywhere.v3.core.services.NotificationSuppressionReason.DUPLICATE_EVENT,
            ),
            third,
        )
        assertEquals(1, postedCount)
    }

    private fun sampleDevice(id: String, ownership: String) = ListDevicesResponseDeviceRecord(
        id = id,
        name = "Host $id",
        color = "blue",
        platform = "darwin",
        connectorVersion = "3.0.1",
        modeHint = if (id == "dev-e2ee") "encrypted" else "normal",
        presence = "online",
        ownership = ownership,
        createdAt = "2026-12-25T00:00:00Z",
        lastSeenAt = "2026-12-25T00:00:00Z",
    )

    private fun sampleMergedSession(
        deviceId: String,
        sessionId: String,
        title: String,
        state: String,
        unread: Boolean = false,
        lastActorRole: String? = null,
        lastActorUserId: String? = null,
    ) = MergedSessionSummary(
        id = sessionId,
        title = title,
        agent = "codex",
        deviceId = deviceId,
        cwd = "/tmp",
        state = state,
        unread = unread,
        updatedAt = "2026-12-25T12:00:00Z",
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
    )

    private fun sampleAapSession(
        id: String,
        status: String,
        lastActorRole: String? = null,
        lastActorUserId: String? = null,
    ) = AapSession(
        id = id,
        agent = AapAgentRef(id = "codex", title = "Codex"),
        title = "Task $id",
        status = status,
        createdAt = "2026-12-25T12:00:00Z",
        updatedAt = "2026-12-25T12:00:01Z",
        ext = buildJsonObject {
            lastActorRole?.let { put("aa/last_actor_role", it) }
            lastActorUserId?.let { put("aa/last_actor_user_id", it) }
        },
    )
}
