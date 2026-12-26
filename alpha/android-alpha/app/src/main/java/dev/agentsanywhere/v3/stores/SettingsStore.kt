package dev.agentsanywhere.v3.stores

import android.os.Looper
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.push.NotificationPolicyEvent
import dev.agentsanywhere.v3.core.push.NotificationPolicySnapshot
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenPublishing
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.push.PushRuntimeSnapshot
import dev.agentsanywhere.v3.settings.AndroidConfigKeys
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Pure UI reactive Store for appearance, composer/display preferences, notification policy
 * projections, keep-alive toggles, and cloud account utilities (Drive quota / MCP grants).
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/Stores/SettingsStore.swift`.
 *
 * Invariants:
 * - Zero business state machines: subscribes to `AppKernel.localConfig.watchGroup(...)` and
 *   `AppKernel.notificationEngine.watch(appScope)` with automatic `appScope` teardown.
 * - Zero `Application`/`AppShellAssembly` dependency — can be mounted headlessly against a Fake `AppKernel`.
 */
@Stable
class SettingsStore(
    val kernel: AppKernel,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private var attached = false
    private var onNotificationEventHandler: ((NotificationPolicyEvent) -> Unit)? = null
    private var onChromePrefsChangedHandler: (() -> Unit)? = null
    private var onKeepAliveRunningChangedHandler: ((Boolean) -> Unit)? = null

    var sortMode by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.uiSortMode))
    var appearance by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.uiAppearance))
    var chatFontSize by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.uiChatFontSize))
    var chatDetail by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.chatDetail))
    var subagentDetail by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.chatSubagentDetail))
    var composerPlacement by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.composerPlacement))
    var sendWhileRunning by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.chatSendWhileRunning))
    var panelSheetPrefersLarge by mutableStateOf(kernel.localConfig.get(AndroidConfigKeys.panelSheetPrefersLarge))
    var onboardingCompleted by mutableStateOf(kernel.localConfig.get(ClientConfigKeys.appOnboardingSeen))
    var backgroundKeepAliveEnabled by mutableStateOf(kernel.localConfig.get(AndroidConfigKeys.backgroundKeepAliveEnabled))

    private val _keepAliveServiceActive = mutableStateOf(LiveKeepAliveService.isRunning)
    var keepAliveServiceActive: Boolean
        get() = _keepAliveServiceActive.value
        set(value) {
            _keepAliveServiceActive.value = value
            onKeepAliveRunningChangedHandler?.invoke(value)
        }
    var keepAliveTimedOut by mutableStateOf(false)

    var notificationPolicySnapshot by mutableStateOf<NotificationPolicySnapshot>(kernel.notificationEngine.snapshot)
        internal set

    // ── Notification Policy Projections ──
    val pushEnabled: Boolean get() = notificationPolicySnapshot.pushEnabled
    val liveUpdatesEnabled: Boolean get() = notificationPolicySnapshot.liveUpdatesEnabled
    val notifyOnApproval: Boolean get() = notificationPolicySnapshot.notifyOnApproval
    val notifyOnQuestion: Boolean get() = notificationPolicySnapshot.notifyOnQuestion
    val notifyOnComplete: Boolean get() = notificationPolicySnapshot.notifyOnComplete
    val notifyOnError: Boolean get() = notificationPolicySnapshot.notifyOnError
    val notifySound: Boolean get() = notificationPolicySnapshot.notifySound
    val onlyWhenBackground: Boolean get() = notificationPolicySnapshot.onlyWhenBackground
    val notifySharedActivity: Boolean get() = notificationPolicySnapshot.notifySharedActivity
    val notificationPrefsSaving: Boolean get() = notificationPolicySnapshot.prefsSaving
    val privacyConsented: Boolean get() = notificationPolicySnapshot.privacyConsented
    val pinnedLiveUpdateKey: String? get() = notificationPolicySnapshot.pinnedLiveUpdateKey
    val pushState: PushSyncState get() = notificationPolicySnapshot.pushState

    val chatFontScaleMultiplier: Float
        get() = when (chatFontSize) {
            "small" -> 0.88f
            "large" -> 1.12f
            "extraLarge", "xl" -> 1.24f
            "huge" -> 1.38f
            else -> 1.0f
        }

    /** Subscribes this store to `AppKernel.notificationEngine` and `AppKernel.localConfig` on `appScope`. */
    fun attach(
        onNotificationEvent: ((NotificationPolicyEvent) -> Unit)? = null,
        onChromePrefsChanged: (() -> Unit)? = null,
        onKeepAliveRunningChanged: ((Boolean) -> Unit)? = null,
    ) {
        if (onNotificationEvent != null) onNotificationEventHandler = onNotificationEvent
        if (onChromePrefsChanged != null) onChromePrefsChangedHandler = onChromePrefsChanged
        if (onKeepAliveRunningChanged != null) onKeepAliveRunningChangedHandler = onKeepAliveRunningChanged
        if (attached || kernel.appScope.isDisposed) return
        attached = true

        kernel.notificationEngine.watch(kernel.appScope, emitCurrent = true) { snap ->
            runOnMain {
                if (notificationPolicySnapshot.revision <= snap.revision) {
                    notificationPolicySnapshot = snap
                }
            }
        }
        kernel.notificationEngine.watchEvents(kernel.appScope) { event ->
            runOnMain {
                if (event is NotificationPolicyEvent.RuntimeMirrorUpdated) {
                    PushRuntimeBridge.updateSnapshot(
                        PushRuntimeSnapshot(
                            isAppForegrounded = event.mirror.isAppForegrounded,
                            activeDeviceId = event.mirror.activeDeviceId,
                            activeSessionId = event.mirror.activeSessionId,
                            sharedDeviceIds = event.mirror.sharedDeviceIds,
                            preferences = event.mirror.preferences,
                        ),
                    )
                }
                onNotificationEventHandler?.invoke(event)
            }
        }
        kernel.localConfig.watchGroup(ClientConfigKeys.chromePrefKeys, kernel.appScope) { _ ->
            runOnMain {
                syncLocalConfigSnapshot()
                onChromePrefsChangedHandler?.invoke()
            }
        }
    }

    /** Wires the cold-process JPush/notification callback bridge to Layer 2 `PeripheralKeys.notification`. */
    fun wirePushRuntimeBridge(
        onDestinationOpened: (PushNotificationDestination) -> Unit,
    ) {
        val publisher = (kernel.appScope.get(PeripheralKeys.notification) ?: kernel.peripherals.notification) as? PushTokenPublishing
        PushRuntimeBridge.attach(
            onRegistrationId = { regId ->
                publisher?.publishPushToken(PushTokenUpdate(PushTokenProviderKind.JPUSH, regId))
            },
            onDestinationOpened = { dest ->
                if (!kernel.appScope.isDisposed) {
                    runCatching { kernel.appScope.launch { onDestinationOpened(dest) } }
                }
            },
        )
        publishPushRuntimeSnapshot()
    }

    private fun syncLocalConfigSnapshot() {
        val nextSort = kernel.localConfig.get(ClientConfigKeys.uiSortMode)
        if (sortMode != nextSort) sortMode = nextSort
        val nextAppearance = kernel.localConfig.get(ClientConfigKeys.uiAppearance)
        if (appearance != nextAppearance) appearance = nextAppearance
        val nextFont = kernel.localConfig.get(ClientConfigKeys.uiChatFontSize)
        if (chatFontSize != nextFont) chatFontSize = nextFont
        val nextDetail = kernel.localConfig.get(ClientConfigKeys.chatDetail)
        if (chatDetail != nextDetail) chatDetail = nextDetail
        val nextSub = kernel.localConfig.get(ClientConfigKeys.chatSubagentDetail)
        if (subagentDetail != nextSub) subagentDetail = nextSub
        val nextPlacement = kernel.localConfig.get(ClientConfigKeys.composerPlacement)
        if (composerPlacement != nextPlacement) composerPlacement = nextPlacement
        val nextSend = kernel.localConfig.get(ClientConfigKeys.chatSendWhileRunning)
        if (sendWhileRunning != nextSend) sendWhileRunning = nextSend
    }

    // ── Local Display & Composer Preferences ──

    fun updateSortMode(mode: String) {
        kernel.localConfig.set(ClientConfigKeys.uiSortMode, mode)
        sortMode = kernel.localConfig.get(ClientConfigKeys.uiSortMode)
    }

    fun updateAppearance(mode: String) {
        val normalized = ClientConfigKeys.uiAppearance.normalize(mode)
        appearance = normalized
        kernel.localConfig.set(ClientConfigKeys.uiAppearance, normalized)
    }

    fun updateChatFontSize(value: String) {
        val normalized = ClientConfigKeys.uiChatFontSize.normalize(value)
        chatFontSize = normalized
        kernel.localConfig.set(ClientConfigKeys.uiChatFontSize, normalized)
    }

    fun updateChatDetail(value: String) {
        val normalized = ClientConfigKeys.chatDetail.normalize(value)
        chatDetail = normalized
        kernel.localConfig.set(ClientConfigKeys.chatDetail, normalized)
    }

    fun updateSubagentDetail(value: String) {
        val normalized = ClientConfigKeys.chatSubagentDetail.normalize(value)
        subagentDetail = normalized
        kernel.localConfig.set(ClientConfigKeys.chatSubagentDetail, normalized)
    }

    fun updateComposerPlacement(mode: String) {
        kernel.localConfig.set(ClientConfigKeys.composerPlacement, mode)
        composerPlacement = kernel.localConfig.get(ClientConfigKeys.composerPlacement)
    }

    fun updateSendWhileRunning(mode: String) {
        val normalized = ClientConfigKeys.chatSendWhileRunning.normalize(mode)
        sendWhileRunning = normalized
        kernel.localConfig.set(ClientConfigKeys.chatSendWhileRunning, normalized)
    }

    fun updatePanelSheetPrefersLarge(large: Boolean) {
        if (panelSheetPrefersLarge == large) return
        panelSheetPrefersLarge = large
        kernel.localConfig.set(AndroidConfigKeys.panelSheetPrefersLarge, large)
    }

    fun isPickerUsageExpanded(deviceId: String, agentId: String): Boolean {
        if (deviceId.isBlank() || agentId.isBlank()) return false
        val scopedView = kernel.localConfig.scoped(
            "${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId",
            kernel.appScope,
        )
        return scopedView.get(AndroidConfigKeys.pickerUsageExpandedForAgent(deviceId, agentId))
    }

    fun setPickerUsageExpanded(deviceId: String, agentId: String, expanded: Boolean) {
        if (deviceId.isBlank() || agentId.isBlank()) return
        val scopedView = kernel.localConfig.scoped(
            "${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId",
            kernel.appScope,
        )
        scopedView.set(AndroidConfigKeys.pickerUsageExpandedForAgent(deviceId, agentId), expanded)
    }

    fun completeOnboarding() {
        if (onboardingCompleted) return
        onboardingCompleted = true
        kernel.localConfig.set(ClientConfigKeys.appOnboardingSeen, true)
    }

    fun clearOfflineCache(targetCache: LocalCache, onCleared: () -> Unit) {
        if (kernel.appScope.isDisposed) return
        runCatching { kernel.appScope.launch(ioDispatcher) { targetCache.clear() } }
        onCleared()
    }

    // ── Cloud Drive Quota & MCP Grants ──

    suspend fun fetchDriveQuota(): DriveQuotaResponse {
        val client = kernel.auth.httpClient()
        return try {
            client.driveQuota(kernel.accountSession.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.driveQuota(kernel.accountSession.validAccessToken(true))
        }
    }

    suspend fun listMcpGrants(): List<McpGrantItem> {
        val client = kernel.auth.httpClient()
        return try {
            client.listMcpGrants(kernel.accountSession.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.listMcpGrants(kernel.accountSession.validAccessToken(true))
        }
    }

    suspend fun revokeMcpGrant(grantId: String) {
        val client = kernel.auth.httpClient()
        try {
            client.revokeMcpGrant(kernel.accountSession.validAccessToken(false), grantId)
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.revokeMcpGrant(kernel.accountSession.validAccessToken(true), grantId)
        }
    }

    // ── Notification & Live Update Forwarders ──

    fun currentNotificationPreferences(): NotificationPreferences = kernel.notificationEngine.currentNotificationPreferences()
    fun publishPushRuntimeSnapshot() = kernel.notificationEngine.publishRuntimeSnapshot()
    fun updatePushEnabled(enabled: Boolean) = kernel.notificationEngine.updatePushEnabled(enabled)
    fun updateLiveUpdatesEnabled(enabled: Boolean) = kernel.notificationEngine.updateLiveUpdatesEnabled(enabled)
    fun updateOnlyWhenBackground(enabled: Boolean) = kernel.notificationEngine.updateOnlyWhenBackground(enabled)
    fun updateNotifyOnApproval(enabled: Boolean) = kernel.notificationEngine.updateNotifyOnApproval(enabled)
    fun updateNotifyOnQuestion(enabled: Boolean) = kernel.notificationEngine.updateNotifyOnQuestion(enabled)
    fun updateNotifyOnComplete(enabled: Boolean) = kernel.notificationEngine.updateNotifyOnComplete(enabled)
    fun updateNotifyOnError(enabled: Boolean) = kernel.notificationEngine.updateNotifyOnError(enabled)
    fun updateNotifySound(enabled: Boolean) = kernel.notificationEngine.updateNotifySound(enabled)
    fun updateNotifySharedActivity(enabled: Boolean) = kernel.notificationEngine.updateNotifySharedActivity(enabled)
    fun grantPrivacyConsent() = kernel.notificationEngine.grantPrivacyConsent()
    fun syncPush() = kernel.notificationEngine.syncPush()
    fun syncPushPreferencesFromServer(force: Boolean = false) = kernel.notificationEngine.syncPushPreferencesFromServer(force)
    fun isDeviceSharedWithMe(deviceId: String): Boolean = kernel.notificationEngine.isDeviceSharedWithMe(deviceId)
    fun isSessionSharedActivity(deviceId: String, lastActorRole: String?, lastActorUserId: String?): Boolean =
        kernel.notificationEngine.isSessionSharedActivity(deviceId, lastActorRole, lastActorUserId)
    fun isSessionSilencedBySharedPref(deviceId: String, lastActorRole: String?, lastActorUserId: String?): Boolean =
        kernel.notificationEngine.isSessionSilencedBySharedPref(deviceId, lastActorRole, lastActorUserId)
    fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean = kernel.notificationEngine.isSessionUnreadVisible(session)
    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean = kernel.notificationEngine.isLiveUpdatePinned(deviceId, sessionId)
    fun togglePinLiveUpdate(deviceId: String, sessionId: String) = kernel.notificationEngine.togglePinLiveUpdate(deviceId, sessionId)
    fun refreshLiveUpdatesForDeviceChange() = kernel.notificationEngine.refreshLiveUpdatesForDeviceChange()
    fun requiresCloudE2eeRedaction(deviceId: String): Boolean = kernel.notificationEngine.requiresCloudE2eeRedaction(deviceId)

    private fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            block()
        } else if (!kernel.appScope.isDisposed) {
            runCatching { kernel.appScope.launch { block() } }
        }
    }
}
