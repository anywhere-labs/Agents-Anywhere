// Pure Core `WorkspaceSyncEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
//
// 1:1 symmetric with Android `:core/sync/WorkspaceSyncEngine.kt`.
// Models & transport live in `WorkspaceSyncModels.swift`; optimistic project/session mutations
// live in `WorkspaceSyncMutations.swift`.
//
// Guarantees:
// - Zero UIKit / SwiftUI / raw `Task {}` / `Date()` / `FileManager` (passes Gates 1–4 cleanly).
// - Authoritative `WorkspaceSyncSnapshot` + typed `WorkspaceSyncEvent` published through shared
//   Layer 1 `ScopedSnapshotHub<T>` (strict acyclic lock order, monotonic revision, zero TOCTOU).
// - Single authoritative `device:<id>` Scope ownership via `DeviceTopologyService` +
//   `WorkspaceSyncService.ensureDeviceSlots(for:)` so offline/removal/route-switch disposes
//   RPCs, watchers, and pending cache writes atomically while background pause preserves cacheSave.

import Foundation
import MeshCall

private final class LockedContextBox<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ initial: Value) {
        self.value = initial
    }

    func get() -> Value { lock.withLock { value } }
    func set(_ next: Value) { lock.withLock { value = next } }
}

public final class WorkspaceSyncEngine: @unchecked Sendable {
    public typealias CloudDeviceTransform = @Sendable (ListDevicesResponseDeviceRecord) -> ListDevicesResponseDeviceRecord
    public typealias EffectiveColorResolver = @Sendable (_ device: ListDevicesResponseDeviceRecord, _ remoteColor: String?) -> String?

    internal let appScope: Scope
    internal let accountSession: AccountSessionService
    internal let deviceTopology: DeviceTopologyService
    internal let lanTopology: LanTopologyEngine
    internal let deviceTrust: any DeviceTrustDomain
    internal let trustStore: TrustStore
    internal let workspaceSync: any WorkspaceSyncDomain
    internal let appRuntime: any AppRuntimeService
    internal let clock: any ClockService
    internal let transport: any WorkspaceSyncTransport

    private let onCacheBound: (@Sendable (LocalCache?) -> Void)?
    private let slicePersistDebounceMs: Int64
    private let devicesPersistDebounceMs: Int64

    internal let lock = NSLock()
    private let snapshotHub = ScopedSnapshotHub<WorkspaceSyncSnapshot>(revisionOf: { $0.revision })
    private let eventHub = ScopedSnapshotHub<WorkspaceSyncEvent>()

    private let devicesPersistSlot = ScopedTaskSlot()
    private let offlineSlicePersistSlots = ScopedKeyedRegistry<String>()

    internal var mergerState = SessionMerger()
    internal var projectsStoreState = DeviceProjectsStore()
    internal var globalSortModeState: SessionSortMode = .recent
    internal var sortModeByDeviceState: [String: SessionSortMode] = [:]
    internal var deviceScratchRootsState: [String: String] = [:]
    internal var deviceInfoByIDState: [String: DeviceWatchEventDeviceInfo] = [:]
    internal var devicePairedClientsRevisionState: [String: Int] = [:]
    internal var deviceUsageSupportedAgentsState: [String: Set<String>] = [:]
    internal var deviceAgentsByIDState: [String: [AgentsListResponseAgentInfo]] = [:]
    internal var deviceAgentMetadataLoadedState: Set<String> = []
    internal var devicesLoadedState: Bool = false
    internal var devicesErrorState: String?
    internal var revisionState: UInt64 = 0
    internal var currentSnapshotState = WorkspaceSyncSnapshot()
    private var lastAccountEpoch: Int64
    private var deviceWatchUnsupported: Set<String> = []

    private var suspendedState: Bool = false
    private var deniedAccessibilityDeviceIDsState: Set<String> = []
    private var localSharedDeviceColorsState: [String: String] = [:]
    internal var remoteSharedDeviceColorsState: [String: String?] = [:]
    private var suspendedProvider: @Sendable () -> Bool = { false }
    private var foregroundProvider: (@Sendable () -> Bool)?
    private var accessibilityOverride: (@Sendable (ListDevicesResponseDeviceRecord) -> Bool?)?
    internal var cloudDeviceTransform: CloudDeviceTransform?
    internal var effectiveColorResolver: EffectiveColorResolver?
    internal var lastSidebarProjectsRefreshMs: Int64 = Int64.min

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        deviceTopology: DeviceTopologyService,
        lanTopology: LanTopologyEngine,
        deviceTrust: any DeviceTrustDomain,
        trustStore: TrustStore,
        workspaceSync: any WorkspaceSyncDomain,
        appRuntime: any AppRuntimeService,
        clock: any ClockService,
        transport: any WorkspaceSyncTransport,
        onCacheBound: (@Sendable (LocalCache?) -> Void)? = nil,
        slicePersistDebounceMs: Int64 = 600,
        devicesPersistDebounceMs: Int64 = 250
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.deviceTopology = deviceTopology
        self.lanTopology = lanTopology
        self.deviceTrust = deviceTrust
        self.trustStore = trustStore
        self.workspaceSync = workspaceSync
        self.appRuntime = appRuntime
        self.clock = clock
        self.transport = transport
        self.onCacheBound = onCacheBound
        self.slicePersistDebounceMs = slicePersistDebounceMs
        self.devicesPersistDebounceMs = devicesPersistDebounceMs
        self.lastAccountEpoch = accountSession.snapshot.accountEpoch

        let accountSub = accountSession.onAccountScopeChanged { [weak self] transition in
            guard let self else { return }
            let rotated: Bool = self.lock.withLock {
                if transition.snapshot.accountEpoch > self.lastAccountEpoch {
                    self.lastAccountEpoch = transition.snapshot.accountEpoch
                    return true
                }
                return false
            }
            if rotated {
                self.resetForAccountScopeRotation()
            }
        }
        _ = appScope.onAbort { [weak self] in
            accountSub()
            guard let self else { return }
            self.workspaceSync.stopControlWatch()
            self.workspaceSync.stopSessionsList()
            self.devicesPersistSlot.clear()
            self.offlineSlicePersistSlots.disposeAll()
            self.lock.withLock { self.deviceWatchUnsupported.removeAll() }
            self.snapshotHub.close()
            self.eventHub.close()
        }
    }

    // MARK: - Observable State, Watchers & Hooks

    public var snapshot: WorkspaceSyncSnapshot { lock.withLock { currentSnapshotState } }
    public var activeWatcherCount: Int { snapshotHub.activeCount + eventHub.activeCount }
    public var isControlWatchActive: Bool { workspaceSync.isControlWatchActive }

    @discardableResult
    public func watch(
        scope: Scope,
        emitCurrent: Bool = false,
        onChange: @escaping @Sendable (WorkspaceSyncSnapshot) -> Void
    ) -> Disposable {
        snapshotHub.watch(scope: scope, initialValue: emitCurrent ? snapshot : nil, callback: onChange)
    }

    @discardableResult
    public func watchEvents(
        scope: Scope,
        onEvent: @escaping @Sendable (WorkspaceSyncEvent) -> Void
    ) -> Disposable {
        eventHub.watch(scope: scope, initialValue: nil, callback: onEvent)
    }

    public func setSuspended(_ suspended: Bool) {
        lock.withLock { suspendedState = suspended }
    }

    public func setDeniedAccessibilityDeviceIDs(_ ids: Set<String>) {
        lock.withLock { deniedAccessibilityDeviceIDsState = ids }
    }

    public func setLocalSharedDeviceColors(_ colors: [String: String]) {
        lock.withLock { localSharedDeviceColorsState = colors }
    }

    public func removeSharedDeviceColorState(for deviceID: String) {
        let changed: Bool = lock.withLock {
            localSharedDeviceColorsState.removeValue(forKey: deviceID)
            return remoteSharedDeviceColorsState.removeValue(forKey: deviceID) != nil
        }
        if changed { publishCurrentSnapshot() }
    }

    public func remoteSharedDeviceColor(for deviceID: String) -> String? {
        lock.withLock { remoteSharedDeviceColorsState[deviceID] ?? nil }
    }

    public func setSuspendedProvider(_ provider: @escaping @Sendable () -> Bool) {
        lock.withLock { suspendedProvider = provider }
    }

    public func setForegroundProvider(_ provider: (@Sendable () -> Bool)?) {
        lock.withLock { foregroundProvider = provider }
    }

    public func setAccessibilityOverride(_ override: (@Sendable (ListDevicesResponseDeviceRecord) -> Bool?)?) {
        lock.withLock { accessibilityOverride = override }
    }

    public func setCloudDeviceTransform(_ transform: CloudDeviceTransform?) {
        lock.withLock { cloudDeviceTransform = transform }
    }

    public func setEffectiveColorResolver(_ resolver: EffectiveColorResolver?) {
        lock.withLock { effectiveColorResolver = resolver }
    }

    public func setGlobalSortMode(_ mode: SessionSortMode) {
        mutateAndPublish { globalSortModeState = mode }
    }

    public func syncPinnedE2EEDevices(_ pinned: Set<String>) {
        mutateAndPublish { mergerState.localE2EEDevices = pinned }
    }

    public func currentDeviceScope(for deviceID: String) -> Scope? {
        deviceTopology.deviceScope(for: deviceID)
    }

    internal func activeAccountScope() -> Scope {
        accountSession.currentAccountScope ?? appScope
    }

    internal func isSuspended() -> Bool {
        lock.withLock { suspendedState || suspendedProvider() }
    }

    internal func isForegrounded() -> Bool {
        let custom = lock.withLock { foregroundProvider }
        return custom?() ?? appRuntime.snapshot.isForeground
    }

    internal func transformCloudDevice(
        _ device: ListDevicesResponseDeviceRecord
    ) -> ListDevicesResponseDeviceRecord {
        let custom = lock.withLock { cloudDeviceTransform }
        var resolved = custom?(device) ?? device
        guard resolved.isShared else { return resolved }
        let (localOverride, remoteChanged): (String?, Bool) = lock.withLock {
            let prevRemote = remoteSharedDeviceColorsState[resolved.id]
            let nextRemote: String? = resolved.color
            let changed: Bool
            if let prevRemote {
                changed = (prevRemote != nextRemote)
            } else {
                changed = true
            }
            remoteSharedDeviceColorsState[resolved.id] = nextRemote
            return (localSharedDeviceColorsState[resolved.id], changed)
        }
        if remoteChanged { publishCurrentSnapshot() }
        if let localOverride, !localOverride.isEmpty {
            resolved.color = localOverride
        }
        return resolved
    }

    internal func resolveEffectiveColor(
        device: ListDevicesResponseDeviceRecord,
        remoteColor: String?
    ) -> String? {
        if let custom = lock.withLock({ effectiveColorResolver }) {
            return custom(device, remoteColor)
        }
        guard device.isShared else { return remoteColor }
        let (localOverride, remoteChanged): (String?, Bool) = lock.withLock {
            let prevRemote = remoteSharedDeviceColorsState[device.id]
            let changed: Bool
            if let prevRemote {
                changed = (prevRemote != remoteColor)
            } else {
                changed = true
            }
            remoteSharedDeviceColorsState[device.id] = remoteColor
            return (localSharedDeviceColorsState[device.id], changed)
        }
        if remoteChanged { publishCurrentSnapshot() }
        if let localOverride, !localOverride.isEmpty {
            return localOverride
        }
        return remoteColor
    }

    public func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        if lock.withLock({ deniedAccessibilityDeviceIDsState.contains(device.id) }) {
            return false
        }
        if let override = lock.withLock({ accessibilityOverride })?(device) {
            return override
        }
        let lanSnap = lanTopology.snapshot
        let kind: DeviceTrustConnectionKind
        let relayHostAccessible: Bool
        if lanSnap.isLanDirectDevice(device.id) {
            kind = .lanDirect
            relayHostAccessible = true
        } else if let meta = lanSnap.lanRelayedPeers[device.id] {
            kind = .lanRelayed
            if meta.viaCloud {
                if let host = lanSnap.cloudDevices.first(where: { $0.id == meta.relayHostDeviceID }), !host.isShared {
                    relayHostAccessible = deviceTrust.isAccessible(host, connectionKind: .cloud, lanRelayHostAccessible: true)
                } else {
                    relayHostAccessible = false
                }
            } else {
                relayHostAccessible = lanSnap.lanDirectPresence[meta.relayHostDeviceID] == "online"
            }
        } else {
            kind = .cloud
            relayHostAccessible = true
        }
        return deviceTrust.isAccessible(
            device,
            connectionKind: kind,
            lanRelayHostAccessible: relayHostAccessible
        )
    }

    // MARK: - Account Rotation, Hydration & State Mutators

    public func bindAccountCache(_ cache: LocalCache?) {
        onCacheBound?(cache)
    }

    public func resetForAccountScopeRotation() {
        workspaceSync.stopControlWatch()
        workspaceSync.stopSessionsList()
        devicesPersistSlot.clear()
        offlineSlicePersistSlots.disposeAll()
        mutateAndPublish {
            deviceWatchUnsupported.removeAll()
            mergerState = SessionMerger(localE2EEDevices: trustStore.pinnedDeviceIDs())
            projectsStoreState.resetAll()
            sortModeByDeviceState = [:]
            deviceScratchRootsState = [:]
            deviceInfoByIDState = [:]
            devicePairedClientsRevisionState = [:]
            deviceUsageSupportedAgentsState = [:]
            deviceAgentsByIDState = [:]
            deviceAgentMetadataLoadedState = []
            localSharedDeviceColorsState = [:]
            remoteSharedDeviceColorsState = [:]
            devicesLoadedState = false
            devicesErrorState = nil
            lastSidebarProjectsRefreshMs = Int64.min
        }
    }

    public func hydrateOfflineCache(
        includeCloudDevices: Bool,
        boundAccount: Scope? = nil
    ) async {
        let activeAccount = boundAccount ?? activeAccountScope()
        guard !activeAccount.isDisposed else { return }
        if includeCloudDevices {
            let cachedRaw = await transport.loadCachedDevices()
            guard !activeAccount.isDisposed else { return }
            let cachedDevices = cachedRaw.map { transformCloudDevice($0) }
            if !cachedDevices.isEmpty {
                let lanSnap = lanTopology.snapshot
                _ = lanTopology.setCloudDevicesSync(cachedDevices.filter { !lanSnap.isLanDevice($0.id) })
            }
        }
        let deviceIDs = lanTopology.snapshot.unifiedDevices.map(\.id)
        let slices = deviceIDs.isEmpty ? [:] : await transport.loadCachedSessionSlices(deviceIDs: deviceIDs)
        guard !activeAccount.isDisposed else { return }
        let pinned = trustStore.pinnedDeviceIDs()
        let snap = mutateAndPublish {
            projectsStoreState.resetAll()
            mergerState = SessionMerger(initialCache: slices, localE2EEDevices: pinned)
            if !includeCloudDevices {
                devicesLoadedState = true
                devicesErrorState = nil
            }
        }
        if !snap.mergedSessions.isEmpty {
            emitEvent(.sessionsHydrated(deviceID: nil, sessions: snap.mergedSessions))
        }
    }

    public func setDevicesLoaded(_ loaded: Bool, error: String? = nil) {
        mutateAndPublish {
            devicesLoadedState = loaded
            devicesErrorState = error
        }
    }

    public func setDevicesError(_ error: String?) {
        mutateAndPublish { devicesErrorState = error }
    }

    public func clearDeviceState(deviceID: String) {
        mutateAndPublish {
            projectsStoreState.clearDevice(deviceID)
            sortModeByDeviceState.removeValue(forKey: deviceID)
            deviceScratchRootsState.removeValue(forKey: deviceID)
            deviceInfoByIDState.removeValue(forKey: deviceID)
            devicePairedClientsRevisionState.removeValue(forKey: deviceID)
            deviceUsageSupportedAgentsState.removeValue(forKey: deviceID)
            deviceAgentsByIDState.removeValue(forKey: deviceID)
            deviceAgentMetadataLoadedState.remove(deviceID)
            remoteSharedDeviceColorsState.removeValue(forKey: deviceID)
            mergerState.removeDevice(deviceID)
        }
    }

    public func subscriptionUsageSupported(deviceID: String, agentID: String) -> Bool? {
        let snap = snapshot
        guard snap.deviceAgentMetadataLoaded.contains(deviceID) else { return nil }
        return snap.deviceUsageSupportedAgents[deviceID]?.contains(agentID) ?? false
    }

    public func updateAgentUsageCapabilities(deviceID: String, agents: [AgentsListResponseAgentInfo]) {
        let supported = Set(agents.filter(\.usageSupported).map(\.agentID))
        mutateAndPublish {
            if deviceAgentsByIDState[deviceID] != agents {
                deviceAgentsByIDState[deviceID] = agents
            }
            if deviceUsageSupportedAgentsState[deviceID] != supported {
                deviceUsageSupportedAgentsState[deviceID] = supported
            }
            deviceAgentMetadataLoadedState.insert(deviceID)
        }
        syncDynamicAgentIcons(deviceID: deviceID, agents: agents)
    }

    public func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) {
        mutateAndPublish {
            var set = deviceUsageSupportedAgentsState[deviceID] ?? []
            if supported { set.insert(agentID) } else { set.remove(agentID) }
            if deviceUsageSupportedAgentsState[deviceID] != set {
                deviceUsageSupportedAgentsState[deviceID] = set
            }
            deviceAgentMetadataLoadedState.insert(deviceID)
        }
    }

    public func ensureAgentUsageCapabilities(deviceID: String) async {
        guard !snapshot.deviceAgentMetadataLoaded.contains(deviceID),
              let dev = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID }),
              isDeviceAccessible(dev)
        else { return }
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return }
        do {
            let agents = try await transport.listDeviceAgents(deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            updateAgentUsageCapabilities(deviceID: deviceID, agents: agents)
        } catch {
            // Leave unknown on transient errors.
        }
    }

    // MARK: - Watcher Controls & Background Pause

    public func stopControlPlaneWatch() {
        workspaceSync.stopControlWatch()
    }

    public func stopDeviceWatchers(for deviceID: String) {
        offlineSlicePersistSlots.dispose(for: deviceID)
        workspaceSync.stopDeviceWatchers(for: deviceID)
    }

    public func stopAllDeviceWatchers() {
        offlineSlicePersistSlots.disposeAll()
        workspaceSync.stopAllDeviceWatchers()
    }

    public func stopAllWatchLoopsForBackground() {
        workspaceSync.pauseAllWatchLoopsForBackground()
    }

    public func cancelOfflineSlicePersist(for deviceID: String) {
        offlineSlicePersistSlots.dispose(for: deviceID)
    }

    public func cancelAllOfflineSlicePersists() {
        offlineSlicePersistSlots.disposeAll()
    }

    // MARK: - Control Plane Sync & Device Transitions

    public func startControlPlaneSync() {
        let accountScope = activeAccountScope()
        guard !accountScope.isDisposed else { return }
        let clockRef = clock
        workspaceSync.controlWatchSlot.replace(under: accountScope, name: "devices-watch") { [weak self] watchScope in
            let backoff = WatchBackoffController(clock: clockRef, policy: .default)
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self, self.accountSession.isSignedIn, !watchScope.isDisposed else { return }
                do {
                    try await self.transport.streamControlDevices(scope: watchScope) { [weak self] event in
                        guard let self, !Task.isCancelled, !watchScope.isDisposed else { return }
                        backoff.reset()
                        await self.applyControlDevicesEvent(event, boundScope: watchScope)
                    }
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    await self.transport.closeControlConnection()
                } catch {
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    if !self.snapshot.devicesLoaded {
                        self.setDevicesError(error.localizedDescription)
                    }
                    await self.transport.closeControlConnection()
                }
                try? await clockRef.sleep(ms: backoff.nextDelayMs(), scope: watchScope)
            }
        }
    }

    // MARK: - Sessions List & Per-Device Watchers

    public func refreshAllSessions() {
        let accountScope = activeAccountScope()
        guard !accountScope.isDisposed else { return }
        workspaceSync.sessionsListSlot.replace(under: accountScope, name: "sessions-list") { [weak self] listScope in
            guard let self, !listScope.isDisposed else { return }
            self.syncPinnedE2EEDevices(self.trustStore.pinnedDeviceIDs())
            if self.accountSession.isSignedIn {
                do {
                    try await self.transport.streamControlSessions(scope: listScope) { [weak self] result in
                        guard let self, !Task.isCancelled, !listScope.isDisposed else { return }
                        let skipControl: Bool = self.lock.withLock {
                            result.status == "ok" &&
                                self.workspaceSync.isSessionWatchActive(for: result.deviceID) &&
                                self.mergerState.hasLiveTunnelSlice(for: result.deviceID)
                        }
                        if skipControl { return }
                        let slice = result.value.map { payload in
                            DeviceSessionSlice(
                                projects: payload.projects ?? [],
                                sessions: (payload.sessions ?? []).map { MergedSessionItem(summary: $0) }
                            )
                        }
                        let mergedChanged: Bool = self.mutateAndCheckSessionsChanged {
                            self.mergerState.apply(
                                SessionMergeEvent(
                                    source: .controlPlane,
                                    deviceID: result.deviceID,
                                    status: result.status,
                                    value: slice,
                                    errorCode: result.error?.code,
                                    errorMessage: result.error?.message
                                )
                            )
                        }
                        if result.status == "ok", let slice {
                            self.emitEvent(.sessionsHydrated(deviceID: result.deviceID, sessions: slice.sessions))
                            await self.transport.saveCachedSessionSlice(slice, deviceID: result.deviceID)
                            guard !Task.isCancelled && !listScope.isDisposed else { return }
                        }
                        if mergedChanged {
                            self.emitEvent(.liveActivitySyncRequested)
                        }
                    }
                } catch {
                    // Keep cached slices intact on transient control-plane failures.
                }
            }

            guard !Task.isCancelled && !listScope.isDisposed else { return }
            let lanSnap = self.lanTopology.snapshot
            for device in lanSnap.unifiedDevices
                where self.isDeviceAccessible(device) && (device.modeHint == "encrypted" || lanSnap.isLanDevice(device.id))
            {
                guard !Task.isCancelled && !listScope.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: device.id)
            }
        }
    }

    public func syncDeviceWatchers(forceRebuild: Bool = false) {
        guard !isSuspended() else { return }
        guard accountSession.snapshot.hasActiveWorkspace else {
            stopAllDeviceWatchers()
            return
        }
        guard isForegrounded() else {
            stopAllWatchLoopsForBackground()
            return
        }
        let lanSnap = lanTopology.recomputeUnifiedDevices()
        let targetIDs = Set(lanSnap.unifiedDevices.filter(isDeviceAccessible).map(\.id))

        if forceRebuild {
            stopAllDeviceWatchers()
        } else {
            for existingID in deviceTopology.activeDeviceScopeIDs where !targetIDs.contains(existingID) {
                let slots = workspaceSync.deviceSlots(for: existingID)
                if slots?.sessionWatch.isActive == true || slots?.deviceWatch.isActive == true {
                    deviceTopology.disposeDeviceScope(for: existingID)
                }
            }
        }

        let unsupported = lock.withLock { deviceWatchUnsupported }
        for deviceID in targetIDs {
            guard let (deviceScope, slots) = workspaceSync.ensureDeviceSlots(for: deviceID) else { continue }
            if !slots.sessionWatch.isActive {
                startDeviceSessionWatchSlot(deviceID: deviceID, deviceScope: deviceScope, slot: slots.sessionWatch)
            }
            if !unsupported.contains(deviceID) && !slots.deviceWatch.isActive {
                startDeviceWatchSlot(deviceID: deviceID, deviceScope: deviceScope, slot: slots.deviceWatch)
            }
        }
    }

    public func restartWatchersForDevice(_ deviceID: String) {
        guard !isSuspended(), accountSession.snapshot.hasActiveWorkspace, isForegrounded() else { return }
        let lanSnap = lanTopology.recomputeUnifiedDevices()
        guard let dev = lanSnap.unifiedDevices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) else { return }
        offlineSlicePersistSlots.dispose(for: deviceID)
        guard deviceTopology.replaceDeviceScope(for: deviceID) != nil,
              let (deviceScope, slots) = workspaceSync.ensureDeviceSlots(for: deviceID)
        else { return }
        startDeviceSessionWatchSlot(deviceID: deviceID, deviceScope: deviceScope, slot: slots.sessionWatch)
        let unsupported = lock.withLock { deviceWatchUnsupported.contains(deviceID) }
        if !unsupported {
            startDeviceWatchSlot(deviceID: deviceID, deviceScope: deviceScope, slot: slots.deviceWatch)
        }
    }

    private func startDeviceSessionWatchSlot(deviceID: String, deviceScope: Scope, slot: ScopedTaskSlot) {
        let clockRef = clock
        slot.replace(under: deviceScope, name: "sessions-watch:\(deviceID)") { [weak self] watchScope in
            let backoff = WatchBackoffController(clock: clockRef, policy: .deviceWatch)
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self,
                      self.accountSession.snapshot.hasActiveWorkspace,
                      self.isForegrounded(),
                      !watchScope.isDisposed,
                      let dev = self.lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else { return }

                backoff.markStreamStarted()
                let openedBox = LockedContextBox<OpenedSessionsStreamContext?>(nil)
                do {
                    try await self.transport.streamDeviceSessions(
                        deviceID: deviceID,
                        scope: watchScope,
                        onOpened: { ctx in openedBox.set(ctx) },
                        onEvent: { [weak self] event in
                            guard let self, !Task.isCancelled, !watchScope.isDisposed else { return }
                            backoff.onEventReceived()
                            self.applySessionWatchEvent(deviceID: deviceID, event: event)
                        }
                    )
                } catch {
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    let ctx = openedBox.get()
                    let classified = await self.transport.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        context: ctx
                    )
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    if WatchErrorClassifier.classify(classified) != .retryable {
                        return
                    }
                    if let failedTunnelID = ctx?.tunnelID,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.transport.invalidateTunnel(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }
                guard !Task.isCancelled && !watchScope.isDisposed else { return }
                try? await clockRef.sleep(ms: backoff.nextDelayMs(), scope: watchScope)
            }
        }
    }

    private func startDeviceWatchSlot(deviceID: String, deviceScope: Scope, slot: ScopedTaskSlot) {
        let clockRef = clock
        slot.replace(under: deviceScope, name: "device-watch:\(deviceID)") { [weak self] watchScope in
            let backoff = WatchBackoffController(clock: clockRef, policy: .deviceWatch)
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self,
                      self.accountSession.snapshot.hasActiveWorkspace,
                      self.isForegrounded(),
                      !watchScope.isDisposed,
                      let dev = self.lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else { return }

                let watchToken: ProjectWatchStreamToken = self.lock.withLock {
                    self.projectsStoreState.beginWatchStream(deviceID: deviceID)
                }
                backoff.markStreamStarted()
                do {
                    try await self.transport.streamDeviceWatch(deviceID: deviceID, scope: watchScope) { [weak self] event in
                        guard let self, !Task.isCancelled, !watchScope.isDisposed else { return }
                        backoff.onEventReceived()
                        self.applyDeviceStreamEvent(deviceID: deviceID, event: event, watchToken: watchToken)
                    }
                } catch {
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    let classified = await self.transport.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        context: nil
                    )
                    guard !Task.isCancelled && !watchScope.isDisposed else { return }
                    switch WatchErrorClassifier.classify(classified) {
                    case .unsupported:
                        self.lock.withLock { _ = self.deviceWatchUnsupported.insert(deviceID) }
                        return
                    case .terminal:
                        return
                    case .retryable:
                        if let mc = classified as? MeshCallError,
                           mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                        {
                            await self.transport.invalidateTunnel(deviceID: deviceID, ifMatching: nil)
                        }
                    }
                }
                guard !Task.isCancelled && !watchScope.isDisposed else { return }
                try? await clockRef.sleep(ms: backoff.nextDelayMs(), scope: watchScope)
            }
        }
    }

    private func applyDeviceStreamEvent(
        deviceID: String,
        event: DeviceWatchEvent,
        watchToken: ProjectWatchStreamToken
    ) {
        let isCurrent: Bool = lock.withLock { projectsStoreState.isCurrentDeviceLifecycle(watchToken) }
        guard isCurrent else { return }
        let boundAccount = activeAccountScope()
        switch event.type {
        case "snapshot":
            if let projects = event.projects {
                let applied: Bool = lock.withLock { projectsStoreState.applyWatchSnapshot(watchToken, projects: projects) }
                if applied { publishCurrentSnapshot() }
            }
            if let info = event.info {
                applyDeviceInfoUpdate(deviceID: deviceID, info: info, propagateAppearanceToDeviceList: true)
            }
        case "projects_updated":
            if let projects = event.projects {
                let applied: Bool = lock.withLock { projectsStoreState.applyWatchProjectsUpdated(watchToken, projects: projects) }
                if applied { publishCurrentSnapshot() }
            }
        case "settings_updated":
            if let info = event.info {
                let prevSortMode = snapshot.sortModeByDevice[deviceID]
                let previous = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
                let prevMode = previous?.modeHint
                applyDeviceInfoUpdate(
                    deviceID: deviceID,
                    info: info,
                    propagateAppearanceToDeviceList: true,
                    fromSettingsUpdated: true
                )
                if let reportedMode = info.mode,
                   (reportedMode == "normal" || reportedMode == "encrypted"),
                   let previous,
                   prevMode != reportedMode
                {
                    var updated = previous
                    updated.modeHint = reportedMode
                    let nextRecord = updated
                    _ = lanTopology.patchCloudDeviceModeHint(deviceID: deviceID, modeHint: reportedMode)
                    launchOn(boundAccount) { [weak self] in
                        guard let self, !boundAccount.isDisposed else { return }
                        await self.transport.updateTunnelModeHint(
                            deviceID: deviceID,
                            modeHint: reportedMode,
                            e2ePublicKeyHint: nextRecord.e2ePublicKeyHint
                        )
                        guard !boundAccount.isDisposed else { return }
                        await self.applyDeviceTransitionEffects(previous: previous, next: nextRecord, skipNormalRefresh: false)
                        guard !boundAccount.isDisposed else { return }
                        self.syncDeviceWatchers()
                    }
                }
                if prevSortMode != .manual && snapshot.sortModeByDevice[deviceID] == .manual {
                    launchOn(boundAccount) { [weak self] in
                        await self?.refreshDeviceSessionsDirect(deviceID: deviceID)
                    }
                }
            }
        case "paired_clients_updated":
            mutateAndPublish { devicePairedClientsRevisionState[deviceID, default: 0] &+= 1 }
        default:
            break
        }
    }

    private func applySessionWatchEvent(deviceID: String, event: AAPSessionsWatchEvent) {
        let changed: Bool = lock.withLock {
            let applied = mergerState.applyWatchEvent(deviceID: deviceID, event: event)
            return applied
        }
        if changed {
            publishCurrentSnapshot()
            scheduleSlicePersist(deviceID: deviceID)
        }
        emitEvent(.sessionWatchEventReceived(deviceID: deviceID, event: event, stateChanged: changed))
        if event.type == "sessions_snapshot" || event.type == "snapshot" {
            let sliceSessions = lock.withLock { mergerState.slices[deviceID]?.sessions }
            if let sliceSessions {
                emitEvent(.sessionsHydrated(deviceID: deviceID, sessions: sliceSessions))
            }
        } else if event.type == "session_upsert", let session = event.session {
            refreshDeviceProjectsIfUnknownCwd(deviceID: deviceID, cwd: session.cwd ?? "", agent: session.agent.id)
        }
        if changed {
            emitEvent(.liveActivitySyncRequested)
        }
    }

    // MARK: - Debounced Persistence, Refreshes, Metadata & Appearance

    public func scheduleDevicesPersist(_ devices: [ListDevicesResponseDeviceRecord]) {
        let accountScope = activeAccountScope()
        guard !accountScope.isDisposed else { return }
        let clockRef = clock
        let delayMs = devicesPersistDebounceMs
        devicesPersistSlot.replace(under: accountScope, name: "devices-persist") { [weak self] persistScope in
            try? await clockRef.sleep(ms: delayMs, scope: persistScope)
            guard !Task.isCancelled && !persistScope.isDisposed && !accountScope.isDisposed, let self else { return }
            await self.transport.saveCachedDevices(devices)
        }
    }

    public func scheduleSlicePersist(deviceID: String) {
        let clockRef = clock
        let delayMs = slicePersistDebounceMs
        if let (deviceScope, slots) = workspaceSync.ensureDeviceSlots(for: deviceID) {
            offlineSlicePersistSlots.dispose(for: deviceID)
            slots.cacheSave.replace(under: deviceScope, name: "cache-save:\(deviceID)") { [weak self] saveScope in
                try? await clockRef.sleep(ms: delayMs, scope: saveScope)
                guard !Task.isCancelled && !saveScope.isDisposed && !deviceScope.isDisposed,
                      let self,
                      let slice = self.lock.withLock({ self.mergerState.slices[deviceID] })
                else { return }
                await self.transport.saveCachedSessionSlice(slice, deviceID: deviceID)
            }
            return
        }
        let accountScope = activeAccountScope()
        guard !accountScope.isDisposed else { return }
        _ = offlineSlicePersistSlots.launch(
            for: deviceID,
            under: accountScope,
            name: "offline-cache-save:\(deviceID)"
        ) { [weak self] saveScope in
            try? await clockRef.sleep(ms: delayMs, scope: saveScope)
            guard !Task.isCancelled && !saveScope.isDisposed && !accountScope.isDisposed,
                  let self,
                  let slice = self.lock.withLock({ self.mergerState.slices[deviceID] })
            else { return }
            await self.transport.saveCachedSessionSlice(slice, deviceID: deviceID)
        }
    }

    // MARK: - Internal Helpers (Shared with `WorkspaceSyncRefreshes.swift` & `WorkspaceSyncMutations.swift`)

    internal func handleRemovedLanDevices(_ removedIDs: Set<String>) {
        guard !removedIDs.isEmpty else { return }
        for id in removedIDs {
            stopDeviceWatchers(for: id)
            clearDeviceState(deviceID: id)
        }
        emitEvent(.lanDevicesRemoved(removedIDs))
    }

    @discardableResult
    internal func mutateAndPublish(_ body: () -> Void) -> WorkspaceSyncSnapshot {
        let next: WorkspaceSyncSnapshot = lock.withLock {
            body()
            return buildSnapshotLocked()
        }
        snapshotHub.emit(next)
        return next
    }

    internal func mutateAndCheckSessionsChanged(_ body: () -> Void) -> Bool {
        let (changed, next): (Bool, WorkspaceSyncSnapshot) = lock.withLock {
            let before = currentSnapshotState.mergedSessions
            body()
            let snap = buildSnapshotLocked()
            return (before != snap.mergedSessions, snap)
        }
        snapshotHub.emit(next)
        return changed
    }

    @discardableResult
    internal func publishCurrentSnapshot() -> WorkspaceSyncSnapshot {
        let next: WorkspaceSyncSnapshot = lock.withLock { buildSnapshotLocked() }
        snapshotHub.emit(next)
        return next
    }

    private func buildSnapshotLocked() -> WorkspaceSyncSnapshot {
        revisionState &+= 1
        let snap = WorkspaceSyncSnapshot(
            mergedSessions: mergerState.mergedSessions(sortMode: globalSortModeState),
            projectsByDevice: projectsStoreState.allProjects(),
            sortModeByDevice: sortModeByDeviceState,
            deviceScratchRoots: deviceScratchRootsState,
            deviceInfoByID: deviceInfoByIDState,
            devicePairedClientsRevision: devicePairedClientsRevisionState,
            deviceUsageSupportedAgents: deviceUsageSupportedAgentsState,
            deviceAgentsByID: deviceAgentsByIDState,
            deviceAgentMetadataLoaded: deviceAgentMetadataLoadedState,
            remoteSharedDeviceColors: remoteSharedDeviceColorsState,
            devicesLoaded: devicesLoadedState,
            devicesError: devicesErrorState,
            revision: revisionState
        )
        currentSnapshotState = snap
        return snap
    }

    internal func emitEvent(_ event: WorkspaceSyncEvent) {
        eventHub.emit(event)
    }

    internal func launchOn(_ scope: Scope, _ operation: @escaping @Sendable () async -> Void) {
        guard !scope.isDisposed else { return }
        _ = try? scope.launch { await operation() }
    }
}
