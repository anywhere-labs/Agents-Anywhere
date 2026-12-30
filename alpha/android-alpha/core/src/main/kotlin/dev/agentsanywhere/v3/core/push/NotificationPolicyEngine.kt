/*
 * Pure Core `NotificationPolicyEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
 *
 * 1:1 symmetric with iOS `AAClientCore/Push/NotificationPolicyEngine.swift`.
 *
 * Guarantees:
 * - Zero Android SDK / Compose / UI imports.
 * - Preserves cold-process `AAJPushMessageReceiver` & `NotificationPrefsStore` key compatibility.
 * - Subscribes directly to `NotificationService.watchPushToken(appScope)` and
 *   `WorkspaceSyncEngine.watchEvents(appScope)`.
 * - Enforces JPush privacy-consent redline (never activates JPush while signed out or before
 *   explicit user consent) and Cloud E2EE zero-plaintext redaction across banners & Live Updates.
 */
package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.LiveActivitySyncState
import dev.agentsanywhere.v3.core.services.LocalConfigDomain
import dev.agentsanywhere.v3.core.services.LocalNotificationEvent
import dev.agentsanywhere.v3.core.services.NotificationService
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEngine
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEvent
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import kotlinx.coroutines.CancellationException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/** Lightweight UI conversation & terminal context pushed by the shell into [NotificationPolicyEngine]. */
public data class NotificationActiveContext(
    public val activeDeviceId: String? = null,
    public val activeSessionId: String? = null,
    public val activeSession: AapSession? = null,
    public val activeInteractions: List<AapInteraction> = emptyList(),
    public val checklistProgress: AapChecklistProgress? = null,
    public val hasActiveTerminal: Boolean = false,
    public val keepAliveServiceActive: Boolean = false,
)

/** Authoritative immutable snapshot emitted by [NotificationPolicyEngine] via [ScopedSnapshotHub]. */
public data class NotificationPolicySnapshot(
    public val pushEnabled: Boolean = true,
    public val liveUpdatesEnabled: Boolean = true,
    public val notifyOnApproval: Boolean = true,
    public val notifyOnQuestion: Boolean = true,
    public val notifyOnComplete: Boolean = true,
    public val notifyOnError: Boolean = true,
    public val notifySound: Boolean = true,
    public val notifyQuestionSound: Boolean = false,
    public val onlyWhenBackground: Boolean = false,
    public val notifySharedActivity: Boolean = false,
    public val prefsSaving: Boolean = false,
    public val privacyConsented: Boolean = false,
    public val pinnedLiveUpdateKey: String? = null,
    public val pushState: PushSyncState = PushSyncState(),
    public val revision: Long = 0L,
) {
    public fun toNotificationPreferences(): NotificationPreferences = NotificationPreferences(
        pushEnabled = pushEnabled,
        liveUpdatesEnabled = liveUpdatesEnabled,
        notifyOnApproval = notifyOnApproval,
        notifyOnQuestion = notifyOnQuestion,
        notifyOnComplete = notifyOnComplete,
        notifyOnError = notifyOnError,
        notifySound = notifySound,
        questionSoundEnabled = notifyQuestionSound,
        notifySharedActivity = notifySharedActivity,
        onlyWhenBackground = onlyWhenBackground,
    )
}

/** Platform-neutral runtime snapshot emitted for Android's cold-process `PushRuntimeBridge`. */
public data class NotificationRuntimeMirror(
    public val isAppForegrounded: Boolean,
    public val activeDeviceId: String?,
    public val activeSessionId: String?,
    public val sharedDeviceIds: Set<String>,
    public val preferences: NotificationPreferences,
)

/** Typed notification policy events emitted via [ScopedSnapshotHub]. */
public sealed interface NotificationPolicyEvent {
    public data class ToastMessage(
        public val message: String,
        public val tone: String = "default",
    ) : NotificationPolicyEvent
    public data class RuntimeMirrorUpdated(public val mirror: NotificationRuntimeMirror) : NotificationPolicyEvent
    public data object EvaluateBackgroundKeepAlive : NotificationPolicyEvent
    public data class FeatureUsed(public val feature: String) : NotificationPolicyEvent
}

/**
 * Pure Core notification preference, JPush privacy-gated sync, watch banner delivery, and
 * multi-task Live Updates orchestration engine owned by `AppKernel`.
 */
public class NotificationPolicyEngine(
    private val appScope: Scope,
    private val accountSession: AccountSessionService,
    private val auth: AuthSession,
    private val localConfig: LocalConfigService,
    private val lanTopology: LanTopologyEngine,
    private val workspaceSyncEngine: WorkspaceSyncEngine,
    private val notificationService: NotificationService,
    private val appRuntime: AppRuntimeService,
    private val clock: ClockService,
    public val pushCoordinator: PushCoordinator,
    private val tunnelsProvider: () -> DeviceTunnelPool?,
    private val liveUpdatesEnabledKey: ConfigKey<Boolean> = DEFAULT_LIVE_UPDATES_KEY,
    private val notifySharedActivityLatestKey: ConfigKey<Boolean> = DEFAULT_SHARED_LATEST_KEY,
    private val onError: ((Throwable, String) -> Unit)? = null,
    private val onDebugLog: ((String) -> Unit)? = null,
    private val onWarnLog: ((String) -> Unit)? = null,
) {
    private val lock = Any()
    private val snapshotHub = ScopedSnapshotHub<NotificationPolicySnapshot>(
        onError = onError,
        revisionOf = { it.revision },
    )
    private val eventHub = ScopedSnapshotHub<NotificationPolicyEvent>(onError = onError)

    public val manualInterrupts: ManualInterruptTracker = ManualInterruptTracker(clock)
    public val watchNotificationTracker: SessionWatchNotificationTracker = SessionWatchNotificationTracker()

    private val liveSessionProgressByKey = ConcurrentHashMap<String, LiveUpdateProgressSnapshot>()
    private val sessionLastOpenedAtByKey = ConcurrentHashMap<String, Double>()
    private var pushPrefSyncedScopeKey: String? = null
    private var suspendedState: Boolean = false
    private var activeContextState: NotificationActiveContext = NotificationActiveContext()
    private var sharedDeviceColorsState: Map<String, String> = emptyMap()
    private var foregroundOverrideState: Boolean? = null
    private var revisionCounter: Long = 0L

    @Volatile
    private var currentSnapshot: NotificationPolicySnapshot = buildInitialSnapshot()

    init {
        notificationService.watchPushToken(appScope) { update ->
            launchOn(appScope) {
                pushCoordinator.onRegistrationIdReceived(update.token)
                syncPush()
            }
        }
        workspaceSyncEngine.watchEvents(appScope) { event ->
            when (event) {
                is WorkspaceSyncEvent.SessionWatchEventReceived -> {
                    observeWatchSessionNotification(event.deviceId, event.event)
                }
                WorkspaceSyncEvent.LiveUpdateSyncRequested -> {
                    syncLiveUpdateFromMerged()
                }
                is WorkspaceSyncEvent.DeviceAppearanceChanged -> {
                    if (event.notifyWebViews) {
                        refreshLiveUpdatesForDeviceChange()
                    }
                }
                else -> Unit
            }
        }
        launchOn(appScope) {
            pushCoordinator.state.collect { nextPushState ->
                if (currentSnapshot.pushState != nextPushState) {
                    mutateAndPublish { it.copy(pushState = nextPushState) }
                }
            }
        }
        appScope.onAbort {
            snapshotHub.close()
            eventHub.close()
        }
    }

    public val snapshot: NotificationPolicySnapshot get() = currentSnapshot
    public val activeWatcherCount: Int get() = snapshotHub.activeCount + eventHub.activeCount

    public fun watch(
        scope: Scope,
        emitCurrent: Boolean = false,
        onChange: (NotificationPolicySnapshot) -> Unit,
    ): Disposable = snapshotHub.watch(scope, initialValue = if (emitCurrent) snapshot else null, callback = onChange)

    public fun watchEvents(
        scope: Scope,
        onEvent: (NotificationPolicyEvent) -> Unit,
    ): Disposable = eventHub.watch(scope, initialValue = null, callback = onEvent)

    // ── Thread-Safe Push Context Setters (Zero UI Callbacks) ──

    public fun setSuspended(suspended: Boolean) {
        synchronized(lock) { suspendedState = suspended }
    }

    public fun setForegroundOverride(isForeground: Boolean?) {
        synchronized(lock) { foregroundOverrideState = isForeground }
        publishRuntimeSnapshot()
    }

    public fun setSharedDeviceColors(colors: Map<String, String>) {
        synchronized(lock) { sharedDeviceColorsState = colors }
    }

    public fun updateActiveContext(transform: (NotificationActiveContext) -> NotificationActiveContext) {
        synchronized(lock) { activeContextState = transform(activeContextState) }
    }

    public fun setActiveDestination(deviceId: String?, sessionId: String?) {
        synchronized(lock) {
            activeContextState = activeContextState.copy(
                activeDeviceId = deviceId,
                activeSessionId = sessionId,
            )
        }
        publishRuntimeSnapshot()
    }

    public fun setTerminalAndKeepAliveState(hasActiveTerminal: Boolean, keepAliveServiceActive: Boolean) {
        synchronized(lock) {
            activeContextState = activeContextState.copy(
                hasActiveTerminal = hasActiveTerminal,
                keepAliveServiceActive = keepAliveServiceActive,
            )
        }
    }

    public fun recordSessionOpened(deviceId: String, sessionId: String) {
        sessionLastOpenedAtByKey["$deviceId:$sessionId"] = clock.nowMs() / 1000.0
    }

    // ── Account Scope Reset & Sign-Out Hooks ──

    public fun onAccountScopeReset() {
        liveSessionProgressByKey.clear()
        sessionLastOpenedAtByKey.clear()
        synchronized(lock) { pushPrefSyncedScopeKey = null }
        mutateAndPublish { it.copy(prefsSaving = false) }
    }

    public fun onSignedOutCleanup() {
        manualInterrupts.clearAll()
        watchNotificationTracker.clearAll()
        liveSessionProgressByKey.clear()
        sessionLastOpenedAtByKey.clear()
        synchronized(lock) {
            pushPrefSyncedScopeKey = null
            sharedDeviceColorsState = emptyMap()
        }
        mutateAndPublish { it.copy(notifySharedActivity = false, prefsSaving = false) }
        publishRuntimeSnapshot()
    }

    public suspend fun unregisterPushBeforeSignOut() {
        auth.clientId?.let { cid ->
            runCatching { pushCoordinator.unregister(cid) }
        }
    }

    // ── Notification Preferences & Sync ──

    public fun currentNotificationPreferences(): NotificationPreferences =
        currentSnapshot.toNotificationPreferences()

    public fun loadLocalNotificationPreferencesForCurrentAccount() {
        val loaded = loadPreferencesFromConfig(currentConfigView())
        applyLocalPreferences(loaded)
        publishRuntimeSnapshot()
    }

    public fun publishRuntimeSnapshot() {
        val ctx = synchronized(lock) { activeContextState }
        val sharedIds = lanTopology.snapshot.unifiedDevices
            .filter(DeviceSync::isSharedDevice)
            .map { it.id }
            .toSet()
        emitEvent(
            NotificationPolicyEvent.RuntimeMirrorUpdated(
                NotificationRuntimeMirror(
                    isAppForegrounded = isAppForegrounded(),
                    activeDeviceId = ctx.activeDeviceId,
                    activeSessionId = ctx.activeSessionId,
                    sharedDeviceIds = sharedIds,
                    preferences = currentNotificationPreferences(),
                ),
            ),
        )
    }

    public fun updatePushEnabled(enabled: Boolean) {
        mutateAndPublish { it.copy(pushEnabled = enabled) }
        if (enabled && !isSuspended()) {
            emitEvent(NotificationPolicyEvent.FeatureUsed("push_notifications"))
        }
        persistCurrentPreferences()
        syncPush()
    }

    public fun updateLiveUpdatesEnabled(enabled: Boolean) {
        mutateAndPublish { it.copy(liveUpdatesEnabled = enabled) }
        if (enabled && !isSuspended()) {
            emitEvent(NotificationPolicyEvent.FeatureUsed("live_activity"))
        }
        persistCurrentPreferences()
        syncLiveUpdateFromMerged()
    }

    public fun updateOnlyWhenBackground(enabled: Boolean) {
        mutateAndPublish { it.copy(onlyWhenBackground = enabled) }
        persistCurrentPreferences()
    }

    public fun updateNotifyOnApproval(enabled: Boolean) = updateSyncedPreference { it.copy(notifyOnApproval = enabled) }
    public fun updateNotifyOnQuestion(enabled: Boolean) = updateSyncedPreference { it.copy(notifyOnQuestion = enabled) }
    public fun updateNotifyOnComplete(enabled: Boolean) = updateSyncedPreference { it.copy(notifyOnComplete = enabled) }
    public fun updateNotifyOnError(enabled: Boolean) = updateSyncedPreference { it.copy(notifyOnError = enabled) }
    public fun updateNotifySound(enabled: Boolean) = updateSyncedPreference { it.copy(notifySound = enabled) }
    public fun updateNotifySharedActivity(enabled: Boolean) = updateSyncedPreference { it.copy(notifySharedActivity = enabled) }

    public fun grantPrivacyConsent() {
        localConfig.set(ClientConfigKeys.appPrivacyConsented, true)
        mutateAndPublish { it.copy(privacyConsented = true) }
        syncPush()
    }

    public fun syncPush() {
        if (isSuspended() || !accountSession.isSignedIn) return
        val cid = auth.clientId ?: return
        val boundAccount = accountSession.currentAccountScope ?: return
        if (boundAccount.isDisposed) return
        val prefs = currentNotificationPreferences()
        val consented = currentSnapshot.privacyConsented
        launchOn(boundAccount) {
            if (boundAccount.isDisposed) return@launchOn
            pushCoordinator.syncRegistration(
                clientId = cid,
                enabledByUser = prefs.pushEnabled,
                privacyConsented = consented,
                preferences = prefs,
            )
        }
    }

    public fun syncPushPreferencesFromServer(force: Boolean = false) {
        if (isSuspended() || !accountSession.isSignedIn) return
        val accountScopeKey = accountSession.accountScopeKey ?: auth.accountScopeKey()
        val boundAccount = accountSession.currentAccountScope ?: return
        if (boundAccount.isDisposed) return
        val shouldSync = synchronized(lock) {
            if (!force && pushPrefSyncedScopeKey == accountScopeKey) {
                false
            } else {
                pushPrefSyncedScopeKey = accountScopeKey
                true
            }
        }
        if (!shouldSync) return
        launchOn(boundAccount) {
            try {
                val remote = pushCoordinator.fetchPreferences() ?: return@launchOn
                if (boundAccount.isDisposed || accountSession.accountScopeKey != accountScopeKey) return@launchOn
                applyLocalPreferences(currentNotificationPreferences().mergeFromServer(remote))
                persistCurrentPreferences()
                refreshLiveUpdatesForDeviceChange()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                synchronized(lock) {
                    if (!boundAccount.isDisposed && pushPrefSyncedScopeKey == accountScopeKey) {
                        pushPrefSyncedScopeKey = null
                    }
                }
                onDebugLog?.invoke("Background /push/preferences sync skipped: ${err.message}")
            }
        }
    }

    // ── Shared Activity & E2EE Redaction Queries ──

    public fun isDeviceSharedWithMe(deviceId: String): Boolean =
        lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }?.let(DeviceSync::isSharedDevice) == true

    public fun isSessionSharedActivity(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.isSharedActivitySession(
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    public fun isSessionSilencedBySharedPref(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.shouldSuppressForSharedPreference(
        notifySharedActivity = currentSnapshot.notifySharedActivity,
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    public fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean =
        session.unread && !isSessionSilencedBySharedPref(
            deviceId = session.deviceId,
            lastActorRole = session.lastActorRole,
            lastActorUserId = session.lastActorUserId,
        )

    public fun requiresCloudE2eeRedaction(deviceId: String): Boolean {
        val lanSnap = lanTopology.snapshot
        return NotificationPolicy.requiresCloudE2eeRedaction(
            isLanDirect = lanSnap.isLanDirectDevice(deviceId),
            isLocalLanRelay = lanSnap.isLanRelayedDevice(deviceId) && !lanSnap.isCloudRelayedLanDevice(deviceId),
            requiresTunnelE2ee = tunnelsProvider()?.requiresE2ee(deviceId) == true,
        )
    }

    // ── Watch-Driven Local Session Banners ──

    public fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) {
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

                val ctx = synchronized(lock) { activeContextState }
                val isViewingTarget = ctx.activeDeviceId == deviceId && ctx.activeSessionId == session.id
                val deviceName = resolveDeviceDisplayName(deviceId)
                val deviceColor = resolveDeviceColor(deviceId)
                val encrypted = requiresCloudE2eeRedaction(deviceId)
                val mergedTitle = workspaceSyncEngine.snapshot.mergedSessions
                    .firstOrNull { it.deviceId == deviceId && it.id == session.id }
                    ?.title
                val title = SessionTitles.conversationTitle(session.title, mergedTitle).orEmpty()
                val notifPrefs = currentNotificationPreferences()

                for (candidate in candidates) {
                    if (LocalSessionNotificationKind.fromEventType(candidate.eventType) == null) continue
                    val decision = NotificationPolicy.evaluateLocalDelivery(
                        preferences = notifPrefs,
                        eventType = candidate.eventType,
                        isAppForegrounded = isAppForegrounded(),
                        isViewingTarget = isViewingTarget,
                        isSharedDevice = isDeviceSharedWithMe(deviceId),
                        lastActorRole = session.lastActorRole,
                        lastActorUserId = session.lastActorUserId,
                        currentUserId = auth.currentUser?.id,
                        locallyInterrupted = locallyInterrupted,
                        lastInterruptedAt = session.lastInterruptedAt,
                    )
                    if (!decision.showBanner) continue

                    val fallbackKey = NotificationEventId.legacyFallbackKey(
                        deviceId,
                        if (encrypted) null else session.id,
                        candidate.eventType,
                    )
                    val secondaryTurnKey = if (candidate.eventType == NotificationEventType.ACTIVITY ||
                        candidate.eventType == NotificationEventType.ERROR
                    ) {
                        fallbackKey
                    } else {
                        null
                    }
                    val event = LocalNotificationEvent(
                        eventId = candidate.eventId,
                        dedupFallbackKey = fallbackKey,
                        secondaryTurnKey = secondaryTurnKey,
                        deviceId = deviceId,
                        deviceName = deviceName,
                        deviceColor = deviceColor,
                        sessionId = if (encrypted) null else session.id,
                        agentId = if (encrypted) null else session.agent.id,
                        agentName = if (encrypted) null else session.agent.title,
                        eventType = candidate.eventType.wire,
                        title = if (encrypted) "" else title,
                        body = if (encrypted) "" else title,
                        encryptedDevice = encrypted,
                        interactionId = if (encrypted) null else candidate.interactionId,
                        interactionTitle = if (encrypted) null else candidate.interactionTitle,
                        playSound = decision.playSound,
                    )
                    launchOn(appScope) {
                        notificationService.deliverLocal(event)
                    }
                }
            }
        }
    }

    // ── Multi-Task Live Updates Sync ──

    public fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean =
        currentSnapshot.pinnedLiveUpdateKey == "$deviceId:$sessionId"

    public fun togglePinLiveUpdate(deviceId: String, sessionId: String) {
        val key = "$deviceId:$sessionId"
        val unpinned = currentSnapshot.pinnedLiveUpdateKey == key
        mutateAndPublish { it.copy(pinnedLiveUpdateKey = if (unpinned) null else key) }
        emitEvent(
            NotificationPolicyEvent.ToastMessage(
                if (unpinned) l10n("已取消固定实时通知") else l10n("已固定到实时通知"),
            ),
        )
        syncLiveUpdateFromMerged()
    }

    public fun refreshLiveUpdatesForDeviceChange() {
        val ctx = synchronized(lock) { activeContextState }
        if (ctx.activeDeviceId != null && ctx.activeSessionId != null && ctx.activeSession != null) {
            syncLiveUpdateFromActive(ctx.activeDeviceId, ctx.activeSessionId)
        } else {
            syncLiveUpdateFromMerged()
        }
    }

    public fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        val ctx = synchronized(lock) { activeContextState }
        val session = ctx.activeSession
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
            activeInteractions = ctx.activeInteractions,
            suppressedError = suppressedError,
        )
        if (phase.isTerminal) {
            liveSessionProgressByKey.remove(key)
        } else {
            val progress = ctx.checklistProgress
            val existing = liveSessionProgressByKey[key]
            liveSessionProgressByKey[key] = LiveUpdateProgressSnapshot(
                todoDone = progress?.done ?: existing?.todoDone ?: 0,
                todoTotal = progress?.total ?: existing?.todoTotal ?: 0,
                detail = progress?.activeText?.trim()?.takeIf { it.isNotEmpty() }
                    ?: ctx.activeInteractions.firstOrNull { it.blocking }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: ctx.activeInteractions.firstOrNull { !it.blocking && it.role.equals("question", ignoreCase = true) }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: existing?.detail,
                agentName = session.agent.title?.trim()?.takeIf { it.isNotEmpty() } ?: existing?.agentName,
            )
        }
        syncLiveUpdateFromMerged()
    }

    public fun syncLiveUpdateFromMerged() {
        val ctx = synchronized(lock) { activeContextState }
        if (!currentSnapshot.liveUpdatesEnabled) {
            val keepFg = ctx.keepAliveServiceActive && ctx.hasActiveTerminal
            val activeTerminal = ctx.hasActiveTerminal
            launchOn(appScope) {
                notificationService.dismissLiveActivity(
                    keepForegroundNotification = keepFg,
                    hasActiveTerminal = activeTerminal,
                )
            }
            emitEvent(NotificationPolicyEvent.EvaluateBackgroundKeepAlive)
            return
        }

        val syncSnap = workspaceSyncEngine.snapshot
        val mergedSessions = SessionMerge.mergedSessions(syncSnap.mergeState)
        val visibleMerged = SidebarTree.filterVisibleSessions(mergedSessions, syncSnap.projectsByDevice)
        val liveActive = ctx.activeSession
        val entriesByKey = LinkedHashMap<String, LiveUpdateSessionEntry>()
        val activeKeys = HashSet<String>()

        for (s in visibleMerged) {
            if (isSessionSilencedBySharedPref(s.deviceId, s.lastActorRole, s.lastActorUserId)) continue
            val viewingSession = if (ctx.activeDeviceId == s.deviceId && ctx.activeSessionId == s.id) liveActive else null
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
                activeInteractions = if (viewingSession != null) ctx.activeInteractions else emptyList(),
                suppressedError = suppressedError,
            )
            if (phase.isTerminal) continue

            activeKeys.add(rawKey)
            val cached = liveSessionProgressByKey[rawKey]
            val encrypted = requiresCloudE2eeRedaction(s.deviceId)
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
                deviceName = resolveDeviceDisplayName(s.deviceId),
                deviceColor = resolveDeviceColor(s.deviceId),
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

        if (ctx.activeDeviceId != null && ctx.activeSessionId != null && liveActive != null) {
            val rawKey = "${ctx.activeDeviceId}:${ctx.activeSessionId}"
            if (rawKey !in entriesByKey && !isSessionSilencedBySharedPref(ctx.activeDeviceId, liveActive.lastActorRole, liveActive.lastActorUserId)) {
                val suppressedError = liveActive.status == "error" && (
                    manualInterrupts.isRecentlyInterrupted(ctx.activeDeviceId, ctx.activeSessionId) ||
                        !liveActive.lastInterruptedAt.isNullOrBlank()
                    )
                val phase = LiveUpdatePlanner.resolvePhase(
                    status = liveActive.status,
                    pendingInteractions = liveActive.pendingInteractions,
                    activeInteractions = ctx.activeInteractions,
                    suppressedError = suppressedError,
                )
                if (!phase.isTerminal) {
                    activeKeys.add(rawKey)
                    val cached = liveSessionProgressByKey[rawKey]
                    val mergedTitle = mergedSessions.firstOrNull { it.deviceId == ctx.activeDeviceId && it.id == ctx.activeSessionId }?.title
                    val nowEpoch = clock.nowMs() / 1000.0
                    entriesByKey[rawKey] = LiveUpdateSessionEntry(
                        deviceId = ctx.activeDeviceId,
                        deviceName = resolveDeviceDisplayName(ctx.activeDeviceId),
                        deviceColor = resolveDeviceColor(ctx.activeDeviceId),
                        sessionId = ctx.activeSessionId,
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
                        encrypted = requiresCloudE2eeRedaction(ctx.activeDeviceId),
                    )
                }
            }
        }

        liveSessionProgressByKey.keys.removeIf { it !in activeKeys }

        val effectivePinnedKey = currentSnapshot.pinnedLiveUpdateKey?.let { pin ->
            val sep = pin.indexOf(':')
            if (sep > 0) {
                val pinDev = pin.substring(0, sep)
                val pinSess = pin.substring(sep + 1)
                LiveUpdatePlanner.sessionKey(pinDev, pinSess, encrypted = requiresCloudE2eeRedaction(pinDev))
            } else {
                pin
            }
        }
        val multiState = LiveUpdatePlanner.orderSessions(
            sessions = entriesByKey.values.toList(),
            pinnedKeyOverride = effectivePinnedKey,
        )
        val syncState = LiveActivitySyncState.fromMultiState(
            state = multiState,
            keepForegroundNotification = ctx.keepAliveServiceActive,
            hasActiveTerminal = ctx.hasActiveTerminal,
        )
        launchOn(appScope) {
            notificationService.syncLiveActivity(syncState)
        }
        emitEvent(NotificationPolicyEvent.EvaluateBackgroundKeepAlive)
    }

    // ── Internal Helpers ──

    private fun updateSyncedPreference(transform: (NotificationPreferences) -> NotificationPreferences) {
        val previous = currentNotificationPreferences()
        val next = transform(previous)
        applyLocalPreferences(next)
        persistCurrentPreferences()
        refreshLiveUpdatesForDeviceChange()
        if (isSuspended() || !accountSession.isSignedIn) return
        val boundAccount = accountSession.currentAccountScope ?: return
        if (boundAccount.isDisposed) return
        mutateAndPublish { it.copy(prefsSaving = true) }
        launchOn(boundAccount) {
            try {
                val updated = pushCoordinator.updatePreferences(next.toPutPushPreferencesRequest())
                if (boundAccount.isDisposed) return@launchOn
                if (updated != null) {
                    applyLocalPreferences(currentNotificationPreferences().mergeFromServer(updated))
                    persistCurrentPreferences()
                    refreshLiveUpdatesForDeviceChange()
                }
                syncPush()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (boundAccount.isDisposed) return@launchOn
                onWarnLog?.invoke("Failed updating /push/preferences: ${err.message}")
                applyLocalPreferences(previous)
                persistCurrentPreferences()
                refreshLiveUpdatesForDeviceChange()
                emitEvent(NotificationPolicyEvent.ToastMessage(l10n("保存通知设置失败，请稍后重试。"), "danger"))
            } finally {
                if (!boundAccount.isDisposed) {
                    mutateAndPublish { it.copy(prefsSaving = false) }
                }
            }
        }
    }

    private fun currentConfigView(): LocalConfigDomain =
        (accountSession.currentAccountScope ?: appScope).get(DomainKeys.localConfig) ?: localConfig

    private fun loadPreferencesFromConfig(config: LocalConfigDomain): NotificationPreferences {
        val sharedEnabled = if (config.currentAccountId != null) {
            config.get(ClientConfigKeys.notificationsSharedActivity)
        } else {
            config.get(notifySharedActivityLatestKey)
        }
        return NotificationPreferences(
            pushEnabled = config.get(ClientConfigKeys.notificationsPushEnabled),
            liveUpdatesEnabled = config.get(liveUpdatesEnabledKey),
            notifyOnApproval = config.get(ClientConfigKeys.notificationsOnApproval),
            notifyOnQuestion = config.get(ClientConfigKeys.notificationsOnQuestion),
            notifyOnComplete = config.get(ClientConfigKeys.notificationsOnComplete),
            notifyOnError = config.get(ClientConfigKeys.notificationsOnError),
            notifySound = config.get(ClientConfigKeys.notificationsSound),
            questionSoundEnabled = config.get(ClientConfigKeys.notificationsQuestionSound),
            notifySharedActivity = sharedEnabled,
            onlyWhenBackground = config.get(ClientConfigKeys.notificationsOnlyWhenBackground),
        )
    }

    private fun persistCurrentPreferences() {
        val config = currentConfigView()
        val value = currentNotificationPreferences()
        config.set(ClientConfigKeys.notificationsPushEnabled, value.pushEnabled)
        config.set(liveUpdatesEnabledKey, value.liveUpdatesEnabled)
        config.set(ClientConfigKeys.notificationsOnApproval, value.notifyOnApproval)
        config.set(ClientConfigKeys.notificationsOnQuestion, value.notifyOnQuestion)
        config.set(ClientConfigKeys.notificationsOnComplete, value.notifyOnComplete)
        config.set(ClientConfigKeys.notificationsOnError, value.notifyOnError)
        config.set(ClientConfigKeys.notificationsSound, value.notifySound)
        config.set(ClientConfigKeys.notificationsQuestionSound, value.questionSoundEnabled)
        config.set(ClientConfigKeys.notificationsOnlyWhenBackground, value.onlyWhenBackground)
        config.set(notifySharedActivityLatestKey, value.notifySharedActivity)
        if (config.currentAccountId != null) {
            config.set(ClientConfigKeys.notificationsSharedActivity, value.notifySharedActivity)
        }
        publishRuntimeSnapshot()
    }

    private fun applyLocalPreferences(next: NotificationPreferences) {
        mutateAndPublish {
            it.copy(
                pushEnabled = next.pushEnabled,
                liveUpdatesEnabled = next.liveUpdatesEnabled,
                notifyOnApproval = next.notifyOnApproval,
                notifyOnQuestion = next.notifyOnQuestion,
                notifyOnComplete = next.notifyOnComplete,
                notifyOnError = next.notifyOnError,
                notifySound = next.notifySound,
                notifyQuestionSound = next.questionSoundEnabled,
                onlyWhenBackground = next.onlyWhenBackground,
                notifySharedActivity = next.notifySharedActivity,
            )
        }
    }

    private fun buildInitialSnapshot(): NotificationPolicySnapshot {
        val initial = loadPreferencesFromConfig(localConfig)
        return NotificationPolicySnapshot(
            pushEnabled = initial.pushEnabled,
            liveUpdatesEnabled = initial.liveUpdatesEnabled,
            notifyOnApproval = initial.notifyOnApproval,
            notifyOnQuestion = initial.notifyOnQuestion,
            notifyOnComplete = initial.notifyOnComplete,
            notifyOnError = initial.notifyOnError,
            notifySound = initial.notifySound,
            notifyQuestionSound = initial.questionSoundEnabled,
            onlyWhenBackground = initial.onlyWhenBackground,
            notifySharedActivity = false,
            prefsSaving = false,
            privacyConsented = localConfig.get(ClientConfigKeys.appPrivacyConsented),
            pinnedLiveUpdateKey = null,
            pushState = pushCoordinator.state.value,
            revision = 0L,
        )
    }

    private fun isSuspended(): Boolean = synchronized(lock) { suspendedState }

    private fun isAppForegrounded(): Boolean =
        synchronized(lock) { foregroundOverrideState } ?: appRuntime.snapshot.isForeground

    private fun resolveDeviceDisplayName(deviceId: String): String {
        val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
        val info = workspaceSyncEngine.snapshot.deviceInfoById[deviceId]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName = info?.settings?.deviceName,
            deviceName = dev?.name,
            statusName = info?.status?.deviceName,
            hostname = info?.status?.hostname,
            deviceId = deviceId,
        )
    }

    private fun resolveDeviceColor(deviceId: String): String? {
        val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
        val localColors = synchronized(lock) { sharedDeviceColorsState }
        if (dev != null && DeviceSync.isSharedDevice(dev)) {
            localColors[deviceId]?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return DeviceSync.normalizeDeviceColor(dev?.color)
    }

    private fun mutateAndPublish(transform: (NotificationPolicySnapshot) -> NotificationPolicySnapshot) {
        val next = synchronized(lock) {
            revisionCounter += 1L
            val updated = transform(currentSnapshot).copy(revision = revisionCounter)
            currentSnapshot = updated
            updated
        }
        snapshotHub.emit(next)
    }

    private fun emitEvent(event: NotificationPolicyEvent) {
        eventHub.emit(event)
    }

    private fun launchOn(scope: Scope, block: suspend () -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch { block() }
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }

    public companion object {
        public val DEFAULT_LIVE_UPDATES_KEY: ConfigKey<Boolean> = ConfigKey.boolean(
            id = "android.live_updates_enabled",
            defaultValue = true,
            legacyKeys = listOf("live_updates_enabled"),
        )
        public val DEFAULT_SHARED_LATEST_KEY: ConfigKey<Boolean> = ConfigKey.boolean(
            id = "android.notify_shared_activity_latest",
            defaultValue = false,
            legacyKeys = listOf("notify_shared_activity_latest"),
        )
    }
}
