// iOS platform extension for pure Core `AAClientCore.WorkspaceStore`:
// - Layer 2 `AppRuntimeService` foreground/background & connectivity recovery transitions
//   (zero direct `Network` / `NWPathMonitor` imports, zero concrete `IOSAppRuntimeService` casts).
// - Mobile QR login helpers (`UIDevice.current.name`).
// - Thin optimistic project/session mutation forwarders to `AppKernel.workspaceSyncEngine`.

import AAClientCore
import Foundation
import SwiftUI
import UIKit

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}
extension ProjectsListResponseProjectRecord: @retroactive Identifiable {}

extension MergedSessionItem {
    var sessionID: String { id }
    var compositeKey: String { "\(deviceID):\(id)" }
}

typealias DeviceConnectionKind = LanDeviceConnectionKind
typealias SidebarProjectGroup = AAClientCore.SidebarProjectGroup
typealias WorkspaceStore = AAClientCore.WorkspaceStore

@MainActor
extension WorkspaceStore {
    // MARK: - AppRuntime Lifecycle & Connectivity Recovery

    func reportScenePhase(
        _ phase: ScenePhase,
        liveActivity: LiveActivityCoordinator,
        destination: MainDestination
    ) {
        liveActivity.setAppForeground(phase == .active, destination: destination)
        guard let lifecycleReporter = kernel.peripherals.appRuntime as? any AppRuntimeLifecycleReporting else { return }
        switch phase {
        case .active:
            lifecycleReporter.reportLifecycleState(.foreground)
        case .background:
            lifecycleReporter.reportLifecycleState(.background)
        case .inactive:
            break
        @unknown default:
            lifecycleReporter.reportLifecycleState(.unknown)
        }
    }

    func attachAppRuntimeObservers(
        onForeground: @escaping @MainActor () async -> Void,
        onBackground: @escaping @MainActor () -> Void,
        onNetworkRecovered: @escaping @MainActor () async -> Void
    ) {
        let rootScope = kernel.appScope
        _ = bindAppRuntimeTransitions(
            scope: rootScope,
            runtime: kernel.peripherals.appRuntime,
            clock: kernel.peripherals.clock,
            recoveryPolicy: .onOnlineTransition,
            networkDebounceMs: 350,
            onForeground: { [weak rootScope] _ in
                _ = try? rootScope?.launchMainActor { await onForeground() }
            },
            onBackground: { [weak rootScope] in
                _ = try? rootScope?.launchMainActor { onBackground() }
            },
            onNetworkRecovered: {
                await onNetworkRecovered()
            }
        )
    }

    func handleDidEnterBackground(
        conversation: ConversationStore,
        onFlushTelemetry: () -> Void
    ) {
        conversation.isAppInForeground = false
        conversation.backgroundedAt = kernel.peripherals.clock.nowDate()
        // Pause live watch loops only; preserve queued/in-flight per-device `cacheSave` writes.
        kernel.workspaceSyncEngine.stopAllWatchLoopsForBackground()
        onFlushTelemetry()
    }

    func handleForegroundWake(
        conversation: ConversationStore,
        settings: SettingsStore,
        updateChecker: AppUpdateChecker,
        onTelemetryWake: () -> Void
    ) async {
        conversation.isAppInForeground = true
        onTelemetryWake()
        let awayDuration = conversation.backgroundedAt.map { kernel.peripherals.clock.nowDate().timeIntervalSince($0) } ?? 0
        conversation.backgroundedAt = nil
        _ = try? kernel.appScope.launchMainActor {
            if await updateChecker.isPeriodicCheckDue() {
                await settings.checkForAppUpdates(manual: false, updateChecker: updateChecker)
            }
        }
        guard hasActiveWorkspace else { return }
        conversation.observedConversation?.prepareForForegroundResume(awayDuration: awayDuration)
        await recoverConnections(conversation: conversation, forceWatcherRestart: true, awayDuration: awayDuration)
        if isSignedIn {
            await settings.syncPushRegistration(ensureSystemPermission: true)
        } else if isLanOnlyMode, settings.pushEnabledByUser {
            settings.onEnsureLocalNotificationPermission?()
        }
    }

    func handleConnectivityRestored(conversation: ConversationStore) async {
        guard hasActiveWorkspace, conversation.isAppInForeground else { return }
        await recoverConnections(conversation: conversation, forceWatcherRestart: true, awayDuration: 0)
    }

    func recoverConnections(
        conversation: ConversationStore,
        forceWatcherRestart: Bool = false,
        awayDuration: TimeInterval = 0
    ) async {
        async let prunedDevicesTask = kernel.tunnels.checkAllConnections(timeout: .seconds(4))
        var controlAlive = true
        if isSignedIn {
            controlAlive = await kernel.control.checkConnection(timeout: .seconds(4))
        }
        let prunedDevices = await prunedDevicesTask

        if isSignedIn {
            if !controlAlive || !kernel.workspaceSyncEngine.isControlWatchActive || devicesError != nil {
                startWatchingDevices()
            }
            if !controlAlive || !prunedDevices.isEmpty {
                refreshSessionLists()
            }
            let bound = kernel.accountScope
            _ = try? bound.launchMainActor { [weak self] in
                guard let self, !bound.isDisposed else { return }
                await self.refreshCloudRelayedPeers()
            }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: forceWatcherRestart || !prunedDevices.isEmpty)
        refreshAllAccessibleDeviceProjects(force: forceWatcherRestart)
        if let conv = conversation.observedConversation {
            conv.handleConnectivityRecovery(
                deviceTunnelPruned: prunedDevices.contains(conv.deviceID),
                awayDuration: awayDuration
            )
        }
        connectivityEpoch &+= 1
    }

    // MARK: - Mobile QR Login Flow

    func requestMobileQRLogin(payload: MobileLoginPayload) async throws -> String {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: kernel.peripherals.http)
        let cid = try await kernel.auth.clientID()
        let resp = try await client.requestMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            deviceName: UIDevice.current.name,
            clientID: cid,
            platform: "ios"
        )
        return resp.requestSecret
    }

    func pollMobileQRLoginStatus(
        payload: MobileLoginPayload,
        requestSecret: String
    ) async throws -> MobileLoginStatusResponse {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: kernel.peripherals.http)
        return try await client.mobileLoginStatus(loginToken: payload.loginToken, requestSecret: requestSecret)
    }

    func exchangeMobileQRLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Bool = false
    ) async throws {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: kernel.peripherals.http)
        let tokens = try await client.exchangeMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            requestSecret: requestSecret
        )
        try await completeTokenLogin(
            serverURL: client.baseURL.absoluteString,
            response: tokens,
            webOrigin: payload.webOrigin,
            activateImmediately: activateImmediately
        )
    }

    // MARK: - Thin Optimistic Project & Session Mutation Forwarders

    func captureProjectDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        kernel.workspaceSyncEngine.captureProjectDeviceLifecycle(deviceID: deviceID)
    }

    func isProjectDeviceLifecycleCurrent(_ token: ProjectDeviceLifecycleToken) -> Bool {
        kernel.workspaceSyncEngine.isProjectDeviceLifecycleCurrent(token)
    }

    func ensureProjectID(deviceID: String, cwd: String, name: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? {
        try await kernel.workspaceSyncEngine.ensureProjectID(deviceID: deviceID, cwd: cwd, name: name, lifecycle: lifecycle)
    }

    func reorderProject(_ project: ResolvedSidebarProject, within list: [ResolvedSidebarProject], toIndex: Int) async throws {
        try await kernel.workspaceSyncEngine.reorderProject(project, within: list, toIndex: toIndex)
    }

    func reorderSession(_ session: MergedSessionItem, within list: [MergedSessionItem], toIndex: Int) async throws {
        try await kernel.workspaceSyncEngine.reorderSession(session, within: list, toIndex: toIndex)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        await kernel.workspaceSyncEngine.setDeviceSortMode(deviceID: deviceID, mode: mode)
    }

    func toggleSessionPinned(_ item: MergedSessionItem) async {
        await kernel.workspaceSyncEngine.toggleSessionPinned(item)
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        await kernel.workspaceSyncEngine.markSessionRead(deviceID: deviceID, sessionID: sessionID)
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        try await kernel.workspaceSyncEngine.renameSession(deviceID: deviceID, sessionID: sessionID, title: title)
    }

    @discardableResult
    func hideProject(deviceID: String, projectID: String?, cwd: String, name: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? {
        try await kernel.workspaceSyncEngine.hideProject(deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, lifecycle: lifecycle)
    }

    @discardableResult
    func renameProject(deviceID: String, projectID: String?, cwd: String, currentName: String, newName: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? {
        try await kernel.workspaceSyncEngine.renameProject(deviceID: deviceID, projectID: projectID, cwd: cwd, currentName: currentName, newName: newName, lifecycle: lifecycle)
    }

    @discardableResult
    func setProjectPinned(deviceID: String, projectID: String?, cwd: String, name: String, pinned: Bool, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? {
        try await kernel.workspaceSyncEngine.setProjectPinned(deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, pinned: pinned, lifecycle: lifecycle)
    }

    @discardableResult
    func unhideProject(deviceID: String, projectID: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> Bool {
        try await kernel.workspaceSyncEngine.unhideProject(deviceID: deviceID, projectID: projectID, lifecycle: lifecycle)
    }

    @discardableResult
    func setSessionHidden(deviceID: String, sessionID: String, hidden: Bool, unpin: Bool? = nil) async throws -> ProjectsListResponseProjectRecord? {
        try await kernel.workspaceSyncEngine.setSessionHidden(deviceID: deviceID, sessionID: sessionID, hidden: hidden, unpin: unpin)
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        try await kernel.workspaceSyncEngine.deleteSession(deviceID: deviceID, sessionID: sessionID)
    }

    @discardableResult
    func createProject(deviceID: String, cwd: String, name: String?, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> ProjectRecord? {
        try await kernel.workspaceSyncEngine.createProject(deviceID: deviceID, cwd: cwd, name: name, lifecycle: lifecycle)
    }

    @discardableResult
    func updateProject(deviceID: String, projectID: String, name: String? = nil, pinned: Bool? = nil, archived: Bool? = nil, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> Bool {
        try await kernel.workspaceSyncEngine.updateProject(deviceID: deviceID, projectID: projectID, name: name, pinned: pinned, archived: archived, lifecycle: lifecycle)
    }

    @discardableResult
    func deleteProject(deviceID: String, projectID: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> Bool {
        try await kernel.workspaceSyncEngine.deleteProject(deviceID: deviceID, projectID: projectID, lifecycle: lifecycle)
    }

    func refreshDeviceProjects(deviceID: String) async {
        await kernel.workspaceSyncEngine.refreshDeviceProjects(deviceID: deviceID)
    }

    /// Lightweight refresh triggered when the user opens the sidebar drawer on compact layouts.
    func refreshSidebarMetadataIfStale(conversation: ConversationStore) {
        guard hasActiveWorkspace, conversation.isAppInForeground else { return }
        syncDeviceSessionWatchers()
        refreshAllAccessibleDeviceProjects(force: false)
    }

    func removeDevicePairing(_ deviceID: String) async {
        await removeLocalDeviceTrust(deviceID)
    }
}
