// Thin UI shell adapter for Cordis-Lite Core `AppKernel.workspaceSyncEngine`.
//
// All control-plane device/session watch loops, per-device `watch_sessions` / `Device/watch`
// streams, debounced offline cache persistence, and device lifecycle transitions live in pure
// Core `AAClientCore/Sync/WorkspaceSyncEngine.swift`.

import AAClientCore
import Foundation
import MeshCall

final class AccountScopeObserverEntry: @unchecked Sendable {
    let ownerID: ObjectIdentifier
    weak var owner: AnyObject?
    let handler: @MainActor (Scope) -> Void
    private let lock = NSLock()
    private var disposer: Disposable?

    init(owner: AnyObject, handler: @escaping @MainActor (Scope) -> Void) {
        self.ownerID = ObjectIdentifier(owner)
        self.owner = owner
        self.handler = handler
    }

    func setDisposer(_ disposer: @escaping Disposable) {
        lock.withLock { self.disposer = disposer }
    }

    func dispose() {
        let fn = lock.withLock { () -> Disposable? in
            let current = disposer
            disposer = nil
            return current
        }
        fn?()
    }
}

@MainActor
extension AppModel {
    // MARK: - Snapshot & Event Observation (`AppKernel.workspaceSyncEngine`)

    func installWorkspaceSyncObserver() {
        let weakBox = WeakAppModelBox(self)
        let rootScope = appScope
        kernel.workspaceSyncEngine.setSuspended(isDebugLifecyclePreview)
        kernel.workspaceSyncEngine.setLocalSharedDeviceColors(localSharedDeviceColors)
        #if DEBUG
        kernel.workspaceSyncEngine.setDeniedAccessibilityDeviceIDs(
            debugDowngradedDeviceID.map { [$0] } ?? []
        )
        #endif
        _ = kernel.workspaceSyncEngine.watch(scope: rootScope, emitCurrent: true) { snap in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyWorkspaceSyncSnapshot(snap)
                }
            } else {
                _ = try? rootScope.launchMainActor {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyWorkspaceSyncSnapshot(snap)
                }
            }
        }
        _ = kernel.workspaceSyncEngine.watchEvents(scope: rootScope) { event in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.handleWorkspaceSyncEvent(event)
                }
            } else {
                _ = try? rootScope.launchMainActor {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.handleWorkspaceSyncEvent(event)
                }
            }
        }
    }

    func applyWorkspaceSyncSnapshot(_ snap: WorkspaceSyncSnapshot) {
        guard snap.revision >= workspaceSyncRevision else { return }
        if mergedSessions != snap.mergedSessions { mergedSessions = snap.mergedSessions }
        if deviceProjects != snap.projectsByDevice { deviceProjects = snap.projectsByDevice }
        if deviceSortModes != snap.sortModeByDevice { deviceSortModes = snap.sortModeByDevice }
        if deviceScratchRoots != snap.deviceScratchRoots { deviceScratchRoots = snap.deviceScratchRoots }
        if deviceInfos != snap.deviceInfoByID { deviceInfos = snap.deviceInfoByID }
        if devicePairedClientsRevision != snap.devicePairedClientsRevision {
            devicePairedClientsRevision = snap.devicePairedClientsRevision
        }
        if deviceUsageSupportedAgents != snap.deviceUsageSupportedAgents {
            deviceUsageSupportedAgents = snap.deviceUsageSupportedAgents
        }
        if deviceAgents != snap.deviceAgentsByID { deviceAgents = snap.deviceAgentsByID }
        if deviceAgentMetadataLoaded != snap.deviceAgentMetadataLoaded {
            deviceAgentMetadataLoaded = snap.deviceAgentMetadataLoaded
        }
        remoteSharedDeviceColors = snap.remoteSharedDeviceColors
        if devicesLoaded != snap.devicesLoaded { devicesLoaded = snap.devicesLoaded }
        if devicesError != snap.devicesError { devicesError = snap.devicesError }
        workspaceSyncRevision = snap.revision
    }

    private func handleWorkspaceSyncEvent(_ event: WorkspaceSyncEvent) {
        switch event {
        case .sessionWatchEventReceived, .sessionsHydrated, .liveActivitySyncRequested, .deviceAppearanceChanged:
            // Handled directly by pure Core `AppKernel.notificationEngine`.
            break
        case .deviceRemoved(let deviceID, let wasShared):
            subscriptionUsageStore.invalidateDevice(deviceID)
            if wasShared {
                localSharedDeviceColors.removeValue(forKey: deviceID)
                remoteSharedDeviceColors.removeValue(forKey: deviceID)
                kernel.workspaceSyncEngine.removeSharedDeviceColorState(for: deviceID)
                currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
            }
            localConfigService.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: appScope).clearScoped()
            if case .device(let activeID) = destination, activeID == deviceID {
                destination = .newSession()
            } else if case .conversation(let activeID, _) = destination, activeID == deviceID {
                destination = .newSession()
            }
        case .lanDevicesRemoved(let removedIDs):
            for id in removedIDs {
                subscriptionUsageStore.invalidateDevice(id)
            }
        case .deviceEncryptedModeConfirmed(let deviceID):
            dismissedNormalFallbackDeviceIDs.remove(deviceID)
            if normalModeFallbackPromptDeviceID == deviceID { normalModeFallbackPromptDeviceID = nil }
        case .activeConversationClosed(let deviceID, let sessionID):
            if destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
                destination = .newSession(deviceID: deviceID)
            }
        case .relayedPeersRefreshRequested(let hostDeviceID, let isLanDirect):
            let bound = accountScope
            _ = try? bound.launch { @MainActor [weak self] in
                guard let self, !bound.isDisposed else { return }
                if isLanDirect, let hostID = hostDeviceID {
                    await self.refreshLanJumpPeers(hostDeviceID: hostID)
                } else {
                    await self.refreshCloudRelayedPeers(hostDeviceID: hostDeviceID)
                }
            }
        case .connectivityEpochBumped:
            connectivityEpoch &+= 1
        case .trustStateChanged:
            notifyTrustStateChanged()
        }
    }

    // MARK: - Scoped RPC Resolution & Account Scope Observation

    func observeAccountScopeChanges(owner: AnyObject, _ handler: @escaping @MainActor (Scope) -> Void) {
        removeAccountScopeObserver(owner: owner)
        let entry = AccountScopeObserverEntry(owner: owner, handler: handler)
        let rootScope = appScope
        let disposer = accountSessionService.onAccountScopeChanged { [weak self, weak entry] transition in
            guard let nextAccount = transition.accountScope else { return }
            let invoke: @MainActor () -> Void = {
                guard let entry else { return }
                guard entry.owner != nil else {
                    entry.dispose()
                    self?.accountScopeObserverEntries.removeAll { $0 === entry || $0.owner == nil }
                    return
                }
                entry.handler(nextAccount)
            }
            if Thread.isMainThread { MainActor.assumeIsolated { invoke() } }
            else { _ = try? rootScope.launchMainActor { invoke() } }
        }
        entry.setDisposer(disposer)
        accountScopeObserverEntries.append(entry)
    }

    func removeAccountScopeObserver(owner: AnyObject) {
        let targetID = ObjectIdentifier(owner)
        accountScopeObserverEntries = accountScopeObserverEntries.filter { entry in
            if entry.owner == nil || entry.ownerID == targetID {
                entry.dispose()
                return false
            }
            return true
        }
    }

    func scopedDeviceClient(for deviceID: String) -> DeviceClient {
        deviceTopologyService.deviceClient(for: deviceID)
            ?? DeviceClient(ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScope), instance: deviceID)
    }

    func scopedAgentsClient(for deviceID: String) -> AgentsClient {
        deviceTopologyService.agentsClient(for: deviceID)
            ?? AgentsClient(ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScope), instance: deviceID)
    }

    // MARK: - Connected Session Bootstrap & Thin Sync Forwarders

    func startConnectedSession(boundAccount: Scope? = nil) async {
        await kernel.accountLifecycle.startConnectedSession(boundAccount: boundAccount)
    }

    func startWatchingDevices() { kernel.workspaceSyncEngine.startControlPlaneSync() }
    func refreshSessionLists() { kernel.workspaceSyncEngine.refreshAllSessions() }
    func syncDeviceSessionWatchers(forceRestart: Bool = false) {
        kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild: forceRestart)
    }
    func stopDeviceSessionWatcher(deviceID: String) { kernel.workspaceSyncEngine.stopDeviceWatchers(for: deviceID) }
    func stopAllDeviceSessionWatchers() { kernel.workspaceSyncEngine.stopAllDeviceWatchers() }
    func refreshEncryptedDeviceSessions(deviceID: String) async {
        await kernel.workspaceSyncEngine.refreshEncryptedDeviceSessions(deviceID: deviceID)
    }
}
