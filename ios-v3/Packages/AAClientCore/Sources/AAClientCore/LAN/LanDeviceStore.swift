// Anti-Detour guard & persistent local store for directly paired LAN/VPN hosts
// (`docs/v3/lan-mode-spec.md` §1.3 & §7).

import Foundation

public enum LanAntiDetourDecision: Sendable, Hashable {
    case allowed
    case blockedAlreadyInList(matchedID: String)
}

/// Strictly prevents adding or displaying a LAN/relayed device that is already reachable as a
/// first-level device (cloud account device or directly paired LAN device) by matching both
/// `device_id` and opaque `cloud_device_id`.
public enum LanAntiDetour {
    public static func firstLevelKnownIDs(
        cloudDevices: [ListDevicesResponseDeviceRecord],
        directLanDevices: [LanDirectDeviceRecord]
    ) -> Set<String> {
        var ids = Set<String>()
        for dev in cloudDevices {
            ids.insert(dev.id)
        }
        for lan in directLanDevices {
            ids.insert(lan.deviceID)
            if let cloudID = lan.cloudDeviceID, !cloudID.isEmpty {
                ids.insert(cloudID)
            }
        }
        return ids
    }

    public static func checkCanAdd(
        deviceID: String,
        cloudDeviceID: String?,
        existingKnownIDs: Set<String>
    ) -> LanAntiDetourDecision {
        if existingKnownIDs.contains(deviceID) {
            return .blockedAlreadyInList(matchedID: deviceID)
        }
        if let cloudDeviceID, !cloudDeviceID.isEmpty, existingKnownIDs.contains(cloudDeviceID) {
            return .blockedAlreadyInList(matchedID: cloudDeviceID)
        }
        return .allowed
    }

    /// Filters 1-hop relayed peers returned by `Device/lan_list_peers`, dropping any peer already
    /// present in the first-level device list (`cloudDevices` + `directLanDevices`) and deduplicating
    /// peers exposed by multiple jump hosts.
    public static func filterRelayedPeers(
        _ peers: [LanRelayedPeerInfo],
        firstLevelKnownIDs: Set<String>
    ) -> [LanRelayedPeerInfo] {
        var result: [LanRelayedPeerInfo] = []
        var seenPeerIDs = Set<String>()
        var seenCloudIDs = Set<String>()

        for peer in peers {
            if firstLevelKnownIDs.contains(peer.peerDeviceID) {
                continue
            }
            if let cloudID = peer.cloudDeviceID, !cloudID.isEmpty, firstLevelKnownIDs.contains(cloudID) {
                continue
            }
            if !seenPeerIDs.insert(peer.peerDeviceID).inserted {
                continue
            }
            if let cloudID = peer.cloudDeviceID, !cloudID.isEmpty, !seenCloudIDs.insert(cloudID).inserted {
                continue
            }
            result.append(peer)
        }
        return result
    }
}

/// Persists directly paired LAN / VPN devices in `SecretStore` (Keychain on iOS, in-memory in tests)
/// so LAN devices survive independently of cloud sign-in / sign-out.
public final class LanDeviceStore: @unchecked Sendable {
    private static let storageKey = "lan_direct_devices_v1"
    private let store: any SecretStore
    private let lock = NSLock()
    private var records: [String: LanDirectDeviceRecord]

    public init(store: any SecretStore) {
        self.store = store
        self.records = (try? store.value([String: LanDirectDeviceRecord].self, for: Self.storageKey)) ?? [:]
    }

    public func allDevices() -> [LanDirectDeviceRecord] {
        lock.withLock {
            records.values.sorted { lhs, rhs in
                if lhs.addedAt != rhs.addedAt { return lhs.addedAt < rhs.addedAt }
                return lhs.deviceID < rhs.deviceID
            }
        }
    }

    public func device(for deviceID: String) -> LanDirectDeviceRecord? {
        lock.withLock { records[deviceID] }
    }

    public func upsert(_ record: LanDirectDeviceRecord) throws {
        try lock.withLock {
            records[record.deviceID] = record
            try store.setValue(records, for: Self.storageKey)
        }
    }

    @discardableResult
    public func remove(deviceID: String) throws -> Bool {
        try lock.withLock {
            let removed = records.removeValue(forKey: deviceID) != nil
            if removed {
                try store.setValue(records, for: Self.storageKey)
            }
            return removed
        }
    }

    /// Updates `lastGoodEndpoint`, `lastConnectedAt`, `cloudDeviceID`, `name`, `color`, and merges freshly
    /// advertised endpoints (while keeping any user-added `custom` endpoints intact).
    @discardableResult
    public func recordSuccessfulConnection(
        deviceID: String,
        winningEndpoint: LanEndpointSpec,
        discoveredEndpoints: [LanEndpointSpec],
        cloudDeviceID: String? = nil,
        name: String? = nil,
        color: String? = nil,
        updateColor: Bool = false,
        nowISO: String = ISO8601DateFormatter().string(from: Date())
    ) -> LanDirectDeviceRecord? {
        lock.withLock {
            guard var rec = records[deviceID] else { return nil }
            rec.lastGoodEndpoint = LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port)
            rec.lastConnectedAt = nowISO
            rec.endpoints = LanCrypto.mergeEndpoints(
                existing: rec.endpoints,
                discovered: discoveredEndpoints,
                winning: winningEndpoint
            )
            if let cloudDeviceID, !cloudDeviceID.isEmpty {
                rec.cloudDeviceID = cloudDeviceID
            }
            if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                rec.name = name
            }
            if updateColor {
                rec.color = color
            }
            records[deviceID] = rec
            try? store.setValue(records, for: Self.storageKey)
            return rec
        }
    }

    @discardableResult
    public func setPinnedEndpoint(deviceID: String, endpointKey: String?) -> LanDirectDeviceRecord? {
        lock.withLock {
            guard var rec = records[deviceID] else { return nil }
            let trimmed = endpointKey?.trimmingCharacters(in: .whitespacesAndNewlines)
            rec.pinnedEndpoint = (trimmed?.isEmpty == false) ? trimmed : nil
            records[deviceID] = rec
            try? store.setValue(records, for: Self.storageKey)
            return rec
        }
    }

    @discardableResult
    public func addCustomEndpoint(deviceID: String, endpoint: LanEndpointSpec) -> LanDirectDeviceRecord? {
        lock.withLock {
            guard var rec = records[deviceID] else { return nil }
            var custom = endpoint
            custom.kind = LanEndpointKind.custom.rawValue
            rec.endpoints = LanCrypto.dedupeEndpoints([custom] + rec.endpoints)
            records[deviceID] = rec
            try? store.setValue(records, for: Self.storageKey)
            return rec
        }
    }

    @discardableResult
    public func removeEndpoint(deviceID: String, endpointKey: String) -> LanDirectDeviceRecord? {
        lock.withLock {
            guard var rec = records[deviceID] else { return nil }
            let lower = endpointKey.lowercased()
            let filtered = rec.endpoints.filter {
                LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port).lowercased() != lower
            }
            guard !filtered.isEmpty else { return rec }
            rec.endpoints = filtered
            if rec.pinnedEndpoint?.lowercased() == lower {
                rec.pinnedEndpoint = nil
            }
            if rec.lastGoodEndpoint?.lowercased() == lower {
                rec.lastGoodEndpoint = nil
            }
            records[deviceID] = rec
            try? store.setValue(records, for: Self.storageKey)
            return rec
        }
    }

    @discardableResult
    public func updateAppearance(
        deviceID: String,
        name: String? = nil,
        color: String? = nil,
        updateColor: Bool = false,
        endpoints: [LanEndpointSpec]? = nil
    ) -> LanDirectDeviceRecord? {
        lock.withLock {
            guard var rec = records[deviceID] else { return nil }
            var changed = false
            if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty, rec.name != name {
                rec.name = name
                changed = true
            }
            if updateColor, rec.color != color {
                rec.color = color
                changed = true
            }
            if let endpoints, !endpoints.isEmpty {
                let merged = LanCrypto.mergeEndpoints(existing: rec.endpoints, discovered: endpoints, winning: nil)
                if merged != rec.endpoints {
                    rec.endpoints = merged
                    changed = true
                }
            }
            if changed {
                records[deviceID] = rec
                try? store.setValue(records, for: Self.storageKey)
            }
            return rec
        }
    }

    public func clearAll() throws {
        try lock.withLock {
            records = [:]
            try store.remove(Self.storageKey)
        }
    }
}
