// Layer 4 pure Core `ConversationSyncService` conforming to `ConversationSyncDomain` (zero UIKit
// dependencies, 0ms deterministic with `FakeClockService`).
//
// 1:1 mirror of Android `:core/sync/ConversationSyncService.kt`.
//
// Owns:
// - Active conversation lifecycle scope (`accountScope -> conversation:<deviceID>/<sessionID>`) via
//   `activeConversationSlot` (`ScopedTaskSlot`), automatically tearing down on switch or account rotation.
// - `ActiveConversationHandle` exposing the 5 standard conversation child slots (`watchSlot`,
//   `todoWatchSlot`, `syncClearSlot`, `commandsFetchSlot`, `draftSaveSlot`).
// - `ConversationSyncStateMachine` transitions + `ClockService`-driven `scheduleSyncClear`.

import Foundation

public final class ActiveConversationHandle: Sendable {
    public let deviceID: String
    public let sessionID: String
    public let scope: Scope
    public let watchSlot = ScopedTaskSlot()
    public let todoWatchSlot = ScopedTaskSlot()
    public let syncClearSlot = ScopedTaskSlot()
    public let commandsFetchSlot = ScopedTaskSlot()
    public let draftSaveSlot = ScopedTaskSlot()

    public init(deviceID: String, sessionID: String, scope: Scope) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.scope = scope
    }

    public var isLive: Bool {
        scope.isLive
    }
}

/// Cordis-Lite Layer 4 active conversation sync domain service.
///
/// Lock-ordering discipline: internal `lock` guards ONLY `stateMachine` and `activeHandle` and is
/// NEVER held while calling `Scope` or `ScopedTaskSlot` operations.
public final class ConversationSyncService: ConversationSyncDomain, @unchecked Sendable {
    public static let defaultSyncClearDelayMs: Int64 = 50

    public let appScope: Scope
    public let clock: any ClockService
    private let accountSession: AccountSessionService
    private let lock = NSLock()
    private var stateMachine = ConversationSyncStateMachine()
    private let activeConversationSlot = ScopedTaskSlot()
    private var activeHandle: ActiveConversationHandle?

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        clock: any ClockService
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.clock = clock
        let detach = accountSession.onAccountScopeChanged { [weak self] _ in
            self?.closeConversation()
        }
        appScope.onAbort { [weak self] in
            detach()
            self?.closeConversation()
        }
    }

    public static func fromScope(_ appScope: Scope) throws -> ConversationSyncService {
        ConversationSyncService(
            appScope: appScope,
            accountSession: try appScope.require(DomainKeys.accountSession),
            clock: try appScope.require(PeripheralKeys.clock)
        )
    }

    public var currentConversation: ActiveConversationHandle? {
        let candidate = lock.withLock { activeHandle }
        guard let candidate, candidate.isLive else { return nil }
        return candidate
    }

    public var currentPhase: ConversationSyncPhase {
        lock.withLock { stateMachine.phase }
    }

    public var awaitingFreshSnapshot: Bool {
        lock.withLock { stateMachine.awaitingFreshSnapshot }
    }

    /// Atomically disposes any previously open conversation scope, resets `ConversationSyncStateMachine`
    /// to `.live`, and forks a fresh `conversation:<deviceID>/<sessionID>` scope under `accountScope`.
    @discardableResult
    public func openConversation(deviceID: String, sessionID: String) -> ActiveConversationHandle? {
        guard let parentAccount = accountSession.currentAccountScope, !parentAccount.isDisposed else {
            closeConversation()
            return nil
        }
        guard let nextScope = activeConversationSlot.replaceScope(
            under: parentAccount,
            name: "conversation:\(deviceID)/\(sessionID)"
        ) else {
            return nil
        }
        let handle = ActiveConversationHandle(
            deviceID: deviceID,
            sessionID: sessionID,
            scope: nextScope
        )
        lock.withLock {
            activeHandle = handle
            stateMachine.resetToLive()
        }
        nextScope.onAbort { [weak self, weak handle] in
            guard let self, let handle else { return }
            self.lock.withLock {
                if self.activeHandle === handle {
                    self.activeHandle = nil
                }
            }
        }
        return handle
    }

    /// Atomically closes the active conversation scope and resets the sync state machine to `.live`.
    public func closeConversation() {
        lock.withLock {
            activeHandle = nil
            stateMachine.resetToLive()
        }
        activeConversationSlot.clear()
    }

    /// Schedules a `ClockService`-backed delayed banner-clear callback on the active conversation's
    /// `syncClearSlot`. Cancelled automatically if reconnect/sync restarts, conversation switches,
    /// or `accountScope` rotates.
    @discardableResult
    public func scheduleSyncClear(
        delayMs: Int64 = ConversationSyncService.defaultSyncClearDelayMs,
        onCleared: @escaping @Sendable () async -> Void
    ) -> Scope? {
        guard let handle = currentConversation else { return nil }
        let clockRef = clock
        return handle.syncClearSlot.replace(
            under: handle.scope,
            name: "sync-clear:\(handle.deviceID)/\(handle.sessionID)"
        ) { clearScope in
            do {
                try await clockRef.sleep(ms: delayMs, scope: clearScope)
            } catch {
                return
            }
            guard !Task.isCancelled, !clearScope.isDisposed else { return }
            await onCleared()
        }
    }

    @discardableResult
    public func beginForegroundResume(
        hasExistingSnapshot: Bool,
        streamAlive: Bool
    ) -> ConversationSyncPhase {
        currentConversation?.syncClearSlot.clear()
        return lock.withLock {
            stateMachine.beginForegroundResume(
                hasExistingSnapshot: hasExistingSnapshot,
                streamAlive: streamAlive
            )
            return stateMachine.phase
        }
    }

    @discardableResult
    public func beginManualReconnect(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        currentConversation?.syncClearSlot.clear()
        return lock.withLock {
            stateMachine.beginManualReconnect(hasExistingSnapshot: hasExistingSnapshot)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func handleStreamOpened(hasExistingSnapshot: Bool) -> ConversationSyncPhase {
        lock.withLock {
            stateMachine.handleStreamOpened(hasExistingSnapshot: hasExistingSnapshot)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func handleSnapshotReceived(loadState: String?) -> Bool {
        lock.withLock { stateMachine.handleSnapshotReceived(loadState: loadState) }
    }

    @discardableResult
    public func handleLoadStateEvent(_ loadState: String) -> Bool {
        lock.withLock { stateMachine.handleLoadStateEvent(loadState) }
    }

    @discardableResult
    public func handleTransportDropped(deviceOnline: Bool) -> ConversationSyncPhase {
        currentConversation?.syncClearSlot.clear()
        return lock.withLock {
            stateMachine.handleTransportDropped(deviceOnline: deviceOnline)
            return stateMachine.phase
        }
    }

    @discardableResult
    public func resetToLive() -> ConversationSyncPhase {
        currentConversation?.syncClearSlot.clear()
        return lock.withLock {
            stateMachine.resetToLive()
            return stateMachine.phase
        }
    }
}
