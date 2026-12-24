package dev.agentsanywhere.v3.state

import android.app.Application
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateProgressSnapshot
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.sync.BackgroundKeepAlivePolicy
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.KeepAliveDecision
import dev.agentsanywhere.v3.core.sync.KeepAliveSnapshot
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.LiveUpdateManager
import dev.agentsanywhere.v3.push.NotificationPrefsStore
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.push.PushRuntimeSnapshot
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns push registration (strictly lazy-initialized JPush), synced notification preferences
 * (`/push/preferences`), session-watch local notification evaluation & deduplication,
 * multi-session Live Updates projection, and on-demand Foreground Service keep-alive (`dataSync`).
 */
@Stable
class NotificationAndKeepAliveCoordinator(
    private val app: Application,
    private val prefs: SharedPreferences,
    private val auth: AuthSession,
    val liveUpdates: LiveUpdateManager,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val canEnterWorkspace: Boolean
        val isSignedInCloud: Boolean
        val isAppForegrounded: Boolean
        val privacyConsented: Boolean
        val backgroundKeepAliveEnabled: Boolean
        val mainHasActiveTerminals: Boolean
        val sheetHasActiveTerminals: Boolean
        val activeAccountScopeKey: String?
        val destination: PrimaryDestination
        val activeSession: AapSession?
        val activeInteractions: List<AapInteraction>
        val checklistProgress: AapChecklistProgress?
        val devices: List<ListDevicesResponseDeviceRecord>
        val mergedSessions: List<MergedSessionSummary>
        val visibleMergedSessions: List<MergedSessionSummary>
        fun requiresCloudE2eeRedaction(deviceId: String): Boolean
        fun resolveDeviceName(deviceId: String): String
        fun resolveDeviceColor(deviceId: String): String?
        fun onNavigateToPushDestination(dest: PushNotificationDestination)
        suspend fun onCloseBackgroundSocketsNow()
        fun showToast(message: String, tone: String = "default")
        fun recordFeatureUsed(feature: String)
    }

    private val jpushProvider = AndroidJPushTokenProvider(app)
    val pushCoordinator = PushCoordinator(
        registrar = AuthSessionPushRegistrar(auth),
        tokenProvider = jpushProvider,
        deviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
    )

    private val initialNotifPrefs: NotificationPreferences = NotificationPrefsStore.load(prefs)
    var pushEnabled by mutableStateOf(initialNotifPrefs.pushEnabled)
    var liveUpdatesEnabled by mutableStateOf(initialNotifPrefs.liveUpdatesEnabled)
        private set
    var notifyOnApproval by mutableStateOf(initialNotifPrefs.notifyOnApproval)
        private set
    var notifyOnQuestion by mutableStateOf(initialNotifPrefs.notifyOnQuestion)
        private set
    var notifyOnComplete by mutableStateOf(initialNotifPrefs.notifyOnComplete)
        private set
    var notifyOnError by mutableStateOf(initialNotifPrefs.notifyOnError)
        private set
    var notifySound by mutableStateOf(initialNotifPrefs.notifySound)
        private set
    var onlyWhenBackground by mutableStateOf(initialNotifPrefs.onlyWhenBackground)
        private set
    var notifySharedActivity by mutableStateOf(false)
        private set
    var notificationPrefsSaving by mutableStateOf(false)
        private set
    var pushState by mutableStateOf(PushSyncState())
        private set
    var pinnedLiveUpdateKey by mutableStateOf<String?>(null)

    var keepAliveServiceActive by mutableStateOf(LiveKeepAliveService.isRunning)
        private set
    var keepAliveTimedOut by mutableStateOf(false)
        private set

    private val manualInterrupts = ManualInterruptTracker()
    private val watchNotificationTracker = SessionWatchNotificationTracker()
    private val liveSessionProgressByKey = ConcurrentHashMap<String, LiveUpdateProgressSnapshot>()
    private val sessionLastOpenedAtByKey = ConcurrentHashMap<String, Double>()
    private var backgroundIdleCloseJob: Job? = null
    private var keepAliveGraceStopJob: Job? = null
    private var pushPrefSyncedScopeKey: String? = null

    fun start() {
        wireKeepAliveServiceCallbacks()
        wirePushRuntimeBridge()
        scope.launch {
            pushCoordinator.state.collect { pushState = it }
        }
    }

    // ── Account & App Lifecycle ──

    fun resetForSignedOut() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
        keepAliveTimedOut = false
        LiveKeepAliveService.stop(app)
        manualInterrupts.clearAll()
        watchNotificationTracker.clearAll()
        liveSessionProgressByKey.clear()
        pushPrefSyncedScopeKey = null
        notifySharedActivity = false
        notificationPrefsSaving = false
        liveUpdates.dismiss()
        publishPushRuntimeSnapshot()
    }

    fun resetForSignedIn(accountScope: String) {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
        manualInterrupts.clearAll()
        watchNotificationTracker.clearAll()
        liveSessionProgressByKey.clear()
        pushPrefSyncedScopeKey = null
        applyLocalNotificationPreferences(NotificationPrefsStore.load(prefs, accountScope))
        notificationPrefsSaving = false
    }

    fun onForegroundWake() {
        publishPushRuntimeSnapshot()
        keepAliveTimedOut = false
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
    }

    fun onBackgroundKeepAliveToggleChanged(enabled: Boolean) {
        if (enabled && host.isAppForegrounded) {
            keepAliveTimedOut = false
        }
        evaluateBackgroundKeepAlive()
    }

    val shouldKeepSessionWatchersAlive: Boolean
        get() = host.isAppForegrounded || LiveKeepAliveService.isActive

    fun shouldKeepSocketsAliveInBackground(): Boolean =
        BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())

    fun cancelBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
    }

    fun scheduleBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = scope.launch {
            delay(BACKGROUND_IDLE_CLOSE_DELAY_MS)
            if (host.isAppForegrounded || host.isDebugDemoActive) return@launch
            if (BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())) return@launch
            host.onCloseBackgroundSocketsNow()
        }
    }

    // ── Play-Safe On-Demand Foreground Service Keep-Alive (`dataSync` + `onTimeout`) ──

    private fun wireKeepAliveServiceCallbacks() {
        LiveKeepAliveService.notificationProvider = {
            liveUpdates.currentForegroundNotification(
                hasActiveTerminal = host.mainHasActiveTerminals || host.sheetHasActiveTerminals,
            )
        }
        LiveKeepAliveService.onRunningChanged = { running ->
            scope.launch { keepAliveServiceActive = running }
        }
        LiveKeepAliveService.onSystemTimeout = {
            scope.launch { handleKeepAliveSystemTimeout() }
        }
    }

    private fun currentKeepAliveSnapshot(): KeepAliveSnapshot {
        val activeSession = host.activeSession
        val activeRunning = activeSession?.status == "running"
        val activeWaiting = host.activeInteractions.any { it.blocking || it.role.equals("question", ignoreCase = true) } ||
            activeSession?.status == "waiting_interaction"
        val mergedRunning = host.visibleMergedSessions.any {
            it.state == "running" && !isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        val mergedWaiting = host.visibleMergedSessions.any {
            (it.state == "waiting" || it.state == "waiting_interaction" ||
                it.pendingInteractions.any { p -> p.blocking || p.role.equals("question", ignoreCase = true) }) &&
                !isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        return KeepAliveSnapshot(
            userEnabled = host.backgroundKeepAliveEnabled,
            signedIn = !host.isDebugDemoActive && host.canEnterWorkspace,
            hasRunningSession = activeRunning || mergedRunning,
            hasWaitingInteraction = activeWaiting || mergedWaiting,
            hasActiveTerminal = host.mainHasActiveTerminals || host.sheetHasActiveTerminals,
            isForegrounded = host.isAppForegrounded,
            serviceCurrentlyRunning = LiveKeepAliveService.isActive,
            timedOutBySystem = keepAliveTimedOut,
        )
    }

    fun evaluateBackgroundKeepAlive() {
        val snapshot = currentKeepAliveSnapshot()
        when (BackgroundKeepAlivePolicy.evaluate(snapshot)) {
            KeepAliveDecision.START_OR_KEEP_FOREGROUND -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                backgroundIdleCloseJob?.cancel()
                backgroundIdleCloseJob = null
                if (!LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.start(app)
                }
            }
            KeepAliveDecision.HOLD_GRACE_THEN_STOP -> {
                if (keepAliveGraceStopJob?.isActive != true) {
                    keepAliveGraceStopJob = scope.launch {
                        delay(BackgroundKeepAlivePolicy.IDLE_STOP_GRACE_MS)
                        val recheck = currentKeepAliveSnapshot()
                        if (BackgroundKeepAlivePolicy.evaluate(recheck) != KeepAliveDecision.START_OR_KEEP_FOREGROUND) {
                            LiveKeepAliveService.stop(app)
                            if (liveUpdatesEnabled) {
                                syncLiveUpdateFromMerged()
                            } else {
                                liveUpdates.dismiss()
                            }
                            if (!host.isAppForegrounded && !host.isDebugDemoActive) {
                                host.onCloseBackgroundSocketsNow()
                            }
                        }
                    }
                }
            }
            KeepAliveDecision.STOP_IMMEDIATELY -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                if (LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.stop(app)
                    if (liveUpdatesEnabled && host.isAppForegrounded) {
                        syncLiveUpdateFromMerged()
                    } else {
                        liveUpdates.dismiss()
                    }
                }
                if (!host.isAppForegrounded && !host.isDebugDemoActive && backgroundIdleCloseJob?.isActive != true) {
                    scheduleBackgroundIdleClose()
                }
            }
        }
    }

    private fun handleKeepAliveSystemTimeout() {
        keepAliveTimedOut = true
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
        keepAliveServiceActive = false
        liveUpdates.dismiss()
        if (!host.isAppForegrounded && !host.isDebugDemoActive) {
            scope.launch { host.onCloseBackgroundSocketsNow() }
        }
    }

    // ── Session Tracking & Manual Interrupt Helpers ──

    fun recordSessionOpened(deviceId: String, sessionId: String) {
        liveUpdates.cancelSessionEvent(deviceId, sessionId)
        sessionLastOpenedAtByKey["$deviceId:$sessionId"] = System.currentTimeMillis() / 1000.0
    }

    fun markManuallyInterrupted(deviceId: String, sessionId: String) {
        manualInterrupts.markInterrupted(deviceId, sessionId)
    }

    fun clearManualInterrupt(deviceId: String, sessionId: String) {
        manualInterrupts.clear(deviceId, sessionId)
    }

    fun seedWatchReplayInteractions(deviceId: String, sessionId: String, ids: List<String>) {
        if (ids.isNotEmpty()) {
            watchNotificationTracker.seedFromHistoryReplay(deviceId, sessionId, ids)
        }
    }

    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean =
        pinnedLiveUpdateKey == "$deviceId:$sessionId"

    fun togglePinLiveUpdate(deviceId: String, sessionId: String) {
        val key = "$deviceId:$sessionId"
        if (pinnedLiveUpdateKey == key) {
            pinnedLiveUpdateKey = null
            host.showToast("已取消固定实时通知")
        } else {
            pinnedLiveUpdateKey = key
            host.showToast("已固定到实时通知")
        }
        syncLiveUpdateFromMerged()
    }

    // ── Multi-Task Live Updates Sync ──

    fun refreshLiveUpdatesForDeviceChange() {
        val activeConv = host.destination as? PrimaryDestination.Conversation
        if (activeConv != null && host.activeSession != null) {
            syncLiveUpdateFromActive(activeConv.deviceId, activeConv.sessionId)
        } else {
            syncLiveUpdateFromMerged()
        }
    }

    fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        val session = host.activeSession
        val key = "$deviceId:$sessionId"
        if (session == null || isSessionSilencedBySharedPref(deviceId, session.lastActorRole, session.lastActorUserId)) {
            liveSessionProgressByKey.remove(key)
            syncLiveUpdateFromMerged()
            return
        }
        val suppressedError = session.status == "error" && (
            manualInterrupts.isRecentlyInterrupted(deviceId, sessionId) ||
                !session.lastInterruptedAt.isNullOrBlank()
            )
        val phase = LiveUpdatePlanner.resolvePhase(
            status = session.status,
            pendingInteractions = session.pendingInteractions,
            activeInteractions = host.activeInteractions,
            suppressedError = suppressedError,
        )
        if (phase.isTerminal) {
            liveSessionProgressByKey.remove(key)
        } else {
            val progress = host.checklistProgress
            val existing = liveSessionProgressByKey[key]
            liveSessionProgressByKey[key] = LiveUpdateProgressSnapshot(
                todoDone = progress?.done ?: existing?.todoDone ?: 0,
                todoTotal = progress?.total ?: existing?.todoTotal ?: 0,
                detail = progress?.activeText?.trim()?.takeIf { it.isNotEmpty() }
                    ?: host.activeInteractions.firstOrNull { it.blocking }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: host.activeInteractions.firstOrNull { !it.blocking && it.role.equals("question", ignoreCase = true) }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: existing?.detail,
                agentName = session.agent.title?.trim()?.takeIf { it.isNotEmpty() } ?: existing?.agentName,
            )
        }
        // Always merge into full multi-session live state so pinned & other active tasks are preserved.
        syncLiveUpdateFromMerged()
    }

    fun syncLiveUpdateFromMerged() {
        val hasActiveTerminal = host.mainHasActiveTerminals || host.sheetHasActiveTerminals
        if (!liveUpdatesEnabled) {
            liveUpdates.dismiss(
                keepForegroundNotification = LiveKeepAliveService.isActive && hasActiveTerminal,
                hasActiveTerminal = hasActiveTerminal,
            )
            evaluateBackgroundKeepAlive()
            return
        }

        val activeConv = host.destination as? PrimaryDestination.Conversation
        val liveActive = host.activeSession
        val entriesByKey = LinkedHashMap<String, LiveUpdateSessionEntry>()
        val activeKeys = HashSet<String>()

        for (s in host.visibleMergedSessions) {
            if (isSessionSilencedBySharedPref(s.deviceId, s.lastActorRole, s.lastActorUserId)) continue
            val viewingSession = if (activeConv?.deviceId == s.deviceId && activeConv.sessionId == s.id) liveActive else null
            val rawKey = "${s.deviceId}:${s.id}"
            val effectiveStatus = viewingSession?.status ?: s.state
            val effectiveInterruptedAt = viewingSession?.lastInterruptedAt ?: s.lastInterruptedAt
            val suppressedError = effectiveStatus == "error" && (
                manualInterrupts.isRecentlyInterrupted(s.deviceId, s.id) ||
                    !effectiveInterruptedAt.isNullOrBlank()
                )
            val phase = LiveUpdatePlanner.resolvePhase(
                status = effectiveStatus,
                pendingInteractions = if (viewingSession != null && viewingSession.pendingInteractions.isNotEmpty()) {
                    viewingSession.pendingInteractions
                } else {
                    s.pendingInteractions
                },
                activeInteractions = if (viewingSession != null) host.activeInteractions else emptyList(),
                suppressedError = suppressedError,
            )
            if (phase.isTerminal) continue

            activeKeys.add(rawKey)
            val cached = liveSessionProgressByKey[rawKey]
            val dev = host.devices.firstOrNull { it.id == s.deviceId }
            val encrypted = host.requiresCloudE2eeRedaction(s.deviceId)
            val updatedAtEpoch = runCatching { Instant.parse(s.updatedAt).epochSecond.toDouble() }.getOrDefault(0.0)
            val rawTitle = if (viewingSession != null) {
                SessionTitles.conversationTitle(viewingSession.title, s.title).orEmpty()
            } else {
                s.title
            }
            val interactionDetail = when (phase) {
                LiveUpdatePhase.WAITING_APPROVAL -> s.pendingInteractions.firstOrNull { it.blocking }?.title?.takeIf { it.isNotBlank() }
                LiveUpdatePhase.WAITING_QUESTION -> s.pendingInteractions.firstOrNull { !it.blocking && it.role.equals("question", ignoreCase = true) }?.title?.takeIf { it.isNotBlank() }
                else -> null
            }
            entriesByKey[rawKey] = LiveUpdateSessionEntry(
                deviceId = s.deviceId,
                deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: host.resolveDeviceName(s.deviceId),
                deviceColor = host.resolveDeviceColor(s.deviceId),
                sessionId = s.id,
                agentId = viewingSession?.agent?.id ?: s.agent,
                agentName = cached?.agentName ?: viewingSession?.agent?.title,
                title = rawTitle,
                detail = interactionDetail ?: cached?.detail,
                phase = phase,
                todoDone = cached?.todoDone ?: 0,
                todoTotal = cached?.todoTotal ?: 0,
                startedAtEpoch = updatedAtEpoch,
                updatedAtEpoch = updatedAtEpoch,
                lastOpenedAtEpoch = sessionLastOpenedAtByKey[rawKey],
                encrypted = encrypted,
            )
        }

        // Include actively watched session even if its slice has not yet arrived in `visibleMergedSessions`.
        if (activeConv != null && liveActive != null) {
            val rawKey = "${activeConv.deviceId}:${activeConv.sessionId}"
            if (rawKey !in entriesByKey && !isSessionSilencedBySharedPref(activeConv.deviceId, liveActive.lastActorRole, liveActive.lastActorUserId)) {
                val suppressedError = liveActive.status == "error" && (
                    manualInterrupts.isRecentlyInterrupted(activeConv.deviceId, activeConv.sessionId) ||
                        !liveActive.lastInterruptedAt.isNullOrBlank()
                    )
                val phase = LiveUpdatePlanner.resolvePhase(
                    status = liveActive.status,
                    pendingInteractions = liveActive.pendingInteractions,
                    activeInteractions = host.activeInteractions,
                    suppressedError = suppressedError,
                )
                if (!phase.isTerminal) {
                    activeKeys.add(rawKey)
                    val cached = liveSessionProgressByKey[rawKey]
                    val dev = host.devices.firstOrNull { it.id == activeConv.deviceId }
                    val mergedTitle = host.mergedSessions.firstOrNull { it.deviceId == activeConv.deviceId && it.id == activeConv.sessionId }?.title
                    val nowEpoch = System.currentTimeMillis() / 1000.0
                    entriesByKey[rawKey] = LiveUpdateSessionEntry(
                        deviceId = activeConv.deviceId,
                        deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: host.resolveDeviceName(activeConv.deviceId),
                        deviceColor = host.resolveDeviceColor(activeConv.deviceId),
                        sessionId = activeConv.sessionId,
                        agentId = liveActive.agent.id,
                        agentName = cached?.agentName ?: liveActive.agent.title,
                        title = SessionTitles.conversationTitle(liveActive.title, mergedTitle).orEmpty(),
                        detail = cached?.detail,
                        phase = phase,
                        todoDone = cached?.todoDone ?: 0,
                        todoTotal = cached?.todoTotal ?: 0,
                        startedAtEpoch = nowEpoch,
                        updatedAtEpoch = nowEpoch,
                        lastOpenedAtEpoch = sessionLastOpenedAtByKey[rawKey] ?: nowEpoch,
                        encrypted = host.requiresCloudE2eeRedaction(activeConv.deviceId),
                    )
                }
            }
        }

        // Prune cached progress for sessions that are no longer active.
        liveSessionProgressByKey.keys.removeIf { it !in activeKeys }

        val effectivePinnedKey = pinnedLiveUpdateKey?.let { pin ->
            val sep = pin.indexOf(':')
            if (sep > 0) {
                val pinDev = pin.substring(0, sep)
                val pinSess = pin.substring(sep + 1)
                LiveUpdatePlanner.sessionKey(pinDev, pinSess, encrypted = host.requiresCloudE2eeRedaction(pinDev))
            } else {
                pin
            }
        }

        val multiState = LiveUpdatePlanner.orderSessions(
            sessions = entriesByKey.values.toList(),
            pinnedKeyOverride = effectivePinnedKey,
        )
        liveUpdates.updateMulti(
            state = multiState,
            keepForegroundNotification = LiveKeepAliveService.isActive,
            hasActiveTerminal = hasActiveTerminal,
        )
        evaluateBackgroundKeepAlive()
    }

    // ── Push Registration, Deep-Link Routing & Notification Preferences ──

    private fun wirePushRuntimeBridge() {
        PushRuntimeBridge.attach(
            onRegistrationId = { regId ->
                scope.launch {
                    pushCoordinator.onRegistrationIdReceived(regId)
                    syncPush()
                }
            },
            onDestinationOpened = { dest ->
                scope.launch { handlePushDestination(dest) }
            },
        )
        publishPushRuntimeSnapshot()
    }

    fun handlePushDestination(dest: PushNotificationDestination) {
        if (!host.canEnterWorkspace) {
            PushRuntimeBridge.pendingDestinations.enqueue(dest)
            return
        }
        host.onNavigateToPushDestination(dest)
    }

    fun flushPendingPushDestinations() {
        val pending = PushRuntimeBridge.pendingDestinations.drainIfReady(host.canEnterWorkspace)
        val latest = pending.lastOrNull() ?: return
        host.onNavigateToPushDestination(latest)
    }

    fun clearPendingPushDestinations() {
        PushRuntimeBridge.pendingDestinations.clear()
    }

    fun currentNotificationPreferences(): NotificationPreferences = NotificationPreferences(
        pushEnabled = pushEnabled,
        liveUpdatesEnabled = liveUpdatesEnabled,
        notifyOnApproval = notifyOnApproval,
        notifyOnQuestion = notifyOnQuestion,
        notifyOnComplete = notifyOnComplete,
        notifyOnError = notifyOnError,
        notifySound = notifySound,
        questionSoundEnabled = false,
        notifySharedActivity = notifySharedActivity,
        onlyWhenBackground = onlyWhenBackground,
    )

    private fun applyLocalNotificationPreferences(next: NotificationPreferences) {
        pushEnabled = next.pushEnabled
        liveUpdatesEnabled = next.liveUpdatesEnabled
        notifyOnApproval = next.notifyOnApproval
        notifyOnQuestion = next.notifyOnQuestion
        notifyOnComplete = next.notifyOnComplete
        notifyOnError = next.notifyOnError
        notifySound = next.notifySound
        onlyWhenBackground = next.onlyWhenBackground
        notifySharedActivity = next.notifySharedActivity
    }

    private fun persistCurrentNotificationPreferences() {
        val accountScope = host.activeAccountScopeKey ?: auth.accountScopeKey()
        NotificationPrefsStore.save(prefs, currentNotificationPreferences(), accountScope = accountScope)
        publishPushRuntimeSnapshot()
    }

    fun publishPushRuntimeSnapshot() {
        val conv = host.destination as? PrimaryDestination.Conversation
        val sharedIds = host.devices.filter(DeviceSync::isSharedDevice).map { it.id }.toSet()
        PushRuntimeBridge.updateSnapshot(
            PushRuntimeSnapshot(
                isAppForegrounded = host.isAppForegrounded,
                activeDeviceId = conv?.deviceId,
                activeSessionId = conv?.sessionId,
                sharedDeviceIds = sharedIds,
                preferences = currentNotificationPreferences(),
            ),
        )
    }

    fun updatePushEnabled(enabled: Boolean) {
        pushEnabled = enabled
        if (enabled && !host.isDebugDemoActive) host.recordFeatureUsed("push_notifications")
        persistCurrentNotificationPreferences()
        syncPush()
    }

    fun updateLiveUpdatesEnabled(enabled: Boolean) {
        liveUpdatesEnabled = enabled
        if (enabled && !host.isDebugDemoActive) host.recordFeatureUsed("live_activity")
        persistCurrentNotificationPreferences()
        syncLiveUpdateFromMerged()
    }

    fun updateOnlyWhenBackground(enabled: Boolean) {
        onlyWhenBackground = enabled
        persistCurrentNotificationPreferences()
    }

    fun updateNotifyOnApproval(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnApproval = enabled) }

    fun updateNotifyOnQuestion(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnQuestion = enabled) }

    fun updateNotifyOnComplete(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnComplete = enabled) }

    fun updateNotifyOnError(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnError = enabled) }

    fun updateNotifySound(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifySound = enabled) }

    fun updateNotifySharedActivity(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifySharedActivity = enabled) }

    private fun updateSyncedNotificationPreference(transform: (NotificationPreferences) -> NotificationPreferences) {
        val previous = currentNotificationPreferences()
        val next = transform(previous)
        applyLocalNotificationPreferences(next)
        persistCurrentNotificationPreferences()
        refreshLiveUpdatesForDeviceChange()
        if (host.isDebugDemoActive || !host.isSignedInCloud) return
        notificationPrefsSaving = true
        scope.launch {
            try {
                val updated = pushCoordinator.updatePreferences(next.toPutPushPreferencesRequest())
                if (updated != null) {
                    applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(updated))
                    persistCurrentNotificationPreferences()
                    refreshLiveUpdatesForDeviceChange()
                }
                syncPush()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                Log.w(TAG, "Failed updating /push/preferences: ${err.message}")
                applyLocalNotificationPreferences(previous)
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
                host.showToast("保存通知设置失败，请稍后重试。", "danger")
            } finally {
                notificationPrefsSaving = false
            }
        }
    }

    fun isDeviceSharedWithMe(deviceId: String): Boolean =
        host.devices.firstOrNull { it.id == deviceId }?.let(DeviceSync::isSharedDevice) == true

    fun isSessionSharedActivity(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.isSharedActivitySession(
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    fun isSessionSilencedBySharedPref(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.shouldSuppressForSharedPreference(
        notifySharedActivity = notifySharedActivity,
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean =
        session.unread && !isSessionSilencedBySharedPref(
            deviceId = session.deviceId,
            lastActorRole = session.lastActorRole,
            lastActorUserId = session.lastActorUserId,
        )

    /**
     * Hydrates `GET /push/preferences` into local state (silently keeping local cache when
     * connected to an older control plane returning 404/405 or when temporarily offline).
     */
    fun syncPushPreferencesFromServer(force: Boolean = false) {
        if (host.isDebugDemoActive || !host.isSignedInCloud) return
        val accountScope = host.activeAccountScopeKey ?: auth.accountScopeKey()
        if (!force && pushPrefSyncedScopeKey == accountScope) return
        pushPrefSyncedScopeKey = accountScope
        scope.launch {
            try {
                val remote = pushCoordinator.fetchPreferences() ?: return@launch
                if (host.activeAccountScopeKey != accountScope) return@launch
                applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(remote))
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (pushPrefSyncedScopeKey == accountScope) {
                    pushPrefSyncedScopeKey = null
                }
                Log.d(TAG, "Background /push/preferences sync skipped: ${err.message}")
            }
        }
    }

    fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) {
        when (ev.type) {
            "sessions_snapshot" -> {
                watchNotificationTracker.onSessionsSnapshot(deviceId, ev.sessions.orEmpty())
            }
            "session_deleted" -> {
                val sid = ev.sessionId ?: return
                watchNotificationTracker.onSessionDeleted(deviceId, sid)
                manualInterrupts.clear(deviceId, sid)
                liveSessionProgressByKey.remove("$deviceId:$sid")
            }
            "session_upsert" -> {
                val session = ev.session ?: return
                val normalizedNext = NotificationPolicy.normalizeState(session.status) ?: session.status
                val locallyInterrupted = if (normalizedNext == "idle" || normalizedNext == "error") {
                    manualInterrupts.consumeRecentInterrupt(deviceId, session.id)
                } else {
                    false
                }
                val candidates = watchNotificationTracker.onSessionUpsert(
                    deviceId = deviceId,
                    session = session,
                    locallyInterrupted = locallyInterrupted,
                    onFreshTurnStarted = { manualInterrupts.clear(deviceId, session.id) },
                )
                if (candidates.isEmpty()) return

                val activeConv = host.destination as? PrimaryDestination.Conversation
                val isViewingTarget = activeConv?.deviceId == deviceId && activeConv.sessionId == session.id
                val dev = host.devices.firstOrNull { it.id == deviceId }
                val deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: host.resolveDeviceName(deviceId)
                val deviceColor = host.resolveDeviceColor(deviceId)
                val encrypted = host.requiresCloudE2eeRedaction(deviceId)
                val mergedTitle = host.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == session.id }?.title
                val title = SessionTitles.conversationTitle(session.title, mergedTitle).orEmpty()
                val notifPrefs = currentNotificationPreferences()

                for (candidate in candidates) {
                    val kind = LocalSessionNotificationKind.fromEventType(candidate.eventType) ?: continue
                    val decision = NotificationPolicy.evaluateLocalDelivery(
                        preferences = notifPrefs,
                        eventType = candidate.eventType,
                        isAppForegrounded = host.isAppForegrounded,
                        isViewingTarget = isViewingTarget,
                        isSharedDevice = isDeviceSharedWithMe(deviceId),
                        lastActorRole = session.lastActorRole,
                        lastActorUserId = session.lastActorUserId,
                        currentUserId = auth.currentUser?.id,
                        locallyInterrupted = locallyInterrupted,
                        lastInterruptedAt = session.lastInterruptedAt,
                    )
                    if (!decision.showBanner) continue

                    val fallbackKey = NotificationEventId.legacyFallbackKey(deviceId, session.id, candidate.eventType)
                    val secondaryTurnKey = if (candidate.eventType == NotificationEventType.ACTIVITY || candidate.eventType == NotificationEventType.ERROR) {
                        fallbackKey
                    } else {
                        null
                    }
                    if (!PushRuntimeBridge.dedup.claim(
                            eventId = candidate.eventId,
                            fallbackKey = fallbackKey,
                            secondaryTurnKey = secondaryTurnKey,
                        )
                    ) {
                        continue
                    }

                    liveUpdates.notifySessionEvent(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        deviceColor = deviceColor,
                        sessionId = session.id,
                        agentId = session.agent.id,
                        agentName = session.agent.title,
                        encrypted = encrypted,
                        kind = kind,
                        rawTitle = title,
                        interactionId = candidate.interactionId,
                        interactionTitle = candidate.interactionTitle,
                        playSound = decision.playSound,
                    )
                }
            }
        }
    }

    fun syncPush() {
        val cid = auth.clientId ?: return
        val snapshotPrefs = currentNotificationPreferences()
        scope.launch {
            pushCoordinator.syncRegistration(
                clientId = cid,
                enabledByUser = snapshotPrefs.pushEnabled,
                privacyConsented = host.privacyConsented,
                preferences = snapshotPrefs,
            )
        }
    }

    suspend fun unregisterPush(clientId: String) {
        pushCoordinator.unregister(clientId)
    }

    companion object {
        private const val TAG = "AAv3Notify"
        private const val BACKGROUND_IDLE_CLOSE_DELAY_MS = 30_000L
    }
}
