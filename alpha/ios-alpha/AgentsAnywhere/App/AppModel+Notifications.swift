// Thin UI shell adapter for Cordis-Lite Core `AppKernel.notificationEngine`.
//
// All APNs/JPush token registration, `GET/PUT /push/preferences` sync & rollback, unread badge
// computation, manual-interrupt suppression, Cloud E2EE vs LAN-direct privacy classification, and
// live session watch notification evaluation live in pure Core
// `AAClientCore/Push/NotificationPolicyEngine.swift`.

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    func installNotificationPolicyObserver() {
        let weakBox = WeakAppModelBox(self)
        let rootScope = appScope
        let coordinator = liveActivity
        kernel.notificationEngine.setIslandAlertCheck { deviceID, sessionID, encrypted, kind in
            await MainActor.run {
                coordinator.didAlertOnIslandRecently(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    encrypted: encrypted,
                    kind: kind
                )
            }
        }
        _ = kernel.notificationEngine.watch(scope: rootScope, emitCurrent: true) { snap in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyNotificationPolicySnapshot(snap)
                }
            } else {
                _ = try? rootScope.launchMainActor {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyNotificationPolicySnapshot(snap)
                }
            }
        }
        _ = kernel.notificationEngine.watchEvents(scope: rootScope) { event in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.handleNotificationPolicyEvent(event)
                }
            } else {
                _ = try? rootScope.launchMainActor {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.handleNotificationPolicyEvent(event)
                }
            }
        }
    }

    func applyNotificationPolicySnapshot(_ snap: NotificationPolicySnapshot) {
        guard snap.revision >= notificationPolicySnapshot.revision else { return }
        notificationPolicySnapshot = snap
    }

    private func handleNotificationPolicyEvent(_ event: NotificationPolicyEvent) {
        switch event {
        case .toastMessage(let message, let tone):
            showToast(message, tone: tone)
        case .ensurePushPermission(let route):
            onEnsurePushPermissionIfSupported?(route)
        case .ensureLocalPermission:
            onEnsureLocalNotificationPermission?()
        case .syncPushToStart(let force, let signedIn, let liveEnabled, let ptsEnabled, let serverSupportsPTS, let prefs, let accountID):
            _ = try? appScope.launchMainActor { [weak self] in
                await self?.liveActivity.syncPushToStartRegistration(
                    isSignedIn: signedIn,
                    liveActivitiesEnabled: liveEnabled,
                    pushToStartEnabled: ptsEnabled,
                    serverSupportsPushToStart: serverSupportsPTS,
                    alertPreferences: prefs,
                    accountID: accountID,
                    force: force
                )
            }
        case .featureUsed(let feature):
            if feature == "push_notifications" { recordTelemetryFeature(.pushNotifications) }
        case .clientError(let module, let errorCode):
            if module == "push" { recordTelemetryClientError(module: .push, errorCode: errorCode) }
        }
    }

    // MARK: - Thin Core Forwarders & ActivityKit Coordinator Bridge

    var apnsBuildEnvironment: String { kernel.notificationEngine.apnsBuildEnvironment }
    func isLanDirectOrLanOnly(_ deviceID: String) -> Bool { kernel.notificationEngine.isLanDirectOrLanOnly(deviceID) }
    func shouldRedactLocalNotification(for deviceID: String) -> Bool { kernel.notificationEngine.shouldRedactLocalNotification(for: deviceID) }
    func isViewingTarget(deviceID: String, sessionID: String?, encrypted: Bool) -> Bool { kernel.notificationEngine.isViewingTarget(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted) }
    func currentLiveActivityAlertPreferences() -> LiveActivityAlertPreferences { kernel.notificationEngine.currentLiveActivityAlertPreferences() }
    func currentMobilePushTokenPreferences() -> MobilePushTokenPreferences { kernel.notificationEngine.currentMobilePushTokenPreferences() }

    func handleAPNsDeviceToken(_ tokenData: Data) async { await kernel.notificationEngine.handleAPNsDeviceToken(tokenData) }
    func handleAPNsHexToken(_ hexToken: String) async { await kernel.notificationEngine.handleAPNsHexToken(hexToken) }
    func handleJPushRegistrationID(_ registrationID: String) async { await kernel.notificationEngine.handleJPushRegistrationID(registrationID) }
    func handlePushTokenUpdate(_ update: PushTokenUpdate) async { await kernel.notificationEngine.handlePushTokenUpdate(update) }
    func setPushEnabled(_ enabled: Bool) async { await kernel.notificationEngine.setPushEnabled(enabled) }
    func syncPushRegistration(ensureSystemPermission: Bool = false) async { await kernel.notificationEngine.syncPushRegistration(ensureSystemPermission: ensureSystemPermission) }
    func syncPushToStartRegistration(force: Bool = false) async { kernel.notificationEngine.emitPushToStartSync(force: force) }
    func hydratePushPreferences() async { await kernel.notificationEngine.hydratePushPreferences() }
    func setNotifySharedActivity(_ enabled: Bool) async { await kernel.notificationEngine.setNotifySharedActivity(enabled) }

    func markSessionInterrupted(deviceID: String, sessionID: String) { kernel.notificationEngine.markSessionInterrupted(deviceID: deviceID, sessionID: sessionID) }
    func clearSessionInterrupted(deviceID: String, sessionID: String) { kernel.notificationEngine.clearSessionInterrupted(deviceID: deviceID, sessionID: sessionID) }
    func syncUnreadBadgeCount() { kernel.notificationEngine.syncUnreadBadgeCount() }
    func seedObservedSessionStates(_ sessions: [MergedSessionItem], deviceID: String? = nil) { kernel.notificationEngine.seedObservedSessionStates(sessions, deviceID: deviceID) }
    func seedForkedOrCreatedSession(_ session: MergedSessionItem, inheritedFrom parentSessionID: String? = nil) { kernel.notificationEngine.seedForkedOrCreatedSession(session, inheritedFrom: parentSessionID) }
    func removeObservedSessionState(deviceID: String, sessionID: String) { kernel.notificationEngine.removeObservedSessionState(deviceID: deviceID, sessionID: sessionID) }
    @discardableResult func evaluateLiveSessionUpsert(deviceID: String, session: MergedSessionItem) -> Bool { kernel.notificationEngine.evaluateLiveSessionUpsert(deviceID: deviceID, session: session) }
    func syncLiveActivity(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) { kernel.notificationEngine.syncLiveActivity(explicitInteractionAlerts: explicitInteractionAlerts) }
    func syncLiveActivityNow(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) async { await kernel.notificationEngine.syncLiveActivityNow(explicitInteractionAlerts: explicitInteractionAlerts) }

    /// Invoked exclusively by `IOSNotificationService.syncLiveActivity` after confirming
    /// `liveActivitiesEnabled` and `coordinator.isSupportedBySystem`.
    func performLiveActivityCoordinatorSync(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert]) {
        guard hasActiveWorkspace, liveActivitiesEnabled else { return }
        let notifEngine = kernel.notificationEngine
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
            isLanDirectDevice: { notifEngine.isLanDirectOrLanOnly($0) },
            isSessionManuallyInterrupted: { notifEngine.isSessionManuallyInterrupted(deviceID: $0, sessionID: $1) },
            explicitInteractionAlerts: explicitInteractionAlerts
        )
    }
}
