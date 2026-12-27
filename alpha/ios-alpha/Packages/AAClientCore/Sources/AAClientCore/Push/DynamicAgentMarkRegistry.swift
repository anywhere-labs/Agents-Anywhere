// Pure in-memory, thread-safe dynamic AgentMark registry & geometry validator (Wave P4-B).
//
// Architectural invariants:
// - Lives inside `AAClientCore` with ZERO `FileManager`, `UserDefaults`, `CoreGraphics`, `UIKit`,
//   `SwiftUI`, `Date()`, or unstructured `Task {}` usage (passes iOS Gates 1–4 cleanly).
// - Enforces identical client-side secondary geometry validation as Web (`agent-icon-store.ts`)
//   and Android (`DynamicAgentMarkStore.kt`):
//     * `viewBox`: exactly 4 finite numbers with `width > 0` and `height > 0`
//     * `shapes`: 1...64 entries
//     * serialized mark JSON bytes <= 8,192
//     * path `d` strictly matching `/^[0-9a-zA-Z.,\s+-]+$/`
//     * optional `stroke` in `(0, 64]`, optional `opacity` in `(0, 1]`
// - Supports bounded JSON snapshot export/import (<= 256 KiB, LRU eviction) so
//   `AAAppleNotificationSupport` (`DynamicAgentMarkDiskStore`) and `LiveActivityExtension` can
//   share icons across processes via the App Group container without adding file I/O to Core.

import Foundation
import MeshCall

public struct DynamicAgentRegistration: Sendable, Hashable {
    public let agentID: String
    public let name: String?
    public let iconHash: String?

    public init(agentID: String, name: String? = nil, iconHash: String? = nil) {
        self.agentID = agentID
        self.name = name
        self.iconHash = iconHash
    }
}

public struct ValidatedDynamicShape: Codable, Sendable, Hashable {
    public let d: String
    public let evenOdd: Bool?
    public let stroke: Double?
    public let opacity: Double?

    public init(d: String, evenOdd: Bool? = nil, stroke: Double? = nil, opacity: Double? = nil) {
        self.d = d
        self.evenOdd = evenOdd
        self.stroke = stroke
        self.opacity = opacity
    }

    public func toNotificationMarkShape() -> NotificationMarkShape {
        NotificationMarkShape(
            d: d,
            evenOdd: evenOdd == true,
            strokeWidth: stroke,
            opacityDouble: opacity ?? 1.0
        )
    }
}

public struct ValidatedDynamicAgentMark: Codable, Sendable, Hashable {
    public let viewBox: String
    public let viewBoxX: Double
    public let viewBoxY: Double
    public let viewBoxWidth: Double
    public let viewBoxHeight: Double
    public let shapes: [ValidatedDynamicShape]

    public init(
        viewBox: String,
        viewBoxX: Double,
        viewBoxY: Double,
        viewBoxWidth: Double,
        viewBoxHeight: Double,
        shapes: [ValidatedDynamicShape]
    ) {
        self.viewBox = viewBox
        self.viewBoxX = viewBoxX
        self.viewBoxY = viewBoxY
        self.viewBoxWidth = viewBoxWidth
        self.viewBoxHeight = viewBoxHeight
        self.shapes = shapes
    }

    public func toNotificationAgentMark() -> NotificationAgentMark {
        NotificationAgentMark(
            viewBoxX: viewBoxX,
            viewBoxY: viewBoxY,
            viewBoxWidth: viewBoxWidth,
            viewBoxHeight: viewBoxHeight,
            shapes: shapes.map { $0.toNotificationMarkShape() }
        )
    }
}

public final class DynamicAgentMarkRegistry: @unchecked Sendable {
    public static let shared = DynamicAgentMarkRegistry()

    public static let maxShapes = 64
    public static let maxMarkBytes = 8_192
    public static let maxSnapshotBytes = 256 * 1024
    public static let maxBatchIDs = 64
    public static let maxCachedMarks = 192

    /// Shared relative path inside the App Group (or Application Support fallback) container.
    public static let storageRelativePathComponents: [String] = [
        "Library",
        "Caches",
        "DynamicAgentMarks",
        "dynamic-agent-marks-v1.json",
    ]

    private struct SnapshotPayload: Codable {
        let v: Int
        let order: [String]
        let marks: [String: PersistedMark]
        let agentHashes: [String: String]
        let deviceAgentHashes: [String: String]
        let names: [String: String]
    }

    private struct PersistedMark: Codable {
        let viewBox: String
        let shapes: [ValidatedDynamicShape]
    }

    private let lock = NSLock()
    private var marksByHash: [String: ValidatedDynamicAgentMark] = [:]
    private var lruOrder: [String] = []
    private var deviceAgentHash: [String: String] = [:]
    private var agentHash: [String: String] = [:]
    private var nameByAgent: [String: String] = [:]
    private var inFlightDeviceAgentHash: [String: String] = [:]
    private var revisionState: UInt64 = 0
    private var nextObserverID: UInt64 = 0
    private var observers: [UInt64: @Sendable (UInt64) -> Void] = [:]
    private var persistenceHook: (@Sendable (Data) -> Void)?

    public init() {}

    public var revision: UInt64 {
        lock.withLock { revisionState }
    }

    @discardableResult
    public func addObserver(_ listener: @escaping @Sendable (UInt64) -> Void) -> @Sendable () -> Void {
        let id: UInt64 = lock.withLock {
            nextObserverID &+= 1
            let assigned = nextObserverID
            observers[assigned] = listener
            return assigned
        }
        return { [weak self] in
            self?.lock.withLock {
                _ = self?.observers.removeValue(forKey: id)
            }
        }
    }

    public func setSnapshotPersistenceHook(_ hook: (@Sendable (Data) -> Void)?) {
        lock.withLock {
            persistenceHook = hook
        }
    }

    // MARK: - Strict Geometry Validation

    public static func isAllowedPathData(_ d: String) -> Bool {
        guard !d.isEmpty else { return false }
        for scalar in d.unicodeScalars {
            let v = scalar.value
            let allowed = (v >= 0x30 && v <= 0x39) // 0-9
                || (v >= 0x41 && v <= 0x5A) // A-Z
                || (v >= 0x61 && v <= 0x7A) // a-z
                || v == 0x2E // .
                || v == 0x2C // ,
                || v == 0x2B // +
                || v == 0x2D // -
                || v == 0x20 || v == 0x09 || v == 0x0A || v == 0x0D // ASCII whitespace
            if !allowed { return false }
        }
        return true
    }

    public static func validateWireMark(_ mark: AgentMark) -> ValidatedDynamicAgentMark? {
        validate(viewBox: mark.viewBox, rawShapes: mark.shapes)
    }

    public static func validate(viewBox: String, rawShapes: [JSONValue]) -> ValidatedDynamicAgentMark? {
        guard !rawShapes.isEmpty, rawShapes.count <= maxShapes else { return nil }
        var normalizedShapes: [ValidatedDynamicShape] = []
        normalizedShapes.reserveCapacity(rawShapes.count)

        for raw in rawShapes {
            switch raw {
            case .string(let pathString):
                let trimmed = pathString.trimmingCharacters(in: .whitespacesAndNewlines)
                guard isAllowedPathData(trimmed) else { return nil }
                normalizedShapes.append(ValidatedDynamicShape(d: trimmed))

            case .object(let dict):
                guard case .string(let rawD)? = dict["d"] else { return nil }
                let trimmed = rawD.trimmingCharacters(in: .whitespacesAndNewlines)
                guard isAllowedPathData(trimmed) else { return nil }

                var evenOdd: Bool?
                if let rawEvenOdd = dict["evenOdd"] {
                    guard case .bool(let b) = rawEvenOdd, b == true else { return nil }
                    evenOdd = true
                }

                var stroke: Double?
                if let rawStroke = dict["stroke"] {
                    guard let val = extractFiniteNumber(rawStroke), val > 0, val <= 64 else { return nil }
                    stroke = val
                }

                var opacity: Double?
                if let rawOpacity = dict["opacity"] {
                    guard let val = extractFiniteNumber(rawOpacity), val > 0, val <= 1 else { return nil }
                    if val < 1.0 {
                        opacity = val
                    }
                }

                normalizedShapes.append(
                    ValidatedDynamicShape(d: trimmed, evenOdd: evenOdd, stroke: stroke, opacity: opacity)
                )

            default:
                return nil
            }
        }

        return validateShapes(viewBox: viewBox, shapes: normalizedShapes)
    }

    public static func validateShapes(
        viewBox: String,
        shapes: [ValidatedDynamicShape]
    ) -> ValidatedDynamicAgentMark? {
        let parts = viewBox
            .split { $0 == " " || $0 == "," || $0 == "\t" || $0 == "\n" || $0 == "\r" }
            .compactMap { Double($0) }
        guard parts.count == 4, parts.allSatisfy({ $0.isFinite }) else { return nil }
        let x = parts[0]
        let y = parts[1]
        let w = parts[2]
        let h = parts[3]
        guard w > 0, h > 0 else { return nil }

        guard !shapes.isEmpty, shapes.count <= maxShapes else { return nil }
        var cleanedShapes: [ValidatedDynamicShape] = []
        cleanedShapes.reserveCapacity(shapes.count)
        for shape in shapes {
            let trimmed = shape.d.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isAllowedPathData(trimmed) else { return nil }
            if let evenOdd = shape.evenOdd, evenOdd != true { return nil }
            if let stroke = shape.stroke, (!stroke.isFinite || stroke <= 0 || stroke > 64) { return nil }
            if let opacity = shape.opacity, (!opacity.isFinite || opacity <= 0 || opacity > 1) { return nil }
            cleanedShapes.append(
                ValidatedDynamicShape(
                    d: trimmed,
                    evenOdd: shape.evenOdd == true ? true : nil,
                    stroke: shape.stroke,
                    opacity: (shape.opacity != nil && shape.opacity! < 1.0) ? shape.opacity : nil
                )
            )
        }

        let canonicalViewBox = "\(formatNumber(x)) \(formatNumber(y)) \(formatNumber(w)) \(formatNumber(h))"
        let wireCheck = PersistedMark(viewBox: canonicalViewBox, shapes: cleanedShapes)
        guard let encoded = try? JSONEncoder().encode(wireCheck), encoded.count <= maxMarkBytes else {
            return nil
        }

        return ValidatedDynamicAgentMark(
            viewBox: canonicalViewBox,
            viewBoxX: x,
            viewBoxY: y,
            viewBoxWidth: w,
            viewBoxHeight: h,
            shapes: cleanedShapes
        )
    }

    private static func extractFiniteNumber(_ value: JSONValue) -> Double? {
        switch value {
        case .int(let i):
            return Double(i)
        case .double(let d):
            return d.isFinite ? d : nil
        default:
            return nil
        }
    }

    private static func formatNumber(_ value: Double) -> String {
        if value.rounded() == value && abs(value) < 1e12 {
            return String(Int64(value))
        }
        return String(value)
    }

    // MARK: - Registration, Batch Deduplication & Lookup

    @discardableResult
    public func putMark(
        iconHash: String,
        mark: AgentMark,
        agentID: String? = nil,
        deviceID: String? = nil,
        persist: Bool = true
    ) -> Bool {
        guard let validated = Self.validateWireMark(mark) else { return false }
        return putValidatedMark(
            iconHash: iconHash,
            mark: validated,
            agentID: agentID,
            deviceID: deviceID,
            persist: persist
        )
    }

    @discardableResult
    public func putValidatedMark(
        iconHash: String,
        mark: ValidatedDynamicAgentMark,
        agentID: String? = nil,
        deviceID: String? = nil,
        persist: Bool = true
    ) -> Bool {
        let hash = iconHash.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hash.isEmpty else { return false }
        let (changed, listeners, rev, hook, snapshotData) = lock.withLock {
            () -> (Bool, [@Sendable (UInt64) -> Void], UInt64, (@Sendable (Data) -> Void)?, Data?) in
            var mutated = false
            if marksByHash[hash] != mark {
                marksByHash[hash] = mark
                mutated = true
            }
            touchLRULocked(hash)
            if let agentID {
                let norm = Self.normalizeAgentID(agentID)
                if !norm.isEmpty {
                    if agentHash[norm] != hash {
                        agentHash[norm] = hash
                        mutated = true
                    }
                    if let deviceID, !deviceID.isEmpty {
                        let dk = "\(deviceID):\(norm)"
                        if deviceAgentHash[dk] != hash {
                            deviceAgentHash[dk] = hash
                            mutated = true
                        }
                    }
                }
            }
            trimLRULocked()
            guard mutated else { return (false, [], revisionState, nil, nil) }
            revisionState &+= 1
            let snap = persist ? encodeSnapshotLocked(maxBytes: Self.maxSnapshotBytes) : nil
            return (true, Array(observers.values), revisionState, persist ? persistenceHook : nil, snap)
        }
        if changed {
            if let hook, let snapshotData {
                hook(snapshotData)
            }
            for listener in listeners {
                listener(rev)
            }
        }
        return true
    }

    /// Registers agent metadata reported by a device and returns the deduplicated list of raw agent IDs
    /// whose `iconHash` is not yet cached or in-flight. Callers MUST pair every non-empty return with
    /// either `completeFetch(...)` or `failFetch(...)`.
    public func registerAgents(
        deviceID: String,
        items: [DynamicAgentRegistration]
    ) -> [String] {
        let (missing, changed, listeners, rev, hook, snapshotData) = lock.withLock {
            () -> ([String], Bool, [@Sendable (UInt64) -> Void], UInt64, (@Sendable (Data) -> Void)?, Data?) in
            var mutated = false
            var toFetch: [String] = []
            var seenInBatch: Set<String> = []

            for item in items {
                let rawID = item.agentID.trimmingCharacters(in: .whitespacesAndNewlines)
                let norm = rawID.lowercased()
                guard !norm.isEmpty else { continue }

                if let trimmedName = item.name?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !trimmedName.isEmpty,
                   nameByAgent[norm] != trimmedName
                {
                    nameByAgent[norm] = trimmedName
                    mutated = true
                }

                guard let hash = item.iconHash?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !hash.isEmpty
                else {
                    continue
                }

                let dk = "\(deviceID):\(norm)"
                if deviceAgentHash[dk] != hash {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
                if agentHash[norm] != hash {
                    agentHash[norm] = hash
                    mutated = true
                }

                if marksByHash[hash] == nil,
                   inFlightDeviceAgentHash[dk] == nil,
                   !inFlightDeviceAgentHash.values.contains(hash),
                   seenInBatch.insert(norm).inserted
                {
                    inFlightDeviceAgentHash[dk] = hash
                    toFetch.append(rawID)
                }
            }

            if mutated {
                revisionState &+= 1
                let snap = encodeSnapshotLocked(maxBytes: Self.maxSnapshotBytes)
                return (toFetch, true, Array(observers.values), revisionState, persistenceHook, snap)
            }
            return (toFetch, false, [], revisionState, nil, nil)
        }

        if changed {
            if let hook, let snapshotData {
                hook(snapshotData)
            }
            for listener in listeners {
                listener(rev)
            }
        }
        return missing
    }

    public func completeFetch(
        deviceID: String,
        requestedIDs: [String],
        fetched: [String: AgentIconEntry]
    ) {
        let (changed, listeners, rev, hook, snapshotData) = lock.withLock {
            () -> (Bool, [@Sendable (UInt64) -> Void], UInt64, (@Sendable (Data) -> Void)?, Data?) in
            clearInFlightLocked(deviceID: deviceID, requestedIDs: requestedIDs)

            var mutated = false
            for (agentID, entry) in fetched {
                let hash = entry.iconHash.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !hash.isEmpty, let validated = Self.validateWireMark(entry.mark) else {
                    continue
                }
                let norm = Self.normalizeAgentID(agentID)
                guard !norm.isEmpty else { continue }
                if marksByHash[hash] != validated {
                    marksByHash[hash] = validated
                    mutated = true
                }
                touchLRULocked(hash)
                let dk = "\(deviceID):\(norm)"
                if deviceAgentHash[dk] != hash {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
                if agentHash[norm] != hash {
                    agentHash[norm] = hash
                    mutated = true
                }
            }

            trimLRULocked()
            guard mutated else { return (false, [], revisionState, nil, nil) }
            revisionState &+= 1
            let snap = encodeSnapshotLocked(maxBytes: Self.maxSnapshotBytes)
            return (true, Array(observers.values), revisionState, persistenceHook, snap)
        }

        if changed {
            if let hook, let snapshotData {
                hook(snapshotData)
            }
            for listener in listeners {
                listener(rev)
            }
        }
    }

    public func failFetch(deviceID: String, requestedIDs: [String]) {
        lock.withLock {
            clearInFlightLocked(deviceID: deviceID, requestedIDs: requestedIDs)
        }
    }

    public func mark(forHash iconHash: String) -> NotificationAgentMark? {
        let hash = iconHash.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hash.isEmpty else { return nil }
        return lock.withLock {
            marksByHash[hash]?.toNotificationAgentMark()
        }
    }

    public func resolveMark(
        for agentID: String?,
        iconHash: String? = nil,
        deviceID: String? = nil
    ) -> NotificationAgentMark? {
        lock.withLock {
            if let explicit = iconHash?.trimmingCharacters(in: .whitespacesAndNewlines),
               !explicit.isEmpty,
               let hit = marksByHash[explicit]
            {
                return hit.toNotificationAgentMark()
            }
            guard let norm = agentID.map(Self.normalizeAgentID), !norm.isEmpty else {
                return nil
            }
            if let deviceID, !deviceID.isEmpty,
               let dHash = deviceAgentHash["\(deviceID):\(norm)"],
               let hit = marksByHash[dHash]
            {
                return hit.toNotificationAgentMark()
            }
            if let latest = agentHash[norm], let hit = marksByHash[latest] {
                return hit.toNotificationAgentMark()
            }
            return nil
        }
    }

    public func resolveLoadedIconHash(
        for agentID: String?,
        iconHash: String? = nil,
        deviceID: String? = nil
    ) -> String? {
        lock.withLock {
            if let explicit = iconHash?.trimmingCharacters(in: .whitespacesAndNewlines),
               !explicit.isEmpty,
               marksByHash[explicit] != nil
            {
                return explicit
            }
            guard let norm = agentID.map(Self.normalizeAgentID), !norm.isEmpty else {
                return nil
            }
            if let deviceID, !deviceID.isEmpty,
               let dHash = deviceAgentHash["\(deviceID):\(norm)"],
               marksByHash[dHash] != nil
            {
                return dHash
            }
            if let latest = agentHash[norm], marksByHash[latest] != nil {
                return latest
            }
            return nil
        }
    }

    public func displayName(for agentID: String) -> String? {
        let norm = Self.normalizeAgentID(agentID)
        guard !norm.isEmpty else { return nil }
        return lock.withLock { nameByAgent[norm] }
    }

    // MARK: - Bounded JSON Snapshot Export / Import (<= 256 KiB)

    public func encodeSnapshotData(maxBytes: Int = DynamicAgentMarkRegistry.maxSnapshotBytes) -> Data? {
        lock.withLock {
            encodeSnapshotLocked(maxBytes: max(1024, min(maxBytes, Self.maxSnapshotBytes)))
        }
    }

    @discardableResult
    public func importSnapshotData(_ data: Data, overwriteMappings: Bool = false) -> Int {
        guard !data.isEmpty, data.count <= Self.maxSnapshotBytes else { return 0 }
        guard let decoded = try? JSONDecoder().decode(SnapshotPayload.self, from: data),
              decoded.v == 1
        else {
            return 0
        }

        let (importedCount, changed, listeners, rev) = lock.withLock {
            () -> (Int, Bool, [@Sendable (UInt64) -> Void], UInt64) in
            var imported = 0
            var mutated = false

            let orderedHashes = decoded.order.filter { decoded.marks[$0] != nil }
                + decoded.marks.keys.filter { !decoded.order.contains($0) }.sorted()

            for rawHash in orderedHashes {
                let hash = rawHash.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !hash.isEmpty, let persisted = decoded.marks[rawHash] else { continue }
                guard let validated = Self.validateShapes(viewBox: persisted.viewBox, shapes: persisted.shapes) else {
                    continue
                }
                if marksByHash[hash] == nil {
                    marksByHash[hash] = validated
                    touchLRULocked(hash)
                    imported += 1
                    mutated = true
                } else if marksByHash[hash] != validated {
                    marksByHash[hash] = validated
                    touchLRULocked(hash)
                    imported += 1
                    mutated = true
                }
            }

            for (rawAgent, rawHash) in decoded.agentHashes {
                let norm = Self.normalizeAgentID(rawAgent)
                let hash = rawHash.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !norm.isEmpty, !hash.isEmpty, marksByHash[hash] != nil else { continue }
                if (overwriteMappings && agentHash[norm] != hash) || agentHash[norm] == nil {
                    agentHash[norm] = hash
                    mutated = true
                }
            }

            for (dk, rawHash) in decoded.deviceAgentHashes {
                let hash = rawHash.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !dk.isEmpty, !hash.isEmpty, marksByHash[hash] != nil else { continue }
                if (overwriteMappings && deviceAgentHash[dk] != hash) || deviceAgentHash[dk] == nil {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
            }

            for (rawAgent, rawName) in decoded.names {
                let norm = Self.normalizeAgentID(rawAgent)
                let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !norm.isEmpty, !trimmed.isEmpty else { continue }
                if (overwriteMappings && nameByAgent[norm] != trimmed) || nameByAgent[norm] == nil {
                    nameByAgent[norm] = trimmed
                    mutated = true
                }
            }

            trimLRULocked()
            guard mutated else { return (imported, false, [], revisionState) }
            revisionState &+= 1
            return (imported, true, Array(observers.values), revisionState)
        }

        if changed {
            for listener in listeners {
                listener(rev)
            }
        }
        return importedCount
    }

    public func reset() {
        let (listeners, rev) = lock.withLock { () -> ([@Sendable (UInt64) -> Void], UInt64) in
            marksByHash.removeAll()
            lruOrder.removeAll()
            deviceAgentHash.removeAll()
            agentHash.removeAll()
            nameByAgent.removeAll()
            inFlightDeviceAgentHash.removeAll()
            revisionState &+= 1
            return (Array(observers.values), revisionState)
        }
        for listener in listeners {
            listener(rev)
        }
    }

    // MARK: - Private Locked Helpers

    private static func normalizeAgentID(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private func touchLRULocked(_ hash: String) {
        if let idx = lruOrder.firstIndex(of: hash) {
            lruOrder.remove(at: idx)
        }
        lruOrder.append(hash)
    }

    private func trimLRULocked() {
        while lruOrder.count > Self.maxCachedMarks {
            let oldest = lruOrder.removeFirst()
            evictHashLocked(oldest)
        }
    }

    private func evictHashLocked(_ hash: String) {
        marksByHash.removeValue(forKey: hash)
        agentHash = agentHash.filter { $0.value != hash }
        deviceAgentHash = deviceAgentHash.filter { $0.value != hash }
    }

    private func clearInFlightLocked(deviceID: String, requestedIDs: [String]) {
        for rawID in requestedIDs {
            let norm = Self.normalizeAgentID(rawID)
            let dk = "\(deviceID):\(norm)"
            inFlightDeviceAgentHash.removeValue(forKey: dk)
        }
    }

    private func encodeSnapshotLocked(maxBytes: Int) -> Data? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]

        while true {
            let persistedMarks = marksByHash.mapValues {
                PersistedMark(viewBox: $0.viewBox, shapes: $0.shapes)
            }
            let payload = SnapshotPayload(
                v: 1,
                order: lruOrder.filter { persistedMarks[$0] != nil },
                marks: persistedMarks,
                agentHashes: agentHash.filter { persistedMarks[$0.value] != nil },
                deviceAgentHashes: deviceAgentHash.filter { persistedMarks[$0.value] != nil },
                names: nameByAgent
            )
            guard let data = try? encoder.encode(payload) else { return nil }
            if data.count <= maxBytes {
                return data
            }
            if !lruOrder.isEmpty {
                let oldest = lruOrder.removeFirst()
                evictHashLocked(oldest)
            } else if !nameByAgent.isEmpty {
                nameByAgent.removeAll()
            } else {
                return nil
            }
        }
    }
}
