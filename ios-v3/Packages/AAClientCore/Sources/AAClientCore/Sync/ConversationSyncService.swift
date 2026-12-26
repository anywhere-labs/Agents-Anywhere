// Layer 4 pure Core `ConversationSyncService` conforming to `ConversationSyncDomain` (zero UIKit
// dependencies, 0ms deterministic with `FakeClockService`).
//
// 1:1 mirror of Android `:core/sync/ConversationSyncService.kt`.
//
// Owns:
// - Multi-window / primary conversation lifecycle scopes (`accountScope -> conversation:...`) via
//   `ScopedKeyedRegistry<String>` keyed by `windowID` (default `"primary"`), so switching sessions
//   in one window atomically tears down only that window while multi-window / auxiliary sheets stay
//   isolated, and rotating/disposing `accountScope` cascades teardown across ALL open windows.
// - Per-conversation `ActiveConversationHandle` encapsulating its own `ConversationSyncStateMachine`,
//   `ClockService`-driven `scheduleSyncClear`, `WatchBackoffController` factory, and 5 child slots
//   (`watchSlot`, `todoWatchSlot`, `syncClearSlot`, `commandsFetchSlot`, `draftSaveSlot`).
// - Strict parent-scope enforcement: NEVER mints an orphan `Scope.root` when `accountScope` is
//   disposed, and ignores late callbacks on already-disposed handles deterministically.

import Foundation

/// Per-conversation authoritative lifecycle handle owned by `ConversationSyncService`.
///
/// Lock-ordering discipline: internal `lock` guards ONLY `stateMachine` and is NEVER held while
/// calling `Scope`, `ScopedTaskSlot`, or `ClockService` operations.
public final class ActiveConversationHandle: @unchecked Sendable {
    public let deviceID: String
    public let sessionID: String
    public let windowID: String
    public let scope: Scope
    public let clock: any ClockService
    public let watchSlot = ScopedTaskSlot()
    public let todoWatchSlot = ScopedTaskSlot()
    public let syncClearSlot = ScopedTaskSlot()
    public let commandsFetchSlot = ScopedTaskSlot()
    public let draftSaveSlot = ScopedTaskSlot()

    private let lock = NSLock()
    private var stateMachine = ConversationSyncStateMachine()

    public init(
        deviceID: String,
        sessionID: String,
        scope: Scope,
        clock: any ClockService,
        windowID: String = ConversationSyncService.defaultWindowID
    ) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.scope = scope
        self.clock = clock
        self.windowID = windowID
        scope.onAbort { [weak self] in
            guard let self else { return }
            self.lock.withLock {
                self.stateMachine.resetToLive()
            }
        }
    }

    public var isLive: Bool {
        scope.isLive
    }

    public var currentPhase: ConversationSyncPhase {
        guard !scope.isDisposed else { return .live }
        return lock.withLock { stateMachine.phase }
    }

    public var awaitingFreshSnapshot: Bool {
        guard !scope.isDisposed else { return false }
        return lock.withLock { stateMachine.awaitingFreshSnapshot }
    }

    /// Creates a `ClockService`-driven watch retry backoff controller for this conversation.
    public func makeWatchBackoff(
        policy: WatchRetryPolicy = .default,
        jitterProvider: @escaping @Sendable (Int64) -> Int64 = { maxMs in
            maxMs > 0 ? Int64.random(in: 0...maxMs) : 0
        }
    ) -> WatchBackoffController {
        WatchBackoffController(clock: clock, policy: policy, jitterProvider: jitterProvider)
    }

    @discardableResult
    public func beginForegroundResume(
        hasExistingSnapshot: Bool,
        streamAlive: Bool
    ) -> ConversationSyncPhase {
        guard !scope.isDisposed else { return .live }
        syncClearSlot.clear()
        return lock.withLock {
            guard !scope.isDisposed else { return .live }
            stateMachine.beginForegroundResume(
                hasExistingSnapshot: hasExistingSnapshot,
                streamAlive: streamAlive
            )
            return stateMachine.phase
        }
    }

    @discardableResult
    public func beginManualReconnect(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        guard !scope.isDisposed else { return .live }
        syncClearSlot.clear()
        return lock.withLock {
            guard !scope.isDisposed else { return .live }
            stateMachine.beginManualReconnect(hasExistingSnapshot: hasExistingSnapshot)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func handleStreamOpened(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        guard !scope.isDisposed else { return .live }
        syncClearSlot.clear()
        return lock.withLock {
            guard !scope.isDisposed else { return .live }
            stateMachine.handleStreamOpened(hasExistingSnapshot: hasExistingSnapshot)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func handleSnapshotReceived(loadState: String?) -> Bool {
        guard !scope.isDisposed else { return false }
        return lock.withLock {
            guard !scope.isDisposed else { return false }
            return stateMachine.handleSnapshotReceived(loadState: loadState)
        }
    }

    @discardableResult
    public func handleLoadStateEvent(_ loadState: String) -> Bool {
        guard !scope.isDisposed else { return false }
        return lock.withLock {
            guard !scope.isDisposed else { return false }
            return stateMachine.handleLoadStateEvent(loadState)
        }
    }

    @discardableResult
    public func handleTransportDropped(deviceOnline: Bool) -> ConversationSyncPhase {
        guard !scope.isDisposed else { return .live }
        syncClearSlot.clear()
        return lock.withLock {
            guard !scope.isDisposed else { return .live }
            stateMachine.handleTransportDropped(deviceOnline: deviceOnline)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func resetToLive() -> ConversationSyncPhase {
        syncClearSlot.clear()
        return lock.withLock {
            stateMachine.resetToLive()
            return stateMachine.phase
        }
    }

    /// Schedules a `ClockService`-backed delayed banner-clear callback on `syncClearSlot`.
    /// Returns `nil` when this handle is already disposed; cancelled automatically if reconnect,
    /// transport drop, conversation switch, or account rotation occurs before `delayMs` elapses.
    @discardableResult
    public func scheduleSyncClear(
        delayMs: Int64 = ConversationSyncService.defaultSyncClearDelayMs,
        onCleared: @escaping @Sendable () async -> Void
    ) -> Scope? {
        guard !scope.isDisposed else { return nil }
        let clockRef = clock
        let ownerScope = scope
        return syncClearSlot.replace(
            under: scope,
            name: "sync-clear:\(deviceID)/\(sessionID)"
        ) { clearScope in
            do {
                try await clockRef.sleep(ms: delayMs, scope: clearScope)
            } catch {
                return
            }
            guard !Task.isCancelled, !clearScope.isDisposed, !ownerScope.isDisposed else { return }
            await onCleared()
        }
    }

    /// Disposes this conversation handle's scope and resets its sync state machine.
    public func close() {
        syncClearSlot.clear()
        lock.withLock {
            stateMachine.resetToLive()
        }
        scope.disposeAsync()
    }
}

/// Cordis-Lite Layer 4 active conversation sync domain service.
///
/// Lock-ordering discipline: internal `lock` guards ONLY `handles` and is NEVER held while calling
/// `Scope` or `ScopedKeyedRegistry` operations.
public final class ConversationSyncService: ConversationSyncDomain, @unchecked Sendable {
    public static let defaultWindowID: String = "primary"
    public static let defaultSyncClearDelayMs: Int64 = 50

    public let appScope: Scope
    public let clock: any ClockService
    private let accountSession: AccountSessionService
    private let lock = NSLock()
    private let conversationScopes = ScopedKeyedRegistry<String>()
    private var handles: [String: ActiveConversationHandle] = [:]

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        clock: any ClockService
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.clock = clock
        let detach = accountSession.onAccountScopeChanged { [weak self] _ in
            self?.closeAllConversations()
        }
        appScope.onAbort { [weak self] in
            detach()
            self?.closeAllConversations()
        }
    }

    public static func fromScope(_ appScope: Scope) throws -> ConversationSyncService {
        ConversationSyncService(
            appScope: appScope,
            accountSession: try appScope.require(DomainKeys.accountSession),
            clock: try appScope.require(PeripheralKeys.clock)
        )
    }

    /// Primary-window active conversation handle (`windowID == defaultWindowID`).
    public var currentConversation: ActiveConversationHandle? {
        conversation(windowID: Self.defaultWindowID)
    }

    /// Returns the live `ActiveConversationHandle` registered for `windowID`, if any.
    public func conversation(windowID: String = ConversationSyncService.defaultWindowID) -> ActiveConversationHandle? {
        let candidate = lock.withLock { handles[windowID] }
        guard let candidate, candidate.isLive else { return nil }
        return candidate
    }

    /// All window IDs currently hosting a live conversation handle.
    public var activeWindowIDs: Set<String> {
        let snapshot = lock.withLock { Array(handles) }
        return Set(snapshot.compactMap { win, handle in handle.isLive ? win : nil })
    }

    /// Number of currently live conversation handles across all windows.
    public var activeConversationCount: Int {
        activeWindowIDs.count
    }

    public var currentPhase: ConversationSyncPhase {
        currentConversation?.currentPhase ?? .live
    }

    public var awaitingFreshSnapshot: Bool {
        currentConversation?.awaitingFreshSnapshot ?? false
    }

    /// Atomically disposes any previously open conversation scope in `windowID` (without disturbing
    /// other windows) and forks a fresh conversation scope under the current live `accountScope`.
    ///
    /// Returns `nil` if `appScope` or `accountScope` is missing/disposed — NEVER falls back to an
    /// orphan `Scope.root`.
    @discardableResult
    public func openConversation(
        deviceID: String,
        sessionID: String,
        windowID: String = ConversationSyncService.defaultWindowID
    ) -> ActiveConversationHandle? {
        guard !appScope.isDisposed,
              let parentAccount = accountSession.currentAccountScope,
              !parentAccount.isDisposed
        else {
            closeConversation(windowID: windowID)
            return nil
        }
        let scopeName = windowID == Self.defaultWindowID
            ? "conversation:\(deviceID)/\(sessionID)"
            : "conversation:\(windowID):\(deviceID)/\(sessionID)"
        guard let nextScope = conversationScopes.replace(
            for: windowID,
            under: parentAccount,
            name: scopeName
        ) else {
            return nil
        }

        let handle = ActiveConversationHandle(
            deviceID: deviceID,
            sessionID: sessionID,
            scope: nextScope,
            clock: clock,
            windowID: windowID
        )
        let displaced: ActiveConversationHandle? = lock.withLock {
            if nextScope.isDisposed {
                return handle
            }
            return handles.updateValue(handle, forKey: windowID)
        }
        if displaced === handle {
            handle.close()
            return nil
        }
        displaced?.close()

        nextScope.onAbort { [weak self, weak handle] in
            guard let self, let handle else { return }
            self.lock.withLock {
                if self.handles[windowID] === handle {
                    self.handles.removeValue(forKey: windowID)
                }
            }
        }
        return handle
    }

    /// Closes the conversation registered in `windowID`. When `ifMatching` is non-nil, closes ONLY
    /// if `ifMatching` is still the active handle for `windowID` (preventing a stale controller's
    /// teardown from closing a newer conversation that already replaced `windowID`).
    public func closeConversation(
        windowID: String = ConversationSyncService.defaultWindowID,
        ifMatching: ActiveConversationHandle? = nil
    ) {
        let removed: ActiveConversationHandle? = lock.withLock {
            let current = handles[windowID]
            if let ifMatching, current !== ifMatching {
                return nil
            }
            return handles.removeValue(forKey: windowID)
        }
        if ifMatching == nil {
            conversationScopes.dispose(for: windowID)
            removed?.close()
        } else if let removed {
            conversationScopes.finish(for: windowID, scope: removed.scope)
            removed.close()
        } else {
            ifMatching?.close()
        }
    }

    /// Atomically closes ALL active conversation handles across every window.
    public func closeAllConversations() {
        let all = lock.withLock { () -> [ActiveConversationHandle] in
            let copy = Array(handles.values)
            handles.removeAll()
            return copy
        }
        conversationScopes.disposeAll()
        for handle in all {
            handle.close()
        }
    }

    // MARK: - Primary-window convenience forwarding (delegates directly to `currentConversation`)

    @discardableResult
    public func scheduleSyncClear(
        delayMs: Int64 = ConversationSyncService.defaultSyncClearDelayMs,
        onCleared: @escaping @Sendable () async -> Void
    ) -> Scope? {
        currentConversation?.scheduleSyncClear(delayMs: delayMs, onCleared: onCleared)
    }

    @discardableResult
    public func beginForegroundResume(
        hasExistingSnapshot: Bool,
        streamAlive: Bool
    ) -> ConversationSyncPhase {
        currentConversation?.beginForegroundResume(
            hasExistingSnapshot: hasExistingSnapshot,
            streamAlive: streamAlive
        ) ?? .live
    }

    @discardableResult
    public func beginManualReconnect(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        currentConversation?.beginManualReconnect(hasExistingSnapshot: hasExistingSnapshot) ?? .live
    }

    @discardableResult
    public func handleStreamOpened(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        currentConversation?.handleStreamOpened(hasExistingSnapshot: hasExistingSnapshot) ?? .live
    }

    @discardableResult
    public func handleSnapshotReceived(loadState: String?) -> Bool {
        currentConversation?.handleSnapshotReceived(loadState: loadState) ?? false
    }

    @discardableResult
    public func handleLoadStateEvent(_ loadState: String) -> Bool {
        currentConversation?.handleLoadStateEvent(loadState) ?? false
    }

    @discardableResult
    public func handleTransportDropped(deviceOnline: Bool) -> ConversationSyncPhase {
        currentConversation?.handleTransportDropped(deviceOnline: deviceOnline) ?? .live
    }

    @discardableResult
    public func resetToLive() -> ConversationSyncPhase {
        currentConversation?.resetToLive() ?? .live
    }
}
