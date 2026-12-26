// Offline cache for v3 devices, per-device session slices and raw AAP v0.1 conversation snapshots.
// Backed purely by Layer 2 `CacheStorageService` (zero `FileManager` in `AAClientCore`).

import Foundation
import MeshCall

public struct CachedAAPSnapshot: Codable, Sendable, Hashable {
    public var deviceID: String
    public var sessionID: String
    /// Complete raw AAP v0.1 `Snapshot` JSON handed straight to WebView when offline (`aap.cached`).
    public var snapshot: JSONValue
    public var savedAt: Date

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case sessionID = "session_id"
        case snapshot
        case savedAt = "saved_at"
    }

    public init(deviceID: String, sessionID: String, snapshot: JSONValue, savedAt: Date) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.snapshot = snapshot
        self.savedAt = savedAt
    }

    public var metadata: AAPSnapshotMetadata? {
        guard let data = try? snapshot.jsonData() else { return nil }
        return try? JSONDecoder().decode(AAPSnapshotMetadata.self, from: data)
    }
}

public actor LocalCache {
    public static let devicesKey = "devices.json"
    private static let sliceKeyPrefix = "slice_"
    private static let snapshotKeyPrefix = "snapshot_"

    private let storage: any CacheStorageService
    public let namespace: String
    private let encoder: JSONEncoder = {
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .iso8601
        return enc
    }()
    private let decoder: JSONDecoder = {
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        return dec
    }()

    public init(storage: any CacheStorageService, namespace: String) {
        self.storage = storage
        self.namespace = (try? CacheStorageKeyValidator.validateNamespace(namespace))
            ?? CacheStorageKeyValidator.sanitizeNamespace(namespace)
    }

    /// Maps an account identifier to its canonical offline-cache namespace, preserving legacy
    /// `Application Support/aa-v3/<safe-account>/` folder compatibility for existing installs.
    public static func accountNamespace(for accountID: String) -> String {
        let safe = accountID.filter { ch in
            guard let ascii = ch.asciiValue else { return false }
            return (ascii >= 0x41 && ascii <= 0x5A) // A-Z
                || (ascii >= 0x61 && ascii <= 0x7A) // a-z
                || (ascii >= 0x30 && ascii <= 0x39) // 0-9
                || ascii == 0x5F // '_'
                || ascii == 0x2D // '-'
        }
        return safe.isEmpty ? "default" : safe
    }

    private static func safeKey(_ id: String) -> String {
        Base64URL.encode(Data(id.utf8))
    }

    private static func sliceKey(for deviceID: String) -> String {
        "\(sliceKeyPrefix)\(safeKey(deviceID)).json"
    }

    private static func snapshotKey(deviceID: String, sessionID: String) -> String {
        let composite = "\(deviceID)::\(sessionID)"
        return "\(snapshotKeyPrefix)\(safeKey(composite)).json"
    }

    private func write<T: Encodable>(_ value: T, to key: String) {
        do {
            let data = try encoder.encode(value)
            try storage.writeBytes(namespace: namespace, key: key, data: data)
        } catch {
            // Cache write failures never break live UI.
        }
    }

    private func read<T: Decodable>(_ type: T.Type, from key: String) -> T? {
        guard let data = try? storage.readBytes(namespace: namespace, key: key) else { return nil }
        return try? decoder.decode(T.self, from: data)
    }

    public func saveDevices(_ devices: [ListDevicesResponseDeviceRecord]) {
        write(devices, to: Self.devicesKey)
    }

    public func devices() -> [ListDevicesResponseDeviceRecord] {
        read([ListDevicesResponseDeviceRecord].self, from: Self.devicesKey) ?? []
    }

    public func saveSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) {
        write(slice, to: Self.sliceKey(for: deviceID))
    }

    public func sessionSlice(deviceID: String) -> DeviceSessionSlice? {
        read(DeviceSessionSlice.self, from: Self.sliceKey(for: deviceID))
    }

    public func deleteSessionSlice(deviceID: String) {
        try? storage.remove(namespace: namespace, key: Self.sliceKey(for: deviceID))
    }

    public func pruneSessionSlices(keeping validDeviceIDs: Set<String>) {
        guard let keys = try? storage.listKeys(namespace: namespace) else { return }
        let validKeys = Set(validDeviceIDs.map { Self.sliceKey(for: $0) })
        for key in keys
            where key.hasPrefix(Self.sliceKeyPrefix) && key.hasSuffix(".json") && !validKeys.contains(key)
        {
            try? storage.remove(namespace: namespace, key: key)
        }
    }

    public func allSessionSlices(deviceIDs: [String]) -> [String: DeviceSessionSlice] {
        var out: [String: DeviceSessionSlice] = [:]
        for id in deviceIDs {
            if let slice = sessionSlice(deviceID: id) {
                out[id] = slice
            }
        }
        return out
    }

    public func saveConversationSnapshot(_ cached: CachedAAPSnapshot) {
        write(cached, to: Self.snapshotKey(deviceID: cached.deviceID, sessionID: cached.sessionID))
    }

    public func conversationSnapshot(deviceID: String, sessionID: String) -> CachedAAPSnapshot? {
        read(CachedAAPSnapshot.self, from: Self.snapshotKey(deviceID: deviceID, sessionID: sessionID))
    }

    public func clearConversationSnapshots() {
        guard let keys = try? storage.listKeys(namespace: namespace) else { return }
        for key in keys where key.hasPrefix(Self.snapshotKeyPrefix) {
            try? storage.remove(namespace: namespace, key: key)
        }
    }

    public func clear() {
        try? storage.clear(namespace: namespace)
    }
}
