// App Group shared disk persistence for dynamic AgentMark icons (`dynamic-agent-marks-v1.json`).
//
// Lives in `AAAppleNotificationSupport` (outside `AAClientCore`) so `AAClientCore` stays 100% free
// of `FileManager` imports while the main app, `NotificationServiceExtension`, and tests share a
// single atomic on-disk cache. Gracefully falls back to Application Support when the App Group
// container is unavailable (e.g. unsigned simulator builds or personal-team provisioning).

import AAClientCore
import Foundation

public final class DynamicAgentMarkDiskStore: @unchecked Sendable {
    public static let shared = DynamicAgentMarkDiskStore()

    private let appGroupIdentifier: String
    private let overrideDirectoryURL: URL?
    private let fileManager: FileManager
    private let ioQueue = DispatchQueue(label: "dev.agentsanywhere.dynamic-agent-marks.disk", qos: .utility)
    private let lock = NSLock()
    private var lastLoadedModDate: Date?
    private var lastLoadedSize: Int?
    private var hasBootstrappedShared = false

    public init(
        appGroupIdentifier: String = AppChannelConfig.current.appGroupIdentifier,
        overrideDirectoryURL: URL? = nil,
        fileManager: FileManager = .default
    ) {
        self.appGroupIdentifier = appGroupIdentifier
        self.overrideDirectoryURL = overrideDirectoryURL
        self.fileManager = fileManager
    }

    /// Resolves the snapshot file URL, preferring the App Group container and gracefully falling back
    /// to Application Support when App Groups are unavailable.
    public func resolvedSnapshotFileURL() -> URL? {
        if let overrideDirectoryURL {
            return overrideDirectoryURL.appendingPathComponent("dynamic-agent-marks-v1.json")
        }
        if let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier) {
            return DynamicAgentMarkRegistry.storageRelativePathComponents.reduce(groupURL) { partial, component in
                partial.appendingPathComponent(component)
            }
        }
        if let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            return appSupport
                .appendingPathComponent("AgentsAnywhere", isDirectory: true)
                .appendingPathComponent("DynamicAgentMarks", isDirectory: true)
                .appendingPathComponent("dynamic-agent-marks-v1.json")
        }
        return nil
    }

    /// Synchronously writes a bounded JSON snapshot to disk using atomic replacement.
    @discardableResult
    public func saveSnapshotData(_ data: Data) -> Bool {
        guard !data.isEmpty, data.count <= DynamicAgentMarkRegistry.maxSnapshotBytes else {
            return false
        }
        guard let fileURL = resolvedSnapshotFileURL() else { return false }
        let parentDir = fileURL.deletingLastPathComponent()
        do {
            try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
            try data.write(to: fileURL, options: .atomic)
            let attrs = try? fileManager.attributesOfItem(atPath: fileURL.path)
            lock.withLock {
                lastLoadedModDate = attrs?[.modificationDate] as? Date
                lastLoadedSize = data.count
            }
            return true
        } catch {
            return false
        }
    }

    /// Loads persisted marks from disk into `registry` if the file exists and has changed since last load.
    @discardableResult
    public func loadIfNeeded(
        into registry: DynamicAgentMarkRegistry = .shared,
        forceReload: Bool = false
    ) -> Int {
        guard let fileURL = resolvedSnapshotFileURL(),
              fileManager.fileExists(atPath: fileURL.path)
        else {
            return 0
        }
        let attrs = try? fileManager.attributesOfItem(atPath: fileURL.path)
        let modDate = attrs?[.modificationDate] as? Date
        let fileSize = (attrs?[.size] as? NSNumber)?.intValue

        if !forceReload {
            let unchanged: Bool = lock.withLock {
                guard let prevDate = lastLoadedModDate, let prevSize = lastLoadedSize else {
                    return false
                }
                return prevDate == modDate && prevSize == fileSize
            }
            if unchanged { return 0 }
        }

        if let fileSize, fileSize > DynamicAgentMarkRegistry.maxSnapshotBytes {
            return 0
        }
        guard let data = try? Data(contentsOf: fileURL),
              data.count <= DynamicAgentMarkRegistry.maxSnapshotBytes
        else {
            return 0
        }
        let count = registry.importSnapshotData(data, overwriteMappings: true)
        lock.withLock {
            lastLoadedModDate = modDate
            lastLoadedSize = data.count
        }
        return count
    }

    /// Hydrates `DynamicAgentMarkRegistry.shared` from disk and installs an async atomic persistence hook
    /// so every newly fetched third-party plugin icon is shared immediately with Notification & Widget extensions.
    public func bootstrapSharedRegistry() {
        let shouldInstall: Bool = lock.withLock {
            if hasBootstrappedShared { return false }
            hasBootstrappedShared = true
            return true
        }
        guard shouldInstall else { return }
        _ = loadIfNeeded(into: .shared)
        DynamicAgentMarkRegistry.shared.setSnapshotPersistenceHook { [weak self] data in
            guard let self else { return }
            self.ioQueue.async {
                _ = self.saveSnapshotData(data)
            }
        }
    }
}
