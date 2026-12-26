// iOS production Layer 2 `CacheStorageService` backed by `FileManager`.
//
// Preserves existing `Application Support/aa-v3/<namespace>/` offline cache continuity (with
// `isExcludedFromBackup = true` and `.completeFileProtectionUntilFirstUserAuthentication`),
// performs atomic temp + rename writes, strictly enforces `CacheStorageKeyValidator`, and supports
// seamless read/cleanup fallback for legacy `slices/` and `snapshots/` subdirectories.

import AAClientCore
import Foundation

final class FileCacheStorageService: CacheStorageService, @unchecked Sendable {
    private let rootDirectory: URL
    private let fileManager: FileManager
    private let lock = NSLock()

    static func defaultRootDirectory(fileManager: FileManager = .default) -> URL {
        let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fileManager.temporaryDirectory
        return base.appendingPathComponent("aa-v3", isDirectory: true)
    }

    init(
        rootDirectory: URL = FileCacheStorageService.defaultRootDirectory(),
        fileManager: FileManager = .default
    ) {
        self.rootDirectory = rootDirectory.standardizedFileURL
        self.fileManager = fileManager
    }

    func readBytes(namespace: String, key: String) throws -> Data? {
        let nsSegment = try CacheStorageKeyValidator.encodeFileSegment(namespace, isNamespace: true)
        let keySegment = try CacheStorageKeyValidator.encodeFileSegment(key, isNamespace: false)
        return lock.withLock {
            let nsDir = namespaceDirectory(encodedNamespace: nsSegment)
            let target = nsDir.appendingPathComponent(keySegment, isDirectory: false)
            if let data = try? Data(contentsOf: target) {
                return data
            }
            if let legacy = legacyURL(in: nsDir, forKey: key),
               let data = try? Data(contentsOf: legacy) {
                return data
            }
            return nil
        }
    }

    func writeBytes(namespace: String, key: String, data: Data) throws {
        let nsSegment = try CacheStorageKeyValidator.encodeFileSegment(namespace, isNamespace: true)
        let keySegment = try CacheStorageKeyValidator.encodeFileSegment(key, isNamespace: false)
        try lock.withLock {
            var nsDir = namespaceDirectory(encodedNamespace: nsSegment)
            do {
                try fileManager.createDirectory(at: nsDir, withIntermediateDirectories: true)
                var rv = URLResourceValues()
                rv.isExcludedFromBackup = true
                try? nsDir.setResourceValues(rv)

                let target = nsDir.appendingPathComponent(keySegment, isDirectory: false)
                let tmp = nsDir.appendingPathComponent(".\(keySegment).\(UUID().uuidString).tmp", isDirectory: false)
                do {
                    #if os(iOS)
                    try data.write(to: tmp, options: [.completeFileProtectionUntilFirstUserAuthentication])
                    #else
                    try data.write(to: tmp, options: [])
                    #endif
                    if Darwin.rename(tmp.path, target.path) != 0 {
                        let code = errno
                        try? fileManager.removeItem(at: tmp)
                        throw CacheStorageError.ioFailure("atomic rename failed (errno=\(code))")
                    }
                } catch let err as CacheStorageError {
                    throw err
                } catch {
                    try? fileManager.removeItem(at: tmp)
                    throw CacheStorageError.ioFailure(error.localizedDescription)
                }
            } catch let err as CacheStorageError {
                throw err
            } catch {
                throw CacheStorageError.ioFailure(error.localizedDescription)
            }
        }
    }

    func remove(namespace: String, key: String) throws {
        let nsSegment = try CacheStorageKeyValidator.encodeFileSegment(namespace, isNamespace: true)
        let keySegment = try CacheStorageKeyValidator.encodeFileSegment(key, isNamespace: false)
        lock.withLock {
            let nsDir = namespaceDirectory(encodedNamespace: nsSegment)
            let target = nsDir.appendingPathComponent(keySegment, isDirectory: false)
            try? fileManager.removeItem(at: target)
            if let legacy = legacyURL(in: nsDir, forKey: key) {
                try? fileManager.removeItem(at: legacy)
            }
        }
    }

    func clear(namespace: String) throws {
        let nsSegment = try CacheStorageKeyValidator.encodeFileSegment(namespace, isNamespace: true)
        lock.withLock {
            let nsDir = namespaceDirectory(encodedNamespace: nsSegment)
            if fileManager.fileExists(atPath: nsDir.path) {
                try? fileManager.removeItem(at: nsDir)
            }
        }
    }

    func listKeys(namespace: String) throws -> [String] {
        let nsSegment = try CacheStorageKeyValidator.encodeFileSegment(namespace, isNamespace: true)
        return lock.withLock {
            let nsDir = namespaceDirectory(encodedNamespace: nsSegment)
            var keys = Set<String>()
            if let entries = try? fileManager.contentsOfDirectory(
                at: nsDir,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            ) {
                for url in entries {
                    let name = url.lastPathComponent
                    if name.hasSuffix(".tmp") { continue }
                    let isRegular = (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) ?? false
                    if isRegular, let decoded = CacheStorageKeyValidator.decodeFileSegment(name) {
                        keys.insert(decoded)
                    }
                }
            }
            for (subdir, prefix) in [("slices", "slice_"), ("snapshots", "snapshot_")] {
                let legacyDir = nsDir.appendingPathComponent(subdir, isDirectory: true)
                if let entries = try? fileManager.contentsOfDirectory(
                    at: legacyDir,
                    includingPropertiesForKeys: [.isRegularFileKey],
                    options: [.skipsHiddenFiles]
                ) {
                    for url in entries {
                        let name = url.lastPathComponent
                        if name.hasSuffix(".tmp") { continue }
                        let candidate = "\(prefix)\(name)"
                        if (try? CacheStorageKeyValidator.validateKey(candidate)) != nil {
                            keys.insert(candidate)
                        }
                    }
                }
            }
            return keys.sorted()
        }
    }

    private func namespaceDirectory(encodedNamespace: String) -> URL {
        rootDirectory.appendingPathComponent(encodedNamespace, isDirectory: true)
    }

    /// Maps flat `slice_<id>.json` / `snapshot_<id>.json` keys back to legacy pre-Wave-B
    /// `slices/<id>.json` and `snapshots/<id>.json` locations for seamless upgrade read/cleanup.
    private func legacyURL(in nsDir: URL, forKey key: String) -> URL? {
        if key.hasPrefix("slice_"), key.count > "slice_".count {
            let tail = String(key.dropFirst("slice_".count))
            if (try? CacheStorageKeyValidator.validateKey(tail)) != nil {
                return nsDir
                    .appendingPathComponent("slices", isDirectory: true)
                    .appendingPathComponent(tail, isDirectory: false)
            }
        } else if key.hasPrefix("snapshot_"), key.count > "snapshot_".count {
            let tail = String(key.dropFirst("snapshot_".count))
            if (try? CacheStorageKeyValidator.validateKey(tail)) != nil {
                return nsDir
                    .appendingPathComponent("snapshots", isDirectory: true)
                    .appendingPathComponent(tail, isDirectory: false)
            }
        }
        return nil
    }
}
