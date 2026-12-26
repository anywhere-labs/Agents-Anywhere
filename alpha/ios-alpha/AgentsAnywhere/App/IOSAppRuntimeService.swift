// iOS production Layer 2 driver for `AppRuntimeService`.
//
// Encapsulates `Network.NWPathMonitor` and SwiftUI `ScenePhase` / UIKit foreground-background
// signals so `AppShellAssembly.swift`, UI Stores, and Views have zero direct `import Network` or `NWPathMonitor`
// coupling. Cancels `NWPathMonitor` automatically when the bound `appScope` disposes.

import AAClientCore
import Foundation
import Network
import UIKit

final class IOSAppRuntimeService: AppRuntimeService, AppRuntimeLifecycleReporting, @unchecked Sendable {
    private let hub: AppRuntimeStateHub
    private let lock = NSLock()
    private var attached = false
    private var stopped = false
    private var monitorGeneration: UInt64 = 0
    private var pathMonitor: NWPathMonitor?
    private let monitorQueue = DispatchQueue(label: "dev.agentsanywhere.v3.network-monitor")

    init(
        initialLifecycle: AppLifecycleState = .unknown,
        initialNetwork: NetworkConnectivityState = .unknown,
        host: HostRuntimeInfo? = nil
    ) {
        let resolvedHost = host ?? Self.currentHostInfo()
        self.hub = AppRuntimeStateHub(
            initialLifecycle: initialLifecycle,
            initialNetwork: initialNetwork,
            host: resolvedHost
        )
    }

    var snapshot: AppRuntimeSnapshot { hub.snapshot }

    @discardableResult
    func watchLifecycle(
        scope: Scope,
        onChange: @escaping @Sendable (AppLifecycleState) -> Void
    ) -> Disposable {
        hub.watchLifecycle(scope: scope, onChange: onChange)
    }

    @discardableResult
    func watchNetwork(
        scope: Scope,
        onChange: @escaping @Sendable (NetworkConnectivityState) -> Void
    ) -> Disposable {
        hub.watchNetwork(scope: scope, onChange: onChange)
    }

    /// Feeds host foreground/background lifecycle updates (e.g. from SwiftUI `scenePhase`).
    func updateLifecycle(_ next: AppLifecycleState) {
        guard !lock.withLock({ stopped }) else { return }
        hub.updateLifecycle(next)
    }

    func reportLifecycleState(_ state: AppLifecycleState) {
        updateLifecycle(state)
    }

    private func isActiveMonitor(_ monitor: NWPathMonitor, generation: UInt64) -> Bool {
        lock.withLock {
            !stopped && pathMonitor === monitor && monitorGeneration == generation
        }
    }

    /// Starts `NWPathMonitor` and binds cleanup (`pathMonitor.cancel()`) to `appScope.effect`.
    func attach(to appScope: Scope) {
        guard !appScope.isDisposed else { return }
        let started: (monitor: NWPathMonitor, generation: UInt64)? = lock.withLock {
            guard !attached, !stopped else { return nil }
            attached = true
            monitorGeneration &+= 1
            let next = NWPathMonitor()
            pathMonitor = next
            return (next, monitorGeneration)
        }
        guard let (monitor, generation) = started else { return }

        monitor.pathUpdateHandler = { [weak self] path in
            guard let self, self.isActiveMonitor(monitor, generation: generation) else { return }
            let state = Self.mapNetworkPath(path)
            guard self.isActiveMonitor(monitor, generation: generation) else { return }
            self.hub.updateNetwork(state)
        }

        _ = appScope.effect { [weak self] in
            self?.stop()
        }

        if isActiveMonitor(monitor, generation: generation) {
            monitor.start(queue: monitorQueue)
        }
    }

    func stop() {
        let monitor: NWPathMonitor? = lock.withLock {
            stopped = true
            monitorGeneration &+= 1
            let existing = pathMonitor
            pathMonitor = nil
            return existing
        }
        hub.close()
        monitor?.pathUpdateHandler = nil
        monitor?.cancel()
    }

    deinit {
        stop()
    }

    static func mapNetworkPath(_ path: NWPath) -> NetworkConnectivityState {
        mapPathFlags(
            isSatisfied: path.status == .satisfied,
            usesWifi: path.usesInterfaceType(.wifi),
            usesCellular: path.usesInterfaceType(.cellular),
            usesEthernet: path.usesInterfaceType(.wiredEthernet)
        )
    }

    static func mapPathFlags(
        isSatisfied: Bool,
        usesWifi: Bool,
        usesCellular: Bool,
        usesEthernet: Bool
    ) -> NetworkConnectivityState {
        guard isSatisfied else { return .offline }
        if usesWifi { return .wifi }
        if usesEthernet { return .ethernet }
        if usesCellular { return .cellular }
        return .unknown
    }

    private static func currentHostInfo() -> HostRuntimeInfo {
        let os = ProcessInfo.processInfo.operatingSystemVersion
        let osVersion = "iOS \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"
        let appVersion: String = {
            if let display = Bundle.main.object(forInfoDictionaryKey: "AADisplayVersion") as? String {
                let trimmed = display.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            if let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
                let trimmed = short.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            return "3.0.0"
        }()
        return HostRuntimeInfo(
            platform: "ios",
            osVersion: osVersion,
            appVersion: appVersion,
            channel: AppChannelConfig.current.channel
        )
    }
}
