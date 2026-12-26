// Pure immutable models, stateless unified-device projector, and zero-TOCTOU scoped watcher hub
// shared by `LanTopologyEngine` (1:1 symmetric with Android `:core/topology/LanTopologyModels.kt`).

import Foundation

/// Connection transport classification for a unified device (1:1 with Android `LanDeviceConnectionKind`).
public enum LanDeviceConnectionKind: Sendable, Hashable {
    case cloud
    case lanDirect(record: LanDirectDeviceRecord, status: LanDirectConnectionStatus, isOnline: Bool)
    case lanRelayed(meta: LanRelayedDeviceMeta, isHostOnline: Bool)

    public var isLan: Bool {
        switch self {
        case .cloud: return false
        case .lanDirect, .lanRelayed: return true
        }
    }

    public var isRelayed: Bool {
        if case .lanRelayed = self { return true }
        return false
    }

    public var isCloudRelayed: Bool {
        if case .lanRelayed(let meta, _) = self { return meta.viaCloud }
        return false
    }
}

/// Effective route classification stored in `LanTopologySnapshot.routeByDeviceID`.
public enum LanTopologyRouteKind: Sendable, Hashable {
    case cloud
    case lanDirect(deviceID: String)
    case lanRelayed(relayHostDeviceID: String, viaCloud: Bool)
}

/// Authoritative immutable snapshot of unified cloud + direct LAN + 1-hop relayed device topology.
public struct LanTopologySnapshot: Sendable, Equatable {
    public let cloudDevices: [ListDevicesResponseDeviceRecord]
    public let lanDirectDevices: [LanDirectDeviceRecord]
    public let lanDirectStatus: [String: LanDirectConnectionStatus]
    public let lanDirectPresence: [String: String]
    public let lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]]
    public let cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]]
    public let lanRelayedPeers: [String: LanRelayedDeviceMeta]
    public let unifiedDevices: [ListDevicesResponseDeviceRecord]
    public let routeByDeviceID: [String: LanTopologyRouteKind]
    public let isSignedInCloud: Bool
    public let isLanOnlyMode: Bool
    public let revision: UInt64

    public init(
        cloudDevices: [ListDevicesResponseDeviceRecord] = [],
        lanDirectDevices: [LanDirectDeviceRecord] = [],
        lanDirectStatus: [String: LanDirectConnectionStatus] = [:],
        lanDirectPresence: [String: String] = [:],
        lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:],
        cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:],
        lanRelayedPeers: [String: LanRelayedDeviceMeta] = [:],
        unifiedDevices: [ListDevicesResponseDeviceRecord] = [],
        routeByDeviceID: [String: LanTopologyRouteKind] = [:],
        isSignedInCloud: Bool = false,
        isLanOnlyMode: Bool = false,
        revision: UInt64 = 0
    ) {
        self.cloudDevices = cloudDevices
        self.lanDirectDevices = lanDirectDevices
        self.lanDirectStatus = lanDirectStatus
        self.lanDirectPresence = lanDirectPresence
        self.lanRelayedPeersByHost = lanRelayedPeersByHost
        self.cloudRelayedPeersByHost = cloudRelayedPeersByHost
        self.lanRelayedPeers = lanRelayedPeers
        self.unifiedDevices = unifiedDevices
        self.routeByDeviceID = routeByDeviceID
        self.isSignedInCloud = isSignedInCloud
        self.isLanOnlyMode = isLanOnlyMode
        self.revision = revision
    }

    public func isLanDirectDevice(_ deviceID: String) -> Bool {
        lanDirectDevices.contains(where: { $0.deviceID == deviceID })
    }

    public func isLanRelayedDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID] != nil
    }

    public func isCloudRelayedLanDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID]?.viaCloud == true
    }

    public func isLanDevice(_ deviceID: String) -> Bool {
        isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID)
    }

    public func isLocalLanDevice(_ deviceID: String) -> Bool {
        isLanDirectDevice(deviceID) || (isLanRelayedDevice(deviceID) && !isCloudRelayedLanDevice(deviceID))
    }

    public var primaryLanHost: LanDirectDeviceRecord? {
        isSignedInCloud ? nil : lanDirectDevices.first
    }

    public func firstLevelKnownDeviceIDs() -> Set<String> {
        LanAntiDetour.firstLevelKnownIDs(cloudDevices: cloudDevices, directLanDevices: lanDirectDevices)
    }

    public func deviceConnectionKind(
        _ deviceID: String,
        isCloudHostAccessible: (ListDevicesResponseDeviceRecord) -> Bool = { $0.presence == "online" }
    ) -> LanDeviceConnectionKind {
        if let record = lanDirectDevices.first(where: { $0.deviceID == deviceID }) {
            let status = lanDirectStatus[deviceID] ?? LanDirectConnectionStatus()
            let isOnline = lanDirectPresence[deviceID] == "online"
            return .lanDirect(record: record, status: status, isOnline: isOnline)
        }
        if let meta = lanRelayedPeers[deviceID] {
            let hostOnline: Bool
            if meta.viaCloud {
                if let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID }), !host.isShared {
                    hostOnline = isCloudHostAccessible(host)
                } else {
                    hostOnline = false
                }
            } else {
                hostOnline = lanDirectPresence[meta.relayHostDeviceID] == "online"
            }
            return .lanRelayed(meta: meta, isHostOnline: hostOnline)
        }
        return .cloud
    }
}

/// Structured diff returned by `LanTopologyEngine` operations for thin shell cleanup / UI hooks.
public struct LanTopologyMutationResult: Sendable {
    public let snapshot: LanTopologySnapshot
    public let removedDeviceIDs: Set<String>
    public let newlyOnlineRelayedIDs: Set<String>
    public let devicesChanged: Bool
    public let errorMessage: String?

    public init(
        snapshot: LanTopologySnapshot,
        removedDeviceIDs: Set<String> = [],
        newlyOnlineRelayedIDs: Set<String> = [],
        devicesChanged: Bool = false,
        errorMessage: String? = nil
    ) {
        self.snapshot = snapshot
        self.removedDeviceIDs = removedDeviceIDs
        self.newlyOnlineRelayedIDs = newlyOnlineRelayedIDs
        self.devicesChanged = devicesChanged
        self.errorMessage = errorMessage
    }
}

internal struct LanTopologyProjectionOutput {
    let snapshot: LanTopologySnapshot
    let cloudInputs: [CloudDeviceInput]
    let directLanInputs: [DirectLanDeviceInput]
    let relayedLanInputs: [RelayedLanPeerInput]
    let antiDetourBlocked: Set<String>
}

/// Pure stateless anti-detour reconciler & unified device projector for `LanTopologyEngine`.
internal enum LanTopologyProjector {
    static func reconcileRelayed(
        status: AccountLifecycleStatus,
        cloudDevices: [ListDevicesResponseDeviceRecord],
        lanDirectDevices: [LanDirectDeviceRecord],
        lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]],
        cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]],
        displayNameResolver: (@Sendable (String) -> String?)?
    ) -> [String: LanRelayedDeviceMeta] {
        var nextMap: [String: LanRelayedDeviceMeta] = [:]
        if status == .signedIn {
            let firstLevelIDs = LanAntiDetour.firstLevelKnownIDs(cloudDevices: cloudDevices, directLanDevices: [])
            var allRaw: [LanRelayedPeerInfo] = []
            for host in cloudDevices where !host.isShared {
                guard let hostPeers = cloudRelayedPeersByHost[host.id] else { continue }
                let hostName = displayNameResolver?(host.id) ?? host.name
                for meta in hostPeers where meta.allowRelay {
                    allRaw.append(LanRelayedPeerInfo(
                        peerDeviceID: meta.peerDeviceID,
                        cloudDeviceID: meta.cloudDeviceID,
                        name: meta.name,
                        deviceColor: meta.color,
                        platform: meta.platform,
                        e2ePublicKey: meta.e2ePublicKey,
                        status: meta.status,
                        lastError: meta.lastError,
                        relayHostDeviceID: host.id,
                        relayHostName: hostName,
                        allowRelay: meta.allowRelay,
                        activeEndpoint: meta.activeEndpoint,
                        activeEndpointKind: meta.activeEndpointKind
                    ))
                }
            }
            for peer in LanAntiDetour.filterRelayedPeers(allRaw, firstLevelKnownIDs: firstLevelIDs) {
                let liveHostName = displayNameResolver?(peer.relayHostDeviceID)
                    ?? cloudDevices.first(where: { $0.id == peer.relayHostDeviceID })?.name
                    ?? peer.relayHostName
                nextMap[peer.peerDeviceID] = LanRelayedDeviceMeta(
                    peer: peer,
                    hostDeviceIDOverride: peer.relayHostDeviceID,
                    hostNameOverride: liveHostName,
                    viaCloud: true
                )
            }
        } else if status == .lan {
            let firstLevelIDs = LanAntiDetour.firstLevelKnownIDs(
                cloudDevices: cloudDevices,
                directLanDevices: lanDirectDevices
            )
            var allRaw: [LanRelayedPeerInfo] = []
            for (hostID, hostPeers) in lanRelayedPeersByHost {
                guard lanDirectDevices.contains(where: { $0.deviceID == hostID }) else { continue }
                for meta in hostPeers where meta.allowRelay {
                    allRaw.append(LanRelayedPeerInfo(
                        peerDeviceID: meta.peerDeviceID,
                        cloudDeviceID: meta.cloudDeviceID,
                        name: meta.name,
                        deviceColor: meta.color,
                        platform: meta.platform,
                        e2ePublicKey: meta.e2ePublicKey,
                        status: meta.status,
                        lastError: meta.lastError,
                        relayHostDeviceID: meta.relayHostDeviceID,
                        relayHostName: meta.relayHostName,
                        allowRelay: meta.allowRelay,
                        activeEndpoint: meta.activeEndpoint,
                        activeEndpointKind: meta.activeEndpointKind
                    ))
                }
            }
            for peer in LanAntiDetour.filterRelayedPeers(allRaw, firstLevelKnownIDs: firstLevelIDs) {
                let liveHostName = lanDirectDevices.first(where: { $0.deviceID == peer.relayHostDeviceID })?.name
                    ?? peer.relayHostName
                nextMap[peer.peerDeviceID] = LanRelayedDeviceMeta(
                    peer: peer,
                    hostDeviceIDOverride: peer.relayHostDeviceID,
                    hostNameOverride: liveHostName,
                    viaCloud: false
                )
            }
        }
        return nextMap
    }

    static func project(
        status: AccountLifecycleStatus,
        cloudDevices: [ListDevicesResponseDeviceRecord],
        lanDirectDevices: [LanDirectDeviceRecord],
        lanDirectStatus: [String: LanDirectConnectionStatus],
        lanDirectPresence: [String: String],
        lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]],
        cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]],
        lanRelayedPeers: [String: LanRelayedDeviceMeta],
        revision: UInt64,
        isCloudHostAccessible: (ListDevicesResponseDeviceRecord) -> Bool,
        isCloudDeviceDowngraded: (ListDevicesResponseDeviceRecord) -> Bool
    ) -> LanTopologyProjectionOutput {
        let signedIn = (status == .signedIn)
        let lanOnly = (status == .lan)
        var combined: [ListDevicesResponseDeviceRecord] = []
        var routes: [String: LanTopologyRouteKind] = [:]

        if signedIn {
            combined = cloudDevices
            for dev in cloudDevices { routes[dev.id] = .cloud }
            var firstLevelIDs = Set<String>(cloudDevices.map(\.id))
            let sorted = lanRelayedPeers.values
                .filter { $0.viaCloud && $0.allowRelay }
                .sorted { lhs, rhs in
                    if lhs.relayHostDeviceID != rhs.relayHostDeviceID {
                        return lhs.relayHostDeviceID < rhs.relayHostDeviceID
                    }
                    return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
                }
            for meta in sorted {
                if firstLevelIDs.contains(meta.peerDeviceID) { continue }
                if let cid = meta.cloudDeviceID, !cid.isEmpty, firstLevelIDs.contains(cid) { continue }
                guard let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID && !$0.isShared }) else { continue }
                firstLevelIDs.insert(meta.peerDeviceID)
                routes[meta.peerDeviceID] = .lanRelayed(relayHostDeviceID: meta.relayHostDeviceID, viaCloud: true)
                let peerOnline = host.presence == "online" && isCloudHostAccessible(host) && (meta.status == "online")
                combined.append(ListDevicesResponseDeviceRecord(
                    id: meta.peerDeviceID,
                    name: meta.name,
                    color: meta.color,
                    platform: meta.platform,
                    connectorVersion: "3.0.0",
                    modeHint: "encrypted",
                    presence: peerOnline ? "online" : "offline",
                    createdAt: host.createdAt,
                    lastSeenAt: host.lastSeenAt,
                    e2ePublicKeyHint: meta.e2ePublicKey,
                    ownership: "owned"
                ))
            }
        } else if lanOnly {
            var firstLevelIDs = Set<String>()
            if let rec = lanDirectDevices.first {
                firstLevelIDs.insert(rec.deviceID)
                if let cid = rec.cloudDeviceID, !cid.isEmpty { firstLevelIDs.insert(cid) }
                routes[rec.deviceID] = .lanDirect(deviceID: rec.deviceID)
                combined.append(ListDevicesResponseDeviceRecord(
                    id: rec.deviceID,
                    name: rec.name,
                    color: rec.color,
                    platform: rec.platform,
                    connectorVersion: "3.0.0",
                    modeHint: "encrypted",
                    presence: lanDirectPresence[rec.deviceID] ?? "offline",
                    createdAt: rec.addedAt,
                    lastSeenAt: rec.lastConnectedAt ?? rec.addedAt,
                    e2ePublicKeyHint: rec.e2ePublicKey,
                    ownership: "owned"
                ))
            }
            let sorted = lanRelayedPeers.values
                .filter { !$0.viaCloud && $0.allowRelay }
                .sorted { lhs, rhs in
                    if lhs.relayHostDeviceID != rhs.relayHostDeviceID {
                        return lhs.relayHostDeviceID < rhs.relayHostDeviceID
                    }
                    return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
                }
            for meta in sorted {
                if firstLevelIDs.contains(meta.peerDeviceID) { continue }
                if let cid = meta.cloudDeviceID, !cid.isEmpty, firstLevelIDs.contains(cid) { continue }
                routes[meta.peerDeviceID] = .lanRelayed(relayHostDeviceID: meta.relayHostDeviceID, viaCloud: false)
                let peerOnline = (lanDirectPresence[meta.relayHostDeviceID] == "online") && (meta.status == "online")
                combined.append(ListDevicesResponseDeviceRecord(
                    id: meta.peerDeviceID,
                    name: meta.name,
                    color: meta.color,
                    platform: meta.platform,
                    connectorVersion: "3.0.0",
                    modeHint: "encrypted",
                    presence: peerOnline ? "online" : "offline",
                    createdAt: "",
                    lastSeenAt: "",
                    e2ePublicKeyHint: meta.e2ePublicKey,
                    ownership: "owned"
                ))
            }
        }

        let snapshot = LanTopologySnapshot(
            cloudDevices: cloudDevices,
            lanDirectDevices: lanDirectDevices,
            lanDirectStatus: lanDirectStatus,
            lanDirectPresence: lanDirectPresence,
            lanRelayedPeersByHost: lanRelayedPeersByHost,
            cloudRelayedPeersByHost: cloudRelayedPeersByHost,
            lanRelayedPeers: lanRelayedPeers,
            unifiedDevices: combined,
            routeByDeviceID: routes,
            isSignedInCloud: signedIn,
            isLanOnlyMode: lanOnly,
            revision: revision
        )
        return LanTopologyProjectionOutput(
            snapshot: snapshot,
            cloudInputs: signedIn
                ? cloudDevices.map { CloudDeviceInput(deviceID: $0.id, online: $0.presence == "online" && isCloudHostAccessible($0)) }
                : [],
            directLanInputs: lanOnly
                ? lanDirectDevices.prefix(1).map { DirectLanDeviceInput(deviceID: $0.deviceID, reachable: lanDirectPresence[$0.deviceID] == "online") }
                : [],
            relayedLanInputs: lanRelayedPeers.values.filter(\.allowRelay).map {
                RelayedLanPeerInput(deviceID: $0.peerDeviceID, relayHostID: $0.relayHostDeviceID, reachable: $0.status == "online")
            },
            antiDetourBlocked: Set(cloudDevices.filter(isCloudDeviceDowngraded).map(\.id))
        )
    }
}

/// Reusable lock-ordered, zero-TOCTOU `Scope`-bound watcher fan-out hub.
///
/// Guarantees:
/// - Strict acyclic lock order: `entry.serialLock -> entry.stateLock -> hub.lock`.
/// - Per-entry `serialLock` (`NSRecursiveLock`) serializes concurrent `emit()` deliveries so
///   `deliveringThreadToken` cannot be clobbered while a callback re-entrantly triggers disposal.
/// - Optional monotonic `revisionOf` guard drops stale or duplicate revisions inside `serialLock`
///   so every subscriber observes strictly increasing revisions even under concurrent emitters.
/// - Zero callbacks execute after `scope.dispose()` returns (`scope.onAbort` + `scope.effect` drain).
internal final class ScopedTopologyWatcherHub<T: Sendable>: @unchecked Sendable {
    private final class Entry: @unchecked Sendable {
        let id: UInt64
        let scope: Scope
        let callback: @Sendable (T) -> Void
        var active: Bool = true
        var detachAbort: Disposable?
        var detachEffect: Disposable?

        private let serialLock = NSRecursiveLock()
        private let stateLock = NSLock()
        private var deactivated: Bool = false
        private var inFlightCount: Int = 0
        private var deliveringThreadToken: UInt = 0
        private var lastDeliveredRevision: UInt64?
        private var drainWaiters: [CheckedContinuation<Void, Never>] = []

        init(id: UInt64, scope: Scope, callback: @escaping @Sendable (T) -> Void) {
            self.id = id
            self.scope = scope
            self.callback = callback
        }

        private static func currentThreadToken() -> UInt {
            UInt(bitPattern: pthread_self())
        }

        func deliver(_ value: T, isHubOpen: () -> Bool, revisionOf: (@Sendable (T) -> UInt64)?) {
            serialLock.lock()
            defer { serialLock.unlock() }
            let token = Self.currentThreadToken()
            let rev = revisionOf?(value)
            let shouldRun: Bool = stateLock.withLock {
                guard !deactivated, !scope.isDisposed, isHubOpen() else { return false }
                if let rev, let last = lastDeliveredRevision, rev <= last {
                    return false
                }
                if let rev {
                    lastDeliveredRevision = rev
                }
                inFlightCount += 1
                deliveringThreadToken = token
                return true
            }
            guard shouldRun else { return }
            defer {
                let waiters: [CheckedContinuation<Void, Never>] = stateLock.withLock {
                    inFlightCount -= 1
                    if inFlightCount == 0 {
                        deliveringThreadToken = 0
                        guard !drainWaiters.isEmpty else { return [] }
                        let copy = drainWaiters
                        drainWaiters.removeAll(keepingCapacity: false)
                        return copy
                    }
                    return []
                }
                for cont in waiters { cont.resume() }
            }
            callback(value)
        }

        func deactivate() {
            stateLock.withLock { deactivated = true }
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

    private let revisionOf: (@Sendable (T) -> UInt64)?
    private let lock = NSLock()
    private var nextID: UInt64 = 1
    private var closed = false
    private var entries: [UInt64: Entry] = [:]

    init(revisionOf: (@Sendable (T) -> UInt64)? = nil) {
        self.revisionOf = revisionOf
    }

    var activeCount: Int { lock.withLock { entries.count } }
    private func isOpen() -> Bool { lock.withLock { !closed } }

    func watch(scope: Scope, initialValue: T? = nil, callback: @escaping @Sendable (T) -> Void) -> Disposable {
        if scope.isDisposed { return {} }
        let entry: Entry? = lock.withLock {
            guard !closed && !scope.isDisposed else { return nil }
            let id = nextID
            nextID &+= 1
            let created = Entry(id: id, scope: scope, callback: callback)
            entries[id] = created
            return created
        }
        guard let entry else { return {} }

        let abortHandle = scope.onAbort { [weak self, entry] in
            if let self {
                self.lock.withLock {
                    if entry.active {
                        entry.active = false
                        entry.detachAbort = nil
                        self.entries.removeValue(forKey: entry.id)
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
                        self.entries.removeValue(forKey: entry.id)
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
                entries.removeValue(forKey: entry.id)
                return true
            }
        }
        if disposedEarly {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }
        if let initialValue { entry.deliver(initialValue, isHubOpen: isOpen, revisionOf: revisionOf) }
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
                    self.entries.removeValue(forKey: entry.id)
                    return (dAbort, dEffect)
                }
            }
            entry.deactivate()
            detaches.0?()
            detaches.1?()
        }
    }

    func emit(_ value: T) {
        let targets: [Entry] = lock.withLock {
            closed ? [] : entries.values.filter { $0.active && !$0.scope.isDisposed }
        }
        for entry in targets { entry.deliver(value, isHubOpen: isOpen, revisionOf: revisionOf) }
    }

    func close() {
        let (list, handles): ([Entry], [Disposable]) = lock.withLock {
            if closed { return ([], []) }
            closed = true
            let copy = Array(entries.values)
            var hs: [Disposable] = []
            hs.reserveCapacity(copy.count * 2)
            for e in copy {
                e.active = false
                if let d = e.detachAbort { hs.append(d) }
                if let d = e.detachEffect { hs.append(d) }
                e.detachAbort = nil
                e.detachEffect = nil
            }
            entries.removeAll()
            return (copy, hs)
        }
        list.forEach { $0.deactivate() }
        handles.forEach { $0() }
    }
}
