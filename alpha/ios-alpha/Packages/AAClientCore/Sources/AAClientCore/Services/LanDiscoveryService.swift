// Canonical Cordis-Lite Layer 2 peripheral service (`LanDiscoveryService`) abstracting mDNS /
// Bonjour LAN device discovery with explicit capability & permission states.
//
// 1:1 mirror of Android `:core/services/LanDiscoveryService.kt`.
//
// Explicit capability contract:
// - NEVER silently masks unsupported hardware, denied local-network permission, or unavailable
//   OS discovery services behind an empty "active" list. Callers receive explicit
//   `LanDiscoveryAvailability` values (`idle | active | unsupported | permissionDenied | unavailable | unknown`).
// - Disposing either the returned `Disposable` or the bound `Scope` immediately stops discovery,
//   cancels pending resolution, releases platform resources, and detaches `scope.onAbort` with
//   zero listener leaks.

import Foundation

/// Explicit discovery availability & permission capability state.
public enum LanDiscoveryAvailability: String, Sendable, Hashable {
    case idle
    case active
    case unsupported
    case permissionDenied
    case unavailable
    case unknown

    public var isSearching: Bool { self == .active }
}

/// Unified cross-platform discovered LAN peer (replacing iOS `LanBonjourCandidate` and Android
/// `LanDiscoveredService` UI coupling).
public struct LanDiscoveredPeer: Identifiable, Hashable, Sendable {
    public var id: String { serviceKey }
    public let serviceKey: String
    public let serviceName: String
    public let deviceID: String?
    public let displayName: String
    public let platform: String?
    public let color: String?
    public let port: Int
    public var endpoints: [LanEndpointSpec]
    public let cloudDeviceID: String?

    public init(
        serviceKey: String,
        serviceName: String,
        deviceID: String? = nil,
        displayName: String,
        platform: String? = nil,
        color: String? = nil,
        port: Int,
        endpoints: [LanEndpointSpec] = [],
        cloudDeviceID: String? = nil
    ) {
        self.serviceKey = serviceKey
        self.serviceName = serviceName
        self.deviceID = deviceID
        self.displayName = displayName
        self.platform = platform
        self.color = color
        self.port = port
        self.endpoints = endpoints
        self.cloudDeviceID = cloudDeviceID
    }

    /// Primary host:port string for display, falling back to `<serviceName>.local:<port>`.
    public var primaryAddressText: String {
        if let first = endpoints.first {
            return LanCrypto.formatEndpointHostPort(host: first.host, port: first.port)
        }
        return "\(serviceName).local:\(port)"
    }

    /// Resolved endpoints for probing, synthesizing a `.local` mDNS fallback when unresolved.
    public var probeEndpoints: [LanEndpointSpec] {
        if !endpoints.isEmpty { return endpoints }
        return [
            LanEndpointSpec(
                host: "\(serviceName).local",
                port: port,
                kind: LanEndpointKind.mdns.rawValue
            ),
        ]
    }
}

/// Point-in-time snapshot of an active or terminal LAN discovery session.
public struct LanDiscoverySnapshot: Hashable, Sendable {
    public let availability: LanDiscoveryAvailability
    public let peers: [LanDiscoveredPeer]
    public let errorMessage: String?

    public var isSearching: Bool { availability == .active }

    public init(
        availability: LanDiscoveryAvailability,
        peers: [LanDiscoveredPeer] = [],
        errorMessage: String? = nil
    ) {
        self.availability = availability
        self.peers = peers
        self.errorMessage = errorMessage
    }

    public static let idle = LanDiscoverySnapshot(availability: .idle, peers: [], errorMessage: nil)
}

/// Layer 2 peripheral service mounted on `appScope` at `PeripheralKeys.lanDiscovery`.
///
/// Platform roots provide concrete drivers (`IOSLanDiscoveryService`, `AndroidLanDiscoveryService`);
/// tests inject `FakeLanDiscoveryService`.
public protocol LanDiscoveryService: Sendable {
    /// Starts browsing for `serviceType` (e.g. `_agents-anywhere._tcp`) bound to `scope`.
    ///
    /// Stops immediately and releases all underlying resources when either the returned
    /// `Disposable` is invoked or `scope` is disposed.
    @discardableResult
    func startBrowse(
        serviceType: String,
        scope: Scope,
        onSnapshot: @escaping @Sendable (LanDiscoverySnapshot) -> Void
    ) -> Disposable
}

public extension LanDiscoveryService {
    @discardableResult
    func startBrowse(
        scope: Scope,
        onSnapshot: @escaping @Sendable (LanDiscoverySnapshot) -> Void
    ) -> Disposable {
        startBrowse(serviceType: LanConstants.mdnsServiceType, scope: scope, onSnapshot: onSnapshot)
    }
}

/// Deterministic pure-memory test driver for `LanDiscoveryService`.
public final class FakeLanDiscoveryService: LanDiscoveryService, @unchecked Sendable {
    private final class BrowseSession: @unchecked Sendable {
        let id: UInt64
        let serviceType: String
        let scope: Scope
        let callback: @Sendable (LanDiscoverySnapshot) -> Void
        var detachAbort: Disposable?
        var active: Bool = true

        init(
            id: UInt64,
            serviceType: String,
            scope: Scope,
            callback: @escaping @Sendable (LanDiscoverySnapshot) -> Void
        ) {
            self.id = id
            self.serviceType = serviceType
            self.scope = scope
            self.callback = callback
        }
    }

    private let lock = NSLock()
    private var nextID: UInt64 = 1
    private var availability: LanDiscoveryAvailability
    private var errorMessage: String?
    private var peersByKey: [String: LanDiscoveredPeer] = [:]
    private var sessions: [UInt64: BrowseSession] = [:]

    public init(
        initialAvailability: LanDiscoveryAvailability = .active,
        initialPeers: [LanDiscoveredPeer] = [],
        initialErrorMessage: String? = nil
    ) {
        self.availability = initialAvailability
        self.errorMessage = initialErrorMessage
        for peer in initialPeers {
            self.peersByKey[peer.serviceKey] = peer
        }
    }

    public var activeBrowseCount: Int {
        lock.withLock { sessions.count }
    }

    public var activeServiceTypes: [String] {
        lock.withLock { sessions.values.map(\.serviceType) }
    }

    public var currentSnapshot: LanDiscoverySnapshot {
        lock.withLock { buildSnapshotLocked() }
    }

    public func setSnapshot(_ snapshot: LanDiscoverySnapshot) {
        let (targets, snap): ([BrowseSession], LanDiscoverySnapshot) = lock.withLock {
            availability = snapshot.availability
            errorMessage = snapshot.errorMessage
            peersByKey.removeAll(keepingCapacity: true)
            for peer in snapshot.peers {
                peersByKey[peer.serviceKey] = peer
            }
            return snapshotSessionsLocked()
        }
        deliver(targets: targets, snapshot: snap)
    }

    public func setAvailability(_ availability: LanDiscoveryAvailability, errorMessage: String? = nil) {
        let (targets, snap): ([BrowseSession], LanDiscoverySnapshot) = lock.withLock {
            self.availability = availability
            self.errorMessage = errorMessage
            return snapshotSessionsLocked()
        }
        deliver(targets: targets, snapshot: snap)
    }

    public func upsertPeer(_ peer: LanDiscoveredPeer) {
        let (targets, snap): ([BrowseSession], LanDiscoverySnapshot) = lock.withLock {
            peersByKey[peer.serviceKey] = peer
            return snapshotSessionsLocked()
        }
        deliver(targets: targets, snapshot: snap)
    }

    public func removePeer(serviceKey: String) {
        let result: ([BrowseSession], LanDiscoverySnapshot)? = lock.withLock {
            guard peersByKey.removeValue(forKey: serviceKey) != nil else { return nil }
            return snapshotSessionsLocked()
        }
        if let (targets, snap) = result {
            deliver(targets: targets, snapshot: snap)
        }
    }

    public func clearPeers() {
        let result: ([BrowseSession], LanDiscoverySnapshot)? = lock.withLock {
            guard !peersByKey.isEmpty else { return nil }
            peersByKey.removeAll(keepingCapacity: true)
            return snapshotSessionsLocked()
        }
        if let (targets, snap) = result {
            deliver(targets: targets, snapshot: snap)
        }
    }

    @discardableResult
    public func startBrowse(
        serviceType: String = LanConstants.mdnsServiceType,
        scope: Scope,
        onSnapshot: @escaping @Sendable (LanDiscoverySnapshot) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let created: (BrowseSession, LanDiscoverySnapshot)? = lock.withLock {
            guard !scope.isDisposed else { return nil }
            let id = nextID
            nextID &+= 1
            let session = BrowseSession(id: id, serviceType: serviceType, scope: scope, callback: onSnapshot)
            sessions[id] = session
            return (session, buildSnapshotLocked())
        }
        guard let (session, snapshot) = created else { return {} }

        let abortHandle = scope.onAbort { [weak self, session] in
            guard let self else { return }
            self.lock.withLock {
                guard session.active else { return }
                session.active = false
                session.detachAbort = nil
                self.sessions.removeValue(forKey: session.id)
            }
        }
        let disposedEarly: Bool = lock.withLock {
            if session.active && !scope.isDisposed {
                session.detachAbort = abortHandle
                return false
            } else {
                session.active = false
                sessions.removeValue(forKey: session.id)
                return true
            }
        }
        if disposedEarly {
            abortHandle()
            return {}
        }

        deliver(targets: [session], snapshot: snapshot)

        return { [weak self, session] in
            guard let self else { return }
            let detach: Disposable? = self.lock.withLock {
                guard session.active else { return nil }
                session.active = false
                let d = session.detachAbort
                session.detachAbort = nil
                self.sessions.removeValue(forKey: session.id)
                return d
            }
            detach?()
        }
    }

    private func buildSnapshotLocked() -> LanDiscoverySnapshot {
        let sorted = peersByKey.values.sorted { lhs, rhs in
            let cmp = lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return lhs.serviceKey < rhs.serviceKey
        }
        return LanDiscoverySnapshot(availability: availability, peers: sorted, errorMessage: errorMessage)
    }

    private func snapshotSessionsLocked() -> ([BrowseSession], LanDiscoverySnapshot) {
        let snap = buildSnapshotLocked()
        let live = sessions.values.filter { $0.active && !$0.scope.isDisposed }
        return (live, snap)
    }

    private func deliver(targets: [BrowseSession], snapshot: LanDiscoverySnapshot) {
        for session in targets {
            let stillActive = lock.withLock { session.active }
            guard stillActive, !session.scope.isDisposed else { continue }
            session.callback(snapshot)
        }
    }
}
