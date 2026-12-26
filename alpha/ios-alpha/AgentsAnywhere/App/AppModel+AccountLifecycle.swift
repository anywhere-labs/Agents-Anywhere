// AppModel extension owning the single authoritative account lifecycle & authentication entrypoints.
//
// Invariants:
// - All authentication and workspace-mode transitions (`bootstrap`, `signInLocal`, `registerLocal`,
//   `completeOAuth`, `completeTokenLogin`, `enterSignedInWorkspace`, `enterLanWorkbench`,
//   `disconnectLanPrimaryHost`, `signOut`, and out-of-band HTTP 401 revocation) flow through
//   `accountSessionService`.
// - `AppModel.isSignedIn`, `isCloudPending`, `isLanWorkbenchActive`, `isLanOnlyMode`, and
//   `hasActiveWorkspace` are pure read-only properties derived from `accountLifecycle` (synced
//   solely from `accountSessionService.onAccountScopeChanged`).

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    // MARK: - Authoritative Lifecycle Observer

    func installAccountLifecycleObserver() {
        accountLifecycleObserverDisposer?.invokeIfNeeded()
        let disposer = accountSessionService.onAccountScopeChanged { [weak self] transition in
            let apply: @MainActor () -> Void = {
                self?.handleAccountSessionTransition(transition)
            }
            if Thread.isMainThread {
                MainActor.assumeIsolated { apply() }
            } else {
                Task { @MainActor in apply() }
            }
        }
        accountLifecycleObserverDisposer = AccountLifecycleDisposerBox(disposer)
    }

    func handleAccountSessionTransition(_ transition: AccountScopeTransition) {
        applyAccountLifecycleTransition(transition.snapshot, action: transition.action)
    }

    func applyAccountLifecycleTransition(
        _ snapshot: AccountLifecycleSnapshot,
        action: AccountLifecycleAction? = nil
    ) {
        guard snapshot.accountEpoch >= lastHandledLifecycleEpoch else { return }
        let epochAdvanced = snapshot.accountEpoch > lastHandledLifecycleEpoch
        if epochAdvanced {
            lastHandledLifecycleEpoch = snapshot.accountEpoch
            lanPeerScopes.disposeAll()
            authSessionEpoch &+= 1
        }
        self.accountLifecycle = snapshot
        if !isDebugLifecyclePreview {
            localConfigService.set(ClientConfigKeys.connectionLanOnlyMode, snapshot.status == .lan)
        }
        syncAccountConfigBinding(for: snapshot)
        if epochAdvanced && action == .signedOut401 {
            Task { @MainActor [weak self] in
                await self?.cleanupAfterUnauthorizedSignOut()
            }
        }
    }

    private func syncAccountConfigBinding(for snapshot: AccountLifecycleSnapshot) {
        if snapshot.status == .signedIn,
           let accountKey = snapshot.accountScopeKey,
           !accountKey.isEmpty,
           let boundScope = accountSessionService.currentAccountScope,
           !boundScope.isDisposed
        {
            if localConfigService.currentAccountID != accountKey || boundScope.get(DomainKeys.localConfig) == nil {
                let accountConfig = localConfigService.bindAccountScope(accountID: accountKey, accountScope: boundScope)
                localSharedDeviceColors = accountConfig.get(ClientConfigKeys.workspaceSharedDeviceColors)
                isHydratingPushPreferences = true
                notifySharedActivity = accountConfig.get(ClientConfigKeys.notificationsSharedActivity)
                isHydratingPushPreferences = false
            }
        } else {
            if localConfigService.currentAccountID != nil {
                localConfigService.unbindAccountScope()
            }
            if !localSharedDeviceColors.isEmpty {
                localSharedDeviceColors = [:]
            }
            if notifySharedActivity {
                isHydratingPushPreferences = true
                notifySharedActivity = false
                isHydratingPushPreferences = false
            }
        }
    }

    // MARK: - Cold-Start Restore & Cloud Authentication Entrypoints

    func bootstrap() async {
        defer { hasResolvedAuth = true }
        startTelemetryIfNeeded()
        startAppUpdateChecksIfNeeded()
        #if DEBUG
        if await DebugLaunch.apply(to: self) {
            return
        }
        #endif

        let hasPersistedCloud = await auth.isSignedIn
        let persistedLanFlag = localConfigService.get(ClientConfigKeys.connectionLanOnlyMode)
        var shouldRestoreLan = false
        if !hasPersistedCloud && persistedLanFlag {
            await hydratePersistedLanDevices()
            shouldRestoreLan = !lanDirectDevices.isEmpty
            if !shouldRestoreLan {
                localConfigService.set(ClientConfigKeys.connectionLanOnlyMode, false)
            }
        }

        let restored = await accountSessionService.restorePersistedSession(
            lanWorkbenchPersisted: shouldRestoreLan
        )
        applyAccountLifecycleTransition(restored)

        switch restored.status {
        case .signedIn:
            self.currentUser = await auth.user
            if let url = await auth.serverURL {
                self.serverURLText = url.absoluteString
            }
            self.hasResolvedAuth = true
            await tunnels.setClientUserName(currentUser?.displayName)
            await startConnectedSession(boundAccount: accountSessionService.currentAccountScope)
            #if DEBUG
            DebugLaunch.applyPostAuthOptions(to: self)
            #endif
        case .lan:
            self.hasResolvedAuth = true
            await startLanOnlySession(boundAccount: accountSessionService.currentAccountScope)
            #if DEBUG
            DebugLaunch.applyPostAuthOptions(to: self)
            #endif
        case .cloudPending, .signedOut:
            self.currentUser = await auth.user
            if let url = await auth.serverURL {
                self.serverURLText = url.absoluteString
            }
            self.hasResolvedAuth = true
        }
    }

    func signInLocal(
        serverURL: String,
        email: String,
        password: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        isDebugLifecyclePreview = false
        let user = try await accountSessionService.signInLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            activateImmediately: activateImmediately
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        isDebugLifecyclePreview = false
        let user = try await accountSessionService.registerLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken,
            activateImmediately: activateImmediately
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeOAuth(
        serverURL: String,
        code: String,
        redirectURI: String,
        state: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        isDebugLifecyclePreview = false
        let user = try await accountSessionService.completeOAuth(
            serverURL: serverURL,
            code: code,
            redirectURI: redirectURI,
            state: state,
            activateImmediately: activateImmediately
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeTokenLogin(
        serverURL: String,
        response: AuthTokenResponse,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        isDebugLifecyclePreview = false
        let user = try await accountSessionService.completeTokenLogin(
            serverURL: serverURL,
            response: response,
            activateImmediately: activateImmediately
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    /// Transitions from the pre-sign-in `AuthResultView` ("登录成功", `cloud_pending`) into the
    /// live `signed_in` cloud workspace shell via `accountSessionService`.
    func enterSignedInWorkspace() async {
        let decision = await accountSessionService.enterSignedInWorkspace()
        applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
        guard decision.scopeRotated, decision.snapshot.status == .signedIn else { return }
        if self.currentUser == nil {
            self.currentUser = await auth.user
        }
        destination = .newSession()
        await startConnectedSession(boundAccount: accountSessionService.currentAccountScope)
    }

    private func finalizeAuthenticatedLogin(
        serverURL: String,
        webOrigin: String? = nil,
        user: UserView,
        activateImmediately: Bool
    ) async throws {
        localConfigService.set(ClientConfigKeys.connectionServerURL, serverURL)
        self.serverURLText = serverURL
        let trimmedWebOrigin = webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedWebOrigin, !trimmedWebOrigin.isEmpty {
            localConfigService.set(ClientConfigKeys.connectionWebOrigin, trimmedWebOrigin)
            self.serverWebOrigin = trimmedWebOrigin
        } else {
            localConfigService.remove(ClientConfigKeys.connectionWebOrigin)
            self.serverWebOrigin = nil
        }
        self.currentUser = user
        applyAccountLifecycleTransition(accountSessionService.snapshot)
        await tunnels.setClientUserName(user.displayName)
        if activateImmediately && isSignedIn {
            self.destination = .newSession()
            await startConnectedSession(boundAccount: accountSessionService.currentAccountScope)
        }
    }

    // MARK: - Sign-Out & Out-of-Band 401 Cleanup

    func signOut() async {
        isDebugLifecyclePreview = false
        if isSignedIn || isCloudPending, let cid = try? await auth.clientID() {
            await push.unregister(clientID: cid)
        }
        await accountSessionService.signOut()
        await tearDownSignedOutResources()
    }

    private func cleanupAfterUnauthorizedSignOut() async {
        guard !isSignedIn && !isCloudPending else { return }
        await tearDownSignedOutResources()
    }

    private func tearDownSignedOutResources() async {
        await liveActivity.handleSignOut()
        await tunnels.setClientUserName(nil)
        await tunnels.closeAll()
        await control.close()
        clearWorkspaceStateForSignOut()
    }

    private func clearWorkspaceStateForSignOut() {
        self.currentUser = nil
        self.serverWebOrigin = nil
        localConfigService.remove(ClientConfigKeys.connectionWebOrigin)
        self.localSharedDeviceColors = [:]
        self.cloudDevices = []
        self.cloudRelayedPeersByHost = [:]
        self.lanDirectPresence = [:]
        self.lanDirectStatus = [:]
        self.lanRelayedPeersByHost = [:]
        self.lanRelayedPeers = [:]
        self.devices = []
        self.remoteSharedDeviceColors = [:]
        self.merger = SessionMerger()
        self.mergedSessions = []
        self.projectsStore.resetAll()
        self.deviceProjects = [:]
        self.deviceSortModes = [:]
        self.deviceScratchRoots = [:]
        self.deviceInfos = [:]
        self.devicePairedClientsRevision = [:]
        self.deviceUsageSupportedAgents = [:]
        self.deviceAgents = [:]
        self.revokedRepairPrompt = nil
        self.normalModeFallbackPromptDeviceID = nil
        self.dismissedNormalFallbackDeviceIDs = []
        self.trustRevision &+= 1
        self.deviceAgentMetadataLoaded = []
        self.subscriptionUsageStore.clearAll()
        self.interruptTracker.removeAll()
        self.sessionNotificationTracker.removeAll()
        self.notificationDedup.removeAll()
        self.lastPublishedBadgeCount = nil
        self.hasRecordedPushTelemetryThisSession = false
        let notifService = (try? appScope.require(PeripheralKeys.notification)) ?? notificationService
        _ = try? appScope.launch {
            await notifService.setBadgeCount(0)
        }
        self.destination = .newSession()
        self.devicesLoaded = false
        self.devicesError = nil
    }

    #if DEBUG
    func applyDebugLifecyclePreview(scopeLabel: String) {
        isDebugLifecyclePreview = true
        _ = accountSessionService.rotateAccountScope(scopeLabel)
    }
    #endif
}

final class AccountLifecycleDisposerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var disposer: Disposable?

    init(_ disposer: @escaping Disposable) {
        self.disposer = disposer
    }

    func invokeIfNeeded() {
        let fn = lock.withLock { () -> Disposable? in
            let current = disposer
            disposer = nil
            return current
        }
        fn?()
    }
}
