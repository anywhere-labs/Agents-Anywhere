// Offline cache for v3 devices, per-device session slices and raw AAP v0.1 conversation snapshots.
// Stored under Application Support per account, atomic writes, iOS Data Protection, excluded from iCloud backups.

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

    public init(deviceID: String, sessionID: String, snapshot: JSONValue, savedAt: Date = Date()) {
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
    public let directory: URL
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

    public init(directory: URL) {
        self.directory = directory
    }

    /// `Application Support/aa-v3/<account-id>/`.
    public static func forAccount(_ accountID: String) -> LocalCache {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let safe = accountID.filter { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
        let folder = safe.isEmpty ? "default" : safe
        return LocalCache(
            directory: base
                .appendingPathComponent("aa-v3", isDirectory: true)
                .appendingPathComponent(folder, isDirectory: true)
        )
    }

    private func fileURL(_ relativePath: String) -> URL {
        directory.appendingPathComponent(relativePath)
    }

    private static func safeKey(_ id: String) -> String {
        Base64URL.encode(Data(id.utf8))
    }

    private func write<T: Encodable>(_ value: T, to relativePath: String) {
        do {
            let target = fileURL(relativePath)
            try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try encoder.encode(value)
            #if os(iOS)
            try data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: target, options: .atomic)
            #endif
            var root = directory
            var resourceValues = URLResourceValues()
            resourceValues.isExcludedFromBackup = true
            try? root.setResourceValues(resourceValues)
        } catch {
            // Cache write failures never break live UI.
        }
    }

    private func read<T: Decodable>(_ type: T.Type, from relativePath: String) -> T? {
        guard let data = try? Data(contentsOf: fileURL(relativePath)) else { return nil }
        return try? decoder.decode(T.self, from: data)
    }

    public func saveDevices(_ devices: [ListDevicesResponseDeviceRecord]) {
        write(devices, to: "devices.json")
    }

    public func devices() -> [ListDevicesResponseDeviceRecord] {
        read([ListDevicesResponseDeviceRecord].self, from: "devices.json") ?? []
    }

    public func saveSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) {
        write(slice, to: "slices/\(Self.safeKey(deviceID)).json")
    }

    public func sessionSlice(deviceID: String) -> DeviceSessionSlice? {
        read(DeviceSessionSlice.self, from: "slices/\(Self.safeKey(deviceID)).json")
    }

    public func deleteSessionSlice(deviceID: String) {
        try? FileManager.default.removeItem(at: fileURL("slices/\(Self.safeKey(deviceID)).json"))
    }

    public func pruneSessionSlices(keeping validDeviceIDs: Set<String>) {
        let slicesDir = fileURL("slices")
        guard let entries = try? FileManager.default.contentsOfDirectory(at: slicesDir, includingPropertiesForKeys: nil) else {
            return
        }
        let validFilenames = Set(validDeviceIDs.map { "\(Self.safeKey($0)).json" })
        for url in entries where !validFilenames.contains(url.lastPathComponent) {
            try? FileManager.default.removeItem(at: url)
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
        let composite = "\(cached.deviceID)::\(cached.sessionID)"
        write(cached, to: "snapshots/\(Self.safeKey(composite)).json")
    }

    public func conversationSnapshot(deviceID: String, sessionID: String) -> CachedAAPSnapshot? {
        let composite = "\(deviceID)::\(sessionID)"
        return read(CachedAAPSnapshot.self, from: "snapshots/\(Self.safeKey(composite)).json")
    }

    public func clearConversationSnapshots() {
        try? FileManager.default.removeItem(at: fileURL("snapshots"))
    }

    public func clear() {
        try? FileManager.default.removeItem(at: directory)
    }
}
