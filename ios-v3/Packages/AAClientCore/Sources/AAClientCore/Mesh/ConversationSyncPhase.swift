// Explicit 3-stage connection & sync lifecycle for active conversations (`live` -> `reconnecting` -> `syncing` -> `live`).
// Ensures the top status capsule stays visible through the post-reconnect snapshot hydration window so it never
// vanishes prematurely while stale pre-background turns are still on screen.

import Foundation

public enum ConversationSyncPhase: Equatable, Sendable {
    /// Connected and up to date (or cold open before first snapshot, where the page loading skeleton leads).
    case live
    /// Transport disconnected or stale tunnel being re-established.
    case reconnecting
    /// Transport/stream is open; waiting for the fresh authoritative snapshot to arrive & finish loading.
    case syncing(afterReconnect: Bool)

    public var isVisibleBanner: Bool {
        self != .live
    }

    public var showsRetryAction: Bool {
        self == .reconnecting
    }

    public var bannerText: String {
        switch self {
        case .live:
            return ""
        case .reconnecting:
            return "连接已断开，正在重连…"
        case .syncing(let afterReconnect):
            return afterReconnect ? "已重新连接，正在同步…" : "正在同步最新内容…"
        }
    }
}

public struct ConversationSyncStateMachine: Equatable, Sendable {
    public private(set) var phase: ConversationSyncPhase = .live
    public private(set) var awaitingFreshSnapshot: Bool = false

    public init(phase: ConversationSyncPhase = .live, awaitingFreshSnapshot: Bool = false) {
        self.phase = phase
        self.awaitingFreshSnapshot = awaitingFreshSnapshot
    }

    /// Invoked when returning from background with an already-loaded conversation.
    public mutating func beginForegroundResume(hasExistingSnapshot: Bool, streamAlive: Bool) {
        guard hasExistingSnapshot else { return }
        awaitingFreshSnapshot = true
        if !streamAlive || phase == .reconnecting {
            phase = .reconnecting
        } else {
            phase = .syncing(afterReconnect: false)
        }
    }

    /// Invoked when user manually taps Retry or a forced reconnect starts.
    public mutating func beginManualReconnect(hasExistingSnapshot: Bool) {
        awaitingFreshSnapshot = true
        if hasExistingSnapshot || phase == .reconnecting {
            phase = .reconnecting
        }
    }

    /// Invoked right after `sessions.watchRaw(...)` returns a live stream handle (BEFORE first event arrives).
    public mutating func handleStreamOpened(hasExistingSnapshot: Bool) {
        switch phase {
        case .reconnecting:
            phase = .syncing(afterReconnect: true)
            awaitingFreshSnapshot = true
        case .syncing(let afterReconnect):
            phase = .syncing(afterReconnect: afterReconnect)
            awaitingFreshSnapshot = true
        case .live:
            if hasExistingSnapshot {
                phase = .syncing(afterReconnect: false)
                awaitingFreshSnapshot = true
            } else {
                awaitingFreshSnapshot = false
            }
        }
    }

    /// Invoked when an AAP `snapshot` event arrives. Returns `true` when sync has settled and the banner may dismiss.
    @discardableResult
    public mutating func handleSnapshotReceived(loadState: String?) -> Bool {
        let stillLoading = (loadState == "loading")
        if stillLoading {
            // Keep syncing visible while remote adapter is still hydrating turns.
            if phase == .reconnecting {
                phase = .syncing(afterReconnect: true)
            }
            return false
        }
        awaitingFreshSnapshot = false
        guard phase != .live else { return false }
        phase = .live
        return true
    }

    /// Invoked when a non-snapshot `load_state` event arrives. Returns `true` when sync settles.
    @discardableResult
    public mutating func handleLoadStateEvent(_ loadState: String) -> Bool {
        guard awaitingFreshSnapshot, loadState != "loading" else { return false }
        awaitingFreshSnapshot = false
        guard phase != .live else { return false }
        phase = .live
        return true
    }

    /// Invoked on clean EOF or retryable transport failure.
    public mutating func handleTransportDropped(deviceOnline: Bool) {
        awaitingFreshSnapshot = true
        phase = deviceOnline ? .reconnecting : .live
    }

    /// Invoked on terminal error (e.g. `PairingError`) or teardown.
    public mutating func resetToLive() {
        awaitingFreshSnapshot = false
        phase = .live
    }
}
