// Canonical Cordis-Lite Layer 2 peripheral service (`KvStorageService`) for non-sensitive,
// structured local key-value persistence with synchronous boot hydration and async write-back.
//
// 1:1 mirror of Android `:core/services/KvStorageService.kt`.
//
// Security boundary: `KvStorageService` is strictly for non-sensitive client preferences and UI
// state. Credentials, OAuth tokens, E2EE keys, and Sync PINs MUST live in `SecretStoreService`.

import Foundation

/// Typed non-sensitive value persisted by `KvStorageService`.
public enum KvValue: Sendable, Equatable {
    case bool(Bool)
    case int64(Int64)
    case double(Double)
    case string(String)
    case stringList([String])
    case stringMap([String: String])

    public var asBool: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var asInt64: Int64? {
        switch self {
        case .int64(let value): return value
        case .double(let value): return value.isFinite ? Int64(value) : nil
        default: return nil
        }
    }

    public var asDouble: Double? {
        switch self {
        case .double(let value): return value
        case .int64(let value): return Double(value)
        default: return nil
        }
    }

    public var asString: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var asStringList: [String]? {
        if case .stringList(let value) = self { return value }
        return nil
    }

    public var asStringMap: [String: String]? {
        if case .stringMap(let value) = self { return value }
        return nil
    }
}

/// Platform-agnostic Layer 2 key-value storage backend.
///
/// Implementations back this with iOS `UserDefaults`, Android `SharedPreferences`, Web
/// `localStorage`, Desktop JSON store, or `InMemoryKvStorage` for pure unit tests.
public protocol KvStorageService: Sendable {
    /// Synchronously loads all key-value entries in `namespace` for zero-flicker cold-start
    /// hydration. Returns `nil` only for purely asynchronous storage backends (e.g. ArkData /
    /// DataStore), in which case callers fall back to `loadAll(namespace:)`.
    func loadAllSync(namespace: String) -> [String: KvValue]?

    /// Asynchronously loads all key-value entries in `namespace`.
    func loadAll(namespace: String) async -> [String: KvValue]

    /// Asynchronously persists `value` under `key` within `namespace`.
    func set(namespace: String, key: String, value: KvValue) async throws

    /// Asynchronously removes `key` from `namespace`.
    func remove(namespace: String, key: String) async throws

    /// Flushes any pending platform writes to durable storage (optionally scoped to `namespace`).
    func flush(namespace: String?) async throws
}

public extension KvStorageService {
    func flush() async throws {
        try await flush(namespace: nil)
    }
}

/// Pure Swift thread-safe in-memory `KvStorageService` for unit, contract, and app-entry tests.
///
/// Tracks `writeCount`, `removeCount`, and `flushCount` so tests can verify write-once legacy
/// migration backfill, transient write failure recovery, and dispose-time flush guarantees
/// deterministically.
public final class InMemoryKvStorage: KvStorageService, @unchecked Sendable {
    private let lock = NSLock()
    private var namespaces: [String: [String: KvValue]]
    private var _writeCount: Int = 0
    private var _removeCount: Int = 0
    private var _flushCount: Int = 0
    private var _onSet: (@Sendable (String, String, KvValue) throws -> Void)?
    private var _onRemove: (@Sendable (String, String) throws -> Void)?
    private var _onFlush: (@Sendable (String?) throws -> Void)?

    public init(initialData: [String: [String: KvValue]] = [:]) {
        self.namespaces = initialData
    }

    public var writeCount: Int {
        lock.withLock { _writeCount }
    }

    public var removeCount: Int {
        lock.withLock { _removeCount }
    }

    public var flushCount: Int {
        lock.withLock { _flushCount }
    }

    /// Test hook to inject transient or persistent storage failures into `set` / `remove` / `flush`.
    public func setFailureHooks(
        onSet: (@Sendable (String, String, KvValue) throws -> Void)? = nil,
        onRemove: (@Sendable (String, String) throws -> Void)? = nil,
        onFlush: (@Sendable (String?) throws -> Void)? = nil
    ) {
        lock.withLock {
            _onSet = onSet
            _onRemove = onRemove
            _onFlush = onFlush
        }
    }

    /// Test helper to synchronously seed entries into `namespace` before hydration.
    public func seed(namespace: String, entries: [String: KvValue]) {
        lock.withLock {
            var map = namespaces[namespace] ?? [:]
            for (k, v) in entries {
                map[k] = v
            }
            namespaces[namespace] = map
        }
    }

    /// Test helper to synchronously inspect the current snapshot of `namespace`.
    public func snapshot(namespace: String) -> [String: KvValue] {
        lock.withLock { namespaces[namespace] ?? [:] }
    }

    /// Test helper to synchronously inspect a single key in `namespace`.
    public func rawValue(namespace: String, key: String) -> KvValue? {
        lock.withLock { namespaces[namespace]?[key] }
    }

    public func loadAllSync(namespace: String) -> [String: KvValue]? {
        lock.withLock { namespaces[namespace] ?? [:] }
    }

    public func loadAll(namespace: String) async -> [String: KvValue] {
        loadAllSync(namespace: namespace) ?? [:]
    }

    public func set(namespace: String, key: String, value: KvValue) async throws {
        let hook = lock.withLock { _onSet }
        try hook?(namespace, key, value)
        lock.withLock {
            var map = namespaces[namespace] ?? [:]
            map[key] = value
            namespaces[namespace] = map
            _writeCount += 1
        }
    }

    public func remove(namespace: String, key: String) async throws {
        let hook = lock.withLock { _onRemove }
        try hook?(namespace, key)
        lock.withLock {
            namespaces[namespace]?.removeValue(forKey: key)
            _removeCount += 1
        }
    }

    public func flush(namespace: String? = nil) async throws {
        let hook = lock.withLock { _onFlush }
        try hook?(namespace)
        lock.withLock {
            _flushCount += 1
        }
    }
}
