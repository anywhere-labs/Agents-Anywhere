package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateProgressSnapshot
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.services.LiveActivitySyncState
import dev.agentsanywhere.v3.core.services.LocalNotificationEvent
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Coordinates Android notification preferences, privacy-gated JPush registration sync,
 * shared-device activity filtering, watch-driven local session banners, and multi-task
 * Live Updates projection.
 *
 * Security & lifecycle invariants:
 * - JPush registration NEVER triggers when signed out or before explicit privacy consent;
 *   all server preference fetches/updates and push registrations run inside `accountScope`
 *   and re-check `!boundAccount.isDisposed` before mutating UI state.
 * - Cloud E2EE sessions are always redacted via `requiresCloudE2eeRedaction(deviceId)` in both
 *   local banners and Live Updates.
 */
internal class NotificationAndLiveUpdateCoordinator(
    private val host: NotificationAndLiveUpdateHost,
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    private val liveSessionProgressByKey = ConcurrentHashMap<String, LiveUpdateProgressSnapshot>()
    private val sessionLastOpenedAtByKey = ConcurrentHashMap<String, Double>()
    private var pushPrefSyncedScopeKey: String? = null

    fun onAccountScopeReset() {
        liveSessionProgressByKey.clear()
        sessionLastOpenedAtByKey.clear()
        pushPrefSyncedScopeKey = null
        host.notificationPrefsSaving = false
    }

    fun recordSessionOpened(deviceId: String, sessionId: String) {
        sessionLastOpenedAtByKey["$deviceId:$sessionId"] = nowMs() / 1000.0
    }

    fun wirePushRuntimeBridge() {
        val rootScope = host.appScope()
        host.notificationService.watchPushToken(rootScope) { update ->
            launchOn(rootScope) {
                host.onPushRegistrationIdReceived(update.token)
                syncPush()
            }
        }
        host.attachPushRuntimeBridge(
            onDestinationOpened = { dest ->
                launchOn(rootScope) { host.handlePushDestination(dest) }
            },
        )
        publishPushRuntimeSnapshot()
    }

    // ── Notification Preferences & Shared Activity Filtering ──

    fun currentNotificationPreferences(): NotificationPreferences = NotificationPreferences(
        pushEnabled = host.pushEnabled,
        liveUpdatesEnabled = host.liveUpdatesEnabled,
        notifyOnApproval = host.notifyOnApproval,
        notifyOnQuestion = host.notifyOnQuestion,
        notifyOnComplete = host.notifyOnComplete,
        notifyOnError = host.notifyOnError,
        notifySound = host.notifySound,
        questionSoundEnabled = false,
        notifySharedActivity = host.notifySharedActivity,
        onlyWhenBackground = host.onlyWhenBackground,
    )

    fun loadLocalNotificationPreferencesForAccount(accountKey: String) {
        applyLocalNotificationPreferences(host.loadLocalNotificationPreferences(accountKey))
    }

    fun applyLocalNotificationPreferences(next: NotificationPreferences) {
        host.pushEnabled = next.pushEnabled
        host.liveUpdatesEnabled = next.liveUpdatesEnabled
        host.notifyOnApproval = next.notifyOnApproval
        host.notifyOnQuestion = next.notifyOnQuestion
        host.notifyOnComplete = next.notifyOnComplete
        host.notifyOnError = next.notifyOnError
        host.notifySound = next.notifySound
        host.onlyWhenBackground = next.onlyWhenBackground
        host.notifySharedActivity = next.notifySharedActivity
    }

    private fun persistCurrentNotificationPreferences() {
        val accountScopeKey = host.activeAccountScopeKey ?: host.currentAccountScopeKey
        host.persistNotificationPreferences(currentNotificationPreferences(), accountScope = accountScopeKey)
        publishPushRuntimeSnapshot()
    }

    fun publishPushRuntimeSnapshot() {
        val conv = host.destination as? PrimaryDestination.Conversation
        val sharedIds = host.devices.filter(DeviceSync::isSharedDevice).map { it.id }.toSet()
        host.updatePushRuntimeSnapshot(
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
        host.pushEnabled = enabled
        if (enabled && !host.debugDemoActive) host.recordFeatureUsed("push_notifications")
        persistCurrentNotificationPreferences()
        syncPush()
    }

    fun updateLiveUpdatesEnabled(enabled: Boolean) {
        host.liveUpdatesEnabled = enabled
        if (enabled && !host.debugDemoActive) host.recordFeatureUsed("live_activity")
        persistCurrentNotificationPreferences()
        syncLiveUpdateFromMerged()
    }

    fun updateOnlyWhenBackground(enabled: Boolean) {
        host.onlyWhenBackground = enabled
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
        if (host.debugDemoActive || !host.isSignedInCloud) return
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        host.notificationPrefsSaving = true
        launchOn(boundAccount) {
            try {
                val updated = host.updatePushPreferences(next.toPutPushPreferencesRequest())
                if (boundAccount.isDisposed) return@launchOn
                if (updated != null) {
                    applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(updated))
                    persistCurrentNotificationPreferences()
                    refreshLiveUpdatesForDeviceChange()
                }
                syncPush()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (boundAccount.isDisposed) return@launchOn
                host.logWarn("Failed updating /push/preferences: ${err.message}")
                applyLocalNotificationPreferences(previous)
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
                host.showToast("保存通知设置失败，请稍后重试。", "danger")
            } finally {
                if (!boundAccount.isDisposed) {
                    host.notificationPrefsSaving = false
                }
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
        currentUserId = host.currentUserId,
    )

    fun isSessionSilencedBySharedPref(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.shouldSuppressForSharedPreference(
        notifySharedActivity = host.notifySharedActivity,
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = host.currentUserId,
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
     * Runs inside `accountScope` so late responses after an account switch are discarded.
     */
    fun syncPushPreferencesFromServer(force: Boolean = false) {
        if (host.debugDemoActive || !host.isSignedInCloud) return
        val accountScopeKey = host.activeAccountScopeKey ?: host.currentAccountScopeKey
        if (!force && pushPrefSyncedScopeKey == accountScopeKey) return
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        pushPrefSyncedScopeKey = accountScopeKey
        launchOn(boundAccount) {
            try {
                val remote = host.fetchPushPreferences() ?: return@launchOn
                if (boundAccount.isDisposed || host.activeAccountScopeKey != accountScopeKey) return@launchOn
                applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(remote))
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (!boundAccount.isDisposed && pushPrefSyncedScopeKey == accountScopeKey) {
                    pushPrefSyncedScopeKey = null
                }
                host.logDebug("Background /push/preferences sync skipped: ${err.message}")
            }
        }
    }

    fun grantPrivacyConsent() {
        host.privacyConsented = true
        host.persistPrivacyConsented()
        syncPush()
    }

    /**
     * Synchronizes push registration under the active `accountScope`.
     * Strictly gated: never runs while signed out or in LAN-only mode, and passes explicit
     * `privacyConsented` to `PushCoordinator` (which refuses to activate JPush until consented).
     */
    fun syncPush() {
        if (host.debugDemoActive || !host.isSignedInCloud) return
        val cid = host.currentClientId ?: return
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        val snapshotPrefs = currentNotificationPreferences()
        val consented = host.privacyConsented
        launchOn(boundAccount) {
            if (boundAccount.isDisposed) return@launchOn
            host.syncPushRegistration(
                clientId = cid,
                enabledByUser = snapshotPrefs.pushEnabled,
                privacyConsented = consented,
                preferences = snapshotPrefs,
            )
        }
    }

    // ── Watch-Driven Local Session Banners ──

    fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) {
        when (ev.type) {
            "sessions_snapshot" -> {
                host.watchNotificationTracker.onSessionsSnapshot(deviceId, ev.sessions.orEmpty())
            }
            "session_deleted" -> {
                val sid = ev.sessionId ?: return
                host.watchNotificationTracker.onSessionDeleted(deviceId, sid)
                host.manualInterrupts.clear(deviceId, sid)
                liveSessionProgressByKey.remove("$deviceId:$sid")
            }
            "session_upsert" -> {
                val session = ev.session ?: return
                val normalizedNext = NotificationPolicy.normalizeState(session.status) ?: session.status
                val locallyInterrupted = if (normalizedNext == "idle" || normalizedNext == "error") {
                    host.manualInterrupts.consumeRecentInterrupt(deviceId, session.id)
                } else {
                    false
                }
                val candidates = host.watchNotificationTracker.onSessionUpsert(
                    deviceId = deviceId,
                    session = session,
                    locallyInterrupted = locallyInterrupted,
                    onFreshTurnStarted = { host.manualInterrupts.clear(deviceId, session.id) },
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
                        currentUserId = host.currentUserId,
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
                    val event = LocalNotificationEvent(
                        eventId = candidate.eventId,
                        dedupFallbackKey = fallbackKey,
                        secondaryTurnKey = secondaryTurnKey,
                        deviceId = deviceId,
                        deviceName = deviceName,
                        deviceColor = deviceColor,
                        sessionId = session.id,
                        agentId = session.agent.id,
                        agentName = session.agent.title,
                        eventType = candidate.eventType.wire,
                        title = title,
                        encryptedDevice = encrypted,
                        interactionId = candidate.interactionId,
                        interactionTitle = candidate.interactionTitle,
                        playSound = decision.playSound,
                    )
                    launchOn(host.appScope()) {
                        host.notificationService.deliverLocal(event)
                    }
                }
            }
        }
    }

    // ── Multi-Task Live Updates Sync ──

    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean =
        host.pinnedLiveUpdateKey == "$deviceId:$sessionId"

    fun togglePinLiveUpdate(deviceId: String, sessionId: String) {
        val key = "$deviceId:$sessionId"
        if (host.pinnedLiveUpdateKey == key) {
            host.pinnedLiveUpdateKey = null
            host.showToast("已取消固定实时通知")
        } else {
            host.pinnedLiveUpdateKey = key
            host.showToast("已固定到实时通知")
        }
        syncLiveUpdateFromMerged()
    }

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
            host.manualInterrupts.isRecentlyInterrupted(deviceId, sessionId) ||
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
        if (!host.liveUpdatesEnabled) {
            val keepFg = host.keepAliveServiceActive && host.hasActiveTerminal
            val activeTerminal = host.hasActiveTerminal
            launchOn(host.appScope()) {
                host.notificationService.dismissLiveActivity(
                    keepForegroundNotification = keepFg,
                    hasActiveTerminal = activeTerminal,
                )
            }
            host.evaluateBackgroundKeepAlive()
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
                host.manualInterrupts.isRecentlyInterrupted(s.deviceId, s.id) ||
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
                    host.manualInterrupts.isRecentlyInterrupted(activeConv.deviceId, activeConv.sessionId) ||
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
                    val nowEpoch = nowMs() / 1000.0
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

        val effectivePinnedKey = host.pinnedLiveUpdateKey?.let { pin ->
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
        val syncState = LiveActivitySyncState.fromMultiState(
            state = multiState,
            keepForegroundNotification = host.keepAliveServiceActive,
            hasActiveTerminal = host.hasActiveTerminal,
        )
        launchOn(host.appScope()) {
            host.notificationService.syncLiveActivity(syncState)
        }
        host.evaluateBackgroundKeepAlive()
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }
}
