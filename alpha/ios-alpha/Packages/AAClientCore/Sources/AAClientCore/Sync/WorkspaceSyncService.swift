// Layer 4 pure Core `WorkspaceSyncService` conforming to `WorkspaceSyncDomain` (zero UIKit
// dependencies, 0ms deterministic with `FakeClockService`).
//
// 1:1 mirror of Android `:core/sync/WorkspaceSyncService.kt`.
//
// Owns:
// - Unified `WatchRetryPolicy`, `WatchErrorClassifier`, and `ClockService`-driven `WatchBackoffController`.
// - Account-level `controlWatchSlot` & `sessionsListSlot` (auto-cleared on `AccountSessionService` rotation).
// - Per-device `DeviceWatchSlots` (`sessionWatch`, `deviceWatch`, `cacheSave`) mounted onto each
//   device's `deviceScope` in `DeviceTopologyService` so offline/removal/account switch disposes all 3 atomically.
// - `startDeviceWatch(...)` consuming typed `DeviceClient.watch()` through `scopeDeviceRpcPlugins`.

import Foundation
import MeshCall

public enum WatchErrorKind: Equatable, Sendable {
    case unsupported
    case terminal
    case retryable
}

public enum WatchErrorClassifier {
    public static func classify(_ error: any Error) -> WatchErrorKind {
        if let mc = error as? MeshCallError {
            if mc.code == .methodNotFound {
                return .unsupported
            }
            if mc.code == .permissionDenied {
                return .terminal
            }
        }
        if let pairing = error as? PairingError, pairing.code.isTerminalWatchError {
            return .terminal
        }
        return .retryable
    }
}

public struct WatchRetryPolicy: Equatable, Sendable {
    public let initialBackoffMs: Int64
    public let maxBackoffMs: Int64
    public let healthyResetMs: Int64
    public let maxJitterMs: Int64

    public init(
        initialBackoffMs: Int64 = 1_000,
        maxBackoffMs: Int64 = 15_000,
        healthyResetMs: Int64 = 10_000,
        maxJitterMs: Int64 = 350
    ) {
        self.initialBackoffMs = initialBackoffMs
        self.maxBackoffMs = maxBackoffMs
        self.healthyResetMs = healthyResetMs
        self.maxJitterMs = maxJitterMs
    }

    public static let `default` = WatchRetryPolicy()
    public static let deviceWatch = WatchRetryPolicy(
        initialBackoffMs: 1_000,
        maxBackoffMs: 30_000,
        healthyResetMs: 10_000,
        maxJitterMs: 350
    )
    public static let sessionsWatch = WatchRetryPolicy(
        initialBackoffMs: 2_000,
        maxBackoffMs: 30_000,
        healthyResetMs: 10_000,
        maxJitterMs: 350
    )
    public static let todoWatch = WatchRetryPolicy(
        initialBackoffMs: 1_000,
        maxBackoffMs: 10_000,
        healthyResetMs: 10_000,
        maxJitterMs: 300
    )
}

/// Deterministic `ClockService`-backed exponential backoff tracker for long-lived watch streams.
/// Resets back to `policy.initialBackoffMs` once a stream stays healthy for at least
/// `policy.healthyResetMs` monotonic milliseconds.
public final class WatchBackoffController: @unchecked Sendable {
    public let policy: WatchRetryPolicy
    private let clock: any ClockService
    private let jitterProvider: @Sendable (Int64) -> Int64
    private let lock = NSLock()
    private var currentBackoffMs: Int64
    private var streamStartedMonoMs: Int64?

    public init(
        clock: any ClockService,
        policy: WatchRetryPolicy = .default,
        jitterProvider: @escaping @Sendable (Int64) -> Int64 = { maxMs in
            maxMs > 0 ? Int64.random(in: 0...maxMs) : 0
        }
    ) {
        self.clock = clock
        self.policy = policy
        self.jitterProvider = jitterProvider
        self.currentBackoffMs = policy.initialBackoffMs
    }

    public func markStreamStarted() {
        lock.withLock {
            streamStartedMonoMs = clock.monotonicMs()
        }
    }

    public func onEventReceived() {
        lock.withLock {
            guard let started = streamStartedMonoMs else { return }
            if clock.monotonicMs() - started >= policy.healthyResetMs {
                currentBackoffMs = policy.initialBackoffMs
            }
        }
    }

    public func nextDelayMs() -> Int64 {
        lock.withLock {
            if let started = streamStartedMonoMs,
               clock.monotonicMs() - started >= policy.healthyResetMs
            {
                currentBackoffMs = policy.initialBackoffMs
            }
            let base = currentBackoffMs
            let jitter: Int64 = policy.maxJitterMs > 0
                ? min(policy.maxJitterMs, max(0, jitterProvider(policy.maxJitterMs)))
                : 0
            currentBackoffMs = min(policy.maxBackoffMs, currentBackoffMs * 2)
            streamStartedMonoMs = nil
            return base + jitter
        }
    }

    public func reset() {
        lock.withLock {
            currentBackoffMs = policy.initialBackoffMs
            streamStartedMonoMs = nil
        }
    }
}

/// Per-device watch & cache-save slots mounted directly onto each device's `deviceScope`.
public final class DeviceWatchSlots: Sendable {
    public let sessionWatch = ScopedTaskSlot()
    public let deviceWatch = ScopedTaskSlot()
    public let cacheSave = ScopedTaskSlot()

    public init() {}

    public func clearAll() {
        sessionWatch.clear()
        deviceWatch.clear()
        cacheSave.clear()
    }
}

private let deviceWatchSlotsKey = ServiceKey<DeviceWatchSlots>("sync:deviceWatchSlots")

/// Cordis-Lite Layer 4 workspace sync domain service.
///
/// Coordinates account-level control-plane watch slots and per-device `DeviceWatchSlots` mounted on
/// `DeviceTopologyService` scopes, with `ClockService`-driven deterministic watch retries.
public final class WorkspaceSyncService: WorkspaceSyncDomain, @unchecked Sendable {
    public let appScope: Scope
    public let clock: any ClockService
    private let accountSession: AccountSessionService
    private let deviceTopology: DeviceTopologyService
    private let slotsLock = NSLock()

    public let controlWatchSlot = ScopedTaskSlot()
    public let sessionsListSlot = ScopedTaskSlot()

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        deviceTopology: DeviceTopologyService,
        clock: any ClockService
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.deviceTopology = deviceTopology
        self.clock = clock
        let detach = accountSession.onAccountScopeChanged { [weak self] _ in
            self?.controlWatchSlot.clear()
            self?.sessionsListSlot.clear()
        }
        appScope.onAbort { [weak self] in
            detach()
            self?.controlWatchSlot.clear()
            self?.sessionsListSlot.clear()
        }
    }

    public static func fromScope(_ appScope: Scope) throws -> WorkspaceSyncService {
        WorkspaceSyncService(
            appScope: appScope,
            accountSession: try appScope.require(DomainKeys.accountSession),
            deviceTopology: try appScope.require(DomainKeys.deviceTopology),
            clock: try appScope.require(PeripheralKeys.clock)
        )
    }

    public var isControlWatchActive: Bool {
        controlWatchSlot.isActive
    }

    public var isSessionsListActive: Bool {
        sessionsListSlot.isActive
    }

    public func stopControlWatch() {
        controlWatchSlot.clear()
    }

    public func stopSessionsList() {
        sessionsListSlot.clear()
    }

    public func deviceSlots(for deviceID: String) -> DeviceWatchSlots? {
        deviceTopology.deviceScope(for: deviceID)?.get(deviceWatchSlotsKey)
    }

    public func ensureDeviceSlots(for deviceID: String) -> (scope: Scope, slots: DeviceWatchSlots)? {
        guard let scope = deviceTopology.ensureDeviceScope(for: deviceID), scope.isLive else {
            return nil
        }
        let resolved: DeviceWatchSlots? = slotsLock.withLock {
            if let existing = scope.get(deviceWatchSlotsKey) {
                return existing
            }
            let created = DeviceWatchSlots()
            do {
                try scope.provide(deviceWatchSlotsKey, created)
                return created
            } catch {
                return nil
            }
        }
        guard let slots = resolved else { return nil }
        return (scope, slots)
    }

    public func isDeviceWatchActive(for deviceID: String) -> Bool {
        deviceSlots(for: deviceID)?.deviceWatch.isActive == true
    }

    public func isSessionWatchActive(for deviceID: String) -> Bool {
        deviceSlots(for: deviceID)?.sessionWatch.isActive == true
    }

    public func isCacheSaveActive(for deviceID: String) -> Bool {
        deviceSlots(for: deviceID)?.cacheSave.isActive == true
    }

    /// Pauses low-priority `Device/watch` loops across all active device scopes in background while
    /// keeping `sessionWatch`, `cacheSave`, and the authoritative `deviceScope` (with RPC plugins) live.
    public func pauseDeviceSettingsWatchers() {
        for deviceID in deviceTopology.activeDeviceScopeIDs {
            deviceSlots(for: deviceID)?.deviceWatch.clear()
        }
    }

    /// Pauses BOTH `Device/watch` and `watch_sessions` loops across all active device scopes for
    /// backgrounding while strictly preserving queued/in-flight `cacheSave` writes and the
    /// authoritative `deviceScope`.
    public func pauseAllWatchLoopsForBackground() {
        for deviceID in deviceTopology.activeDeviceScopeIDs {
            if let slots = deviceSlots(for: deviceID) {
                slots.deviceWatch.clear()
                slots.sessionWatch.clear()
            }
        }
    }

    public func stopDeviceWatchers(for deviceID: String) {
        deviceTopology.disposeDeviceScope(for: deviceID)
    }

    public func stopAllDeviceWatchers() {
        deviceTopology.disposeAllDeviceScopes()
    }

    /// Launches a scoped `aa.v3.Device/watch` stream loop inside `deviceID`'s `deviceScope` using
    /// `scopeDeviceRpcPlugins(watchScope, deviceID: deviceID).device.watch()` and `clock`-driven backoff.
    @discardableResult
    public func startDeviceWatch(
        for deviceID: String,
        retryPolicy: WatchRetryPolicy = .deviceWatch,
        jitterProvider: @escaping @Sendable (Int64) -> Int64 = { maxMs in
            maxMs > 0 ? Int64.random(in: 0...maxMs) : 0
        },
        shouldContinue: @escaping @Sendable () async -> Bool = { true },
        onAttemptStart: (@Sendable () async -> Void)? = nil,
        classifyError: @escaping @Sendable (any Error) async -> any Error = { $0 },
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void,
        onUnsupported: @escaping @Sendable () async -> Void = {},
        onTerminalError: @escaping @Sendable (any Error) async -> Void = { _ in },
        onRetryableError: @escaping @Sendable (any Error) async -> Void = { _ in }
    ) -> Scope? {
        guard let (deviceScope, slots) = ensureDeviceSlots(for: deviceID) else {
            return nil
        }
        let clockRef = clock
        return slots.deviceWatch.replace(under: deviceScope, name: "device-watch:\(deviceID)") { watchScope in
            let backoff = WatchBackoffController(
                clock: clockRef,
                policy: retryPolicy,
                jitterProvider: jitterProvider
            )
            let deviceClient: DeviceClient? = (try? scopeDeviceRpcPlugins(watchScope, deviceID: deviceID).device)
                ?? deviceScope.get(RpcKeys.device)
            guard let deviceClient else { return }

            while !Task.isCancelled && !watchScope.isDisposed {
                guard await shouldContinue(), !Task.isCancelled, !watchScope.isDisposed else { return }
                await onAttemptStart?()
                guard !Task.isCancelled, !watchScope.isDisposed else { return }
                backoff.markStreamStarted()
                do {
                    let stream = try await deviceClient.watch()
                    for try await event in stream {
                        guard !Task.isCancelled, !watchScope.isDisposed else { return }
                        backoff.onEventReceived()
                        await onEvent(event)
                    }
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    let classified = await classifyError(error)
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    switch WatchErrorClassifier.classify(classified) {
                    case .unsupported:
                        await onUnsupported()
                        return
                    case .terminal:
                        await onTerminalError(classified)
                        return
                    case .retryable:
                        await onRetryableError(classified)
                    }
                }

                guard !Task.isCancelled, !watchScope.isDisposed else { return }
                guard await shouldContinue(), !Task.isCancelled, !watchScope.isDisposed else { return }
                let delayMs = backoff.nextDelayMs()
                do {
                    try await clockRef.sleep(ms: delayMs, scope: watchScope)
                } catch {
                    return
                }
            }
        }
    }
}
