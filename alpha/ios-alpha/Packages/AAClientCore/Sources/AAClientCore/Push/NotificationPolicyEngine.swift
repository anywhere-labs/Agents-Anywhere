// Pure Core `NotificationPolicyEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
//
// 1:1 symmetric with Android `:core/push/NotificationPolicyEngine.kt`.
//
// Guarantees:
// - Zero UIKit / SwiftUI / UserNotifications / ActivityKit / FileManager / raw `Task {}` usage.
// - Owns `PushCoordinator`, `SessionInterruptTracker`, `SessionInteractionNotificationTracker`,
//   notification preference persistence & `GET/PUT /push/preferences` (404/405 silent degradation,
//   real-error rollback with stale-account guard), `watchPushToken` subscription, `WorkspaceSyncEngine`
//   live session alert evaluation (Live Activity sync FIRST, Dynamic Island dedup, Cloud E2EE
//   redaction vs LAN-direct plaintext), and unread badge synchronization.
// - Broadcasts immutable snapshots & typed shell events via shared Layer 1 `ScopedSnapshotHub`.

import Foundation

public final class NotificationPolicyEngine: @unchecked Sendable {
    public typealias IslandAlertCheck = @Sendable (
        _ deviceID: String,
        _ sessionID: String?,
        _ encrypted: Bool,
        _ kind: SessionNotificationKind
    ) async -> Bool

    public static let defaultLiveActivitiesEnabledKey = ConfigKey<Bool>.boolean(
        id: "ios.live_activities_enabled",
        defaultValue: true,
        legacyKeys: ["aa.v3.liveActivitiesEnabled"]
    )
    public static let defaultLiveActivityPushToStartKey = ConfigKey<Bool>.boolean(
        id: "ios.live_activity_push_to_start_enabled",
        defaultValue: true,
        legacyKeys: ["aa.v3.liveActivityPushToStartEnabled"]
    )
    public static let defaultLiveActivityExpandOnProgressKey = ConfigKey<Bool>.boolean(
        id: "ios.live_activity_expand_on_progress",
        defaultValue: false,
        legacyKeys: ["aa.v3.liveActivityExpandOnProgress"]
    )

    private let appScope: Scope
    private let accountSession: AccountSessionService
    private let auth: AuthSession
    public let pushCoordinator: PushCoordinator
    private let localConfig: LocalConfigService
    private let lanTopology: LanTopologyEngine
    private let workspaceSyncEngine: WorkspaceSyncEngine
    private let notificationService: any NotificationService
    private let appRuntime: any AppRuntimeService
    private let eventDedup: SharedNotificationEventDedup
    private let clock: any ClockService
    public let apnsBuildEnvironment: String
    private let liveActivitiesEnabledKey: ConfigKey<Bool>
    private let liveActivityPushToStartKey: ConfigKey<Bool>
    private let liveActivityExpandOnProgressKey: ConfigKey<Bool>

    private let lock = NSLock()
    private var currentSnapshot: NotificationPolicySnapshot
    private var revisionCounter: UInt64 = 0
    private var interruptTracker: SessionInterruptTracker
    private var sessionNotificationTracker = SessionInteractionNotificationTracker()
    private var viewingDeviceID: String?
    private var viewingSessionID: String?
    private var suspendedState = false
    private var foregroundOverrideState: Bool?
    private var currentUserIDState: String?
    private var currentServerURLState: String = ""
    private var activeAccountConfigRef: (any LocalConfigDomain)?
    private var lastPublishedBadgeCount: Int?
    private var hasRecordedPushTelemetryThisSession = false
    private var islandAlertCheckHandler: IslandAlertCheck?

    private let snapshotHub: ScopedSnapshotHub<NotificationPolicySnapshot>
    private let eventHub: ScopedSnapshotHub<NotificationPolicyEvent>

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        auth: AuthSession,
        pushCoordinator: PushCoordinator,
        localConfig: LocalConfigService,
        lanTopology: LanTopologyEngine,
        workspaceSyncEngine: WorkspaceSyncEngine,
        notificationService: any NotificationService,
        appRuntime: any AppRuntimeService,
        eventDedup: SharedNotificationEventDedup,
        clock: any ClockService,
        apnsBuildEnvironment: String = "production",
        liveActivitiesEnabledKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivitiesEnabledKey,
        liveActivityPushToStartKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivityPushToStartKey,
        liveActivityExpandOnProgressKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivityExpandOnProgressKey
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.auth = auth
        self.pushCoordinator = pushCoordinator
        self.localConfig = localConfig
        self.lanTopology = lanTopology
        self.workspaceSyncEngine = workspaceSyncEngine
        self.notificationService = notificationService
        self.appRuntime = appRuntime
        self.eventDedup = eventDedup
        self.clock = clock
        self.apnsBuildEnvironment = apnsBuildEnvironment
        self.liveActivitiesEnabledKey = liveActivitiesEnabledKey
        self.liveActivityPushToStartKey = liveActivityPushToStartKey
        self.liveActivityExpandOnProgressKey = liveActivityExpandOnProgressKey
        self.interruptTracker = SessionInterruptTracker(clock: clock)

        self.currentSnapshot = NotificationPolicySnapshot(
            pushEnabled: localConfig.get(ClientConfigKeys.notificationsPushEnabled),
            liveActivitiesEnabled: localConfig.get(liveActivitiesEnabledKey),
            liveActivityPushToStartEnabled: localConfig.get(liveActivityPushToStartKey),
            liveActivityExpandOnProgress: localConfig.get(liveActivityExpandOnProgressKey),
            notifyOnApproval: localConfig.get(ClientConfigKeys.notificationsOnApproval),
            notifyOnQuestion: localConfig.get(ClientConfigKeys.notificationsOnQuestion),
            notifyOnComplete: localConfig.get(ClientConfigKeys.notificationsOnComplete),
            notifyOnError: localConfig.get(ClientConfigKeys.notificationsOnError),
            notifySound: localConfig.get(ClientConfigKeys.notificationsSound),
            notifyQuestionSound: localConfig.get(ClientConfigKeys.notificationsQuestionSound),
            onlyWhenBackground: localConfig.get(ClientConfigKeys.notificationsOnlyWhenBackground),
            notifySharedActivity: false,
            prefsSaving: false,
            pushState: PushSyncState(),
            revision: 0
        )
        self.snapshotHub = ScopedSnapshotHub<NotificationPolicySnapshot>(revisionOf: { $0.revision })
        self.eventHub = ScopedSnapshotHub<NotificationPolicyEvent>()
        let snapHub = self.snapshotHub
        let evHub = self.eventHub
        _ = appScope.onAbort {
            snapHub.close()
            evHub.close()
        }

        _ = notificationService.watchPushToken(scope: appScope) { [weak self] update in
            guard let self, !self.appScope.isDisposed else { return }
            self.launchOn(self.appScope) {
                await self.handlePushTokenUpdate(update)
            }
        }
        _ = workspaceSyncEngine.watchEvents(scope: appScope) { [weak self] event in
            self?.handleWorkspaceSyncEvent(event)
        }
        _ = workspaceSyncEngine.watch(scope: appScope, emitCurrent: false) { [weak self] _ in
            self?.syncUnreadBadgeCount()
        }
        _ = lanTopology.watch(scope: appScope, emitCurrent: false) { [weak self] _ in
            self?.syncUnreadBadgeCount()
        }
    }

    // MARK: - Snapshot & Event Observation

    public var snapshot: NotificationPolicySnapshot {
        lock.withLock { currentSnapshot }
    }

    public var activeWatcherCount: Int {
        snapshotHub.activeCount + eventHub.activeCount
    }

    @discardableResult
    public func watch(
        scope: Scope,
        emitCurrent: Bool = true,
        onChange: @escaping @Sendable (NotificationPolicySnapshot) -> Void
    ) -> Disposable {
        snapshotHub.watch(
            scope: scope,
            initialValue: emitCurrent ? snapshot : nil,
            callback: onChange
        )
    }

    @discardableResult
    public func watchEvents(
        scope: Scope,
        onEvent: @escaping @Sendable (NotificationPolicyEvent) -> Void
    ) -> Disposable {
        eventHub.watch(scope: scope, initialValue: nil, callback: onEvent)
    }

    // MARK: - Thread-Safe Shell Context Pushers (Zero Thread.isMainThread Short-Circuits)

    public func setViewingConversation(deviceID: String?, sessionID: String?) {
        lock.withLock {
            viewingDeviceID = deviceID
            viewingSessionID = sessionID
        }
    }

    public func setSuspended(_ suspended: Bool) {
        lock.withLock { suspendedState = suspended }
    }

    public func setForegroundOverride(_ isForeground: Bool?) {
        lock.withLock { foregroundOverrideState = isForeground }
    }

    public func setIslandAlertCheck(_ check: IslandAlertCheck?) {
        lock.withLock { islandAlertCheckHandler = check }
    }

    internal func updateAccountIdentity(userID: String?, serverURL: String) {
        lock.withLock {
            currentUserIDState = userID
            currentServerURLState = serverURL
        }
        syncUnreadBadgeCount()
    }

    internal func onAccountLifecycleChanged(
        snapshot lifecycle: AccountLifecycleSnapshot,
        accountConfig: (any LocalConfigDomain)?,
        userID: String?,
        serverURL: String
    ) {
        let nextShared = (lifecycle.status == .signedIn)
            ? (accountConfig?.get(ClientConfigKeys.notificationsSharedActivity) ?? false)
            : false
        let changed = lock.withLock { () -> Bool in
            activeAccountConfigRef = (lifecycle.status == .signedIn) ? accountConfig : nil
            currentUserIDState = userID
            currentServerURLState = serverURL
            return currentSnapshot.notifySharedActivity != nextShared || currentSnapshot.prefsSaving
        }
        if changed {
            mutateAndPublish { $0.with(notifySharedActivity: nextShared, prefsSaving: false) }
        }
        syncUnreadBadgeCount()
    }

    public func resetForSignOut(clearDedup: Bool = true) {
        lock.withLock {
            interruptTracker.removeAll()
            sessionNotificationTracker.removeAll()
            activeAccountConfigRef = nil
            currentUserIDState = nil
            lastPublishedBadgeCount = nil
            hasRecordedPushTelemetryThisSession = false
        }
        if clearDedup { eventDedup.removeAll() }
        mutateAndPublish {
            $0.with(notifySharedActivity: false, prefsSaving: false, pushState: PushSyncState())
        }
    }

    // MARK: - Privacy & Target Classification

    public func isLanDirectOrLanOnly(_ deviceID: String) -> Bool {
        accountSession.snapshot.isLanMode || lanTopology.snapshot.isLanDirectDevice(deviceID)
    }

    public func shouldRedactLocalNotification(for deviceID: String) -> Bool {
        let dev = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
        return DeviceNotificationPrivacy.shouldRedactForLocalDisplay(
            modeHint: dev?.modeHint,
            isLanDirect: isLanDirectOrLanOnly(deviceID)
        )
    }

    public func isViewingTarget(deviceID: String, sessionID: String?, encrypted: Bool) -> Bool {
        guard isAppForegrounded() else { return false }
        let (activeDev, activeSess) = lock.withLock { (viewingDeviceID, viewingSessionID) }
        guard let activeDev, activeDev == deviceID else { return false }
        if let sessionID, !sessionID.isEmpty { return activeSess == sessionID }
        return encrypted
    }

    // MARK: - Preference Snapshots & Mutations

    public func currentLiveActivityAlertPreferences() -> LiveActivityAlertPreferences {
        let s = snapshot
        return LiveActivityAlertPreferences(
            notificationsEnabled: s.pushEnabled,
            expandOnProgress: s.liveActivityExpandOnProgress,
            notifyOnApproval: s.notifyOnApproval,
            notifyOnQuestion: s.notifyOnQuestion,
            notifyOnComplete: s.notifyOnComplete,
            notifyOnError: s.notifyOnError,
            soundEnabled: s.notifySound,
            questionSoundEnabled: s.notifyQuestionSound
        )
    }

    public func currentMobilePushTokenPreferences() -> MobilePushTokenPreferences {
        let s = snapshot
        return MobilePushTokenPreferences(
            notificationsEnabled: s.pushEnabled,
            notifyOnApproval: s.notifyOnApproval,
            notifyOnQuestion: s.notifyOnQuestion,
            notifyOnComplete: s.notifyOnComplete,
            notifyOnError: s.notifyOnError,
            notifySound: s.notifySound,
            apnsEnvironment: apnsBuildEnvironment
        )
    }

    public func currentSessionNotificationPreferences() -> SessionNotificationPreferences {
        let s = snapshot
        return SessionNotificationPreferences(
            enabled: s.pushEnabled,
            onApproval: s.notifyOnApproval,
            onQuestion: s.notifyOnQuestion,
            onComplete: s.notifyOnComplete,
            onError: s.notifyOnError,
            soundEnabled: s.notifySound,
            questionSoundEnabled: s.notifyQuestionSound,
            notifySharedActivity: s.notifySharedActivity,
            onlyWhenBackground: s.onlyWhenBackground
        )
    }

    public func setPushEnabled(_ enabled: Bool) async {
        updatePushEnabledLocal(enabled)
        if accountSession.snapshot.isSignedIn {
            await syncPushRegistration(ensureSystemPermission: enabled)
            emitPushToStartSync(force: true)
            syncLiveActivity()
        } else {
            if enabled { emitEvent(.ensureLocalPermission) }
            syncLiveActivity()
        }
    }

    public func updatePushEnabledLocal(_ enabled: Bool) {
        guard snapshot.pushEnabled != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsPushEnabled, enabled)
        mutateAndPublish { $0.with(pushEnabled: enabled) }
        syncUnreadBadgeCount()
    }

    public func updateOnlyWhenBackground(_ enabled: Bool) {
        guard snapshot.onlyWhenBackground != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsOnlyWhenBackground, enabled)
        mutateAndPublish { $0.with(onlyWhenBackground: enabled) }
        schedulePreferenceSyncToServer()
    }

    public func updateNotifySound(_ enabled: Bool) {
        guard snapshot.notifySound != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsSound, enabled)
        mutateAndPublish { $0.with(notifySound: enabled) }
        schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifySound: enabled))
    }

    public func updateNotifyOnApproval(_ enabled: Bool) {
        guard snapshot.notifyOnApproval != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsOnApproval, enabled)
        mutateAndPublish { $0.with(notifyOnApproval: enabled) }
        schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnApproval: enabled))
    }

    public func updateNotifyOnQuestion(_ enabled: Bool) {
        guard snapshot.notifyOnQuestion != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsOnQuestion, enabled)
        mutateAndPublish { $0.with(notifyOnQuestion: enabled) }
        schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnQuestion: enabled))
    }

    public func updateNotifyQuestionSound(_ enabled: Bool) {
        guard snapshot.notifyQuestionSound != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsQuestionSound, enabled)
        mutateAndPublish { $0.with(notifyQuestionSound: enabled) }
        schedulePreferenceSyncToServer()
    }

    public func updateNotifyOnComplete(_ enabled: Bool) {
        guard snapshot.notifyOnComplete != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsOnComplete, enabled)
        mutateAndPublish { $0.with(notifyOnComplete: enabled) }
        schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnComplete: enabled))
    }

    public func updateNotifyOnError(_ enabled: Bool) {
        guard snapshot.notifyOnError != enabled else { return }
        localConfig.set(ClientConfigKeys.notificationsOnError, enabled)
        mutateAndPublish { $0.with(notifyOnError: enabled) }
        schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnError: enabled))
    }

    public func updateLiveActivitiesEnabled(_ enabled: Bool) {
        guard snapshot.liveActivitiesEnabled != enabled else { return }
        localConfig.set(liveActivitiesEnabledKey, enabled)
        mutateAndPublish { $0.with(liveActivitiesEnabled: enabled) }
        schedulePreferenceSyncToServer()
    }

    public func updateLiveActivityPushToStartEnabled(_ enabled: Bool) {
        guard snapshot.liveActivityPushToStartEnabled != enabled else { return }
        localConfig.set(liveActivityPushToStartKey, enabled)
        mutateAndPublish { $0.with(liveActivityPushToStartEnabled: enabled) }
        schedulePreferenceSyncToServer()
    }

    public func updateLiveActivityExpandOnProgress(_ enabled: Bool) {
        guard snapshot.liveActivityExpandOnProgress != enabled else { return }
        localConfig.set(liveActivityExpandOnProgressKey, enabled)
        mutateAndPublish { $0.with(liveActivityExpandOnProgress: enabled) }
        schedulePreferenceSyncToServer()
    }

    /// Hydrates synced account-wide push preferences (`GET /push/preferences`), dropping stale
    /// responses if the bound `accountScope` disposed during the network round-trip.
    public func hydratePushPreferences() async {
        guard accountSession.snapshot.isSignedIn,
              let boundAccount = accountSession.currentAccountScope,
              !boundAccount.isDisposed
        else { return }
        let capturedEpoch = accountSession.snapshot.accountEpoch
        guard let remote = try? await auth.fetchPushPreferences() else { return }
        guard !boundAccount.isDisposed,
              accountSession.snapshot.isSignedIn,
              accountSession.snapshot.accountEpoch == capturedEpoch
        else { return }

        currentAccountConfigView(for: boundAccount)
            .set(ClientConfigKeys.notificationsSharedActivity, remote.notifySharedActivity)
        localConfig.set(ClientConfigKeys.notificationsOnApproval, remote.notifyOnApproval)
        localConfig.set(ClientConfigKeys.notificationsOnQuestion, remote.notifyOnQuestion)
        localConfig.set(ClientConfigKeys.notificationsOnComplete, remote.notifyOnComplete)
        localConfig.set(ClientConfigKeys.notificationsOnError, remote.notifyOnError)
        localConfig.set(ClientConfigKeys.notificationsSound, remote.notifySound)

        mutateAndPublish {
            $0.with(
                notifyOnApproval: remote.notifyOnApproval,
                notifyOnQuestion: remote.notifyOnQuestion,
                notifyOnComplete: remote.notifyOnComplete,
                notifyOnError: remote.notifyOnError,
                notifySound: remote.notifySound,
                notifySharedActivity: remote.notifySharedActivity
            )
        }
        syncUnreadBadgeCount()
        await syncPushRegistration()
        guard !boundAccount.isDisposed, accountSession.snapshot.accountEpoch == capturedEpoch else { return }
        syncLiveActivity()
    }

    /// Optimistically toggles shared/collaborator notifications and syncs `PUT /push/preferences`.
    /// Silently degrades on 404/405 and rolls back on real errors (dropping stale rollbacks after account switch).
    public func setNotifySharedActivity(_ enabled: Bool) async {
        let previous = snapshot.notifySharedActivity
        currentAccountConfigView(for: accountSession.currentAccountScope)
            .set(ClientConfigKeys.notificationsSharedActivity, enabled)
        mutateAndPublish { $0.with(notifySharedActivity: enabled) }
        syncUnreadBadgeCount()
        syncLiveActivity()

        guard accountSession.snapshot.isSignedIn,
              let boundAccount = accountSession.currentAccountScope,
              !boundAccount.isDisposed
        else { return }
        let capturedEpoch = accountSession.snapshot.accountEpoch

        mutateAndPublish { $0.with(prefsSaving: true) }
        defer {
            if !boundAccount.isDisposed && accountSession.snapshot.accountEpoch == capturedEpoch {
                mutateAndPublish { $0.with(prefsSaving: false) }
            }
        }
        do {
            if let remote = try await auth.updatePushPreferences(
                PutPushPreferencesRequest(notifySharedActivity: enabled)
            ) {
                guard !boundAccount.isDisposed, accountSession.snapshot.accountEpoch == capturedEpoch else { return }
                currentAccountConfigView(for: boundAccount)
                    .set(ClientConfigKeys.notificationsSharedActivity, remote.notifySharedActivity)
                if snapshot.notifySharedActivity != remote.notifySharedActivity {
                    mutateAndPublish { $0.with(notifySharedActivity: remote.notifySharedActivity) }
                    syncUnreadBadgeCount()
                    syncLiveActivity()
                }
            }
            guard !boundAccount.isDisposed, accountSession.snapshot.accountEpoch == capturedEpoch else { return }
            emitPushToStartSync(force: false)
        } catch {
            guard !boundAccount.isDisposed, accountSession.snapshot.accountEpoch == capturedEpoch else { return }
            currentAccountConfigView(for: boundAccount)
                .set(ClientConfigKeys.notificationsSharedActivity, previous)
            mutateAndPublish { $0.with(notifySharedActivity: previous) }
            syncUnreadBadgeCount()
            syncLiveActivity()
            emitEvent(.toastMessage(message: "无法同步共享通知偏好，请检查网络后重试", tone: "error"))
        }
    }

    public func schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest? = nil) {
        syncLiveActivity()
        guard accountSession.snapshot.isSignedIn,
              let boundAccount = accountSession.currentAccountScope,
              !boundAccount.isDisposed
        else { return }
        let capturedEpoch = accountSession.snapshot.accountEpoch
        launchOn(boundAccount) {
            if let accountPatch {
                _ = try? await self.auth.updatePushPreferences(accountPatch)
            }
            guard !boundAccount.isDisposed,
                  self.accountSession.snapshot.isSignedIn,
                  self.accountSession.snapshot.accountEpoch == capturedEpoch
            else { return }
            if self.snapshot.pushEnabled {
                await self.syncPushRegistration()
            } else {
                self.emitPushToStartSync(force: false)
            }
        }
    }

    // MARK: - Push Token Registration (APNs + JPush Dual Channel)

    public func handleAPNsDeviceToken(_ tokenData: Data) async {
        await pushCoordinator.setAPNsDeviceToken(tokenData)
        await syncPushRegistration()
    }

    public func handleAPNsHexToken(_ hexToken: String) async {
        await pushCoordinator.setAPNsHexToken(hexToken)
        await syncPushRegistration()
    }

    public func handleJPushRegistrationID(_ registrationID: String) async {
        await pushCoordinator.setJPushRegistrationID(registrationID)
        await syncPushRegistration()
    }

    public func handlePushTokenUpdate(_ update: PushTokenUpdate) async {
        guard !appScope.isDisposed else { return }
        switch update.provider {
        case .apns: await handleAPNsHexToken(update.token)
        case .jpush: await handleJPushRegistrationID(update.token)
        case .hmsPush, .fcm, .custom: break
        }
    }

    public func unregisterPushIfSignedIn() async {
        let status = accountSession.snapshot.status
        guard status == .signedIn || status == .cloudPending,
              let cid = try? await auth.clientID()
        else { return }
        await pushCoordinator.unregister(clientID: cid)
    }

    public func requestLocalPermissionIfEnabled() {
        if snapshot.pushEnabled { emitEvent(.ensureLocalPermission) }
    }

    public func syncPushRegistration(ensureSystemPermission: Bool = false) async {
        guard !isSuspended() else { return }
        let snap = snapshot
        guard accountSession.snapshot.isSignedIn,
              let boundAccount = accountSession.currentAccountScope,
              !boundAccount.isDisposed,
              let cid = try? await auth.clientID()
        else {
            if ensureSystemPermission && accountSession.snapshot.isLanMode && snap.pushEnabled {
                emitEvent(.ensureLocalPermission)
            }
            return
        }
        let capturedEpoch = accountSession.snapshot.accountEpoch
        let nextState = await pushCoordinator.syncRegistration(
            clientID: cid,
            enabledByUser: snap.pushEnabled,
            preferences: currentMobilePushTokenPreferences()
        )
        guard !boundAccount.isDisposed,
              accountSession.snapshot.isSignedIn,
              accountSession.snapshot.accountEpoch == capturedEpoch
        else { return }

        mutateAndPublish { $0.with(pushState: nextState) }

        let latestSnap = snapshot
        if latestSnap.pushEnabled && nextState.activeRoute != .disabled {
            let shouldEmit = lock.withLock { () -> Bool in
                guard !hasRecordedPushTelemetryThisSession else { return false }
                hasRecordedPushTelemetryThisSession = true
                return true
            }
            if shouldEmit { emitEvent(.featureUsed(feature: "push_notifications")) }
        } else if nextState.lastError != nil {
            emitEvent(.clientError(module: "push", errorCode: "network"))
        }

        if ensureSystemPermission,
           accountSession.snapshot.isSignedIn,
           latestSnap.pushEnabled,
           nextState.activeRoute != .disabled
        {
            emitEvent(.ensurePushPermission(route: nextState.activeRoute))
        }
        emitPushToStartSync(force: false)
    }

    public func emitPushToStartSync(force: Bool = false) {
        let s = snapshot
        emitEvent(.syncPushToStart(
            force: force,
            isSignedIn: accountSession.snapshot.isSignedIn,
            liveActivitiesEnabled: s.liveActivitiesEnabled,
            pushToStartEnabled: s.liveActivityPushToStartEnabled,
            serverSupportsPushToStart: s.pushState.liveActivityPushToStartEnabled,
            alertPreferences: currentLiveActivityAlertPreferences(),
            accountID: currentPushAccountID()
        ))
    }

    // MARK: - Manual Interrupts, Watch Seeding, Unread Badge, & Live Alert Evaluation

    public func markSessionInterrupted(deviceID: String, sessionID: String) {
        lock.withLock { interruptTracker.markInterrupted(deviceID: deviceID, sessionID: sessionID) }
    }

    public func clearSessionInterrupted(deviceID: String, sessionID: String) {
        lock.withLock { interruptTracker.clear(deviceID: deviceID, sessionID: sessionID) }
    }

    public func isSessionManuallyInterrupted(deviceID: String, sessionID: String) -> Bool {
        lock.withLock { interruptTracker.isRecentlyInterrupted(deviceID: deviceID, sessionID: sessionID) }
    }

    public func seedObservedSessionStates(_ sessions: [MergedSessionItem], deviceID: String? = nil) {
        lock.withLock {
            for session in sessions { sessionNotificationTracker.seedSession(session, deviceIDOverride: deviceID) }
        }
    }

    public func seedForkedOrCreatedSession(
        _ session: MergedSessionItem,
        inheritedFrom parentSessionID: String? = nil
    ) {
        lock.withLock {
            let inherited = parentSessionID.map {
                sessionNotificationTracker.seenIDs(deviceID: session.deviceID, sessionID: $0)
            } ?? []
            sessionNotificationTracker.seedSession(session, inheritedSeenIDs: inherited)
        }
    }

    public func removeObservedSessionState(deviceID: String, sessionID: String) {
        lock.withLock { sessionNotificationTracker.removeSession(deviceID: deviceID, sessionID: sessionID) }
    }

    public func removeDeviceNotificationState(deviceID: String) {
        lock.withLock { sessionNotificationTracker.removeDevice(deviceID) }
    }

    public func syncUnreadBadgeCount() {
        guard !appScope.isDisposed else { return }
        let devices = lanTopology.snapshot.unifiedDevices
        let sessions = workspaceSyncEngine.snapshot.mergedSessions
        let sharedDeviceIDs = Set(devices.filter(\.isShared).map(\.id))
        let s = snapshot
        let userID = lock.withLock { currentUserIDState }
        let count = SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: sessions,
            sharedDeviceIDs: sharedDeviceIDs,
            currentUserID: userID,
            notifyEnabled: accountSession.snapshot.hasActiveWorkspace && s.pushEnabled,
            notifySharedActivity: s.notifySharedActivity
        )
        let shouldPublish = lock.withLock { () -> Bool in
            guard lastPublishedBadgeCount != count else { return false }
            lastPublishedBadgeCount = count
            return true
        }
        guard shouldPublish else { return }
        launchOn(appScope) {
            await self.notificationService.setBadgeCount(count)
        }
    }

    @discardableResult
    public func evaluateLiveSessionUpsert(deviceID: String, session: MergedSessionItem) -> Bool {
        let transitions = lock.withLock {
            sessionNotificationTracker.evaluateUpsert(deviceID: deviceID, session: session)
        }
        guard !transitions.isEmpty else { return false }

        let dev = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
        let userID = lock.withLock { currentUserIDState }
        let isSharedActivity = SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: dev?.isShared == true,
            lastActorRole: session.lastActorRole,
            lastActorUserID: session.lastActorUserID,
            currentUserID: userID
        )
        if isSharedActivity && !snapshot.notifySharedActivity { return false }

        let localEncrypted = shouldRedactLocalNotification(for: deviceID)
        let deviceName = resolveDeviceDisplayName(deviceID: deviceID)
        let agentDisplay = Self.agentDisplayName(for: session.agent)
        let resolvedColor = NotificationDeviceColor.resolve(deviceID: deviceID, customColorID: dev?.color)?.rawValue
        let sessionLabel = session.title.trimmingCharacters(in: .whitespacesAndNewlines)

        let validAlerts: [SessionTransitionAlert] = transitions.filter { alert in
            let locallyInterrupted: Bool = (alert.kind == .complete || alert.kind == .error)
                ? lock.withLock { interruptTracker.consumeIfRecent(deviceID: deviceID, sessionID: session.id) }
                : false
            return !SessionNotificationPolicy.shouldSuppressManualInterrupt(
                kind: alert.kind,
                locallyInterrupted: locallyInterrupted,
                lastInterruptedAt: session.lastInterruptedAt
            )
        }
        guard !validAlerts.isEmpty else { return false }

        let explicitIslandAlerts: [LiveActivityExplicitInteractionAlert] = validAlerts.compactMap { alert in
            guard alert.kind == .approval || alert.kind == .question else { return nil }
            return LiveActivityExplicitInteractionAlert(
                deviceID: deviceID,
                sessionID: session.id,
                deviceName: deviceName,
                title: sessionLabel.isEmpty ? agentDisplay : sessionLabel,
                detail: alert.interactionTitle,
                kind: alert.kind,
                encrypted: localEncrypted,
                eventID: alert.eventID
            )
        }
        let viewingTarget = isViewingTarget(deviceID: deviceID, sessionID: session.id, encrypted: false)
        let prefs = currentSessionNotificationPreferences()

        launchOn(appScope) {
            await self.syncLiveActivityNow(explicitInteractionAlerts: explicitIslandAlerts)
            let isForeground = self.isAppForegrounded()
            let islandCheck = self.lock.withLock { self.islandAlertCheckHandler }
            let liveEnabled = self.snapshot.liveActivitiesEnabled

            for alert in validAlerts {
                guard SessionNotificationPolicy.shouldDeliver(
                    kind: alert.kind,
                    prefs: prefs,
                    isSharedActivity: isSharedActivity,
                    isAppForeground: isForeground,
                    isViewingTarget: viewingTarget
                ) else { continue }

                if liveEnabled,
                   let islandCheck,
                   await islandCheck(deviceID, localEncrypted ? nil : session.id, localEncrypted, alert.kind)
                { continue }

                let title: String = switch alert.kind {
                case .approval: "等待审批"
                case .question: "Agent 提问"
                case .complete: "回复已完成"
                case .error: "运行出错"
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
                    sessionID: localEncrypted ? nil : session.id,
                    eventType: alert.kind.pushEventType,
                    title: title,
                    body: bodySubject
                )
                let event = LocalNotificationEvent(
                    eventID: alert.eventID,
                    dedupFallbackKey: legacyKey,
                    deviceID: deviceID,
                    deviceName: deviceName,
                    deviceColor: resolvedColor,
                    sessionID: localEncrypted ? nil : session.id,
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
                    playSound: SessionNotificationPolicy.shouldPlaySound(kind: alert.kind, prefs: prefs),
                    forceForegroundBanner: false
                )
                _ = await self.notificationService.deliverLocal(event)
            }
        }
        return true
    }

    public func syncLiveActivity(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) {
        guard accountSession.snapshot.hasActiveWorkspace else { return }
        launchOn(appScope) {
            await self.syncLiveActivityNow(explicitInteractionAlerts: explicitInteractionAlerts)
        }
    }

    public func syncLiveActivityNow(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) async {
        guard accountSession.snapshot.hasActiveWorkspace else { return }
        if !snapshot.liveActivitiesEnabled {
            _ = await notificationService.dismissLiveActivity(keepForegroundNotification: false, hasActiveTerminal: false)
            return
        }
        let state = LiveActivitySyncState(
            enabled: true,
            activeSessionCount: workspaceSyncEngine.snapshot.mergedSessions.count,
            explicitInteractionAlerts: explicitInteractionAlerts
        )
        _ = await notificationService.syncLiveActivity(state)
    }

    // MARK: - Internal Helpers

    private func handleWorkspaceSyncEvent(_ event: WorkspaceSyncEvent) {
        guard !appScope.isDisposed else { return }
        switch event {
        case .sessionWatchEventReceived(let deviceID, let watchEvent, let stateChanged):
            var didSyncLive = false
            switch watchEvent.type {
            case "session_upsert":
                if let session = watchEvent.session {
                    didSyncLive = evaluateLiveSessionUpsert(
                        deviceID: deviceID,
                        session: MergedSessionItem(aapSession: session, deviceID: deviceID)
                    )
                }
            case "session_deleted", "session_delete":
                if let sessionID = watchEvent.sessionID {
                    removeObservedSessionState(deviceID: deviceID, sessionID: sessionID)
                }
            default: break
            }
            if stateChanged && !didSyncLive { syncLiveActivity() }
        case .sessionsHydrated(let deviceID, let sessions):
            seedObservedSessionStates(sessions, deviceID: deviceID)
        case .deviceRemoved(let deviceID, _):
            removeDeviceNotificationState(deviceID: deviceID)
        case .lanDevicesRemoved(let removedIDs):
            for id in removedIDs { removeDeviceNotificationState(deviceID: id) }
        case .liveActivitySyncRequested:
            syncLiveActivity()
        case .deviceEncryptedModeConfirmed, .deviceAppearanceChanged,
             .activeConversationClosed, .relayedPeersRefreshRequested,
             .connectivityEpochBumped, .trustStateChanged:
            break
        }
    }

    private func currentAccountConfigView(for scope: Scope?) -> any LocalConfigDomain {
        if let cached = lock.withLock({ activeAccountConfigRef }) { return cached }
        if let scope, let mounted = scope.get(DomainKeys.localConfig) { return mounted }
        return localConfig
    }

    private func currentPushAccountID() -> String? {
        guard accountSession.snapshot.isSignedIn else { return nil }
        let (server, uid) = lock.withLock {
            (
                currentServerURLState.trimmingCharacters(in: .whitespacesAndNewlines),
                currentUserIDState?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            )
        }
        return (server.isEmpty && uid.isEmpty) ? nil : "\(server)|\(uid)"
    }

    private func isSuspended() -> Bool { lock.withLock { suspendedState } }

    private func isAppForegrounded() -> Bool {
        if let override = lock.withLock({ foregroundOverrideState }) { return override }
        return appRuntime.snapshot.isForeground
    }

    private func resolveDeviceDisplayName(deviceID: String) -> String {
        let dev = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
        let info = workspaceSyncEngine.snapshot.deviceInfoByID[deviceID]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName: info?.settings.deviceName,
            deviceName: dev?.name,
            statusName: info?.deviceName,
            hostname: info?.hostname,
            deviceID: deviceID
        )
    }

    private func mutateAndPublish(_ transform: (NotificationPolicySnapshot) -> NotificationPolicySnapshot) {
        let next = lock.withLock { () -> NotificationPolicySnapshot in
            revisionCounter &+= 1
            let updated = transform(currentSnapshot).withRevision(revisionCounter)
            currentSnapshot = updated
            return updated
        }
        snapshotHub.emit(next)
    }

    private func emitEvent(_ event: NotificationPolicyEvent) { eventHub.emit(event) }

    private func launchOn(_ scope: Scope, _ operation: @escaping @Sendable () async -> Void) {
        guard !scope.isDisposed else { return }
        _ = try? scope.launch { await operation() }
    }

    public static func agentDisplayName(for agent: String) -> String {
        let id = agent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch id {
        case "claude", "claude-code", "claudecode": return "Claude Code"
        case "codebuddy", "codebuddy-code", "codebuddycode", "cbc": return "CodeBuddy"
        case "codex": return "Codex"
        case "antigravity", "agy": return "Antigravity"
        case "dsh", "deepseek", "deepseek-harness", "deepseekharness": return "DeepSeek Harness"
        case "copilot": return "GitHub Copilot"
        case "cursor": return "Cursor"
        case "devin": return "Devin"
        case "droid": return "Factory Droid"
        case "goose": return "Goose"
        case "grok": return "Grok"
        case "junie": return "Junie"
        case "kilo": return "Kilo Code"
        case "kimi": return "Kimi"
        case "minimax", "mcode": return "MiniMax"
        case "omp", "oh-my-pi", "ohmypi": return "Oh My Pi"
        case "opencode": return "OpenCode"
        case "pi": return "Pi"
        case "qoder", "qodercli", "qoder-cli": return "Qoder"
        case "qwen": return "Qwen Code"
        case "amp": return "Amp"
        case "auggie": return "Auggie"
        case "dirac": return "Dirac"
        case "vibe": return "Mistral Vibe"
        case "vtcode": return "VT Code"
        case "workbuddy", "wb": return "WorkBuddy"
        default: return agent.isEmpty ? "Agent" : agent
        }
    }
}
