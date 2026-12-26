// Cordis-Lite v0.3 Layer 2 peripheral `NotificationService` contract, explicit capability &
// delivery result models, lock-ordered `PushTokenWatcherHub`, and deterministic
// `FakeNotificationService` test driver.
//
// 1:1 symmetric with Android `:core/services/NotificationService.kt`.
//
// Explicit capability contract:
// - Never masks `.unsupported` or `.denied` as success.
// - Preserves cross-channel `eventID` deduplication semantics (`.suppressed(.duplicateEvent)`).
// - `watchPushToken(scope:onChange:)` binds to `scope.onAbort` with zero listener leaks and zero
//   late deliveries after disposal.
// - OWASP hygiene: `PushTokenUpdate.description` never prints raw push tokens.

import Foundation

public enum NotificationPermissionState: String, Sendable, Hashable {
    case authorized
    case denied
    case notDetermined
    case provisional
    case unsupported
    case unknown

    /// Strictly `true` only when OS permission explicitly permits delivering alerts.
    public var canDeliverAlerts: Bool {
        self == .authorized || self == .provisional
    }
}

public enum NotificationSuppressionReason: String, Sendable, Hashable {
    case duplicateEvent
    case policyFiltered
    case coveredByLiveActivity
}

public enum NotificationDeliveryResult: Sendable, Equatable {
    case delivered(eventID: String)
    case suppressed(reason: NotificationSuppressionReason)
    case unsupported
    case denied
    case failed(message: String)
}

public enum LiveActivitySyncResult: Sendable, Equatable {
    case updated
    case unsupported
    case denied
    case failed(message: String)
}

public enum PushTokenProviderKind: String, Sendable, Hashable {
    case apns
    case jpush
    case hmsPush
    case fcm
    case custom
}

public struct PushTokenUpdate: Sendable, Equatable, CustomStringConvertible {
    public let provider: PushTokenProviderKind
    public let token: String
    public let environment: String?

    public init(provider: PushTokenProviderKind, token: String, environment: String? = nil) {
        self.provider = provider
        self.token = token
        self.environment = environment
    }

    public var description: String {
        "PushTokenUpdate(provider=\(provider.rawValue), environment=\(environment ?? "nil"), tokenLength=\(token.count))"
    }
}

public struct LocalNotificationEvent: Sendable, Equatable {
    public let eventID: String?
    public let dedupFallbackKey: String?
    public let secondaryTurnKey: String?
    public let deviceID: String
    public let deviceName: String
    public let deviceColor: String?
    public let sessionID: String?
    public let agentID: String?
    public let agentName: String?
    public let eventType: String
    public let title: String
    public let body: String
    public let encryptedDevice: Bool
    public let interactionID: String?
    public let interactionTitle: String?
    public let interactionRole: String?
    public let blocking: Bool?
    public let playSound: Bool
    public let forceForegroundBanner: Bool
    public let skipDedup: Bool

    public init(
        eventID: String? = nil,
        dedupFallbackKey: String? = nil,
        secondaryTurnKey: String? = nil,
        deviceID: String,
        deviceName: String = "",
        deviceColor: String? = nil,
        sessionID: String? = nil,
        agentID: String? = nil,
        agentName: String? = nil,
        eventType: String = "activity",
        title: String,
        body: String = "",
        encryptedDevice: Bool = false,
        interactionID: String? = nil,
        interactionTitle: String? = nil,
        interactionRole: String? = nil,
        blocking: Bool? = nil,
        playSound: Bool = true,
        forceForegroundBanner: Bool = false,
        skipDedup: Bool = false
    ) {
        self.eventID = eventID
        self.dedupFallbackKey = dedupFallbackKey
        self.secondaryTurnKey = secondaryTurnKey
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.sessionID = sessionID
        self.agentID = agentID
        self.agentName = agentName
        self.eventType = eventType
        self.title = title
        self.body = body
        self.encryptedDevice = encryptedDevice
        self.interactionID = interactionID
        self.interactionTitle = interactionTitle
        self.interactionRole = interactionRole
        self.blocking = blocking
        self.playSound = playSound
        self.forceForegroundBanner = forceForegroundBanner
        self.skipDedup = skipDedup
    }
}

public struct LiveActivitySyncState: Sendable, Equatable {
    public let enabled: Bool
    public let activeSessionCount: Int
    public let primaryDeviceID: String?
    public let primarySessionID: String?
    public let primaryPhase: String?
    public let keepForegroundNotification: Bool
    public let hasActiveTerminal: Bool
    public let explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert]

    public init(
        enabled: Bool = true,
        activeSessionCount: Int = 0,
        primaryDeviceID: String? = nil,
        primarySessionID: String? = nil,
        primaryPhase: String? = nil,
        keepForegroundNotification: Bool = false,
        hasActiveTerminal: Bool = false,
        explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []
    ) {
        self.enabled = enabled
        self.activeSessionCount = activeSessionCount
        self.primaryDeviceID = primaryDeviceID
        self.primarySessionID = primarySessionID
        self.primaryPhase = primaryPhase
        self.keepForegroundNotification = keepForegroundNotification
        self.hasActiveTerminal = hasActiveTerminal
        self.explicitInteractionAlerts = explicitInteractionAlerts
    }
}

/// Optional platform-bridge publishing capability conformed to by push-token-producing
/// `NotificationService` drivers (`IOSNotificationService`, `FakeNotificationService`)
/// so `AppDelegate` / host bridges can publish tokens without downcasting to concrete drivers.
public protocol PushTokenPublishing: Sendable {
    func publishPushToken(_ update: PushTokenUpdate)
}

/// Optional app-shell Live Activity binding capability conformed to by `NotificationService`
/// drivers (`IOSNotificationService`, `FakeNotificationService`) so `AppShellAssembly` can bind its
/// Live Activity synchronization handler without downcasting to a concrete platform driver.
public protocol LiveActivitySyncBinding: Sendable {
    func bindLiveActivitySyncHandler(
        _ handler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?
    )
}

/// Layer 2 peripheral service mounted on `appScope` at `PeripheralKeys.notification`.
public protocol NotificationService: Sendable {
    func permissionState() async -> NotificationPermissionState
    func requestPermission() async -> NotificationPermissionState
    func deliverLocal(_ event: LocalNotificationEvent) async -> NotificationDeliveryResult
    func dismiss(eventIDs: [String]) async
    func dismissAll(clearBadge: Bool) async
    func setBadgeCount(_ count: Int) async
    func syncLiveActivity(_ state: LiveActivitySyncState) async -> LiveActivitySyncResult
    func dismissLiveActivity(
        keepForegroundNotification: Bool,
        hasActiveTerminal: Bool
    ) async -> LiveActivitySyncResult

    @discardableResult
    func watchPushToken(
        scope: Scope,
        onChange: @escaping @Sendable (PushTokenUpdate) -> Void
    ) -> Disposable
}

public extension NotificationService {
    func dismissAll() async {
        await dismissAll(clearBadge: false)
    }

    func setBadgeCount(_ count: Int) async {
        _ = count
    }

    func dismissLiveActivity() async -> LiveActivitySyncResult {
        await dismissLiveActivity(keepForegroundNotification: false, hasActiveTerminal: false)
    }
}

/// Thread-safe, lock-ordered push-token watcher hub shared by `FakeNotificationService` and
/// platform drivers (`IOSNotificationService`).
///
/// Guarantees:
/// - Strict acyclic lock order (`entry.serialLock -> entry.stateLock -> hub.lock`).
/// - Per-entry delivery gate + `scope.onAbort` deactivation + `scope.effect` drain strictly
///   guarantee ZERO callbacks execute after `scope.dispose()` returns (eliminating any
///   disposal-vs-callback TOCTOU race) while avoiding deadlock on re-entrant disposal.
public final class PushTokenWatcherHub: @unchecked Sendable {
    private final class WatcherEntry: @unchecked Sendable {
        let id: UInt64
        let scope: Scope
        let callback: @Sendable (PushTokenUpdate) -> Void
        var lastDeliveredByProvider: [PushTokenProviderKind: PushTokenUpdate] = [:]
        var detachAbort: Disposable?
        var detachEffect: Disposable?
        var active: Bool = true

        private let serialLock = NSRecursiveLock()
        private let stateLock = NSLock()
        private var deactivated: Bool = false
        private var inFlightCount: Int = 0
        private var deliveringThreadToken: UInt = 0
        private var drainWaiters: [CheckedContinuation<Void, Never>] = []

        init(
            id: UInt64,
            scope: Scope,
            callback: @escaping @Sendable (PushTokenUpdate) -> Void
        ) {
            self.id = id
            self.scope = scope
            self.callback = callback
        }

        private static func currentThreadToken() -> UInt {
            UInt(bitPattern: pthread_self())
        }

        func deactivate() {
            stateLock.withLock {
                deactivated = true
            }
        }

        func deliver(_ value: PushTokenUpdate, isHubOpen: () -> Bool) {
            serialLock.lock()
            defer { serialLock.unlock() }
            let token = Self.currentThreadToken()
            let shouldInvoke: Bool = stateLock.withLock {
                guard !deactivated, !scope.isDisposed, isHubOpen() else { return false }
                inFlightCount += 1
                deliveringThreadToken = token
                return true
            }
            guard shouldInvoke else { return }
            defer {
                let waiters: [CheckedContinuation<Void, Never>] = stateLock.withLock {
                    inFlightCount -= 1
                    if inFlightCount == 0 {
                        deliveringThreadToken = 0
                        guard !drainWaiters.isEmpty else { return [] }
                        let snapshot = drainWaiters
                        drainWaiters.removeAll(keepingCapacity: false)
                        return snapshot
                    }
                    return []
                }
                for waiter in waiters {
                    waiter.resume()
                }
            }
            callback(value)
        }

        private func registerDrainWaiterIfNeeded(_ cont: CheckedContinuation<Void, Never>) -> Bool {
            let token = Self.currentThreadToken()
            return stateLock.withLock {
                deactivated = true
                if inFlightCount == 0 || deliveringThreadToken == token {
                    return true
                }
                drainWaiters.append(cont)
                return false
            }
        }

        func awaitDrain() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                if registerDrainWaiterIfNeeded(cont) {
                    cont.resume()
                }
            }
        }
    }

    private let lock = NSLock()
    private var nextWatcherID: UInt64 = 1
    private var closed: Bool = false
    private var latestByProvider: [PushTokenProviderKind: PushTokenUpdate] = [:]
    private var latestProviderOrder: [PushTokenProviderKind] = []
    private var watchers: [UInt64: WatcherEntry] = [:]

    public init() {}

    public var activeWatcherCount: Int {
        lock.withLock { watchers.count }
    }

    public func latestToken(for provider: PushTokenProviderKind) -> PushTokenUpdate? {
        lock.withLock { latestByProvider[provider] }
    }

    private func isOpen() -> Bool {
        lock.withLock { !closed }
    }

    public func close() {
        let snapshot: ([WatcherEntry], [Disposable]) = lock.withLock {
            guard !closed else { return ([], []) }
            closed = true
            var entries: [WatcherEntry] = []
            var handles: [Disposable] = []
            for entry in watchers.values {
                entry.active = false
                entries.append(entry)
                if let d = entry.detachAbort { handles.append(d) }
                if let d = entry.detachEffect { handles.append(d) }
                entry.detachAbort = nil
                entry.detachEffect = nil
            }
            watchers.removeAll()
            return (entries, handles)
        }
        for entry in snapshot.0 {
            entry.deactivate()
        }
        for detach in snapshot.1 {
            detach()
        }
    }

    public func publish(_ update: PushTokenUpdate) {
        let cleanToken = update.token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanToken.isEmpty else { return }
        let normalized = PushTokenUpdate(
            provider: update.provider,
            token: cleanToken,
            environment: update.environment
        )
        let deliveries: [(WatcherEntry, PushTokenUpdate)] = lock.withLock {
            guard !closed else { return [] }
            if latestByProvider[normalized.provider] == nil {
                latestProviderOrder.append(normalized.provider)
            }
            latestByProvider[normalized.provider] = normalized
            var out: [(WatcherEntry, PushTokenUpdate)] = []
            for entry in watchers.values where entry.active && !entry.scope.isDisposed {
                if entry.lastDeliveredByProvider[normalized.provider] == normalized { continue }
                entry.lastDeliveredByProvider[normalized.provider] = normalized
                out.append((entry, normalized))
            }
            return out
        }
        for (entry, value) in deliveries {
            entry.deliver(value, isHubOpen: isOpen)
        }
    }

    @discardableResult
    public func watch(
        scope: Scope,
        onChange: @escaping @Sendable (PushTokenUpdate) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let setup: (WatcherEntry, [PushTokenUpdate])? = lock.withLock {
            guard !closed, !scope.isDisposed else { return nil }
            let id = nextWatcherID
            nextWatcherID &+= 1
            let created = WatcherEntry(id: id, scope: scope, callback: onChange)
            var initials: [PushTokenUpdate] = []
            for provider in latestProviderOrder {
                if let token = latestByProvider[provider] {
                    created.lastDeliveredByProvider[provider] = token
                    initials.append(token)
                }
            }
            watchers[id] = created
            return (created, initials)
        }
        guard let (entry, initials) = setup else { return {} }

        let abortHandle = scope.onAbort { [weak self, entry] in
            if let self {
                self.lock.withLock {
                    if entry.active {
                        entry.active = false
                        entry.detachAbort = nil
                        self.watchers.removeValue(forKey: entry.id)
                    }
                }
            }
            entry.deactivate()
        }
        let effectHandle = scope.effect { [weak self, entry] in
            if let self {
                self.lock.withLock {
                    if entry.active {
                        entry.active = false
                        self.watchers.removeValue(forKey: entry.id)
                    }
                    entry.detachEffect = nil
                }
            }
            await entry.awaitDrain()
        }
        let disposedEarly: Bool = lock.withLock {
            if !closed && entry.active && !scope.isDisposed {
                entry.detachAbort = abortHandle
                entry.detachEffect = effectHandle
                return false
            } else {
                entry.active = false
                watchers.removeValue(forKey: entry.id)
                return true
            }
        }
        if disposedEarly {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }

        for initial in initials {
            entry.deliver(initial, isHubOpen: isOpen)
            if scope.isDisposed { break }
        }

        return { [weak self, entry] in
            var detaches: (Disposable?, Disposable?) = (nil, nil)
            if let self {
                detaches = self.lock.withLock {
                    guard entry.active else { return (nil, nil) }
                    entry.active = false
                    let dAbort = entry.detachAbort
                    let dEffect = entry.detachEffect
                    entry.detachAbort = nil
                    entry.detachEffect = nil
                    self.watchers.removeValue(forKey: entry.id)
                    return (dAbort, dEffect)
                }
            }
            entry.deactivate()
            detaches.0?()
            detaches.1?()
        }
    }
}

/// Shared transactional local-notification delivery pipeline used by both `IOSNotificationService`
/// and `FakeNotificationService`: checks permission, claims `SharedNotificationEventDedup` (and
/// optional turn-completion bridge) tokens, runs `deliver`, and rolls back only this attempt's
/// newly written tokens if `deliver` throws so retries with the same `eventID` succeed.
public enum NotificationDeliveryPipeline {
    public static func deliverLocal(
        _ event: LocalNotificationEvent,
        permissionState: () async -> NotificationPermissionState,
        dedup: SharedNotificationEventDedup,
        deliver: (LocalNotificationEvent) async throws -> Void
    ) async -> NotificationDeliveryResult {
        let perm = await permissionState()
        switch perm {
        case .unsupported:
            return .unsupported
        case .denied, .notDetermined, .unknown:
            return .denied
        case .authorized, .provisional:
            break
        }

        var claimToken: NotificationDedupClaimToken?
        var turnBridgeToken: NotificationDedupClaimToken?
        if !event.skipDedup {
            let legacyKey = event.dedupFallbackKey ?? NotificationEventDedup.makeLegacyKey(
                deviceID: event.deviceID,
                sessionID: event.encryptedDevice ? nil : event.sessionID,
                eventType: event.eventType,
                title: event.title,
                body: event.body
            )
            guard let token = dedup.claimWithToken(eventID: event.eventID, legacyKey: legacyKey) else {
                return .suppressed(reason: .duplicateEvent)
            }
            claimToken = token
            let lowerType = event.eventType.lowercased()
            if lowerType == "activity" || lowerType == "error" {
                turnBridgeToken = dedup.claimTurnCompletionBridgeWithToken(
                    deviceID: event.deviceID,
                    sessionID: event.encryptedDevice ? nil : event.sessionID,
                    eventType: lowerType
                )
            }
        }

        do {
            try await deliver(event)
            let resolvedID = event.eventID?.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = (resolvedID?.isEmpty == false)
                ? resolvedID!
                : "\(event.deviceID):\(event.sessionID ?? ""):\(event.eventType)"
            return .delivered(eventID: id)
        } catch {
            if let turnBridgeToken {
                dedup.release(turnBridgeToken)
            }
            if let claimToken {
                dedup.release(claimToken)
            }
            return .failed(message: error.localizedDescription)
        }
    }
}

/// Deterministic pure-memory test driver for `NotificationService`.
public final class FakeNotificationService: NotificationService, PushTokenPublishing, LiveActivitySyncBinding, @unchecked Sendable {
    private let lock = NSLock()
    private let dedup: SharedNotificationEventDedup
    private let tokenHub = PushTokenWatcherHub()

    private var _currentPermission: NotificationPermissionState
    private var _requestPermissionResult: NotificationPermissionState
    private var _liveActivityResult: LiveActivitySyncResult
    private var _deliveryFailureMessage: String?
    private var _liveActivitySyncHandler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?
    private var _deliveredEvents: [LocalNotificationEvent] = []
    private var _dismissedEventIDs: [String] = []
    private var _liveActivityStates: [LiveActivitySyncState] = []
    private var _badgeCounts: [Int] = []
    private var _requestPermissionCalls: Int = 0
    private var _dismissAllCalls: Int = 0
    private var _dismissLiveActivityCalls: Int = 0

    public init(
        initialPermission: NotificationPermissionState = .authorized,
        requestPermissionResult: NotificationPermissionState = .authorized,
        liveActivityResult: LiveActivitySyncResult = .updated,
        deliveryFailureMessage: String? = nil,
        clock: any ClockService = FakeClockService()
    ) {
        self._currentPermission = initialPermission
        self._requestPermissionResult = requestPermissionResult
        self._liveActivityResult = liveActivityResult
        self._deliveryFailureMessage = deliveryFailureMessage
        self.dedup = SharedNotificationEventDedup(clock: clock)
    }

    public var currentPermission: NotificationPermissionState {
        get { lock.withLock { _currentPermission } }
        set { lock.withLock { _currentPermission = newValue } }
    }

    public var requestPermissionResult: NotificationPermissionState {
        get { lock.withLock { _requestPermissionResult } }
        set { lock.withLock { _requestPermissionResult = newValue } }
    }

    public var liveActivityResult: LiveActivitySyncResult {
        get { lock.withLock { _liveActivityResult } }
        set { lock.withLock { _liveActivityResult = newValue } }
    }

    public var deliveryFailureMessage: String? {
        get { lock.withLock { _deliveryFailureMessage } }
        set { lock.withLock { _deliveryFailureMessage = newValue } }
    }

    public var deliveredEvents: [LocalNotificationEvent] { lock.withLock { _deliveredEvents } }
    public var dismissedEventIDs: [String] { lock.withLock { _dismissedEventIDs } }
    public var liveActivityStates: [LiveActivitySyncState] { lock.withLock { _liveActivityStates } }
    public var badgeCounts: [Int] { lock.withLock { _badgeCounts } }
    public var requestPermissionCalls: Int { lock.withLock { _requestPermissionCalls } }
    public var dismissAllCalls: Int { lock.withLock { _dismissAllCalls } }
    public var dismissLiveActivityCalls: Int { lock.withLock { _dismissLiveActivityCalls } }
    public var activePushTokenWatcherCount: Int { tokenHub.activeWatcherCount }

    public func publishPushToken(_ update: PushTokenUpdate) {
        tokenHub.publish(update)
    }

    public func emitPushToken(_ update: PushTokenUpdate) {
        publishPushToken(update)
    }

    public func clearDedup() {
        dedup.removeAll()
    }

    public func permissionState() async -> NotificationPermissionState {
        lock.withLock { _currentPermission }
    }

    public func requestPermission() async -> NotificationPermissionState {
        lock.withLock {
            _requestPermissionCalls += 1
            _currentPermission = _requestPermissionResult
            return _currentPermission
        }
    }

    public func deliverLocal(_ event: LocalNotificationEvent) async -> NotificationDeliveryResult {
        let (perm, failure) = lock.withLock { (_currentPermission, _deliveryFailureMessage) }
        switch perm {
        case .unsupported:
            return .unsupported
        case .denied, .notDetermined, .unknown:
            return .denied
        case .authorized, .provisional:
            break
        }
        var claimToken: NotificationDedupClaimToken?
        var turnBridgeToken: NotificationDedupClaimToken?
        if !event.skipDedup {
            let legacyKey = event.dedupFallbackKey ?? NotificationEventDedup.makeLegacyKey(
                deviceID: event.deviceID,
                sessionID: event.encryptedDevice ? nil : event.sessionID,
                eventType: event.eventType,
                title: event.title,
                body: event.body
            )
            guard let token = dedup.claimWithToken(eventID: event.eventID, legacyKey: legacyKey) else {
                return .suppressed(reason: .duplicateEvent)
            }
            claimToken = token
            let lowerType = event.eventType.lowercased()
            if lowerType == "activity" || lowerType == "error" {
                turnBridgeToken = dedup.claimTurnCompletionBridgeWithToken(
                    deviceID: event.deviceID,
                    sessionID: event.encryptedDevice ? nil : event.sessionID,
                    eventType: lowerType
                )
            }
        }
        if let failure {
            if let turnBridgeToken { dedup.release(turnBridgeToken) }
            if let claimToken { dedup.release(claimToken) }
            return .failed(message: failure)
        }
        lock.withLock { _deliveredEvents.append(event) }
        let resolvedID = event.eventID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (resolvedID?.isEmpty == false)
            ? resolvedID!
            : "\(event.deviceID):\(event.sessionID ?? ""):\(event.eventType)"
        return .delivered(eventID: id)
    }

    public func dismiss(eventIDs: [String]) async {
        lock.withLock { _dismissedEventIDs.append(contentsOf: eventIDs) }
    }

    public func dismissAll(clearBadge: Bool) async {
        lock.withLock {
            _dismissAllCalls += 1
            if clearBadge {
                _badgeCounts.append(0)
            }
        }
    }

    public func setBadgeCount(_ count: Int) async {
        lock.withLock { _badgeCounts.append(count) }
    }

    public func bindLiveActivitySyncHandler(
        _ handler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?
    ) {
        lock.withLock { _liveActivitySyncHandler = handler }
    }

    public func syncLiveActivity(_ state: LiveActivitySyncState) async -> LiveActivitySyncResult {
        let (result, handler) = lock.withLock { () -> (LiveActivitySyncResult, (@MainActor @Sendable (LiveActivitySyncState) -> Void)?) in
            _liveActivityStates.append(state)
            return (_liveActivityResult, _liveActivitySyncHandler)
        }
        if state.enabled, result == .updated, let handler {
            await MainActor.run { handler(state) }
        }
        return result
    }

    public func dismissLiveActivity(
        keepForegroundNotification: Bool,
        hasActiveTerminal: Bool
    ) async -> LiveActivitySyncResult {
        _ = (keepForegroundNotification, hasActiveTerminal)
        return lock.withLock {
            _dismissLiveActivityCalls += 1
            return _liveActivityResult
        }
    }

    @discardableResult
    public func watchPushToken(
        scope: Scope,
        onChange: @escaping @Sendable (PushTokenUpdate) -> Void
    ) -> Disposable {
        tokenHub.watch(scope: scope, onChange: onChange)
    }
}
