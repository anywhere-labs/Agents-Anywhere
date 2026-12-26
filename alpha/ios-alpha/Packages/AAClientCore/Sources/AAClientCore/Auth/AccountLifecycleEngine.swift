// Pure Core `AccountLifecycleEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
//
// 1:1 symmetric with Android `:core/auth/AccountLifecycleEngine.kt`.
//
// Guarantees:
// - Zero UIKit / SwiftUI / raw `Task {}` usage; runs 100% headlessly with Fake Layer 2 drivers.
// - Single authoritative orchestrator for cold-start session restore, cloud auth entrypoints,
//   LAN-only workbench transitions, sign-out & out-of-band HTTP 401 teardown, account-scoped
//   resource binding (`AppKernel.bindAccountResources`), `webOrigin` probing, Help Center URL
//   resolution, and throttled `/auth/me` profile refreshes.
// - Broadcasts immutable snapshots & typed lifecycle events via shared Layer 1 `ScopedSnapshotHub`.

import Foundation

/// Authoritative immutable snapshot emitted by `AccountLifecycleEngine` via `ScopedSnapshotHub`.
public struct AccountLifecycleEngineSnapshot: Sendable, Equatable {
    public let lifecycle: AccountLifecycleSnapshot
    public let currentUser: UserView?
    public let hasResolvedAuth: Bool
    public let serverURL: String
    public let serverWebOrigin: String?
    public let activeAccountScopeKey: String?
    public let authSessionEpoch: UInt64
    public let revision: UInt64

    public init(
        lifecycle: AccountLifecycleSnapshot = AccountLifecycleSnapshot(
            status: .signedOut,
            accountEpoch: 0,
            accountScopeKey: nil,
            accessExpiresAtMs: nil,
            refreshInFlight: false
        ),
        currentUser: UserView? = nil,
        hasResolvedAuth: Bool = false,
        serverURL: String = "",
        serverWebOrigin: String? = nil,
        activeAccountScopeKey: String? = nil,
        authSessionEpoch: UInt64 = 0,
        revision: UInt64 = 0
    ) {
        self.lifecycle = lifecycle
        self.currentUser = currentUser
        self.hasResolvedAuth = hasResolvedAuth
        self.serverURL = serverURL
        self.serverWebOrigin = serverWebOrigin
        self.activeAccountScopeKey = activeAccountScopeKey
        self.authSessionEpoch = authSessionEpoch
        self.revision = revision
    }

    public var isSignedIn: Bool { lifecycle.isSignedIn }
    public var isCloudPending: Bool { lifecycle.isCloudPending }
    public var isLanMode: Bool { lifecycle.isLanMode }
    public var hasActiveWorkspace: Bool { lifecycle.hasActiveWorkspace }
}

/// Typed shell-facing lifecycle events emitted by `AccountLifecycleEngine` (zero reverse Host protocol).
public enum AccountLifecycleEvent: Sendable {
    case enteredSignedIn(accountScope: Scope, user: UserView?, resources: BoundAccountResources)
    case enteredLan(accountScope: Scope, resources: BoundAccountResources)
    case enteredCloudPending(accountScope: Scope)
    case enteredSignedOut(unauthorized: Bool)
    case accountConfigUpdated(sharedDeviceColors: [String: String])
    case clearUiOverlays
    case webOriginResolved(serverURL: String, webOrigin: String?)
    case toastMessage(message: String, tone: String)
}

public final class AccountLifecycleEngine: @unchecked Sendable {
    public static let profileSyncMinIntervalMs: Int64 = 60_000
    public static let lanCacheScopeKey = "lan-local"

    private let appScope: Scope
    private let accountSession: AccountSessionService
    private let auth: AuthSession
    private let control: ControlPlaneClient
    private let tunnels: DeviceTunnelPool
    private let trustStore: TrustStore
    private let localConfig: LocalConfigService
    private let lanTopology: LanTopologyEngine
    private let workspaceSyncEngine: WorkspaceSyncEngine
    private let notificationService: any NotificationService
    private let notificationEngine: NotificationPolicyEngine
    private let httpService: any HttpService
    private let clock: any ClockService
    private let bindAccountResourcesHandler: @Sendable (_ accountID: String?, _ accountScopeKey: String, _ accountScope: Scope) -> BoundAccountResources
    private let bindAccountConfigHandler: @Sendable (_ accountID: String, _ accountScope: Scope) -> any LocalConfigDomain
    private let unbindAccountConfigHandler: @Sendable () -> Void

    private let lock = NSLock()
    private var currentSnapshot: AccountLifecycleEngineSnapshot
    private var revisionCounter: UInt64 = 0
    private var lastHandledLifecycleEpoch: Int64 = 0
    private var suspendedState = false
    private var probedWebOriginServerURL: String?
    private var lastProfileSyncAtMs: Int64 = 0
    private var activeBoundCache: LocalCache?

    private let snapshotHub: ScopedSnapshotHub<AccountLifecycleEngineSnapshot>
    private let eventHub: ScopedSnapshotHub<AccountLifecycleEvent>

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        auth: AuthSession,
        control: ControlPlaneClient,
        tunnels: DeviceTunnelPool,
        trustStore: TrustStore,
        localConfig: LocalConfigService,
        lanTopology: LanTopologyEngine,
        workspaceSyncEngine: WorkspaceSyncEngine,
        notificationService: any NotificationService,
        notificationEngine: NotificationPolicyEngine,
        httpService: any HttpService,
        clock: any ClockService,
        bindAccountResources: @escaping @Sendable (_ accountID: String?, _ accountScopeKey: String, _ accountScope: Scope) -> BoundAccountResources,
        bindAccountConfig: @escaping @Sendable (_ accountID: String, _ accountScope: Scope) -> any LocalConfigDomain,
        unbindAccountConfig: @escaping @Sendable () -> Void
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.auth = auth
        self.control = control
        self.tunnels = tunnels
        self.trustStore = trustStore
        self.localConfig = localConfig
        self.lanTopology = lanTopology
        self.workspaceSyncEngine = workspaceSyncEngine
        self.notificationService = notificationService
        self.notificationEngine = notificationEngine
        self.httpService = httpService
        self.clock = clock
        self.bindAccountResourcesHandler = bindAccountResources
        self.bindAccountConfigHandler = bindAccountConfig
        self.unbindAccountConfigHandler = unbindAccountConfig

        let initialServerURL = localConfig.get(ClientConfigKeys.connectionServerURL)
        let initialWebOrigin = localConfig.get(ClientConfigKeys.connectionWebOrigin)
        self.currentSnapshot = AccountLifecycleEngineSnapshot(
            lifecycle: accountSession.snapshot,
            currentUser: nil,
            hasResolvedAuth: false,
            serverURL: initialServerURL,
            serverWebOrigin: initialWebOrigin,
            activeAccountScopeKey: accountSession.snapshot.accountScopeKey,
            authSessionEpoch: 0,
            revision: 0
        )
        self.snapshotHub = ScopedSnapshotHub<AccountLifecycleEngineSnapshot>(revisionOf: { $0.revision })
        self.eventHub = ScopedSnapshotHub<AccountLifecycleEvent>()

        let disposer = accountSession.onAccountScopeChanged { [weak self] transition in
            self?.handleAccountSessionTransition(transition)
        }
        let snapHub = self.snapshotHub
        let evHub = self.eventHub
        _ = appScope.onAbort {
            disposer()
            snapHub.close()
            evHub.close()
        }
    }

    // MARK: - Snapshot & Event Observation

    public var snapshot: AccountLifecycleEngineSnapshot {
        lock.withLock { currentSnapshot }
    }

    public var activeWatcherCount: Int {
        snapshotHub.activeCount + eventHub.activeCount
    }

    @discardableResult
    public func watch(
        scope: Scope,
        emitCurrent: Bool = true,
        onChange: @escaping @Sendable (AccountLifecycleEngineSnapshot) -> Void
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
        onEvent: @escaping @Sendable (AccountLifecycleEvent) -> Void
    ) -> Disposable {
        eventHub.watch(scope: scope, initialValue: nil, callback: onEvent)
    }

    public func setSuspended(_ suspended: Bool) {
        lock.withLock { suspendedState = suspended }
    }

    public func updateCurrentUser(_ user: UserView?) {
        mutateAndPublish { $0.with(currentUser: .some(user)) }
        notificationEngine.updateAccountIdentity(userID: user?.id, serverURL: snapshot.serverURL)
    }

    // MARK: - Cold-Start Restore & Cloud Auth Entrypoints

    public func bootstrap(skipRestore: Bool = false) async {
        defer { markAuthResolved() }
        if skipRestore { return }

        let hasPersistedCloud = await auth.isSignedIn
        let persistedLanFlag = localConfig.get(ClientConfigKeys.connectionLanOnlyMode)
        var shouldRestoreLan = false
        if !hasPersistedCloud && persistedLanFlag {
            _ = await lanTopology.hydratePersistedPeers()
            shouldRestoreLan = !lanTopology.snapshot.lanDirectDevices.isEmpty
            if !shouldRestoreLan {
                localConfig.set(ClientConfigKeys.connectionLanOnlyMode, false)
            }
        }

        let restored = await accountSession.restorePersistedSession(
            lanWorkbenchPersisted: shouldRestoreLan
        )
        applyLifecycleTransition(restored, action: nil)

        switch restored.status {
        case .signedIn:
            let user = await auth.user
            let server = await auth.serverURL?.absoluteString ?? snapshot.serverURL
            mutateAndPublish { prev in
                prev.with(
                    currentUser: .some(user),
                    hasResolvedAuth: true,
                    serverURL: server
                )
            }
            notificationEngine.updateAccountIdentity(userID: user?.id, serverURL: server)
            await tunnels.setClientUserName(user?.displayName)
            await startConnectedSession(boundAccount: accountSession.currentAccountScope)
        case .lan:
            markAuthResolved()
            await startLanOnlySession(boundAccount: accountSession.currentAccountScope)
        case .cloudPending, .signedOut:
            let user = await auth.user
            let server = await auth.serverURL?.absoluteString ?? snapshot.serverURL
            mutateAndPublish { prev in
                prev.with(
                    currentUser: .some(user),
                    hasResolvedAuth: true,
                    serverURL: server
                )
            }
            notificationEngine.updateAccountIdentity(userID: user?.id, serverURL: server)
        }
    }

    @discardableResult
    public func signInLocal(
        serverURL: String,
        email: String,
        password: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        setSuspended(false)
        let user = try await accountSession.signInLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            activateImmediately: activateImmediately
        )
        await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
        return user
    }

    @discardableResult
    public func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        setSuspended(false)
        let user = try await accountSession.registerLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken,
            activateImmediately: activateImmediately
        )
        await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
        return user
    }

    @discardableResult
    public func completeOAuth(
        serverURL: String,
        code: String,
        redirectURI: String,
        state: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        setSuspended(false)
        let user = try await accountSession.completeOAuth(
            serverURL: serverURL,
            code: code,
            redirectURI: redirectURI,
            state: state,
            activateImmediately: activateImmediately
        )
        await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
        return user
    }

    @discardableResult
    public func completeTokenLogin(
        serverURL: String,
        response: AuthTokenResponse,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        setSuspended(false)
        let user = try await accountSession.completeTokenLogin(
            serverURL: serverURL,
            response: response,
            activateImmediately: activateImmediately
        )
        await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
        return user
    }

    @discardableResult
    public func enterSignedInWorkspace() async -> AccountLifecycleDecision {
        let decision = await accountSession.enterSignedInWorkspace()
        applyLifecycleTransition(decision.snapshot, action: decision.action)
        guard decision.scopeRotated, decision.snapshot.status == .signedIn else {
            return decision
        }
        if snapshot.currentUser == nil {
            let user = await auth.user
            let server = await auth.serverURL?.absoluteString ?? snapshot.serverURL
            mutateAndPublish { $0.with(currentUser: .some(user), serverURL: server) }
            notificationEngine.updateAccountIdentity(userID: user?.id, serverURL: server)
        }
        await startConnectedSession(boundAccount: accountSession.currentAccountScope)
        return decision
    }

    // MARK: - Connected Cloud & LAN-Only Workspace Entry

    public func startConnectedSession(boundAccount: Scope? = nil) async {
        let activeAccount = boundAccount ?? accountSession.currentAccountScope ?? appScope
        guard accountSession.snapshot.isSignedIn, !activeAccount.isDisposed else { return }

        let user: UserView?
        if let existing = snapshot.currentUser {
            user = existing
        } else {
            user = await auth.user
        }
        if let user, snapshot.currentUser != user {
            mutateAndPublish { $0.with(currentUser: .some(user)) }
        }
        let server = await auth.serverURL?.absoluteString ?? snapshot.serverURL
        notificationEngine.updateAccountIdentity(userID: user?.id, serverURL: server)
        await tunnels.setClientUserName(user?.displayName)
        guard !activeAccount.isDisposed else { return }

        launchOn(activeAccount) {
            await self.refreshCurrentUserInternal(force: false, boundAccount: activeAccount)
        }

        let scopeKey = user?.id ?? accountSession.snapshot.accountScopeKey ?? "cloud"
        let resources = bindAccountResourcesHandler(scopeKey, scopeKey, activeAccount)
        lock.withLock { activeBoundCache = resources.cache }
        let sharedColors = resources.config.get(ClientConfigKeys.workspaceSharedDeviceColors)
        workspaceSyncEngine.setLocalSharedDeviceColors(sharedColors)
        emitEvent(.accountConfigUpdated(sharedDeviceColors: sharedColors))
        emitEvent(.enteredSignedIn(accountScope: activeAccount, user: user, resources: resources))

        let localCache = resources.cache
        launchOn(activeAccount) {
            await localCache.clearConversationSnapshots()
        }
        await workspaceSyncEngine.hydrateOfflineCache(includeCloudDevices: true, boundAccount: activeAccount)
        guard !activeAccount.isDisposed else { return }

        await notificationEngine.syncPushRegistration(ensureSystemPermission: true)
        guard !activeAccount.isDisposed else { return }
        launchOn(activeAccount) {
            await self.notificationEngine.hydratePushPreferences()
        }
        workspaceSyncEngine.startControlPlaneSync()
    }

    @discardableResult
    public func enterLanMode(autoStartSession: Bool = true) async -> AccountLifecycleDecision {
        setSuspended(false)
        let decision = accountSession.enterLanMode()
        applyLifecycleTransition(decision.snapshot, action: decision.action)
        if autoStartSession, decision.snapshot.status == .lan {
            await startLanOnlySession(boundAccount: accountSession.currentAccountScope)
        }
        return decision
    }

    public func startLanOnlySession(boundAccount: Scope? = nil) async {
        let activeAccount = boundAccount ?? accountSession.currentAccountScope ?? appScope
        guard accountSession.snapshot.isLanMode, !activeAccount.isDisposed else { return }

        _ = await lanTopology.hydratePersistedPeers()
        guard !activeAccount.isDisposed else { return }

        let resources = bindAccountResourcesHandler(nil, Self.lanCacheScopeKey, activeAccount)
        lock.withLock { activeBoundCache = resources.cache }
        emitEvent(.enteredLan(accountScope: activeAccount, resources: resources))

        await workspaceSyncEngine.hydrateOfflineCache(includeCloudDevices: false, boundAccount: activeAccount)
        guard !activeAccount.isDisposed else { return }

        notificationEngine.requestLocalPermissionIfEnabled()
        await lanTopology.connectAllDirectPeers(forceRefresh: false)
        guard !activeAccount.isDisposed else { return }
        let lanSnap = lanTopology.snapshot
        for host in lanSnap.lanDirectDevices where lanSnap.lanDirectPresence[host.deviceID] == "online" {
            await workspaceSyncEngine.refreshDeviceMetadata(deviceID: host.deviceID)
            guard !activeAccount.isDisposed else { return }
            await workspaceSyncEngine.refreshEncryptedDeviceSessions(deviceID: host.deviceID)
            guard !activeAccount.isDisposed else { return }
        }
        workspaceSyncEngine.syncDeviceWatchers(forceRebuild: false)
    }

    public func exitLanMode(clearTrust: Bool = true) async {
        setSuspended(false)
        let previousDevices = lanTopology.snapshot.unifiedDevices
        let directIDs = lanTopology.snapshot.lanDirectDevices.map(\.deviceID)
        let boundCache = lock.withLock { activeBoundCache }

        let decision = accountSession.exitLanMode()
        applyLifecycleTransition(decision.snapshot, action: decision.action)

        for dev in previousDevices {
            workspaceSyncEngine.clearDeviceState(deviceID: dev.id)
            await boundCache?.deleteSessionSlice(deviceID: dev.id)
        }
        if clearTrust {
            for id in directIDs {
                try? trustStore.remove(deviceID: id)
            }
        }
        _ = await lanTopology.clearAllDirectPeers()
        workspaceSyncEngine.resetForAccountScopeRotation()
        notificationEngine.resetForSignOut(clearDedup: true)
        lock.withLock { activeBoundCache = nil }
        _ = await notificationService.dismissLiveActivity(keepForegroundNotification: false, hasActiveTerminal: false)
        await notificationService.setBadgeCount(0)
        emitEvent(.enteredSignedOut(unauthorized: false))
        emitEvent(.clearUiOverlays)
    }

    // MARK: - Sign-Out & Out-of-Band 401 Cleanup

    public func signOut() async {
        setSuspended(false)
        await notificationEngine.unregisterPushIfSignedIn()
        await accountSession.signOut()
        await tearDownSignedOutResources(unauthorized: false)
    }

    private func tearDownSignedOutResources(unauthorized: Bool) async {
        if unauthorized && (accountSession.snapshot.isSignedIn || accountSession.snapshot.isCloudPending) {
            return
        }
        await tunnels.setClientUserName(nil)
        await tunnels.closeAll()
        await control.close()
        clearWorkspaceStateForSignOut(unauthorized: unauthorized)
    }

    private func clearWorkspaceStateForSignOut(unauthorized: Bool) {
        localConfig.remove(ClientConfigKeys.connectionWebOrigin)
        lock.withLock {
            probedWebOriginServerURL = nil
            activeBoundCache = nil
            lastProfileSyncAtMs = 0
        }
        _ = lanTopology.resetForScopeRotation()
        workspaceSyncEngine.resetForAccountScopeRotation()
        notificationEngine.resetForSignOut(clearDedup: true)
        mutateAndPublish { prev in
            prev.with(
                currentUser: .some(nil),
                serverWebOrigin: .some(nil),
                activeAccountScopeKey: .some(nil)
            )
        }
        launchOn(appScope) {
            await self.notificationService.setBadgeCount(0)
            _ = await self.notificationService.dismissLiveActivity(
                keepForegroundNotification: false,
                hasActiveTerminal: false
            )
        }
        emitEvent(.enteredSignedOut(unauthorized: unauthorized))
        emitEvent(.clearUiOverlays)
    }

    // MARK: - Web Origin, Help URL, Throttled Profile Sync & Debug Preview

    public func recordServerWebOrigin(serverURL: String, webOrigin: String?) {
        let trimmedServer = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedOrigin = webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedOrigin = (trimmedOrigin?.isEmpty == false) ? trimmedOrigin : nil
        if let normalizedOrigin {
            localConfig.set(ClientConfigKeys.connectionWebOrigin, normalizedOrigin)
        } else {
            localConfig.remove(ClientConfigKeys.connectionWebOrigin)
        }
        lock.withLock {
            if !trimmedServer.isEmpty {
                probedWebOriginServerURL = trimmedServer
            }
        }
        mutateAndPublish { prev in
            prev.with(
                serverURL: trimmedServer.isEmpty ? prev.serverURL : trimmedServer,
                serverWebOrigin: .some(normalizedOrigin)
            )
        }
        emitEvent(.webOriginResolved(serverURL: trimmedServer, webOrigin: normalizedOrigin))
    }

    public func ensureServerWebOriginLoaded(serverURL: String) async {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let alreadyProbed = lock.withLock { probedWebOriginServerURL == trimmed }
        if alreadyProbed { return }
        lock.withLock { probedWebOriginServerURL = trimmed }
        guard let client = try? ControlHTTPClient(serverURLString: trimmed, httpService: httpService) else { return }
        guard let cfg = try? await client.authConfig() else { return }
        let origin = cfg.webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let origin, !origin.isEmpty {
            recordServerWebOrigin(serverURL: trimmed, webOrigin: origin)
        }
    }

    public func resolveHelpCenterURL(slug: String? = nil) -> URL {
        let s = snapshot
        guard let validated = Self.validatedHelpSlug(slug) else {
            return HelpURLResolver.resolveHelpURL(webOrigin: s.serverWebOrigin, serverURL: s.serverURL)
        }
        return HelpURLResolver.resolveHelpURL(
            webOrigin: s.serverWebOrigin,
            serverURL: s.serverURL,
            path: "/help/\(validated)"
        )
    }

    public func syncAccountProfile(force: Bool = false) {
        guard accountSession.snapshot.isSignedIn,
              let boundAccount = accountSession.currentAccountScope,
              !boundAccount.isDisposed
        else { return }
        let nowMs = clock.nowMs()
        let allowed = lock.withLock { () -> Bool in
            if !force && lastProfileSyncAtMs > 0 && nowMs - lastProfileSyncAtMs < Self.profileSyncMinIntervalMs {
                return false
            }
            lastProfileSyncAtMs = nowMs
            return true
        }
        guard allowed else { return }
        launchOn(boundAccount) {
            await self.refreshCurrentUserInternal(force: force, boundAccount: boundAccount)
        }
    }

    public func applyDebugLifecyclePreview(scopeLabel: String) {
        setSuspended(true)
        _ = accountSession.rotateAccountScope(scopeLabel)
    }

    public static func validatedHelpSlug(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        for part in parts {
            guard !part.isEmpty, part.count <= 64,
                  let first = part.first, (first.isASCII && (first.isLowercase || first.isNumber)),
                  part.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") })
            else { return nil }
        }
        return parts.map(String.init).joined(separator: "/")
    }

    // MARK: - Internal Helpers

    private func finalizeAuthenticatedLogin(
        serverURL: String,
        webOrigin: String?,
        user: UserView,
        activateImmediately: Bool
    ) async {
        localConfig.set(ClientConfigKeys.connectionServerURL, serverURL)
        let trimmedWebOrigin = webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedOrigin = (trimmedWebOrigin?.isEmpty == false) ? trimmedWebOrigin : nil
        if let normalizedOrigin {
            localConfig.set(ClientConfigKeys.connectionWebOrigin, normalizedOrigin)
        } else {
            localConfig.remove(ClientConfigKeys.connectionWebOrigin)
        }
        mutateAndPublish { prev in
            prev.with(
                currentUser: .some(user),
                hasResolvedAuth: true,
                serverURL: serverURL,
                serverWebOrigin: .some(normalizedOrigin)
            )
        }
        notificationEngine.updateAccountIdentity(userID: user.id, serverURL: serverURL)
        applyLifecycleTransition(accountSession.snapshot, action: nil)
        await tunnels.setClientUserName(user.displayName)
        if activateImmediately && accountSession.snapshot.isSignedIn {
            await startConnectedSession(boundAccount: accountSession.currentAccountScope)
        }
    }

    private func handleAccountSessionTransition(_ transition: AccountScopeTransition) {
        applyLifecycleTransition(transition.snapshot, action: transition.action)
    }

    private func applyLifecycleTransition(
        _ nextLifecycle: AccountLifecycleSnapshot,
        action: AccountLifecycleAction?
    ) {
        let (shouldProceed, epochAdvanced, isSuspendedNow, currentUserID, currentServer) = lock.withLock {
            () -> (Bool, Bool, Bool, String?, String) in
            guard nextLifecycle.accountEpoch >= lastHandledLifecycleEpoch else {
                return (false, false, suspendedState, currentSnapshot.currentUser?.id, currentSnapshot.serverURL)
            }
            let advanced = nextLifecycle.accountEpoch > lastHandledLifecycleEpoch
            if advanced {
                lastHandledLifecycleEpoch = nextLifecycle.accountEpoch
            }
            return (true, advanced, suspendedState, currentSnapshot.currentUser?.id, currentSnapshot.serverURL)
        }
        guard shouldProceed else { return }

        if !isSuspendedNow {
            localConfig.set(ClientConfigKeys.connectionLanOnlyMode, nextLifecycle.status == .lan)
        }

        let boundConfig = syncAccountConfigBinding(for: nextLifecycle)
        notificationEngine.onAccountLifecycleChanged(
            snapshot: nextLifecycle,
            accountConfig: boundConfig,
            userID: currentUserID,
            serverURL: currentServer
        )

        mutateAndPublish { prev in
            prev.with(
                lifecycle: nextLifecycle,
                activeAccountScopeKey: .some(nextLifecycle.accountScopeKey),
                authSessionEpoch: epochAdvanced ? (prev.authSessionEpoch &+ 1) : prev.authSessionEpoch
            )
        }

        if epochAdvanced && nextLifecycle.status == .cloudPending,
           let pendingScope = accountSession.currentAccountScope
        {
            emitEvent(.enteredCloudPending(accountScope: pendingScope))
        }
        if epochAdvanced && action == .signedOut401 {
            launchOn(appScope) {
                await self.tearDownSignedOutResources(unauthorized: true)
            }
        }
    }

    private func syncAccountConfigBinding(for lifecycle: AccountLifecycleSnapshot) -> (any LocalConfigDomain)? {
        if lifecycle.status == .signedIn,
           let accountKey = lifecycle.accountScopeKey,
           !accountKey.isEmpty,
           let boundScope = accountSession.currentAccountScope,
           !boundScope.isDisposed
        {
            let config: any LocalConfigDomain
            if localConfig.currentAccountID == accountKey, let existing = boundScope.get(DomainKeys.localConfig) {
                config = existing
            } else {
                config = bindAccountConfigHandler(accountKey, boundScope)
            }
            let sharedColors = config.get(ClientConfigKeys.workspaceSharedDeviceColors)
            workspaceSyncEngine.setLocalSharedDeviceColors(sharedColors)
            emitEvent(.accountConfigUpdated(sharedDeviceColors: sharedColors))
            return config
        } else {
            if localConfig.currentAccountID != nil {
                unbindAccountConfigHandler()
            }
            workspaceSyncEngine.setLocalSharedDeviceColors([:])
            emitEvent(.accountConfigUpdated(sharedDeviceColors: [:]))
            return nil
        }
    }

    private func refreshCurrentUserInternal(force: Bool, boundAccount: Scope) async {
        guard !boundAccount.isDisposed else { return }
        if let fresh = try? await auth.refreshCurrentUser(force: force), !boundAccount.isDisposed {
            let server = await auth.serverURL?.absoluteString ?? snapshot.serverURL
            mutateAndPublish { $0.with(currentUser: .some(fresh), serverURL: server) }
            notificationEngine.updateAccountIdentity(userID: fresh.id, serverURL: server)
            await tunnels.setClientUserName(fresh.displayName)
        }
    }

    private func markAuthResolved() {
        guard !snapshot.hasResolvedAuth else { return }
        mutateAndPublish { $0.with(hasResolvedAuth: true) }
    }

    private func mutateAndPublish(_ transform: (AccountLifecycleEngineSnapshot) -> AccountLifecycleEngineSnapshot) {
        let next = lock.withLock { () -> AccountLifecycleEngineSnapshot in
            revisionCounter &+= 1
            let updated = transform(currentSnapshot).withRevision(revisionCounter)
            currentSnapshot = updated
            return updated
        }
        snapshotHub.emit(next)
    }

    private func emitEvent(_ event: AccountLifecycleEvent) {
        eventHub.emit(event)
    }

    private func launchOn(_ scope: Scope, _ operation: @escaping @Sendable () async -> Void) {
        guard !scope.isDisposed else { return }
        _ = try? scope.launch {
            await operation()
        }
    }
}

private extension AccountLifecycleEngineSnapshot {
    func with(
        lifecycle: AccountLifecycleSnapshot? = nil,
        currentUser: UserView?? = nil,
        hasResolvedAuth: Bool? = nil,
        serverURL: String? = nil,
        serverWebOrigin: String?? = nil,
        activeAccountScopeKey: String?? = nil,
        authSessionEpoch: UInt64? = nil
    ) -> AccountLifecycleEngineSnapshot {
        AccountLifecycleEngineSnapshot(
            lifecycle: lifecycle ?? self.lifecycle,
            currentUser: currentUser ?? self.currentUser,
            hasResolvedAuth: hasResolvedAuth ?? self.hasResolvedAuth,
            serverURL: serverURL ?? self.serverURL,
            serverWebOrigin: serverWebOrigin ?? self.serverWebOrigin,
            activeAccountScopeKey: activeAccountScopeKey ?? self.activeAccountScopeKey,
            authSessionEpoch: authSessionEpoch ?? self.authSessionEpoch,
            revision: self.revision
        )
    }

    func withRevision(_ rev: UInt64) -> AccountLifecycleEngineSnapshot {
        AccountLifecycleEngineSnapshot(
            lifecycle: lifecycle,
            currentUser: currentUser,
            hasResolvedAuth: hasResolvedAuth,
            serverURL: serverURL,
            serverWebOrigin: serverWebOrigin,
            activeAccountScopeKey: activeAccountScopeKey,
            authSessionEpoch: authSessionEpoch,
            revision: rev
        )
    }
}
