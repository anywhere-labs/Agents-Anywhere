// Pure domain models, prioritized unified list builder, and compliance-safe lifecycle state machine
// for iOS Picture-in-Picture (PiP) real-time task monitoring.
// Zero AVKit / UIKit dependencies so every rule is deterministically unit-tested in `AAClientCore`.

import Foundation

public enum PiPItemCategory: Int, Codable, Sendable, Hashable, Comparable {
    case waitingApproval = 0
    case running = 1
    case unread = 2
    case recent = 3

    public static func < (lhs: PiPItemCategory, rhs: PiPItemCategory) -> Bool {
        lhs.rawValue < rhs.rawValue
    }
}

public struct PiPMonitorRow: Equatable, Sendable, Hashable, Identifiable {
    public let id: String
    public let deviceID: String
    public let sessionID: String
    public let title: String
    public let deviceName: String
    public let deviceColorID: String?
    public let agentID: String?
    public let agentLabel: String
    public let category: PiPItemCategory
    public let statusLabel: String
    public let isEncrypted: Bool
    public let updatedAtEpoch: Double

    public init(
        deviceID: String,
        sessionID: String,
        title: String,
        deviceName: String,
        deviceColorID: String?,
        agentID: String?,
        agentLabel: String,
        category: PiPItemCategory,
        statusLabel: String,
        isEncrypted: Bool,
        updatedAtEpoch: Double
    ) {
        self.id = "\(deviceID):\(sessionID)"
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.title = title
        self.deviceName = deviceName
        self.deviceColorID = deviceColorID
        self.agentID = agentID
        self.agentLabel = agentLabel
        self.category = category
        self.statusLabel = statusLabel
        self.isEncrypted = isEncrypted
        self.updatedAtEpoch = updatedAtEpoch
    }
}

public struct PiPMonitorTarget: Equatable, Sendable, Hashable {
    public let deviceID: String
    public let sessionID: String

    public init(deviceID: String, sessionID: String) {
        self.deviceID = deviceID
        self.sessionID = sessionID
    }
}

public struct PiPMonitorSnapshot: Equatable, Sendable, Hashable {
    public let rows: [PiPMonitorRow]
    public let waitingApprovalCount: Int
    public let runningCount: Int
    public let unreadCount: Int
    public let overflowCount: Int
    public let onlineDeviceCount: Int
    public let isLanOnlyMode: Bool
    public let primaryTarget: PiPMonitorTarget?

    public init(
        rows: [PiPMonitorRow],
        waitingApprovalCount: Int,
        runningCount: Int,
        unreadCount: Int,
        overflowCount: Int,
        onlineDeviceCount: Int,
        isLanOnlyMode: Bool,
        primaryTarget: PiPMonitorTarget?
    ) {
        self.rows = rows
        self.waitingApprovalCount = waitingApprovalCount
        self.runningCount = runningCount
        self.unreadCount = unreadCount
        self.overflowCount = overflowCount
        self.onlineDeviceCount = onlineDeviceCount
        self.isLanOnlyMode = isLanOnlyMode
        self.primaryTarget = primaryTarget
    }

    public var totalAttentionCount: Int {
        waitingApprovalCount + runningCount + unreadCount
    }

    public var hasRunningWork: Bool {
        waitingApprovalCount > 0 || runningCount > 0
    }
}

/// Lightweight input describing a device for `PiPMonitorSnapshotBuilder`.
public struct PiPDeviceDescriptor: Sendable, Hashable {
    public let id: String
    public let name: String
    public let colorID: String?
    public let isOnline: Bool
    public let isEncrypted: Bool
    public let isShared: Bool

    public init(
        id: String,
        name: String,
        colorID: String?,
        isOnline: Bool,
        isEncrypted: Bool,
        isShared: Bool
    ) {
        self.id = id
        self.name = name
        self.colorID = colorID
        self.isOnline = isOnline
        self.isEncrypted = isEncrypted
        self.isShared = isShared
    }
}

/// Optional live foreground conversation override (more up-to-date than `mergedSessions` while streaming).
public struct PiPObservedConversationInput: Sendable, Hashable {
    public let deviceID: String
    public let sessionID: String
    public let title: String
    public let agentID: String?
    public let agentLabel: String
    public let status: String
    public let hasPendingApproval: Bool
    public let updatedAtEpoch: Double

    public init(
        deviceID: String,
        sessionID: String,
        title: String,
        agentID: String?,
        agentLabel: String,
        status: String,
        hasPendingApproval: Bool,
        updatedAtEpoch: Double
    ) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.title = title
        self.agentID = agentID
        self.agentLabel = agentLabel
        self.status = status
        self.hasPendingApproval = hasPendingApproval
        self.updatedAtEpoch = updatedAtEpoch
    }
}

public enum PiPMonitorSnapshotBuilder {
    public static let defaultMaxVisibleRows = 4
    public static let fallbackRecentRowLimit = 3

    /// Builds a unified, prioritized PiP list combining:
    /// 1. Waiting-approval sessions (`待审批`)
    /// 2. Running sessions (`运行中`)
    /// 3. Unread sessions (`未读`)
    /// When all 3 attention buckets are empty, falls back to the top recent conversations so the
    /// PiP window always shows useful live context instead of an empty black frame.
    public static func build(
        devices: [PiPDeviceDescriptor],
        sessions: [MergedSessionItem],
        observedConversation: PiPObservedConversationInput?,
        notifySharedActivity: Bool,
        currentUserID: String?,
        isLanOnlyMode: Bool,
        maxVisibleRows: Int = defaultMaxVisibleRows,
        agentDisplayName: (String) -> String = { $0 }
    ) -> PiPMonitorSnapshot {
        let deviceMap = Dictionary(uniqueKeysWithValues: devices.map { ($0.id, $0) })
        let onlineDeviceCount = devices.filter(\.isOnline).count

        var attentionRows: [PiPMonitorRow] = []
        var recentRows: [PiPMonitorRow] = []
        var seenKeys = Set<String>()

        var waitingCount = 0
        var runningCount = 0
        var unreadCount = 0

        if let observed = observedConversation {
            let key = "\(observed.deviceID):\(observed.sessionID)"
            let dev = deviceMap[observed.deviceID]
            let category = categoryForObserved(
                status: observed.status,
                hasPendingApproval: observed.hasPendingApproval
            )
            let normalizedTitle = cleanTitle(observed.title, fallbackDevice: dev?.name, isEncrypted: dev?.isEncrypted == true)
            if let category {
                seenKeys.insert(key)
                switch category {
                case .waitingApproval: waitingCount += 1
                case .running: runningCount += 1
                case .unread: unreadCount += 1
                case .recent: break
                }
                attentionRows.append(
                    PiPMonitorRow(
                        deviceID: observed.deviceID,
                        sessionID: observed.sessionID,
                        title: normalizedTitle,
                        deviceName: dev?.name ?? observed.deviceID,
                        deviceColorID: dev?.colorID,
                        agentID: observed.agentID,
                        agentLabel: observed.agentLabel,
                        category: category,
                        statusLabel: label(for: category),
                        isEncrypted: dev?.isEncrypted == true,
                        updatedAtEpoch: observed.updatedAtEpoch
                    )
                )
            }
        }

        for item in sessions {
            guard !item.isHiddenByMeta else { continue }
            let key = "\(item.deviceID):\(item.id)"
            if seenKeys.contains(key) { continue }
            let dev = deviceMap[item.deviceID]

            if !notifySharedActivity {
                let isShared = SessionNotificationPolicy.isSharedActivitySession(
                    isSharedDevice: dev?.isShared == true,
                    lastActorRole: item.lastActorRole,
                    lastActorUserID: item.lastActorUserID,
                    currentUserID: currentUserID
                )
                if isShared { continue }
            }

            let epoch = parseISOEpoch(item.updatedAt)
            let normalizedTitle = cleanTitle(item.title, fallbackDevice: dev?.name, isEncrypted: dev?.isEncrypted == true)
            let agentName = item.agent.isEmpty ? "Agent" : agentDisplayName(item.agent)
            let rowAgentID = item.agent.isEmpty ? nil : item.agent

            if let attentionCategory = categoryForSummary(state: item.state, unread: item.unread) {
                seenKeys.insert(key)
                switch attentionCategory {
                case .waitingApproval: waitingCount += 1
                case .running: runningCount += 1
                case .unread: unreadCount += 1
                case .recent: break
                }
                attentionRows.append(
                    PiPMonitorRow(
                        deviceID: item.deviceID,
                        sessionID: item.id,
                        title: normalizedTitle,
                        deviceName: dev?.name ?? item.deviceID,
                        deviceColorID: dev?.colorID,
                        agentID: rowAgentID,
                        agentLabel: agentName,
                        category: attentionCategory,
                        statusLabel: label(for: attentionCategory),
                        isEncrypted: dev?.isEncrypted == true,
                        updatedAtEpoch: epoch
                    )
                )
            } else {
                recentRows.append(
                    PiPMonitorRow(
                        deviceID: item.deviceID,
                        sessionID: item.id,
                        title: normalizedTitle,
                        deviceName: dev?.name ?? item.deviceID,
                        deviceColorID: dev?.colorID,
                        agentID: rowAgentID,
                        agentLabel: agentName,
                        category: .recent,
                        statusLabel: "",
                        isEncrypted: dev?.isEncrypted == true,
                        updatedAtEpoch: epoch
                    )
                )
            }
        }

        attentionRows.sort(by: rowSortOrder)
        recentRows.sort(by: rowSortOrder)

        let limit = max(1, maxVisibleRows)
        let visibleRows: [PiPMonitorRow]
        let overflowCount: Int

        if !attentionRows.isEmpty {
            visibleRows = Array(attentionRows.prefix(limit))
            overflowCount = max(0, attentionRows.count - visibleRows.count)
        } else {
            let fallbackLimit = min(limit, fallbackRecentRowLimit)
            visibleRows = Array(recentRows.prefix(fallbackLimit))
            overflowCount = 0
        }

        let primaryTarget = visibleRows.first.map {
            PiPMonitorTarget(deviceID: $0.deviceID, sessionID: $0.sessionID)
        }

        return PiPMonitorSnapshot(
            rows: visibleRows,
            waitingApprovalCount: waitingCount,
            runningCount: runningCount,
            unreadCount: unreadCount,
            overflowCount: overflowCount,
            onlineDeviceCount: onlineDeviceCount,
            isLanOnlyMode: isLanOnlyMode,
            primaryTarget: primaryTarget
        )
    }

    private static func categoryForObserved(status: String, hasPendingApproval: Bool) -> PiPItemCategory? {
        if hasPendingApproval { return .waitingApproval }
        switch status.lowercased() {
        case "waiting", "waiting_interaction", "waiting_approval", "awaiting_approval", "approval_required", "waiting_input":
            return .waitingApproval
        case "running", "streaming", "thinking", "in_progress", "working", "starting":
            return .running
        default:
            return nil
        }
    }

    private static func categoryForSummary(state: String, unread: Bool) -> PiPItemCategory? {
        switch state.lowercased() {
        case "waiting", "waiting_interaction", "waiting_approval", "awaiting_approval", "approval_required", "waiting_input":
            return .waitingApproval
        case "running", "streaming", "thinking", "in_progress", "working", "starting":
            return .running
        default:
            return unread ? .unread : nil
        }
    }

    private static func label(for category: PiPItemCategory) -> String {
        switch category {
        case .waitingApproval: return "待审批"
        case .running: return "运行中"
        case .unread: return "未读"
        case .recent: return ""
        }
    }

    private static func cleanTitle(_ raw: String, fallbackDevice: String?, isEncrypted: Bool) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return trimmed
        }
        if isEncrypted {
            if let fallbackDevice, !fallbackDevice.isEmpty {
                return "加密对话 · \(fallbackDevice)"
            }
            return "加密对话"
        }
        return "新对话"
    }

    private static func rowSortOrder(_ lhs: PiPMonitorRow, _ rhs: PiPMonitorRow) -> Bool {
        if lhs.category != rhs.category {
            return lhs.category < rhs.category
        }
        if lhs.updatedAtEpoch != rhs.updatedAtEpoch {
            return lhs.updatedAtEpoch > rhs.updatedAtEpoch
        }
        return lhs.id < rhs.id
    }

    private static func parseISOEpoch(_ raw: String) -> Double {
        guard !raw.isEmpty else { return 0 }
        let withFrac = ISO8601DateFormatter()
        withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFrac.date(from: raw) {
            return date.timeIntervalSince1970
        }
        let basic = ISO8601DateFormatter()
        basic.formatOptions = [.withInternetDateTime]
        return basic.date(from: raw)?.timeIntervalSince1970 ?? 0
    }
}

/// Pure, deterministic lifecycle state machine governing PiP background keep-alive and screen-lock recovery.
///
/// Key App Store 2.5.4 compliance invariant:
/// - Background network watchers remain active **only** while the feature is enabled, PiP is actively
///   visible/running, and playback is not paused (`shouldKeepBackgroundWatchersAlive`).
/// - The instant the user dismisses PiP or disables the setting, `shouldKeepBackgroundWatchersAlive`
///   drops to `false` so background watchers & `AVAudioSession` tear down immediately.
public struct PiPLifecycleStateMachine: Equatable, Sendable {
    public private(set) var isFeatureEnabled: Bool
    public private(set) var isPiPActive: Bool = false
    public private(set) var isPlaybackPaused: Bool = false
    public private(set) var isDeviceLocked: Bool = false
    public private(set) var wasInterruptedBySystem: Bool = false
    /// Set when PiP was stopped by system lock/interruption rather than an explicit user `×` close.
    public private(set) var stoppedDueToSystemInterruption: Bool = false

    public init(isFeatureEnabled: Bool = false) {
        self.isFeatureEnabled = isFeatureEnabled
    }

    /// True ONLY when PiP is genuinely active & running; gates keeping MeshCall/WebSocket watchers
    /// alive after the app enters background.
    public var shouldKeepBackgroundWatchersAlive: Bool {
        isFeatureEnabled && isPiPActive && !isPlaybackPaused
    }

    public mutating func setFeatureEnabled(_ enabled: Bool) {
        isFeatureEnabled = enabled
        if !enabled {
            isPiPActive = false
            isPlaybackPaused = false
            wasInterruptedBySystem = false
            stoppedDueToSystemInterruption = false
        }
    }

    public mutating func didStartPiP() {
        guard isFeatureEnabled else { return }
        isPiPActive = true
        isPlaybackPaused = false
        wasInterruptedBySystem = false
        stoppedDueToSystemInterruption = false
    }

    public mutating func setPlaybackPaused(_ paused: Bool) {
        guard isPiPActive else { return }
        isPlaybackPaused = paused
    }

    public mutating func didLockScreen() {
        isDeviceLocked = true
        if isPiPActive {
            wasInterruptedBySystem = true
        }
    }

    /// Returns `true` when PiP is still alive across a brief screen lock and should immediately
    /// flush + push a fresh rendered frame to resume smoothly.
    @discardableResult
    public mutating func didUnlockScreen() -> Bool {
        isDeviceLocked = false
        if isPiPActive {
            wasInterruptedBySystem = false
            return true
        }
        return false
    }

    public mutating func audioInterruptionBegan() {
        if isPiPActive {
            wasInterruptedBySystem = true
        }
    }

    /// Returns `true` when the audio session should be re-activated and a fresh frame pushed.
    @discardableResult
    public mutating func audioInterruptionEnded(shouldResume: Bool) -> Bool {
        guard isPiPActive else {
            wasInterruptedBySystem = false
            return false
        }
        wasInterruptedBySystem = false
        if shouldResume {
            isPlaybackPaused = false
            return true
        }
        return false
    }

    public mutating func didStopPiP(restoredUserInterface: Bool) {
        let interrupted = !restoredUserInterface && (isDeviceLocked || wasInterruptedBySystem)
        isPiPActive = false
        isPlaybackPaused = false
        wasInterruptedBySystem = false
        stoppedDueToSystemInterruption = interrupted
    }

    public mutating func consumeSystemInterruptionFlag() -> Bool {
        let value = stoppedDueToSystemInterruption
        stoppedDueToSystemInterruption = false
        return value
    }
}
