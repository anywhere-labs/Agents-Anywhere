import Foundation
import MeshCall
import Observation

public final class AccountScopeObserverEntry: @unchecked Sendable {
    public let ownerID: ObjectIdentifier
    public weak var owner: AnyObject?
    public let handler: @MainActor (Scope) -> Void
    private let lock = NSLock()
    private var disposer: Disposable?

    public init(owner: AnyObject, handler: @escaping @MainActor (Scope) -> Void) {
        self.ownerID = ObjectIdentifier(owner)
        self.owner = owner
        self.handler = handler
    }

    public func setDisposer(_ disposer: @escaping Disposable) { lock.withLock { self.disposer = disposer } }
    public func dispose() {
        let fn = lock.withLock { () -> Disposable? in let current = disposer; disposer = nil; return current }
        fn?()
    }
}

/// Pure UI reactive projection Store for account lifecycle, LAN/cloud device topology, workspace
/// sessions/projects, device trust/sharing, and subscription usage.
///
/// 1:1 symmetric with Android `stores/WorkspaceStore.kt`.
/// LAN cascade actions live in `WorkspaceStore+LanActions.swift`; device trust, sharing, and
/// anti-downgrade actions live in `WorkspaceStore+DeviceTrust.swift`.
@MainActor
@Observable
public final class WorkspaceStore {
    @ObservationIgnored public let kernel: AppKernel
    @ObservationIgnored public let subscriptionUsageStore: SubscriptionUsageStore
    @ObservationIgnored let pickerUsagePrefix: String
    @ObservationIgnored private var attached = false
    @ObservationIgnored private var accountScopeObserverEntries: [AccountScopeObserverEntry] = []
    @ObservationIgnored var revokingDeviceIDs: Set<String> = []
    @ObservationIgnored public var workspaceSyncRevision: UInt64 = 0

    @ObservationIgnored public private(set) var devicesRevision: UInt64 = 0
    @ObservationIgnored public private(set) var sessionsRevision: UInt64 = 0
    @ObservationIgnored public private(set) var projectsRevision: UInt64 = 0
    @ObservationIgnored public private(set) var scratchRootsRevision: UInt64 = 0
    @ObservationIgnored public private(set) var deviceInfosRevision: UInt64 = 0
    @ObservationIgnored public private(set) var deviceAgentsRevision: UInt64 = 0
    @ObservationIgnored private var cachedVisibleSessionsKey: (UInt64, UInt64, UInt64)?
    @ObservationIgnored private var cachedVisibleSessions: [MergedSessionItem] = []

    @ObservationIgnored public var isDebugLifecyclePreview = false {
        didSet {
            kernel.workspaceSyncEngine.setSuspended(isDebugLifecyclePreview)
            kernel.lanTopology.setSuspended(isDebugLifecyclePreview)
            kernel.accountLifecycle.setSuspended(isDebugLifecyclePreview)
            kernel.notificationEngine.setSuspended(isDebugLifecyclePreview)
        }
    }
    @ObservationIgnored public var remoteSharedDeviceColors: [String: String?] = [:]

    // ── Platform / Cross-Store Callbacks (all cleared on `kernel.appScope` dispose) ──
    @ObservationIgnored public var onAccountLifecycleEvent: ((AccountLifecycleEvent) -> Void)?
    @ObservationIgnored public var onRequestLiveActivitySync: (() -> Void)?
    @ObservationIgnored public var onShowToast: ((_ message: String, _ tone: String) -> Void)?
    @ObservationIgnored public var onRevokedRepairPrompt: ((RevokedRepairPrompt) -> Void)?
    @ObservationIgnored public var onClearNormalFallback: ((String) -> Void)?
    @ObservationIgnored public var onResetNavigationForSignOut: (() -> Void)?
    @ObservationIgnored public var onResetDestinationToNewSession: (() -> Void)?
    @ObservationIgnored public var onClearDeviceDestination: ((_ deviceID: String, _ includeNewSession: Bool) -> Void)?
    @ObservationIgnored public var onClearConversationDestination: ((_ deviceID: String, _ sessionID: String) -> Void)?
    @ObservationIgnored public var onBeforeSignOut: (() async -> Void)?
    @ObservationIgnored public var onUnauthorizedSignOut: (() -> Void)?

    // ── Observed Projections ──
    public var accountLifecycleSnapshot: AccountLifecycleEngineSnapshot
    public var cloudDevices: [ListDevicesResponseDeviceRecord] = []
    public var cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:]
    public var lanDirectDevices: [LanDirectDeviceRecord] = []
    public var lanDirectStatus: [String: LanDirectConnectionStatus] = [:]
    public var lanDirectPresence: [String: String] = [:]
    public var lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:]
    public var lanRelayedPeers: [String: LanRelayedDeviceMeta] = [:]
    public var lanRevision: UInt64 = 0
    public var connectivityEpoch: Int = 0
    public var cache: LocalCache?

    public var sortMode: SessionSortMode = .recent { didSet { kernel.workspaceSyncEngine.setGlobalSortMode(sortMode) } }
    public var devices: [ListDevicesResponseDeviceRecord] = [] { didSet { devicesRevision &+= 1 } }
    public var devicesLoaded = false
    public var devicesError: String?
    public var mergedSessions: [MergedSessionItem] = [] { didSet { sessionsRevision &+= 1 } }
    public var deviceProjects: [String: [ProjectsListResponseProjectRecord]] = [:] { didSet { projectsRevision &+= 1 } }
    public var deviceSortModes: [String: SessionSortMode] = [:]
    public var deviceScratchRoots: [String: String] = [:] { didSet { scratchRootsRevision &+= 1 } }
    public var deviceInfos: [String: DeviceWatchEventDeviceInfo] = [:] { didSet { deviceInfosRevision &+= 1 } }
    public var devicePairedClientsRevision: [String: Int] = [:]
    public var deviceUsageSupportedAgents: [String: Set<String>] = [:]
    public var deviceAgents: [String: [AgentsListResponseAgentInfo]] = [:] { didSet { deviceAgentsRevision &+= 1 } }
    public var deviceAgentMetadataLoaded: Set<String> = []
    public var localSharedDeviceColors: [String: String] = [:] {
        didSet { kernel.workspaceSyncEngine.setLocalSharedDeviceColors(localSharedDeviceColors) }
    }
    public var trustRevision: UInt64 = 0
    #if DEBUG
    public var debugDowngradedDeviceID: String? {
        didSet { kernel.workspaceSyncEngine.setDeniedAccessibilityDeviceIDs(debugDowngradedDeviceID.map { [$0] } ?? []) }
    }
    #endif

    public init(
        kernel: AppKernel,
        subscriptionUsageStore: SubscriptionUsageStore? = nil,
        pickerUsagePrefix: String = "ui.picker_usage_expanded."
    ) {
        self.kernel = kernel
        self.subscriptionUsageStore = subscriptionUsageStore ?? kernel.makeSubscriptionUsageStore()
        self.pickerUsagePrefix = pickerUsagePrefix
        self.accountLifecycleSnapshot = kernel.accountLifecycle.snapshot
    }

    // MARK: - Subscription Attachment (`kernel.appScope`)

    public func attach() {
        guard !attached, !kernel.appScope.isDisposed else { return }
        attached = true
        let weakBox = WeakMainActorBox(self)
        let rootScope = kernel.appScope
        let lanTopology = kernel.lanTopology
        let syncEngine = kernel.workspaceSyncEngine

        let dispatchMain: @Sendable (@escaping @MainActor (WorkspaceStore) -> Void) -> Void = { [weak rootScope] body in
            if Thread.isMainThread {
                MainActor.assumeIsolated { if let s = weakBox.value, !s.kernel.appScope.isDisposed { body(s) } }
            } else {
                _ = try? rootScope?.launchMainActor { if let s = weakBox.value, !s.kernel.appScope.isDisposed { body(s) } }
            }
        }

        // 1. Account lifecycle hub
        _ = kernel.accountLifecycle.watch(scope: rootScope, emitCurrent: true) { snap in
            dispatchMain { $0.applyAccountLifecycleSnapshot(snap) }
        }
        _ = kernel.accountLifecycle.watchEvents(scope: rootScope) { event in
            dispatchMain { $0.handleAccountLifecycleEvent(event) }
        }

        // 2. LAN topology hub (strictly weak engine captures — zero `AppKernel` retain cycle)
        lanTopology.setSuspended(isDebugLifecyclePreview)
        lanTopology.setDisplayNameResolver { [weak lanTopology, weak syncEngine] deviceID in
            let dev = lanTopology?.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
            let info = syncEngine?.snapshot.deviceInfoByID[deviceID]
            return DeviceSync.resolveDeviceDisplayName(
                settingsName: info?.settings.deviceName, deviceName: dev?.name,
                statusName: info?.deviceName, hostname: info?.hostname, deviceID: deviceID
            )
        }
        _ = kernel.lanTopology.watch(scope: rootScope, emitCurrent: true) { snap in
            dispatchMain { $0.applyLanTopologySnapshot(snap) }
        }

        // 3. Workspace sync hub
        kernel.workspaceSyncEngine.setSuspended(isDebugLifecyclePreview)
        kernel.workspaceSyncEngine.setLocalSharedDeviceColors(localSharedDeviceColors)
        #if DEBUG
        kernel.workspaceSyncEngine.setDeniedAccessibilityDeviceIDs(debugDowngradedDeviceID.map { [$0] } ?? [])
        #endif
        _ = kernel.workspaceSyncEngine.watch(scope: rootScope, emitCurrent: true) { snap in
            dispatchMain { $0.applyWorkspaceSyncSnapshot(snap) }
        }
        _ = kernel.workspaceSyncEngine.watchEvents(scope: rootScope) { event in
            dispatchMain { $0.handleWorkspaceSyncEvent(event) }
        }

        // 4. Release custom resolver, account-scope observers, and cross-store callbacks on dispose.
        _ = rootScope.effect { [weak lanTopology] in
            lanTopology?.setDisplayNameResolver(nil)
            await MainActor.run { weakBox.value?.clearObserversOnDispose() }
        }
    }

    private func clearObserversOnDispose() {
        for entry in accountScopeObserverEntries { entry.dispose() }
        accountScopeObserverEntries.removeAll()
        onAccountLifecycleEvent = nil; onRequestLiveActivitySync = nil; onShowToast = nil
        onRevokedRepairPrompt = nil; onClearNormalFallback = nil; onResetNavigationForSignOut = nil
        onResetDestinationToNewSession = nil; onClearDeviceDestination = nil; onClearConversationDestination = nil
        onBeforeSignOut = nil; onUnauthorizedSignOut = nil
    }

    // MARK: - Snapshot & Event Application

    public func applyAccountLifecycleSnapshot(_ snap: AccountLifecycleEngineSnapshot) {
        guard snap.revision >= accountLifecycleSnapshot.revision else { return }
        accountLifecycleSnapshot = snap
    }

    public func applyLanTopologySnapshot(_ snap: LanTopologySnapshot) {
        guard snap.revision >= lanRevision else { return }
        if cloudDevices != snap.cloudDevices { cloudDevices = snap.cloudDevices }
        if lanDirectDevices != snap.lanDirectDevices { lanDirectDevices = snap.lanDirectDevices }
        if lanDirectStatus != snap.lanDirectStatus { lanDirectStatus = snap.lanDirectStatus }
        if lanDirectPresence != snap.lanDirectPresence { lanDirectPresence = snap.lanDirectPresence }
        if lanRelayedPeersByHost != snap.lanRelayedPeersByHost { lanRelayedPeersByHost = snap.lanRelayedPeersByHost }
        if cloudRelayedPeersByHost != snap.cloudRelayedPeersByHost { cloudRelayedPeersByHost = snap.cloudRelayedPeersByHost }
        if lanRelayedPeers != snap.lanRelayedPeers { lanRelayedPeers = snap.lanRelayedPeers }
        if devices != snap.unifiedDevices { devices = snap.unifiedDevices }
        lanRevision = snap.revision
    }

    public func applyWorkspaceSyncSnapshot(_ snap: WorkspaceSyncSnapshot) {
        guard snap.revision >= workspaceSyncRevision else { return }
        if mergedSessions != snap.mergedSessions { mergedSessions = snap.mergedSessions }
        if deviceProjects != snap.projectsByDevice { deviceProjects = snap.projectsByDevice }
        if deviceSortModes != snap.sortModeByDevice { deviceSortModes = snap.sortModeByDevice }
        if deviceScratchRoots != snap.deviceScratchRoots { deviceScratchRoots = snap.deviceScratchRoots }
        if deviceInfos != snap.deviceInfoByID { deviceInfos = snap.deviceInfoByID }
        if devicePairedClientsRevision != snap.devicePairedClientsRevision { devicePairedClientsRevision = snap.devicePairedClientsRevision }
        if deviceUsageSupportedAgents != snap.deviceUsageSupportedAgents { deviceUsageSupportedAgents = snap.deviceUsageSupportedAgents }
        if deviceAgents != snap.deviceAgentsByID { deviceAgents = snap.deviceAgentsByID }
        if deviceAgentMetadataLoaded != snap.deviceAgentMetadataLoaded { deviceAgentMetadataLoaded = snap.deviceAgentMetadataLoaded }
        remoteSharedDeviceColors = snap.remoteSharedDeviceColors
        if devicesLoaded != snap.devicesLoaded { devicesLoaded = snap.devicesLoaded }
        if devicesError != snap.devicesError { devicesError = snap.devicesError }
        workspaceSyncRevision = snap.revision
    }

    private func handleAccountLifecycleEvent(_ event: AccountLifecycleEvent) {
        switch event {
        case .enteredSignedIn(_, _, let resources), .enteredLan(_, let resources):
            cache = resources.cache
            subscriptionUsageStore.attachPersistence(resources.subscriptionUsagePersistence)
        case .accountConfigUpdated(let sharedDeviceColors):
            if localSharedDeviceColors != sharedDeviceColors { localSharedDeviceColors = sharedDeviceColors }
        case .enteredSignedOut(let unauthorized):
            if unauthorized { onUnauthorizedSignOut?() }
            cache = nil
            remoteSharedDeviceColors = [:]
            trustRevision &+= 1
            subscriptionUsageStore.clearAll()
            onResetNavigationForSignOut?()
        case .toastMessage(let message, let tone):
            onShowToast?(message, tone)
        case .enteredCloudPending, .clearUiOverlays, .webOriginResolved:
            break
        }
        onAccountLifecycleEvent?(event)
    }

    private func handleWorkspaceSyncEvent(_ event: WorkspaceSyncEvent) {
        switch event {
        case .sessionWatchEventReceived, .sessionsHydrated, .liveActivitySyncRequested, .deviceAppearanceChanged:
            break
        case .deviceRemoved(let deviceID, let wasShared):
            subscriptionUsageStore.invalidateDevice(deviceID)
            if wasShared {
                localSharedDeviceColors.removeValue(forKey: deviceID)
                remoteSharedDeviceColors.removeValue(forKey: deviceID)
                kernel.workspaceSyncEngine.removeSharedDeviceColorState(for: deviceID)
                kernel.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
            }
            kernel.localConfig.scoped(prefix: "\(pickerUsagePrefix)\(deviceID)", scope: kernel.appScope).clearScoped()
            onClearDeviceDestination?(deviceID, false)
        case .lanDevicesRemoved(let removedIDs):
            for id in removedIDs { subscriptionUsageStore.invalidateDevice(id) }
        case .deviceEncryptedModeConfirmed(let deviceID):
            onClearNormalFallback?(deviceID)
        case .activeConversationClosed(let deviceID, let sessionID):
            onClearConversationDestination?(deviceID, sessionID)
        case .relayedPeersRefreshRequested(let hostDeviceID, let isLanDirect):
            let bound = kernel.accountScope
            _ = try? bound.launchMainActor { [weak self] in
                guard let self, !bound.isDisposed else { return }
                if isLanDirect, let hostID = hostDeviceID { await self.refreshLanJumpPeers(hostDeviceID: hostID) }
                else { await self.refreshCloudRelayedPeers(hostDeviceID: hostDeviceID) }
            }
        case .connectivityEpochBumped:
            connectivityEpoch &+= 1
        case .trustStateChanged:
            notifyTrustStateChanged()
        }
    }

    // MARK: - Account Lifecycle Projections & Auth Forwarders

    public var hasResolvedAuth: Bool { accountLifecycleSnapshot.hasResolvedAuth }
    public var accountLifecycle: AccountLifecycleSnapshot { accountLifecycleSnapshot.lifecycle }
    public var isSignedIn: Bool { accountLifecycleSnapshot.isSignedIn }
    public var isCloudPending: Bool { accountLifecycleSnapshot.isCloudPending }
    public var isLanWorkbenchActive: Bool { accountLifecycleSnapshot.isLanMode }
    public var hasActiveWorkspace: Bool { accountLifecycleSnapshot.hasActiveWorkspace }
    public var isLanOnlyMode: Bool { accountLifecycleSnapshot.isLanMode }
    public var authSessionEpoch: UInt64 { accountLifecycleSnapshot.authSessionEpoch }
    public var currentUser: UserView? { get { accountLifecycleSnapshot.currentUser } set { kernel.accountLifecycle.updateCurrentUser(newValue) } }
    public var serverURLText: String { accountLifecycleSnapshot.serverURL }
    public var serverWebOrigin: String? { accountLifecycleSnapshot.serverWebOrigin }
    public var helpCenterURL: URL { kernel.accountLifecycle.resolveHelpCenterURL() }
    public func helpCenterURL(slug: String?) -> URL { kernel.accountLifecycle.resolveHelpCenterURL(slug: slug) }
    public static func validatedHelpSlug(_ raw: String?) -> String? { AccountLifecycleEngine.validatedHelpSlug(raw) }

    public var currentUserAvatarURL: URL? {
        guard let raw = currentUser?.avatarURL?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if let direct = URL(string: raw), direct.scheme != nil { return direct }
        return URL(string: serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { URL(string: raw, relativeTo: $0)?.absoluteURL }
    }

    public func signInLocal(serverURL: String, email: String, password: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.signInLocal(serverURL: serverURL, email: email, password: password, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { onResetDestinationToNewSession?() }
    }

    public func registerLocal(serverURL: String, email: String, password: String, displayName: String = "", setupToken: String? = nil, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.registerLocal(serverURL: serverURL, email: email, password: password, displayName: displayName, setupToken: setupToken, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { onResetDestinationToNewSession?() }
    }

    public func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { onResetDestinationToNewSession?() }
    }

    public func completeTokenLogin(serverURL: String, response: AuthTokenResponse, webOrigin: String? = nil, activateImmediately: Bool = true) async throws {
        isDebugLifecyclePreview = false
        _ = try await kernel.accountLifecycle.completeTokenLogin(serverURL: serverURL, response: response, webOrigin: webOrigin, activateImmediately: activateImmediately)
        if activateImmediately && isSignedIn { onResetDestinationToNewSession?() }
    }

    public func enterSignedInWorkspace() async {
        let decision = await kernel.accountLifecycle.enterSignedInWorkspace()
        if decision.scopeRotated && decision.snapshot.status == .signedIn { onResetDestinationToNewSession?() }
    }

    public func signOut() async {
        isDebugLifecyclePreview = false
        await onBeforeSignOut?()
        await kernel.accountLifecycle.signOut()
    }

    #if DEBUG
    public func applyDebugLifecyclePreview(scopeLabel: String) {
        isDebugLifecyclePreview = true
        kernel.accountLifecycle.applyDebugLifecyclePreview(scopeLabel: scopeLabel)
    }
    #endif

    // MARK: - Sidebar Tree Projections, Scoped RPC & Thin Sync Forwarders

    public var visibleMergedSessions: [MergedSessionItem] {
        let sessions = mergedSessions; let projects = deviceProjects; let scratch = deviceScratchRoots
        let key = (sessionsRevision, projectsRevision, scratchRootsRevision)
        if let cachedKey = cachedVisibleSessionsKey, cachedKey == key { return cachedVisibleSessions }
        let filtered = SidebarTree.filterVisibleSessions(sessions, projectsByDevice: projects.mapValues { $0.map(SidebarProjectInput.init(record:)) }, scratchRootByDevice: scratch)
        cachedVisibleSessionsKey = key
        cachedVisibleSessions = filtered
        return filtered
    }

    public func visibleSessions(forDeviceIDs deviceIDs: [String]) -> [MergedSessionItem] {
        let idSet = Set(deviceIDs)
        let mapped = Dictionary(uniqueKeysWithValues: idSet.compactMap { id -> (String, [SidebarProjectInput])? in
            guard let records = deviceProjects[id], !records.isEmpty else { return nil }
            return (id, records.map(SidebarProjectInput.init(record:)))
        })
        return SidebarTree.filterVisibleSessions(mergedSessions.filter { idSet.contains($0.deviceID) }, projectsByDevice: mapped, scratchRootByDevice: deviceScratchRoots)
    }

    public func hiddenItems(for deviceID: String) -> (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        SidebarTree.collectHiddenItemsForDevice(deviceID: deviceID, sessions: mergedSessions, records: (deviceProjects[deviceID] ?? []).map(SidebarProjectInput.init(record:)), deviceScratchRoot: deviceScratchRoots[deviceID])
    }

    public func sidebarSections(
        deviceIDs: [String], filterDeviceID: String = "all", filterAgentID: String = "all", globalSortOverride: SessionSortMode? = nil
    ) -> (pinned: [ResolvedSidebarProject], regular: [ResolvedSidebarProject], recentTemporary: [MergedSessionItem]) {
        let idSet = Set(deviceIDs)
        let mapped = Dictionary(uniqueKeysWithValues: idSet.compactMap { id -> (String, [SidebarProjectInput])? in
            guard let records = deviceProjects[id], !records.isEmpty else { return nil }
            return (id, records.map(SidebarProjectInput.init(record:)))
        })
        return SidebarTree.buildProjects(
            deviceIDs: deviceIDs, sessions: mergedSessions.filter { idSet.contains($0.deviceID) },
            projectsByDevice: mapped, sortModeByDevice: deviceSortModes, scratchRootByDevice: deviceScratchRoots,
            globalSortOverride: globalSortOverride, filterDeviceID: filterDeviceID, filterAgentID: filterAgentID, homeLabel: "主目录"
        )
    }

    public var sidebarProjectGroups: [SidebarProjectGroup] {
        let s = sidebarSections(deviceIDs: devices.map(\.id))
        return (s.pinned + s.regular).map { SidebarProjectGroup(id: $0.id, projectID: $0.projectID, deviceID: $0.deviceID, name: $0.name, cwd: $0.cwd, pinned: $0.pinned) }
    }

    public func observeAccountScopeChanges(owner: AnyObject, _ handler: @escaping @MainActor (Scope) -> Void) {
        removeAccountScopeObserver(owner: owner)
        let entry = AccountScopeObserverEntry(owner: owner, handler: handler)
        let rootScope = kernel.appScope
        let disposer = kernel.accountSession.onAccountScopeChanged { [weak self, weak entry, weak rootScope] transition in
            guard let nextAccount = transition.accountScope else { return }
            let invoke: @MainActor () -> Void = {
                guard let entry else { return }
                guard entry.owner != nil else { entry.dispose(); self?.accountScopeObserverEntries.removeAll { $0 === entry || $0.owner == nil }; return }
                entry.handler(nextAccount)
            }
            if Thread.isMainThread { MainActor.assumeIsolated { invoke() } }
            else { _ = try? rootScope?.launchMainActor { invoke() } }
        }
        entry.setDisposer(disposer)
        accountScopeObserverEntries.append(entry)
    }

    public func removeAccountScopeObserver(owner: AnyObject) {
        let targetID = ObjectIdentifier(owner)
        accountScopeObserverEntries = accountScopeObserverEntries.filter { entry in
            if entry.owner == nil || entry.ownerID == targetID { entry.dispose(); return false }
            return true
        }
    }

    public func scopedDeviceClient(for deviceID: String) -> DeviceClient {
        kernel.deviceTopology.deviceClient(for: deviceID) ?? DeviceClient(ScopedMeshCallRPC(kernel.tunnels.deviceRPC(for: deviceID), scope: kernel.accountScope), instance: deviceID)
    }

    public func scopedAgentsClient(for deviceID: String) -> AgentsClient {
        kernel.deviceTopology.agentsClient(for: deviceID) ?? AgentsClient(ScopedMeshCallRPC(kernel.tunnels.deviceRPC(for: deviceID), scope: kernel.accountScope), instance: deviceID)
    }

    public func subscriptionUsageSupported(deviceID: String, agentID: String) -> Bool? {
        guard deviceAgentMetadataLoaded.contains(deviceID) else { return nil }
        return deviceUsageSupportedAgents[deviceID]?.contains(agentID) ?? false
    }

    public func loadSubscriptionUsage(deviceID: String, agentID: String, force: Bool = false) {
        guard !deviceID.isEmpty, !agentID.isEmpty, let dev = devices.first(where: { $0.id == deviceID }), dev.presence == "online", isDeviceAccessible(dev) else { return }
        let tunnelPool = kernel.tunnels
        let task = subscriptionUsageStore.load(deviceID: deviceID, agentID: agentID, force: force) { devID, agID, refresh in
            try await tunnelPool.withAgentsClient(for: devID) { try await $0.subscriptionUsage(agentID: agID, refresh: refresh ? true : nil, options: CallOptions(timeout: SubscriptionUsageLogic.rpcTimeout)) }
        }
        _ = try? kernel.accountScope.launchMainActor { [weak self] in
            await task.value
            guard let self, let supported = self.subscriptionUsageStore.entry(deviceID: deviceID, agentID: agentID).supported else { return }
            self.kernel.workspaceSyncEngine.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported)
        }
    }

    public func clearCache() async { subscriptionUsageStore.clearAll(); await cache?.clear() }
    public func clearCachedDeviceState(deviceID: String) {
        subscriptionUsageStore.invalidateDevice(deviceID)
        kernel.notificationEngine.removeDeviceNotificationState(deviceID: deviceID)
        kernel.workspaceSyncEngine.clearDeviceState(deviceID: deviceID)
    }
    public func refreshDevicesOnce() async {
        await kernel.workspaceSyncEngine.refreshNow()
        if isLanOnlyMode && !lanDirectDevices.isEmpty { await probeAndRefreshAllLanDirectDevices() }
    }
    public func startConnectedSession(boundAccount: Scope? = nil) async { await kernel.accountLifecycle.startConnectedSession(boundAccount: boundAccount) }
    public func startWatchingDevices() { kernel.workspaceSyncEngine.startControlPlaneSync() }
    public func refreshSessionLists() { kernel.workspaceSyncEngine.refreshAllSessions() }
    public func syncDeviceSessionWatchers(forceRestart: Bool = false) { kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild: forceRestart) }
    public func stopDeviceSessionWatcher(deviceID: String) { kernel.workspaceSyncEngine.stopDeviceWatchers(for: deviceID) }
    public func stopAllDeviceSessionWatchers() { kernel.workspaceSyncEngine.stopAllDeviceWatchers() }
    public func refreshEncryptedDeviceSessions(deviceID: String) async { await kernel.workspaceSyncEngine.refreshEncryptedDeviceSessions(deviceID: deviceID) }
    public func refreshAllAccessibleDeviceProjects(force: Bool) { kernel.workspaceSyncEngine.refreshAllDeviceProjects(force: force) }
    public func refreshDeviceSessionsDirect(deviceID: String) async { await kernel.workspaceSyncEngine.refreshDeviceSessionsDirect(deviceID: deviceID) }
    public func refreshDeviceMetadata(deviceID: String) async { await kernel.workspaceSyncEngine.refreshDeviceMetadata(deviceID: deviceID) }
    public func renameDevice(deviceID: String, name: String) async throws { try await kernel.workspaceSyncEngine.updateDeviceAppearance(deviceID: deviceID, name: name) }
    public func setDeviceColor(deviceID: String, color: String?) async throws { try await kernel.workspaceSyncEngine.updateDeviceAppearance(deviceID: deviceID, updateColor: true, color: color) }
    public func setDeviceTelemetryEnabled(deviceID: String, enabled: Bool) async throws -> DeviceSettings { try await kernel.workspaceSyncEngine.updateDeviceTelemetry(deviceID: deviceID, enabled: enabled) }
    public func updateAgentUsageCapabilities(deviceID: String, agents: [AgentsListResponseAgentInfo]) { kernel.workspaceSyncEngine.updateAgentUsageCapabilities(deviceID: deviceID, agents: agents) }
    public func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) { kernel.workspaceSyncEngine.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported) }
    public func ensureAgentUsageCapabilities(deviceID: String) async { await kernel.workspaceSyncEngine.ensureAgentUsageCapabilities(deviceID: deviceID) }
    public func markAllSessionsRead(deviceID: String? = nil) async {
        await kernel.workspaceSyncEngine.markAllSessionsRead(sessions: visibleMergedSessions.filter { $0.unread && (deviceID == nil || $0.deviceID == deviceID) })
    }
}
