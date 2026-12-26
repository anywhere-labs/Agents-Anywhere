// Canonical Cordis-Lite Layer 2 peripheral service (`AppRuntimeService`) abstracting platform
// foreground/background lifecycle, network connectivity state, and static host runtime metadata.
//
// 1:1 mirror of Android `:core/services/AppRuntimeService.kt`.
//
// Explicit capability contract (ArkTS / HarmonyOS / Android / iOS parity):
// - NEVER masks platform invisibility or denied permission behind fake defaults:
//   `AppLifecycleState.unknown` and `NetworkConnectivityState.unknown` are first-class states.
// - `AppRuntimeSnapshot.isForeground` is strictly `true` ONLY when `lifecycle == .foreground`.
// - Every watcher automatically detaches on `scope.dispose()` with zero abort-listener leaks.

import Foundation

/// Application foreground/background visibility state.
public enum AppLifecycleState: String, Sendable, Hashable {
    case foreground
    case background
    case unknown
}

/// Coarse transport connectivity state (never conflates `.unknown` with `.offline` or online).
public enum NetworkConnectivityState: String, Sendable, Hashable {
    case wifi
    case cellular
    case ethernet
    case offline
    case unknown

    /// True ONLY when the platform explicitly reports an active online transport.
    public var isOnline: Bool {
        switch self {
        case .wifi, .cellular, .ethernet: return true
        case .offline, .unknown: return false
        }
    }

    /// True ONLY when the platform explicitly reports no active network connectivity.
    public var isDefinitelyOffline: Bool {
        self == .offline
    }
}

/// Static host environment metadata resolved once at platform root composition.
public struct HostRuntimeInfo: Sendable, Hashable {
    public let platform: String
    public let osVersion: String
    public let appVersion: String
    public let channel: String

    public init(platform: String, osVersion: String, appVersion: String, channel: String) {
        self.platform = platform
        self.osVersion = osVersion
        self.appVersion = appVersion
        self.channel = channel
    }

    public static let unknown = HostRuntimeInfo(
        platform: "unknown",
        osVersion: "unknown",
        appVersion: "0.0.0",
        channel: "release"
    )
}

/// Atomic point-in-time snapshot of application lifecycle, connectivity, and host identity.
public struct AppRuntimeSnapshot: Sendable, Hashable {
    public let lifecycle: AppLifecycleState
    public let network: NetworkConnectivityState
    public let host: HostRuntimeInfo

    /// Strictly `true` only when `lifecycle` is explicitly `.foreground`.
    public var isForeground: Bool {
        lifecycle == .foreground
    }

    public init(
        lifecycle: AppLifecycleState,
        network: NetworkConnectivityState,
        host: HostRuntimeInfo
    ) {
        self.lifecycle = lifecycle
        self.network = network
        self.host = host
    }
}

/// Layer 2 peripheral service mounted on `appScope` at `PeripheralKeys.appRuntime`.
///
/// Platform roots provide concrete drivers (`IOSAppRuntimeService`, `AndroidAppRuntimeService`);
/// tests inject `FakeAppRuntimeService`.
public protocol AppRuntimeService: Sendable {
    /// O(1) synchronous snapshot of current lifecycle, connectivity, and host metadata.
    var snapshot: AppRuntimeSnapshot { get }

    /// Subscribes to deduplicated `AppLifecycleState` transitions until either the returned
    /// `Disposable` is invoked or `scope` is disposed.
    @discardableResult
    func watchLifecycle(
        scope: Scope,
        onChange: @escaping @Sendable (AppLifecycleState) -> Void
    ) -> Disposable

    /// Subscribes to deduplicated `NetworkConnectivityState` transitions until either the returned
    /// `Disposable` is invoked or `scope` is disposed.
    @discardableResult
    func watchNetwork(
        scope: Scope,
        onChange: @escaping @Sendable (NetworkConnectivityState) -> Void
    ) -> Disposable
}

/// Optional write-side reporting capability implemented by host lifecycle drivers
/// (`IOSAppRuntimeService`) and `FakeAppRuntimeService` so app roots can forward host lifecycle
/// signals (`ScenePhase`) without downcasting to a concrete platform driver type.
public protocol AppRuntimeLifecycleReporting: Sendable {
    func reportLifecycleState(_ state: AppLifecycleState)
}

/// Thread-safe, lock-ordered state & watcher hub shared by `FakeAppRuntimeService` and platform
/// drivers (`IOSAppRuntimeService`) so callback delivery never occurs while holding internal locks
/// and `scope.dispose()` cleans up both the watcher entry and its `onAbort` handle.
public final class AppRuntimeStateHub: AppRuntimeService, @unchecked Sendable {
    private final class WatcherEntry<Value: Equatable & Sendable>: @unchecked Sendable {
        let id: UInt64
        let scope: Scope
        let callback: @Sendable (Value) -> Void
        var lastDelivered: Value
        var detachAbort: Disposable?
        var active: Bool = true

        init(
            id: UInt64,
            scope: Scope,
            callback: @escaping @Sendable (Value) -> Void,
            lastDelivered: Value
        ) {
            self.id = id
            self.scope = scope
            self.callback = callback
            self.lastDelivered = lastDelivered
        }
    }

    private let lock = NSLock()
    private var nextWatcherID: UInt64 = 1
    private var closed: Bool = false
    private var currentSnapshot: AppRuntimeSnapshot
    private var lifecycleWatchers: [UInt64: WatcherEntry<AppLifecycleState>] = [:]
    private var networkWatchers: [UInt64: WatcherEntry<NetworkConnectivityState>] = [:]

    public init(
        initialLifecycle: AppLifecycleState = .unknown,
        initialNetwork: NetworkConnectivityState = .unknown,
        host: HostRuntimeInfo = .unknown
    ) {
        self.currentSnapshot = AppRuntimeSnapshot(
            lifecycle: initialLifecycle,
            network: initialNetwork,
            host: host
        )
    }

    public var snapshot: AppRuntimeSnapshot {
        lock.withLock { currentSnapshot }
    }

    public var isClosed: Bool {
        lock.withLock { closed }
    }

    public var activeLifecycleWatcherCount: Int {
        lock.withLock { lifecycleWatchers.count }
    }

    public var activeNetworkWatcherCount: Int {
        lock.withLock { networkWatchers.count }
    }

    public var activeWatcherCount: Int {
        lock.withLock { lifecycleWatchers.count + networkWatchers.count }
    }

    /// Permanently closes this hub (idempotent): detaches all watchers (releasing their
    /// `scope.onAbort` listeners outside the lock) and blocks all subsequent late updates
    /// from mutating `snapshot` or firing callbacks.
    public func close() {
        let detaches: [Disposable] = lock.withLock {
            guard !closed else { return [] }
            closed = true
            var handles: [Disposable] = []
            for entry in lifecycleWatchers.values {
                entry.active = false
                if let d = entry.detachAbort { handles.append(d) }
                entry.detachAbort = nil
            }
            for entry in networkWatchers.values {
                entry.active = false
                if let d = entry.detachAbort { handles.append(d) }
                entry.detachAbort = nil
            }
            lifecycleWatchers.removeAll()
            networkWatchers.removeAll()
            return handles
        }
        for detach in detaches {
            detach()
        }
    }

    public func updateLifecycle(_ next: AppLifecycleState) {
        let deliveries: [(WatcherEntry<AppLifecycleState>, AppLifecycleState)] = lock.withLock {
            guard !closed, currentSnapshot.lifecycle != next else { return [] }
            currentSnapshot = AppRuntimeSnapshot(
                lifecycle: next,
                network: currentSnapshot.network,
                host: currentSnapshot.host
            )
            var out: [(WatcherEntry<AppLifecycleState>, AppLifecycleState)] = []
            for entry in lifecycleWatchers.values where entry.active && !entry.scope.isDisposed && entry.lastDelivered != next {
                entry.lastDelivered = next
                out.append((entry, next))
            }
            return out
        }
        for (entry, value) in deliveries {
            let stillActive = lock.withLock { !closed && entry.active }
            guard stillActive, !entry.scope.isDisposed else { continue }
            entry.callback(value)
        }
    }

    public func updateNetwork(_ next: NetworkConnectivityState) {
        let deliveries: [(WatcherEntry<NetworkConnectivityState>, NetworkConnectivityState)] = lock.withLock {
            guard !closed, currentSnapshot.network != next else { return [] }
            currentSnapshot = AppRuntimeSnapshot(
                lifecycle: currentSnapshot.lifecycle,
                network: next,
                host: currentSnapshot.host
            )
            var out: [(WatcherEntry<NetworkConnectivityState>, NetworkConnectivityState)] = []
            for entry in networkWatchers.values where entry.active && !entry.scope.isDisposed && entry.lastDelivered != next {
                entry.lastDelivered = next
                out.append((entry, next))
            }
            return out
        }
        for (entry, value) in deliveries {
            let stillActive = lock.withLock { !closed && entry.active }
            guard stillActive, !entry.scope.isDisposed else { continue }
            entry.callback(value)
        }
    }

    @discardableResult
    public func watchLifecycle(
        scope: Scope,
        onChange: @escaping @Sendable (AppLifecycleState) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let entry: WatcherEntry<AppLifecycleState>? = lock.withLock {
            guard !closed, !scope.isDisposed else { return nil }
            let id = nextWatcherID
            nextWatcherID &+= 1
            let e = WatcherEntry(id: id, scope: scope, callback: onChange, lastDelivered: currentSnapshot.lifecycle)
            lifecycleWatchers[id] = e
            return e
        }
        guard let entry else { return {} }

        let abortHandle = scope.onAbort { [weak self, entry] in
            guard let self else { return }
            self.lock.withLock {
                guard entry.active else { return }
                entry.active = false
                entry.detachAbort = nil
                self.lifecycleWatchers.removeValue(forKey: entry.id)
            }
        }
        let disposedEarly: Bool = lock.withLock {
            if !closed && entry.active && !scope.isDisposed {
                entry.detachAbort = abortHandle
                return false
            } else {
                entry.active = false
                lifecycleWatchers.removeValue(forKey: entry.id)
                return true
            }
        }
        if disposedEarly {
            abortHandle()
            return {}
        }
        return { [weak self, entry] in
            guard let self else { return }
            let detach: Disposable? = self.lock.withLock {
                guard entry.active else { return nil }
                entry.active = false
                let d = entry.detachAbort
                entry.detachAbort = nil
                self.lifecycleWatchers.removeValue(forKey: entry.id)
                return d
            }
            detach?()
        }
    }

    @discardableResult
    public func watchNetwork(
        scope: Scope,
        onChange: @escaping @Sendable (NetworkConnectivityState) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let entry: WatcherEntry<NetworkConnectivityState>? = lock.withLock {
            guard !closed, !scope.isDisposed else { return nil }
            let id = nextWatcherID
            nextWatcherID &+= 1
            let e = WatcherEntry(id: id, scope: scope, callback: onChange, lastDelivered: currentSnapshot.network)
            networkWatchers[id] = e
            return e
        }
        guard let entry else { return {} }

        let abortHandle = scope.onAbort { [weak self, entry] in
            guard let self else { return }
            self.lock.withLock {
                guard entry.active else { return }
                entry.active = false
                entry.detachAbort = nil
                self.networkWatchers.removeValue(forKey: entry.id)
            }
        }
        let disposedEarly: Bool = lock.withLock {
            if !closed && entry.active && !scope.isDisposed {
                entry.detachAbort = abortHandle
                return false
            } else {
                entry.active = false
                networkWatchers.removeValue(forKey: entry.id)
                return true
            }
        }
        if disposedEarly {
            abortHandle()
            return {}
        }
        return { [weak self, entry] in
            guard let self else { return }
            let detach: Disposable? = self.lock.withLock {
                guard entry.active else { return nil }
                entry.active = false
                let d = entry.detachAbort
                entry.detachAbort = nil
                self.networkWatchers.removeValue(forKey: entry.id)
                return d
            }
            detach?()
        }
    }
}

/// Deterministic pure-memory test driver for `AppRuntimeService`.
public final class FakeAppRuntimeService: AppRuntimeService, AppRuntimeLifecycleReporting, @unchecked Sendable {
    private let hub: AppRuntimeStateHub

    public init(
        initialLifecycle: AppLifecycleState = .unknown,
        initialNetwork: NetworkConnectivityState = .unknown,
        host: HostRuntimeInfo = HostRuntimeInfo(
            platform: "ios",
            osVersion: "test",
            appVersion: "3.0.0-test",
            channel: "alpha"
        )
    ) {
        self.hub = AppRuntimeStateHub(
            initialLifecycle: initialLifecycle,
            initialNetwork: initialNetwork,
            host: host
        )
    }

    public var snapshot: AppRuntimeSnapshot { hub.snapshot }
    public var activeLifecycleWatcherCount: Int { hub.activeLifecycleWatcherCount }
    public var activeNetworkWatcherCount: Int { hub.activeNetworkWatcherCount }
    public var activeWatcherCount: Int { hub.activeWatcherCount }

    public func setLifecycle(_ next: AppLifecycleState) {
        hub.updateLifecycle(next)
    }

    public func reportLifecycleState(_ state: AppLifecycleState) {
        setLifecycle(state)
    }

    public func setNetwork(_ next: NetworkConnectivityState) {
        hub.updateNetwork(next)
    }

    @discardableResult
    public func watchLifecycle(
        scope: Scope,
        onChange: @escaping @Sendable (AppLifecycleState) -> Void
    ) -> Disposable {
        hub.watchLifecycle(scope: scope, onChange: onChange)
    }

    @discardableResult
    public func watchNetwork(
        scope: Scope,
        onChange: @escaping @Sendable (NetworkConnectivityState) -> Void
    ) -> Disposable {
        hub.watchNetwork(scope: scope, onChange: onChange)
    }
}

/// Network connectivity recovery trigger policy for `bindAppRuntimeTransitions`.
public enum NetworkRecoveryPolicy: Sendable, Hashable {
    /// Trigger recovery only when transitioning to an online transport after explicit `.offline`.
    case afterOfflineOnly
    /// Trigger recovery whenever transitioning to an online transport from any different known state
    /// (e.g. `.offline -> .wifi` or `.wifi -> .cellular`).
    case onOnlineTransition
}

private final class RuntimeTransitionStateBox: @unchecked Sendable {
    private let lock = NSLock()
    private var hasEnteredBackground: Bool
    private var hadNetworkLoss: Bool
    private var lastKnownNetwork: NetworkConnectivityState?

    init(initial: AppRuntimeSnapshot) {
        self.hasEnteredBackground = initial.lifecycle == .background
        self.hadNetworkLoss = initial.network == .offline
        self.lastKnownNetwork = initial.network == .unknown ? nil : initial.network
    }

    func markForeground() -> Bool {
        lock.withLock {
            let prev = hasEnteredBackground
            hasEnteredBackground = false
            return prev
        }
    }

    func markBackground() {
        lock.withLock {
            hasEnteredBackground = true
        }
    }

    func shouldRecover(on next: NetworkConnectivityState, policy: NetworkRecoveryPolicy) -> Bool {
        lock.withLock {
            switch policy {
            case .afterOfflineOnly:
                if next == .offline {
                    hadNetworkLoss = true
                    return false
                }
                if next.isOnline && hadNetworkLoss {
                    hadNetworkLoss = false
                    return true
                }
                return false
            case .onOnlineTransition:
                if next == .unknown {
                    return false
                }
                let previous = lastKnownNetwork
                lastKnownNetwork = next
                return previous != nil && previous != next && next.isOnline
            }
        }
    }
}

/// Reusable scoped bridge connecting `AppRuntimeService` lifecycle and connectivity watchers to
/// application-root callbacks with deterministic `ClockService`-backed debouncing.
///
/// Guarantees:
/// - `.unknown` lifecycle NEVER fires `onForeground` or `onBackground`.
/// - `.unknown -> .foreground` reports `returnedFromBackground = false`; `.background -> .foreground`
///   reports `returnedFromBackground = true`.
/// - `.unknown -> .wifi` cold-start initial observation NEVER triggers a spurious reconnect.
/// - Disposing `scope` unregisters all watchers and cancels any pending debounce sleep immediately.
@discardableResult
public func bindAppRuntimeTransitions(
    scope: Scope,
    runtime: any AppRuntimeService,
    clock: any ClockService,
    recoveryPolicy: NetworkRecoveryPolicy = .onOnlineTransition,
    networkDebounceMs: Int64 = 0,
    onForeground: @escaping @Sendable (_ returnedFromBackground: Bool) -> Void,
    onBackground: @escaping @Sendable () -> Void,
    onNetworkRecovered: @escaping @Sendable () async -> Void
) -> Disposable {
    if scope.isDisposed { return {} }
    let stateBox = RuntimeTransitionStateBox(initial: runtime.snapshot)
    let debounceSlot = ScopedTaskSlot()

    let lifecycleSub = runtime.watchLifecycle(scope: scope) { state in
        switch state {
        case .foreground:
            let fromBackground = stateBox.markForeground()
            onForeground(fromBackground)
        case .background:
            stateBox.markBackground()
            debounceSlot.clear()
            onBackground()
        case .unknown:
            break
        }
    }

    let networkSub = runtime.watchNetwork(scope: scope) { next in
        guard stateBox.shouldRecover(on: next, policy: recoveryPolicy), !scope.isDisposed else {
            return
        }
        debounceSlot.replace(under: scope, name: "app-runtime-network-recover") { slotScope in
            if networkDebounceMs > 0 {
                do {
                    try await clock.sleep(ms: networkDebounceMs, scope: slotScope)
                } catch {
                    return
                }
            }
            guard !slotScope.isDisposed, !Task.isCancelled else { return }
            await onNetworkRecovered()
        }
    }

    return {
        lifecycleSub()
        networkSub()
        debounceSlot.clear()
    }
}
