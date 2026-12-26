// Ordered async write-back queue, transient-failure requeue, and strict chained migration
// execution helpers backing `LocalConfigService`.
//
// 1:1 parity with Android `LocalConfigService.kt`.

import Foundation

enum LocalConfigPendingOp: Sendable {
    case set(namespace: String, key: String, value: KvValue)
    case remove(namespace: String, key: String)

    var namespace: String {
        switch self {
        case .set(let ns, _, _), .remove(let ns, _): return ns
        }
    }

    var key: String {
        switch self {
        case .set(_, let k, _), .remove(_, let k): return k
        }
    }
}

struct LocalConfigMigrationRunResult {
    let mutated: Bool
    let completed: Bool
}

actor LocalConfigFlushSerializer {
    func run(_ work: @Sendable () async throws -> Bool) async throws -> Bool {
        try await work()
    }
}

enum LocalConfigFlushHelper {
    static func replayPendingOps(
        _ pendingOps: [LocalConfigPendingOp],
        namespace: String,
        into map: inout [String: KvValue]
    ) {
        for op in pendingOps where op.namespace == namespace {
            switch op {
            case .set(_, let key, let value): map[key] = value
            case .remove(_, let key): map.removeValue(forKey: key)
            }
        }
    }

    static func enqueue(_ op: LocalConfigPendingOp, into pendingOps: inout [LocalConfigPendingOp]) {
        pendingOps.removeAll { $0.namespace == op.namespace && $0.key == op.key }
        pendingOps.append(op)
    }

    static func requeueFailedOps(
        _ failedOps: [LocalConfigPendingOp],
        into pendingOps: inout [LocalConfigPendingOp]
    ) {
        guard !failedOps.isEmpty else { return }
        // Deduplicate within `failedOps` keeping the latest op per (namespace, key).
        var dedupedOrder: [String] = []
        var dedupedByToken: [String: LocalConfigPendingOp] = [:]
        dedupedOrder.reserveCapacity(failedOps.count)
        dedupedByToken.reserveCapacity(failedOps.count)
        for op in failedOps {
            let token = "\(op.namespace)\u{0}\(op.key)"
            if dedupedByToken[token] != nil {
                dedupedOrder.removeAll { $0 == token }
            }
            dedupedOrder.append(token)
            dedupedByToken[token] = op
        }

        var existingKeys = Set<String>()
        existingKeys.reserveCapacity(pendingOps.count)
        for op in pendingOps {
            existingKeys.insert("\(op.namespace)\u{0}\(op.key)")
        }
        var dataOps: [LocalConfigPendingOp] = []
        var versionOps: [LocalConfigPendingOp] = []
        for token in dedupedOrder {
            if existingKeys.contains(token) { continue }
            guard let op = dedupedByToken[token] else { continue }
            if op.key == LocalConfigService.schemaVersionKey {
                versionOps.append(op)
            } else {
                dataOps.append(op)
            }
        }
        if !dataOps.isEmpty {
            pendingOps.insert(contentsOf: dataOps, at: 0)
        }
        if !versionOps.isEmpty {
            pendingOps.append(contentsOf: versionOps)
        }
    }

    static func executeFlush(
        storage: any KvStorageService,
        drainBatch: @Sendable () -> [LocalConfigPendingOp],
        requeue: @Sendable ([LocalConfigPendingOp]) -> Void,
        onError: (@Sendable (any Error, String) -> Void)?
    ) async throws -> Bool {
        try Task.checkCancellation()
        var hadFailures = false
        var writtenOpsAwaitingFlush: [LocalConfigPendingOp] = []
        while true {
            let batch = drainBatch()
            if batch.isEmpty { break }
            var failedNamespaces = Set<String>()
            var failedOpsToRequeue: [LocalConfigPendingOp] = []
            for idx in batch.indices {
                let op = batch[idx]
                if op.key == LocalConfigService.schemaVersionKey &&
                    (failedNamespaces.contains(op.namespace) || failedNamespaces.contains(LocalConfigService.deviceNamespace))
                {
                    failedOpsToRequeue.append(op)
                    continue
                }
                do {
                    try Task.checkCancellation()
                    switch op {
                    case .set(let ns, let key, let value):
                        try await storage.set(namespace: ns, key: key, value: value)
                    case .remove(let ns, let key):
                        try await storage.remove(namespace: ns, key: key)
                    }
                    writtenOpsAwaitingFlush.append(op)
                } catch is CancellationError {
                    var remaining = writtenOpsAwaitingFlush
                    remaining.append(contentsOf: failedOpsToRequeue)
                    remaining.append(contentsOf: batch[idx...])
                    requeue(remaining)
                    throw CancellationError()
                } catch {
                    failedNamespaces.insert(op.namespace)
                    failedOpsToRequeue.append(op)
                    onError?(error, "LocalConfigService.flush(\(op.namespace)/\(op.key))")
                }
            }
            if !failedOpsToRequeue.isEmpty {
                hadFailures = true
                requeue(failedOpsToRequeue)
                break
            }
        }
        do {
            try Task.checkCancellation()
            try await storage.flush(namespace: nil)
        } catch is CancellationError {
            if !writtenOpsAwaitingFlush.isEmpty {
                requeue(writtenOpsAwaitingFlush)
            }
            throw CancellationError()
        } catch {
            hadFailures = true
            if !writtenOpsAwaitingFlush.isEmpty {
                requeue(writtenOpsAwaitingFlush)
            }
            onError?(error, "LocalConfigService.storage.flush")
        }
        return hadFailures
    }

    static func runMigrationsLocked(
        applicable: [ConfigMigration],
        scope: ConfigScope,
        namespace: String,
        accountID: String?,
        targetMap: inout [String: KvValue],
        deviceCache: inout [String: KvValue],
        pendingOps: inout [LocalConfigPendingOp],
        errors: inout [(any Error, String)]
    ) -> LocalConfigMigrationRunResult {
        guard let targetVersion = applicable.map(\.toVersion).max() else {
            return LocalConfigMigrationRunResult(mutated: false, completed: true)
        }
        var storedVersion = Int(targetMap[LocalConfigService.schemaVersionKey]?.asInt64 ?? 0)
        if storedVersion >= targetVersion {
            return LocalConfigMigrationRunResult(mutated: false, completed: true)
        }

        var mutated = false
        var completed = true
        while storedVersion < targetVersion {
            guard let migration = applicable.first(where: { $0.fromVersion == storedVersion }) else {
                let err = InvalidConfigMigrationChainError(
                    "No migration step found in \(scope) scope for storedVersion=\(storedVersion) (target=\(targetVersion))"
                )
                errors.append((err, "LocalConfigService.migrate(\(namespace):v\(storedVersion)->v\(targetVersion))"))
                completed = false
                break
            }
            let tx = MigrationTx(scope: scope, accountID: accountID, initialTarget: targetMap, initialDevice: deviceCache)
            do {
                try migration.migrate(tx)
            } catch {
                errors.append((error, "LocalConfigService.migrate(\(namespace):\(migration.fromVersion)->\(migration.toVersion))"))
                completed = false
                break
            }
            for (claimKey, claimVal) in tx.stagedDeviceClaims {
                deviceCache[claimKey] = claimVal
                if scope == .device { targetMap[claimKey] = claimVal }
                enqueue(.set(namespace: LocalConfigService.deviceNamespace, key: claimKey, value: claimVal), into: &pendingOps)
            }
            for removedKey in tx.stagedTargetRemovals {
                targetMap.removeValue(forKey: removedKey)
                enqueue(.remove(namespace: namespace, key: removedKey), into: &pendingOps)
            }
            for (k, v) in tx.stagedTargetWrites {
                targetMap[k] = v
                enqueue(.set(namespace: namespace, key: k, value: v), into: &pendingOps)
            }
            storedVersion = migration.toVersion
            let versionVal = KvValue.int64(Int64(storedVersion))
            targetMap[LocalConfigService.schemaVersionKey] = versionVal
            enqueue(.set(namespace: namespace, key: LocalConfigService.schemaVersionKey, value: versionVal), into: &pendingOps)
            mutated = true
        }
        return LocalConfigMigrationRunResult(mutated: mutated, completed: completed)
    }
}
