package dev.agentsanywhere.v3.push

import android.util.Log
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.auth.PutPushPreferencesRequest
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.scope.Scope

/** Production [NotificationAndLiveUpdateHost] adapter backed by [AppState]. */
internal class AppStateNotificationHost(
    private val state: AppState,
) : NotificationAndLiveUpdateHost {
    override fun appScope(): Scope = state.appScope
    override fun accountScope(): Scope = state.accountScope

    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val isSignedInCloud: Boolean get() = state.isSignedInCloud
    override val isAppForegrounded: Boolean get() = state.isAppForegrounded
    override val activeAccountScopeKey: String? get() = state.activeAccountScopeKey
    override val currentAccountScopeKey: String get() = state.auth.accountScopeKey()
    override val currentUserId: String? get() = state.auth.currentUser?.id
    override val currentClientId: String? get() = state.auth.clientId

    override val destination: PrimaryDestination get() = state.destination
    override val devices: List<ListDevicesResponseDeviceRecord> get() = state.devices
    override val mergedSessions: List<MergedSessionSummary> get() = state.mergedSessions
    override val visibleMergedSessions: List<MergedSessionSummary> get() = state.visibleMergedSessions
    override val activeSession: AapSession? get() = state.activeSession
    override val activeInteractions: List<AapInteraction> get() = state.activeInteractions
    override val checklistProgress: AapChecklistProgress? get() = state.checklistProgress
    override val hasActiveTerminal: Boolean get() = state.mainHasActiveTerminals || state.sheetHasActiveTerminals
    override val keepAliveServiceActive: Boolean get() = LiveKeepAliveService.isActive

    override var pushEnabled: Boolean
        get() = state.pushEnabled
        set(value) { state.pushEnabled = value }
    override var liveUpdatesEnabled: Boolean
        get() = state.liveUpdatesEnabled
        set(value) { state.liveUpdatesEnabled = value }
    override var notifyOnApproval: Boolean
        get() = state.notifyOnApproval
        set(value) { state.notifyOnApproval = value }
    override var notifyOnQuestion: Boolean
        get() = state.notifyOnQuestion
        set(value) { state.notifyOnQuestion = value }
    override var notifyOnComplete: Boolean
        get() = state.notifyOnComplete
        set(value) { state.notifyOnComplete = value }
    override var notifyOnError: Boolean
        get() = state.notifyOnError
        set(value) { state.notifyOnError = value }
    override var notifySound: Boolean
        get() = state.notifySound
        set(value) { state.notifySound = value }
    override var onlyWhenBackground: Boolean
        get() = state.onlyWhenBackground
        set(value) { state.onlyWhenBackground = value }
    override var notifySharedActivity: Boolean
        get() = state.notifySharedActivity
        set(value) { state.notifySharedActivity = value }
    override var notificationPrefsSaving: Boolean
        get() = state.notificationPrefsSaving
        set(value) { state.notificationPrefsSaving = value }
    override var privacyConsented: Boolean
        get() = state.privacyConsented
        set(value) { state.privacyConsented = value }
    override var pinnedLiveUpdateKey: String?
        get() = state.pinnedLiveUpdateKey
        set(value) { state.pinnedLiveUpdateKey = value }

    override val manualInterrupts: ManualInterruptTracker get() = state.manualInterrupts
    override val watchNotificationTracker: SessionWatchNotificationTracker get() = state.watchNotificationTracker

    override fun resolveDeviceName(deviceId: String): String = state.resolveDeviceName(deviceId)
    override fun resolveDeviceColor(deviceId: String): String? = state.resolveDeviceColor(deviceId)
    override fun requiresCloudE2eeRedaction(deviceId: String): Boolean = state.requiresCloudE2eeRedaction(deviceId)
    override fun evaluateBackgroundKeepAlive() = state.evaluateBackgroundKeepAlive()

    override fun recordFeatureUsed(feature: String) {
        if (!state.debugDemoActive) state.telemetry.recordFeatureUsed(feature)
    }

    override fun showToast(message: String, tone: String) = state.showToast(message, tone)

    override fun loadLocalNotificationPreferences(accountScope: String): NotificationPreferences =
        NotificationPrefsStore.load(state.currentAccountConfig)

    override fun persistNotificationPreferences(preferences: NotificationPreferences, accountScope: String) {
        NotificationPrefsStore.save(state.currentAccountConfig, preferences)
    }

    override fun persistPrivacyConsented() {
        state.localConfigService.set(ClientConfigKeys.appPrivacyConsented, true)
    }

    override fun updatePushRuntimeSnapshot(snapshot: PushRuntimeSnapshot) {
        PushRuntimeBridge.updateSnapshot(snapshot)
    }

    override fun attachPushRuntimeBridge(
        onRegistrationId: (String) -> Unit,
        onDestinationOpened: (PushNotificationDestination) -> Unit,
    ) {
        PushRuntimeBridge.attach(
            onRegistrationId = onRegistrationId,
            onDestinationOpened = onDestinationOpened,
        )
    }

    override fun handlePushDestination(dest: PushNotificationDestination) =
        state.handlePushDestination(dest)

    override fun claimNotificationDedup(
        eventId: String?,
        fallbackKey: String,
        secondaryTurnKey: String?,
    ): Boolean = PushRuntimeBridge.dedup.claim(
        eventId = eventId,
        fallbackKey = fallbackKey,
        secondaryTurnKey = secondaryTurnKey,
    )

    override fun dismissLiveUpdates(keepForegroundNotification: Boolean, hasActiveTerminal: Boolean) {
        state.liveUpdates.dismiss(
            keepForegroundNotification = keepForegroundNotification,
            hasActiveTerminal = hasActiveTerminal,
        )
    }

    override fun updateLiveUpdatesMulti(
        state: LiveUpdateMultiState,
        keepForegroundNotification: Boolean,
        hasActiveTerminal: Boolean,
    ) {
        this.state.liveUpdates.updateMulti(
            state = state,
            keepForegroundNotification = keepForegroundNotification,
            hasActiveTerminal = hasActiveTerminal,
        )
    }

    override fun notifySessionEvent(
        deviceId: String,
        deviceName: String,
        deviceColor: String?,
        sessionId: String,
        agentId: String?,
        agentName: String?,
        encrypted: Boolean,
        kind: LocalSessionNotificationKind,
        rawTitle: String,
        interactionId: String?,
        interactionTitle: String?,
        playSound: Boolean,
    ) {
        state.liveUpdates.notifySessionEvent(
            deviceId = deviceId,
            deviceName = deviceName,
            deviceColor = deviceColor,
            sessionId = sessionId,
            agentId = agentId,
            agentName = agentName,
            encrypted = encrypted,
            kind = kind,
            rawTitle = rawTitle,
            interactionId = interactionId,
            interactionTitle = interactionTitle,
            playSound = playSound,
        )
    }

    override suspend fun onPushRegistrationIdReceived(regId: String) {
        state.pushCoordinator.onRegistrationIdReceived(regId)
    }

    override suspend fun syncPushRegistration(
        clientId: String,
        enabledByUser: Boolean,
        privacyConsented: Boolean,
        preferences: NotificationPreferences,
    ) {
        state.pushCoordinator.syncRegistration(
            clientId = clientId,
            enabledByUser = enabledByUser,
            privacyConsented = privacyConsented,
            preferences = preferences,
        )
    }

    override suspend fun fetchPushPreferences(): PushPreferencesResponse? =
        state.pushCoordinator.fetchPreferences()

    override suspend fun updatePushPreferences(request: PutPushPreferencesRequest): PushPreferencesResponse? =
        state.pushCoordinator.updatePreferences(request)

    override fun logDebug(message: String) {
        Log.d(TAG, message)
    }

    override fun logWarn(message: String) {
        Log.w(TAG, message)
    }

    companion object {
        private const val TAG = "AAv3Push"
    }
}
