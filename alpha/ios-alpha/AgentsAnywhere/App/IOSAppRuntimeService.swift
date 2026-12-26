// iOS production Layer 2 driver for `AppRuntimeService`.
//
// Encapsulates `Network.NWPathMonitor` and SwiftUI `ScenePhase` / UIKit foreground-background
// signals so `AppModel.swift` and Views have zero direct `import Network` or `NWPathMonitor`
// coupling. Cancels `NWPathMonitor` automatically when the bound `appScope` disposes.

import AAClientCore
import Foundation
import Network
import UIKit

final class IOSAppRuntimeService: AppRuntimeService, @unchecked Sendable {
    private let hub: AppRuntimeStateHub
    private let lock = NSLock()
    private var attached = false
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
        hub.updateLifecycle(next)
    }

    /// Starts `NWPathMonitor` and binds cleanup (`pathMonitor.cancel()`) to `appScope.effect`.
    func attach(to appScope: Scope) {
        guard !appScope.isDisposed else { return }
        let monitor: NWPathMonitor? = lock.withLock {
            guard !attached else { return nil }
            attached = true
            let next = NWPathMonitor()
            pathMonitor = next
            return next
        }
        guard let monitor else { return }

        monitor.pathUpdateHandler = { [weak self] path in
            let state = Self.mapNetworkPath(path)
            self?.hub.updateNetwork(state)
        }
        monitor.start(queue: monitorQueue)

        _ = appScope.effect { [weak self] in
            self?.stop()
        }
    }

    func stop() {
        let monitor: NWPathMonitor? = lock.withLock {
            let existing = pathMonitor
            pathMonitor = nil
            return existing
        }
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
