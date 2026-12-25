package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.auth.PutPushPreferencesRequest
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.scope.Scope

/**
 * Pure Kotlin host boundary for [NotificationAndLiveUpdateCoordinator], decoupling notification
 * preference sync, JPush privacy-gated registration, shared-device silencing, and multi-task
 * Live Updates planning from Android framework APIs so every branch is deterministically testable.
 */
internal interface NotificationAndLiveUpdateHost {
    fun appScope(): Scope
    fun accountScope(): Scope

    val debugDemoActive: Boolean
    val isSignedInCloud: Boolean
    val isAppForegrounded: Boolean
    val activeAccountScopeKey: String?
    val currentAccountScopeKey: String
    val currentUserId: String?
    val currentClientId: String?

    val destination: PrimaryDestination
    val devices: List<ListDevicesResponseDeviceRecord>
    val mergedSessions: List<MergedSessionSummary>
    val visibleMergedSessions: List<MergedSessionSummary>
    val activeSession: AapSession?
    val activeInteractions: List<AapInteraction>
    val checklistProgress: AapChecklistProgress?
    val hasActiveTerminal: Boolean
    val keepAliveServiceActive: Boolean

    var pushEnabled: Boolean
    var liveUpdatesEnabled: Boolean
    var notifyOnApproval: Boolean
    var notifyOnQuestion: Boolean
    var notifyOnComplete: Boolean
    var notifyOnError: Boolean
    var notifySound: Boolean
    var onlyWhenBackground: Boolean
    var notifySharedActivity: Boolean
    var notificationPrefsSaving: Boolean
    var privacyConsented: Boolean
    var pinnedLiveUpdateKey: String?

    val manualInterrupts: ManualInterruptTracker
    val watchNotificationTracker: SessionWatchNotificationTracker

    fun resolveDeviceName(deviceId: String): String
    fun resolveDeviceColor(deviceId: String): String?
    fun requiresCloudE2eeRedaction(deviceId: String): Boolean
    fun evaluateBackgroundKeepAlive()
    fun recordFeatureUsed(feature: String)
    fun showToast(message: String, tone: String = "default")

    fun loadLocalNotificationPreferences(accountScope: String): NotificationPreferences
    fun persistNotificationPreferences(preferences: NotificationPreferences, accountScope: String)
    fun persistPrivacyConsented()
    fun updatePushRuntimeSnapshot(snapshot: PushRuntimeSnapshot)
    fun attachPushRuntimeBridge(
        onRegistrationId: (String) -> Unit,
        onDestinationOpened: (PushNotificationDestination) -> Unit,
    )
    fun handlePushDestination(dest: PushNotificationDestination)

    fun claimNotificationDedup(
        eventId: String?,
        fallbackKey: String,
        secondaryTurnKey: String?,
    ): Boolean

    fun dismissLiveUpdates(keepForegroundNotification: Boolean, hasActiveTerminal: Boolean)
    fun updateLiveUpdatesMulti(
        state: LiveUpdateMultiState,
        keepForegroundNotification: Boolean,
        hasActiveTerminal: Boolean,
    )
    fun notifySessionEvent(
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
    )

    suspend fun onPushRegistrationIdReceived(regId: String)
    suspend fun syncPushRegistration(
        clientId: String,
        enabledByUser: Boolean,
        privacyConsented: Boolean,
        preferences: NotificationPreferences,
    )
    suspend fun fetchPushPreferences(): PushPreferencesResponse?
    suspend fun updatePushPreferences(request: PutPushPreferencesRequest): PushPreferencesResponse?

    fun logDebug(message: String)
    fun logWarn(message: String)
}
