// Cordis-Lite v0.3 Layer 2 peripheral `CacheStorageService` contract, strict key/namespace
// path-traversal validator (`CacheStorageKeyValidator`), lightweight `NamespacedCacheStorage`
// view, and deterministic `InMemoryCacheStorage` test driver.
//
// 1:1 symmetric with Android `CacheStorageService.kt` for large offline snapshot blobs (devices,
// session slices, subscription usage) with 0ms cold-start warm preload and multi-account isolation.

import Foundation

public enum CacheStorageError: Error, Sendable, Equatable, LocalizedError {
    case invalidNamespace(String)
    case invalidKey(String)
    case ioFailure(String)

    public var errorDescription: String? {
        switch self {
        case .invalidNamespace(let msg): return "Invalid cache namespace: \(msg)"
        case .invalidKey(let msg): return "Invalid cache key: \(msg)"
        case .ioFailure(let msg): return "Cache I/O failure: \(msg)"
        }
    }
}

/// Path-traversal and filesystem-safety validator shared by all `CacheStorageService` drivers.
///
/// Rejects blank identifiers, `.` / `..` segments (including any `..` substring), forward or
/// backward slashes (`/` / `\`), NUL bytes, ASCII control characters (`< 0x20` or `0x7F`), and
/// segments exceeding `maxSegmentBytes` UTF-8 bytes.
public enum CacheStorageKeyValidator {
    public static let maxSegmentBytes: Int = 255

    @discardableResult
    public static func validateNamespace(_ namespace: String) throws -> String {
        try validateSegment(namespace, isNamespace: true)
    }

    @discardableResult
    public static func validateKey(_ key: String) throws -> String {
        try validateSegment(key, isNamespace: false)
    }

    /// Collision-free, deterministic, cross-platform identical account cache namespace encoder:
    /// `<readableSafePrefix>--<sha256_32hex>` (128-bit SHA-256 hex digest of raw UTF-8 bytes).
    ///
    /// Guarantees:
    /// - Strictly `[A-Za-z0-9_-]` ASCII bytes (35–66 chars, always well below `maxSegmentBytes`).
    /// - Zero collisions for `"a:b"` / `"a_b"` / `"a..b"` / `"ab"`, case variants (even on
    ///   case-insensitive filesystems), Unicode, and >250-char strings differing only at the end.
    /// - Byte-for-byte identical output across iOS, Android, and future HarmonyOS drivers,
    ///   with zero `CryptoKit` dependency inside `CacheStorageService.swift`.
    public static func accountNamespace(for rawAccountID: String) -> String {
        let rawBytes = Array(rawAccountID.utf8)
        let digestHex = String(NotificationEventID.sha256Hex(rawAccountID).prefix(32))
        var buf = String()
        buf.reserveCapacity(min(rawBytes.count, 64))
        var lastDash = false
        for b in rawBytes {
            let isWord = (b >= 0x41 && b <= 0x5A) // A-Z
                || (b >= 0x61 && b <= 0x7A) // a-z
                || (b >= 0x30 && b <= 0x39) // 0-9
                || b == 0x5F // '_'
            if isWord {
                buf.append(Character(UnicodeScalar(b)))
                lastDash = false
            } else if !buf.isEmpty && !lastDash {
                buf.append("-")
                lastDash = true
            }
        }
        var prefix = buf
        while prefix.hasPrefix("-") { prefix.removeFirst() }
        while prefix.hasSuffix("-") { prefix.removeLast() }
        if prefix.count > 32 {
            prefix = String(prefix.prefix(32))
            while prefix.hasSuffix("-") { prefix.removeLast() }
        }
        if prefix.isEmpty { prefix = "acct" }
        return "\(prefix)--\(digestHex)"
    }

    /// Deterministically maps an arbitrary identifier into a validated, collision-free,
    /// filesystem-safe namespace. Blank identifiers fall back to `fallback`; all non-blank inputs
    /// delegate to `accountNamespace(for:)` so distinct identifiers never share a cache directory.
    public static func sanitizeNamespace(_ raw: String, fallback: String = "default") -> String {
        let safeFallback = (try? validateNamespace(fallback)) ?? "default"
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return safeFallback }
        return accountNamespace(for: raw)
    }

    /// Losslessly encodes an already-validated namespace or key into a single safe path segment.
    /// `[A-Za-z0-9._-]` bytes pass through unchanged (preserving existing on-disk filenames), while
    /// any other allowed character (such as `:` in `"account:u1"` or `%`) is percent-encoded.
    public static func encodeFileSegment(_ validated: String, isNamespace: Bool = false) throws -> String {
        try validateSegment(validated, isNamespace: isNamespace)
        let hex: [Character] = Array("0123456789ABCDEF")
        var out = String()
        out.reserveCapacity(validated.utf8.count)
        for byte in validated.utf8 {
            if isUnreservedFileByte(byte) {
                out.append(Character(UnicodeScalar(byte)))
            } else {
                out.append("%")
                out.append(hex[Int((byte >> 4) & 0x0F)])
                out.append(hex[Int(byte & 0x0F)])
            }
        }
        guard out.utf8.count <= maxSegmentBytes else {
            throw isNamespace
                ? CacheStorageError.invalidNamespace("encoded namespace exceeds \(maxSegmentBytes) bytes")
                : CacheStorageError.invalidKey("encoded key exceeds \(maxSegmentBytes) bytes")
        }
        return out
    }

    /// Reverses `encodeFileSegment(_:isNamespace:)`, returning `nil` for malformed escape sequences.
    public static func decodeFileSegment(_ encoded: String) -> String? {
        guard !encoded.isEmpty else { return nil }
        let bytes = Array(encoded.utf8)
        var decodedBytes: [UInt8] = []
        decodedBytes.reserveCapacity(bytes.count)
        var i = 0
        while i < bytes.count {
            if bytes[i] == 0x25 { // '%'
                guard i + 2 < bytes.count,
                      let hi = hexValue(bytes[i + 1]),
                      let lo = hexValue(bytes[i + 2])
                else {
                    return nil
                }
                decodedBytes.append((hi << 4) | lo)
                i += 3
            } else {
                decodedBytes.append(bytes[i])
                i += 1
            }
        }
        guard let decoded = String(bytes: decodedBytes, encoding: .utf8) else { return nil }
        return try? validateKey(decoded)
    }

    @discardableResult
    private static func validateSegment(_ value: String, isNamespace: Bool) throws -> String {
        func fail(_ reason: String) -> CacheStorageError {
            isNamespace ? .invalidNamespace(reason) : .invalidKey(reason)
        }
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw fail("must not be blank")
        }
        if value == "." || value == ".." || value.contains("..") {
            throw fail("must not contain path traversal ('..')")
        }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            if v == 0x2F || v == 0x5C { // '/' or '\\'
                throw fail("must not contain path separators")
            }
            if v == 0x00 || v < 0x20 || v == 0x7F {
                throw fail("must not contain control characters")
            }
        }
        if value.utf8.count > maxSegmentBytes {
            throw fail("exceeds \(maxSegmentBytes) UTF-8 bytes")
        }
        return value
    }

    private static func isUnreservedFileByte(_ byte: UInt8) -> Bool {
        (byte >= 0x41 && byte <= 0x5A) // A-Z
            || (byte >= 0x61 && byte <= 0x7A) // a-z
            || (byte >= 0x30 && byte <= 0x39) // 0-9
            || byte == 0x2E // '.'
            || byte == 0x5F // '_'
            || byte == 0x2D // '-'
    }

    private static func hexValue(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x41...0x46: return 10 + (byte - 0x41)
        case 0x61...0x66: return 10 + (byte - 0x61)
        default: return nil
        }
    }
}

/// Layer 2 peripheral service for namespaced, non-secret offline snapshot persistence.
///
/// Implementations MUST:
/// - Validate `namespace` and `key` with `CacheStorageKeyValidator` before any I/O.
/// - Isolate namespaces strictly so `clear(namespace:)` never touches sibling namespaces.
/// - Perform atomic writes (`temp + atomic rename`) in file-backed drivers.
/// - Return `nil` gracefully when an entry is missing or corrupted on disk (never crash reads).
public protocol CacheStorageService: Sendable {
    func readBytes(namespace: String, key: String) throws -> Data?
    func writeBytes(namespace: String, key: String, data: Data) throws
    func remove(namespace: String, key: String) throws
    func clear(namespace: String) throws
    func listKeys(namespace: String) throws -> [String]
}

public extension CacheStorageService {
    func readText(namespace: String, key: String) throws -> String? {
        guard let data = try readBytes(namespace: namespace, key: key) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func writeText(namespace: String, key: String, text: String) throws {
        try writeBytes(namespace: namespace, key: key, data: Data(text.utf8))
    }

    func forNamespace(_ namespace: String) throws -> NamespacedCacheStorage {
        let valid = try CacheStorageKeyValidator.validateNamespace(namespace)
        return NamespacedCacheStorage(storage: self, namespace: valid)
    }
}

/// Lightweight immutable view pinned to a single validated `namespace`.
public struct NamespacedCacheStorage: Sendable {
    private let storage: any CacheStorageService
    public let namespace: String

    public init(storage: any CacheStorageService, namespace: String) {
        self.storage = storage
        self.namespace = namespace
    }

    public func readBytes(key: String) throws -> Data? {
        try storage.readBytes(namespace: namespace, key: key)
    }

    public func writeBytes(key: String, data: Data) throws {
        try storage.writeBytes(namespace: namespace, key: key, data: data)
    }

    public func readText(key: String) throws -> String? {
        try storage.readText(namespace: namespace, key: key)
    }

    public func writeText(key: String, text: String) throws {
        try storage.writeText(namespace: namespace, key: key, text: text)
    }

    public func remove(key: String) throws {
        try storage.remove(namespace: namespace, key: key)
    }

    public func clear() throws {
        try storage.clear(namespace: namespace)
    }

    public func listKeys() throws -> [String] {
        try storage.listKeys(namespace: namespace)
    }
}

/// Pure Swift thread-safe in-memory `CacheStorageService` test driver with operation counters and
/// write fault injection. Enforces identical `CacheStorageKeyValidator` rules as production drivers.
public final class InMemoryCacheStorage: CacheStorageService, @unchecked Sendable {
    private let lock = NSLock()
    private var store: [String: [String: Data]] = [:]
    private var _readCount: Int = 0
    private var _writeCount: Int = 0
    private var _removeCount: Int = 0
    private var _clearCount: Int = 0
    private var _listCount: Int = 0
    private var injectedWriteError: (any Error)?

    public init() {}

    public var readCount: Int { lock.withLock { _readCount } }
    public var writeCount: Int { lock.withLock { _writeCount } }
    public var removeCount: Int { lock.withLock { _removeCount } }
    public var clearCount: Int { lock.withLock { _clearCount } }
    public var listCount: Int { lock.withLock { _listCount } }

    public func injectWriteError(_ error: (any Error)?) {
        lock.withLock { injectedWriteError = error }
    }

    public func resetStats() {
        lock.withLock {
            _readCount = 0
            _writeCount = 0
            _removeCount = 0
            _clearCount = 0
            _listCount = 0
        }
    }

    public func namespaces() -> Set<String> {
        lock.withLock { Set(store.keys) }
    }

    public func readBytes(namespace: String, key: String) throws -> Data? {
        let validNs = try CacheStorageKeyValidator.validateNamespace(namespace)
        let validKey = try CacheStorageKeyValidator.validateKey(key)
        return lock.withLock {
            _readCount += 1
            return store[validNs]?[validKey]
        }
    }

    public func writeBytes(namespace: String, key: String, data: Data) throws {
        let validNs = try CacheStorageKeyValidator.validateNamespace(namespace)
        let validKey = try CacheStorageKeyValidator.validateKey(key)
        try lock.withLock {
            _writeCount += 1
            if let error = injectedWriteError {
                throw error
            }
            var bucket = store[validNs] ?? [:]
            bucket[validKey] = data
            store[validNs] = bucket
        }
    }

    public func remove(namespace: String, key: String) throws {
        let validNs = try CacheStorageKeyValidator.validateNamespace(namespace)
        let validKey = try CacheStorageKeyValidator.validateKey(key)
        lock.withLock {
            _removeCount += 1
            guard var bucket = store[validNs] else { return }
            bucket.removeValue(forKey: validKey)
            if bucket.isEmpty {
                store.removeValue(forKey: validNs)
            } else {
                store[validNs] = bucket
            }
        }
    }

    public func clear(namespace: String) throws {
        let validNs = try CacheStorageKeyValidator.validateNamespace(namespace)
        lock.withLock {
            _clearCount += 1
            store.removeValue(forKey: validNs)
        }
    }

    public func listKeys(namespace: String) throws -> [String] {
        let validNs = try CacheStorageKeyValidator.validateNamespace(namespace)
        return lock.withLock {
            _listCount += 1
            return store[validNs]?.keys.sorted() ?? []
        }
    }
}
