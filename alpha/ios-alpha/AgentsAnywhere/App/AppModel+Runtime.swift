// AppModel foreground/background lifecycle and network connectivity recovery driven strictly
// through Layer 2 `AppRuntimeService` (zero direct `Network` / `NWPathMonitor` imports).

import AAClientCore
import Foundation
import SwiftUI

@MainActor
extension AppModel {
    func reportScenePhase(_ phase: ScenePhase) {
        liveActivity.setAppForeground(phase == .active, destination: destination)
        guard let lifecycleReporter = appRuntime as? any AppRuntimeLifecycleReporting else { return }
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

    func attachAppRuntimeObservers() {
        let weakBox = WeakAppModelBox(self)
        _ = bindAppRuntimeTransitions(
            scope: appScope,
            runtime: appRuntime,
            clock: clockService,
            recoveryPolicy: .onOnlineTransition,
            networkDebounceMs: 350,
            onForeground: { _ in
                Task { @MainActor in
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.liveActivity.setAppForeground(true, destination: model.destination)
                    await model.handleForegroundWake()
                }
            },
            onBackground: {
                Task { @MainActor in
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.liveActivity.setAppForeground(false, destination: model.destination)
                    model.handleDidEnterBackground()
                }
            },
            onNetworkRecovered: {
                let model = await MainActor.run { weakBox.value }
                guard let model else { return }
                await model.handleConnectivityRestored()
            }
        )
    }

    func handleDidEnterBackground() {
        isAppInForeground = false
        backgroundedAt = clockService.nowDate()
        // Pause live watch loops only; preserve queued/in-flight per-device `cacheSave` writes.
        kernel.workspaceSyncEngine.stopAllWatchLoopsForBackground()
        handleTelemetryDidEnterBackground()
    }

    func handleForegroundWake() async {
        isAppInForeground = true
        handleTelemetryForegroundWake()
        let awayDuration = backgroundedAt.map { clockService.nowDate().timeIntervalSince($0) } ?? 0
        backgroundedAt = nil
        Task { [weak self] in
            guard let self else { return }
            if await self.updateChecker.isPeriodicCheckDue() {
                await self.checkForAppUpdates(manual: false)
            }
        }
        guard hasActiveWorkspace else { return }
        observedConversation?.prepareForForegroundResume(awayDuration: awayDuration)
        await recoverConnections(forceWatcherRestart: true, awayDuration: awayDuration)
        if isSignedIn {
            await syncPushRegistration(ensureSystemPermission: true)
        } else if isLanOnlyMode, pushEnabledByUser {
            onEnsureLocalNotificationPermission?()
        }
    }

    func handleConnectivityRestored() async {
        guard hasActiveWorkspace, isAppInForeground else { return }
        await recoverConnections(forceWatcherRestart: true, awayDuration: 0)
    }

    func recoverConnections(forceWatcherRestart: Bool = false, awayDuration: TimeInterval = 0) async {
        async let prunedDevicesTask = tunnels.checkAllConnections(timeout: .seconds(4))
        var controlAlive = true
        if isSignedIn {
            controlAlive = await control.checkConnection(timeout: .seconds(4))
        }
        let prunedDevices = await prunedDevicesTask

        if isSignedIn {
            if !controlAlive || !kernel.workspaceSyncEngine.isControlWatchActive || devicesError != nil {
                startWatchingDevices()
            }
            if !controlAlive || !prunedDevices.isEmpty {
                refreshSessionLists()
            }
            Task { await self.refreshCloudRelayedPeers() }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: forceWatcherRestart || !prunedDevices.isEmpty)
        refreshAllAccessibleDeviceProjects(force: forceWatcherRestart)
        if let conv = observedConversation {
            conv.handleConnectivityRecovery(
                deviceTunnelPruned: prunedDevices.contains(conv.deviceID),
                awayDuration: awayDuration
            )
        }
        connectivityEpoch &+= 1
    }
}
