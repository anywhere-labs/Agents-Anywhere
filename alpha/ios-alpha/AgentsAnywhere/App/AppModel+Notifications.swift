// AppModel notification, cross-channel deduplication, preference synchronization,
// Live Activity Push-to-Start, and LAN-vs-Cloud E2EE privacy routing (#1263).

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    // MARK: - Privacy Classification (Cloud E2EE vs Local LAN Direct)

    /// True when `deviceID` is accessed directly over LAN (or in LAN-only workbench mode without cloud sign-in).
    func isLanDirectOrLanOnly(_ deviceID: String) -> Bool {
        isLanOnlyMode || isLanDirectDevice(deviceID)
    }

    /// True when local-only notification banners and local Live Activities must redact content.
    /// - Cloud E2EE device (`modeHint == "encrypted"` && not LAN-direct): `true` (strict E2EE redline).
    /// - Local LAN direct device: `false` (shows real titles, details, agent icon, and session deep links!).
    func shouldRedactLocalNotification(for deviceID: String) -> Bool {
        let dev = devices.first(where: { $0.id == deviceID })
        return DeviceNotificationPrivacy.shouldRedactForLocalDisplay(
            modeHint: dev?.modeHint,
            isLanDirect: isLanDirectOrLanOnly(deviceID)
        )
    }

    /// True when the user is currently viewing the target conversation in the foreground.
    func isViewingTarget(deviceID: String, sessionID: String?, encrypted: Bool) -> Bool {
        guard isAppInForeground else { return false }
        guard case .conversation(let activeDeviceID, let activeSessionID) = destination else {
            return false
        }
        guard activeDeviceID == deviceID else { return false }
        if let sessionID, !sessionID.isEmpty {
            return activeSessionID == sessionID
        }
        // Encrypted APNs push omits `session_id`; while viewing a conversation on that device in foreground,
        // local watch over the decrypted E2E tunnel already handles non-viewed sessions accurately.
        return encrypted
    }

    // MARK: - Preference Snapshots & Cross-Channel Sync

    var apnsBuildEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    func currentLiveActivityAlertPreferences() -> LiveActivityAlertPreferences {
        LiveActivityAlertPreferences(
            notificationsEnabled: pushEnabledByUser,
            expandOnProgress: liveActivityExpandOnProgress,
            notifyOnApproval: notifyOnApproval,
            notifyOnQuestion: notifyOnQuestion,
            notifyOnComplete: notifyOnComplete,
            notifyOnError: notifyOnError,
            soundEnabled: notifySound,
            questionSoundEnabled: notifyQuestionSound
        )
    }

    func currentMobilePushTokenPreferences() -> MobilePushTokenPreferences {
        MobilePushTokenPreferences(
            notificationsEnabled: pushEnabledByUser,
            notifyOnApproval: notifyOnApproval,
            notifyOnQuestion: notifyOnQuestion,
            notifyOnComplete: notifyOnComplete,
            notifyOnError: notifyOnError,
            notifySound: notifySound,
            apnsEnvironment: apnsBuildEnvironment
        )
    }

    func handleAPNsDeviceToken(_ tokenData: Data) async {
        await push.setAPNsDeviceToken(tokenData)
        await syncPushRegistration()
    }

    func handleAPNsHexToken(_ hexToken: String) async {
        await push.setAPNsHexToken(hexToken)
        await syncPushRegistration()
    }

    func handleJPushRegistrationID(_ registrationID: String) async {
        await push.setJPushRegistrationID(registrationID)
        await syncPushRegistration()
    }

    func handlePushTokenUpdate(_ update: PushTokenUpdate) async {
        guard !appScope.isDisposed else { return }
        switch update.provider {
        case .apns:
            await handleAPNsHexToken(update.token)
        case .jpush:
            await handleJPushRegistrationID(update.token)
        case .hmsPush, .fcm, .custom:
            break
        }
    }

    func setPushEnabled(_ enabled: Bool) async {
        pushEnabledByUser = enabled
        if isSignedIn {
            await syncPushRegistration(ensureSystemPermission: enabled)
            // Note: `DELETE /push/token` on server-v3 also removes the Push-to-Start token;
            // immediately re-sync Push-to-Start & active Live Activities so independent channels stay accurate.
            await syncPushToStartRegistration(force: true)
            syncLiveActivity()
        } else {
            if enabled {
                onEnsureLocalNotificationPermission?()
            }
            syncLiveActivity()
        }
    }

    func syncPushRegistration(ensureSystemPermission: Bool = false) async {
        guard isSignedIn, let cid = try? await auth.clientID() else {
            if ensureSystemPermission, isLanOnlyMode, pushEnabledByUser {
                onEnsureLocalNotificationPermission?()
            }
            return
        }
        pushState = await push.syncRegistration(
            clientID: cid,
            enabledByUser: pushEnabledByUser,
            preferences: currentMobilePushTokenPreferences()
        )
        if pushEnabledByUser, pushState.activeRoute != .disabled {
            recordTelemetryPushActiveIfNeeded()
        } else if pushState.lastError != nil {
            recordTelemetryClientError(module: .push, errorCode: "network")
        }
        if ensureSystemPermission,
           isSignedIn,
           pushEnabledByUser,
           pushState.activeRoute != .disabled
        {
            onEnsurePushPermissionIfSupported?(pushState.activeRoute)
        }
        await syncPushToStartRegistration()
    }

    private var currentPushAccountID: String? {
        guard isSignedIn else { return nil }
        let server = serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)
        let uid = currentUser?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if server.isEmpty && uid.isEmpty { return nil }
        return "\(server)|\(uid)"
    }

    func syncPushToStartRegistration(force: Bool = false) async {
        await liveActivity.syncPushToStartRegistration(
            isSignedIn: isSignedIn,
            liveActivitiesEnabled: liveActivitiesEnabled,
            pushToStartEnabled: liveActivityPushToStartEnabled,
            serverSupportsPushToStart: pushState.liveActivityPushToStartEnabled,
            alertPreferences: currentLiveActivityAlertPreferences(),
            accountID: currentPushAccountID,
            force: force
        )
    }

    /// Hydrates synced account-wide push notification preferences (`GET /push/preferences`).
    /// Silently preserves local preferences when talking to older servers (404/405) or offline.
    func hydratePushPreferences() async {
        guard isSignedIn else { return }
        let boundAccount = accountScope
        if let remote = try? await auth.fetchPushPreferences() {
            guard !boundAccount.isDisposed, isSignedIn else { return }
            isHydratingPushPreferences = true
            if notifySharedActivity != remote.notifySharedActivity {
                notifySharedActivity = remote.notifySharedActivity
            }
            if notifyOnApproval != remote.notifyOnApproval {
                notifyOnApproval = remote.notifyOnApproval
            }
            if notifyOnQuestion != remote.notifyOnQuestion {
                notifyOnQuestion = remote.notifyOnQuestion
            }
            if notifyOnComplete != remote.notifyOnComplete {
                notifyOnComplete = remote.notifyOnComplete
            }
            if notifyOnError != remote.notifyOnError {
                notifyOnError = remote.notifyOnError
            }
            if notifySound != remote.notifySound {
                notifySound = remote.notifySound
            }
            isHydratingPushPreferences = false
            await syncPushRegistration()
            guard !boundAccount.isDisposed else { return }
            syncLiveActivity()
        }
    }

    /// Optimistically toggles shared/collaborator notifications and syncs `PUT /push/preferences`.
    /// Silently degrades to local-only persistence on older servers (404/405), and rolls back on real errors.
    func setNotifySharedActivity(_ enabled: Bool) async {
        let previous = notifySharedActivity
        isHydratingPushPreferences = true
        notifySharedActivity = enabled
        isHydratingPushPreferences = false
        guard isSignedIn else { return }
        let boundAccount = accountScope
        isSavingNotifySharedActivity = true
        defer {
            if !boundAccount.isDisposed {
                isSavingNotifySharedActivity = false
            }
        }
        do {
            if let remote = try await auth.updatePushPreferences(
                PutPushPreferencesRequest(notifySharedActivity: enabled)
            ) {
                guard !boundAccount.isDisposed else { return }
                isHydratingPushPreferences = true
                if notifySharedActivity != remote.notifySharedActivity {
                    notifySharedActivity = remote.notifySharedActivity
                }
                isHydratingPushPreferences = false
            }
            guard !boundAccount.isDisposed else { return }
            await syncPushToStartRegistration()
        } catch {
            guard !boundAccount.isDisposed else { return }
            isHydratingPushPreferences = true
            notifySharedActivity = previous
            isHydratingPushPreferences = false
            showToast("无法同步共享通知偏好，请检查网络后重试", tone: "error")
        }
    }

    /// Propagates any notification or Live Activity preference change immediately to:
    /// 1. `PUT /push/preferences` (account-wide category & sound prefs when signed in)
    /// 2. `PUT /push/token` (per-client prefs when signed in & push enabled)
    /// 3. Active Live Activity (`PUT /push/live-activity`) AND Push-to-Start (`PUT /push/live-activity-start-token`).
    func schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest? = nil) {
        guard !isHydratingPushPreferences else { return }
        syncLiveActivity()
        guard isSignedIn else { return }
        let boundAccount = accountScope
        let capturedAuthEpoch = authSessionEpoch
        _ = try? boundAccount.launch { @MainActor [weak self] in
            guard let self, !boundAccount.isDisposed else { return }
            if let accountPatch {
                _ = try? await self.auth.updatePushPreferences(accountPatch)
            }
            guard !boundAccount.isDisposed, self.authSessionEpoch == capturedAuthEpoch, self.isSignedIn else { return }
            if self.pushEnabledByUser {
                await self.syncPushRegistration()
            } else {
                await self.syncPushToStartRegistration()
            }
        }
    }

    func markSessionInterrupted(deviceID: String, sessionID: String) {
        interruptTracker.markInterrupted(deviceID: deviceID, sessionID: sessionID)
    }

    func clearSessionInterrupted(deviceID: String, sessionID: String) {
        interruptTracker.clear(deviceID: deviceID, sessionID: sessionID)
    }

    func syncUnreadBadgeCount() {
        let sharedDeviceIDs = Set(devices.filter(\.isShared).map(\.id))
        let count = SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: mergedSessions,
            sharedDeviceIDs: sharedDeviceIDs,
            currentUserID: currentUser?.id,
            notifyEnabled: hasActiveWorkspace && pushEnabledByUser,
            notifySharedActivity: notifySharedActivity
        )
        guard lastPublishedBadgeCount != count else { return }
        lastPublishedBadgeCount = count
        let notifService = (try? appScope.require(PeripheralKeys.notification)) ?? notificationService
        _ = try? appScope.launch {
            await notifService.setBadgeCount(count)
        }
    }

    // MARK: - Live Session Watch Seeding & Alert Evaluation

    func seedObservedSessionStates(_ sessions: [MergedSessionItem], deviceID: String? = nil) {
        for session in sessions {
            sessionNotificationTracker.seedSession(session, deviceIDOverride: deviceID)
        }
    }

    func seedForkedOrCreatedSession(_ session: MergedSessionItem, inheritedFrom parentSessionID: String? = nil) {
        let inherited = parentSessionID.map {
            sessionNotificationTracker.seenIDs(deviceID: session.deviceID, sessionID: $0)
        } ?? []
        sessionNotificationTracker.seedSession(session, inheritedSeenIDs: inherited)
    }

    func removeObservedSessionState(deviceID: String, sessionID: String) {
        sessionNotificationTracker.removeSession(deviceID: deviceID, sessionID: sessionID)
    }

    /// Evaluates a live `session_upsert` event from `watch_sessions` using `ext["aa/pending_interactions"]`
    /// plus state-edge fallbacks, synchronizing Live Activity first and dispatching deduplicated local notifications.
    /// Returns `true` when `syncLiveActivity` was already invoked during evaluation.
    @discardableResult
    func evaluateLiveSessionUpsert(deviceID: String, session: MergedSessionItem) -> Bool {
        let transitions = sessionNotificationTracker.evaluateUpsert(deviceID: deviceID, session: session)
        guard !transitions.isEmpty else {
            return false
        }

        let dev = devices.first(where: { $0.id == deviceID })
        let isSharedActivity = SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: dev?.isShared == true,
            lastActorRole: session.lastActorRole,
            lastActorUserID: session.lastActorUserID,
            currentUserID: currentUser?.id
        )
        if isSharedActivity && !notifySharedActivity {
            return false
        }

        let localEncrypted = shouldRedactLocalNotification(for: deviceID)
        let deviceName = resolveDeviceDisplayName(deviceID: deviceID)
        let agentDisplay = SessionAgentIcon.displayName(for: session.agent)
        let resolvedColor = DevicePalette.resolve(deviceID: deviceID, customColorID: dev?.color).id
        let sessionLabel = session.title.trimmingCharacters(in: .whitespacesAndNewlines)

        // Filter out manually interrupted completion/error transitions first.
        var validAlerts: [SessionTransitionAlert] = []
        for alert in transitions {
            let locallyInterrupted = (alert.kind == .complete || alert.kind == .error)
                ? interruptTracker.consumeIfRecent(deviceID: deviceID, sessionID: session.sessionID)
                : false
            if SessionNotificationPolicy.shouldSuppressManualInterrupt(
                kind: alert.kind,
                locallyInterrupted: locallyInterrupted,
                lastInterruptedAt: session.lastInterruptedAt
            ) {
                continue
            }
            validAlerts.append(alert)
        }
        guard !validAlerts.isEmpty else { return false }

        // Synchronize Live Activity FIRST (forwarding brand-new interaction alerts including
        // consecutive approvals & non-blocking questions) so an active expanding island handles
        // and claims them before local banner dispatch runs.
        let explicitIslandAlerts: [LiveActivityExplicitInteractionAlert] = validAlerts.compactMap { alert in
            guard alert.kind == .approval || alert.kind == .question else { return nil }
            return LiveActivityExplicitInteractionAlert(
                deviceID: deviceID,
                sessionID: session.sessionID,
                deviceName: deviceName,
                title: sessionLabel.isEmpty ? agentDisplay : sessionLabel,
                detail: alert.interactionTitle,
                kind: alert.kind,
                encrypted: localEncrypted,
                eventID: alert.eventID
            )
        }
        let isViewingTarget = isViewingTarget(
            deviceID: deviceID,
            sessionID: session.sessionID,
            encrypted: false
        )
        let prefs = SessionNotificationPreferences(
            enabled: pushEnabledByUser,
            onApproval: notifyOnApproval,
            onQuestion: notifyOnQuestion,
            onComplete: notifyOnComplete,
            onError: notifyOnError,
            soundEnabled: notifySound,
            questionSoundEnabled: notifyQuestionSound,
            notifySharedActivity: notifySharedActivity,
            onlyWhenBackground: notifyOnlyWhenBackground
        )

        // Run Live Activity sync FIRST via `PeripheralKeys.notification`, then evaluate Dynamic
        // Island suppression and deliver local notifications sequentially inside a single
        // `appScope`-bound MainActor task so an expanding island claims alerts before banners run.
        _ = try? appScope.launchMainActor { [weak self] in
            guard let self else { return }
            await self.syncLiveActivityNow(explicitInteractionAlerts: explicitIslandAlerts)
            let notifService = (try? self.appScope.require(PeripheralKeys.notification)) ?? self.notificationService

            for alert in validAlerts {
                guard SessionNotificationPolicy.shouldDeliver(
                    kind: alert.kind,
                    prefs: prefs,
                    isSharedActivity: isSharedActivity,
                    isAppForeground: self.isAppInForeground,
                    isViewingTarget: isViewingTarget
                ) else {
                    continue
                }

                if self.liveActivitiesEnabled,
                   self.liveActivity.didAlertOnIslandRecently(
                       deviceID: deviceID,
                       sessionID: localEncrypted ? nil : session.sessionID,
                       encrypted: localEncrypted,
                       kind: alert.kind
                   )
                {
                    // Dynamic Island already expanded for this exact session transition; avoid stacking a duplicate banner.
                    continue
                }

                let title: String
                switch alert.kind {
                case .approval:
                    title = "等待审批"
                case .question:
                    title = "Agent 提问"
                case .complete:
                    title = "回复已完成"
                case .error:
                    title = "运行出错"
                }

                let bodySubject: String = {
                    if let interactionTitle = alert.interactionTitle, !interactionTitle.isEmpty {
                        return sessionLabel.isEmpty
                            ? "\(interactionTitle) · \(deviceName)"
                            : "\(sessionLabel) · \(interactionTitle)"
                    }
                    return sessionLabel.isEmpty
                        ? "\(agentDisplay) · \(deviceName)"
                        : "\(sessionLabel) · \(deviceName)"
                }()

                let legacyKey = NotificationEventDedup.makeLegacyKey(
                    deviceID: deviceID,
                    sessionID: localEncrypted ? nil : session.sessionID,
                    eventType: alert.kind.pushEventType,
                    title: title,
                    body: bodySubject
                )
                let playSound = SessionNotificationPolicy.shouldPlaySound(kind: alert.kind, prefs: prefs)
                let event = LocalNotificationEvent(
                    eventID: alert.eventID,
                    dedupFallbackKey: legacyKey,
                    deviceID: deviceID,
                    deviceName: deviceName,
                    deviceColor: resolvedColor,
                    sessionID: localEncrypted ? nil : session.sessionID,
                    agentID: localEncrypted ? nil : session.agent,
                    agentName: localEncrypted ? nil : agentDisplay,
                    eventType: alert.kind.pushEventType,
                    title: title,
                    body: bodySubject,
                    encryptedDevice: localEncrypted,
                    interactionID: localEncrypted ? nil : alert.interactionID,
                    interactionTitle: localEncrypted ? nil : alert.interactionTitle,
                    interactionRole: localEncrypted ? nil : alert.interactionRole,
                    blocking: localEncrypted ? nil : alert.blocking,
                    playSound: playSound,
                    forceForegroundBanner: false
                )
                _ = await notifService.deliverLocal(event)
            }
        }
        return true
    }

    func syncLiveActivity(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) {
        guard hasActiveWorkspace else { return }
        _ = try? appScope.launchMainActor { [weak self] in
            await self?.syncLiveActivityNow(explicitInteractionAlerts: explicitInteractionAlerts)
        }
    }

    func syncLiveActivityNow(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) async {
        guard hasActiveWorkspace else { return }
        let notifService = (try? appScope.require(PeripheralKeys.notification)) ?? notificationService
        if !liveActivitiesEnabled {
            _ = await notifService.dismissLiveActivity(
                keepForegroundNotification: false,
                hasActiveTerminal: false
            )
            return
        }
        let state = LiveActivitySyncState(
            enabled: true,
            activeSessionCount: mergedSessions.count,
            explicitInteractionAlerts: explicitInteractionAlerts
        )
        _ = await notifService.syncLiveActivity(state)
    }

    /// Invoked exclusively by `IOSNotificationService.syncLiveActivity` after confirming
    /// `liveActivitiesEnabled` and `coordinator.isSupportedBySystem`.
    func performLiveActivityCoordinatorSync(
        explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert]
    ) {
        guard hasActiveWorkspace, liveActivitiesEnabled else { return }
        liveActivity.sync(
            enabled: true,
            isSignedIn: isSignedIn,
            devices: devices,
            mergedSessions: mergedSessions,
            currentDestination: destination,
            observedConversation: observedConversation,
            notifySharedActivity: notifySharedActivity,
            currentUserID: currentUser?.id,
            alertPreferences: currentLiveActivityAlertPreferences(),
            notifyOnlyWhenBackground: notifyOnlyWhenBackground,
            isLanDirectDevice: { [weak self] devID in
                self?.isLanDirectOrLanOnly(devID) ?? false
            },
            isSessionManuallyInterrupted: { [weak self] devID, sessID in
                self?.interruptTracker.isRecentlyInterrupted(deviceID: devID, sessionID: sessID) ?? false
            },
            explicitInteractionAlerts: explicitInteractionAlerts
        )
    }
}
