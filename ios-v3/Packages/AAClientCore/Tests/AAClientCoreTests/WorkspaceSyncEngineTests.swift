import Foundation
import Testing
@testable import AAClientCore

private final class SyncTestFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = false
    func set(_ next: Bool) { lock.withLock { _value = next } }
    var value: Bool { lock.withLock { _value } }
}

private final class SyncTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    @discardableResult
    func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class SyncTestList<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    func append(_ item: T) { lock.withLock { items.append(item) } }
    var all: [T] { lock.withLock { items } }
}

private final class SyncTestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    var isSignaled: Bool { lock.withLock { done } }

    func signal() {
        let pending = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            guard !done else { return [] }
            done = true
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in pending { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let immediate = lock.withLock { () -> Bool in
                if done { return true }
                waiters.append(cont)
                return false
            }
            if immediate { cont.resume() }
        }
    }
}

private nonisolated func isRunningOnMainThread() -> Bool {
    Thread.isMainThread
}

private struct SyncTestError: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private func makeTestProjectRecord(
    id: String,
    cwd: String,
    name: String,
    pinned: Bool = false,
    archived: Bool = false
) -> ProjectRecord {
    ProjectRecord(
        id: id,
        cwd: cwd,
        name: name,
        pinned: pinned,
        sortKey: "a0",
        archived: archived,
        manual: true,
        createdAt: "2026-12-25T10:00:00Z",
        updatedAt: "2026-12-25T10:00:00Z"
    )
}

private final class FakeWorkspaceSyncTransport: WorkspaceSyncTransport, @unchecked Sendable {
    private let lock = NSLock()

    var onStreamDeviceSessions: (@Sendable (String, Scope, @escaping @Sendable (OpenedSessionsStreamContext) -> Void, @escaping @Sendable (AAPSessionsWatchEvent) async -> Void) async throws -> Void)?
    var onStreamDeviceWatch: (@Sendable (String, Scope, @escaping @Sendable (DeviceWatchEvent) async -> Void) async throws -> Void)?
    var onSaveCachedSlice: (@Sendable (DeviceSessionSlice, String) async -> Void)?
    var onUpdateTelemetry: (@Sendable (String, Bool) async throws -> DeviceSettings)?
    var onEnsureProject: (@Sendable (String, String, String?) async throws -> ProjectRecord)?
    var onUpdateProject: (@Sendable (String, String, String?, Bool?, Bool?) async throws -> ProjectRecord)?
    var onDeleteProject: (@Sendable (String, String) async throws -> Void)?
    var onSetSessionPinned: (@Sendable (String, String, Bool) async throws -> Void)?
    var onRenameSession: (@Sendable (String, String, String) async throws -> Void)?
    var onListProjects: (@Sendable (String) async throws -> [ProjectsListResponseProjectRecord])?
    var onLoadCachedDevices: (@Sendable () async -> [ListDevicesResponseDeviceRecord])?

    private var _savedSlices: [(String, DeviceSessionSlice)] = []
    private var _deletedSlices: [String] = []
    private var _invalidatedTunnels: [String] = []

    var savedSlices: [(String, DeviceSessionSlice)] { lock.withLock { _savedSlices } }
    var deletedSlices: [String] { lock.withLock { _deletedSlices } }
    var invalidatedTunnels: [String] { lock.withLock { _invalidatedTunnels } }

    func streamControlDevices(scope: Scope, onEvent: @escaping @Sendable (WatchDevicesEvent) async -> Void) async throws {}
    func closeControlConnection() async {}
    func streamControlSessions(scope: Scope, onResult: @escaping @Sendable (DeviceSessionResult) async -> Void) async throws {}
    func renameControlDevice(deviceID: String, name: String) async throws {}
    func setControlDeviceColor(deviceID: String, color: String?) async throws {}
    func deleteControlDevice(deviceID: String) async throws {}

    func streamDeviceSessions(
        deviceID: String,
        scope: Scope,
        onOpened: @escaping @Sendable (OpenedSessionsStreamContext) -> Void,
        onEvent: @escaping @Sendable (AAPSessionsWatchEvent) async -> Void
    ) async throws {
        if let fn = lock.withLock({ onStreamDeviceSessions }) {
            try await fn(deviceID, scope, onOpened, onEvent)
        }
    }

    func streamDeviceWatch(
        deviceID: String,
        scope: Scope,
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void
    ) async throws {
        if let fn = lock.withLock({ onStreamDeviceWatch }) {
            try await fn(deviceID, scope, onEvent)
        }
    }

    func classifyStreamError(deviceID: String, error: any Error, context: OpenedSessionsStreamContext?) async -> any Error {
        error
    }

    func invalidateTunnel(deviceID: String, ifMatching: UUID?) async {
        lock.withLock { _invalidatedTunnels.append(deviceID) }
    }

    func updateTunnelModeHints(_ devices: [ListDevicesResponseDeviceRecord]) async {}
    func updateTunnelModeHint(deviceID: String, modeHint: String?, e2ePublicKeyHint: String?) async {}

    func fetchDeviceMetadata(
        deviceID: String
    ) async throws -> (info: DeviceInfo?, projects: [ProjectsListResponseProjectRecord], agents: [AgentsListResponseAgentInfo]?) {
        let projects = try await listDeviceProjects(deviceID: deviceID)
        return (nil, projects, [])
    }

    func listDeviceProjects(deviceID: String) async throws -> [ProjectsListResponseProjectRecord] {
        if let fn = lock.withLock({ onListProjects }) {
            return try await fn(deviceID)
        }
        return []
    }

    func listDeviceAgents(deviceID: String) async throws -> [AgentsListResponseAgentInfo] { [] }
    func getDeviceSessions(deviceID: String) async throws -> [AAPSession] { [] }
    func updateDeviceSettingsName(deviceID: String, name: String) async throws {}
    func updateDeviceSettingsColor(deviceID: String, color: String?) async throws {}
    func updateDeviceSortMode(deviceID: String, sortMode: String) async throws {}

    func updateDeviceTelemetry(deviceID: String, enabled: Bool) async throws -> DeviceSettings {
        if let fn = lock.withLock({ onUpdateTelemetry }) {
            return try await fn(deviceID, enabled)
        }
        return DeviceSettings(sortMode: "recent", telemetryEnabled: enabled)
    }

    func ensureProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord {
        if let fn = lock.withLock({ onEnsureProject }) {
            return try await fn(deviceID, cwd, name)
        }
        return makeTestProjectRecord(id: "proj-1", cwd: cwd, name: name ?? "App")
    }

    func updateProject(deviceID: String, id: String, name: String?, pinned: Bool?, archived: Bool?) async throws -> ProjectRecord {
        if let fn = lock.withLock({ onUpdateProject }) {
            return try await fn(deviceID, id, name, pinned, archived)
        }
        return makeTestProjectRecord(id: id, cwd: "/repo", name: name ?? "App", pinned: pinned ?? false, archived: archived ?? false)
    }

    func reorderProject(deviceID: String, id: String, prevID: String?, nextID: String?) async throws -> ProjectRecord {
        makeTestProjectRecord(id: id, cwd: "/repo", name: "App")
    }

    func deleteProject(deviceID: String, id: String) async throws {
        if let fn = lock.withLock({ onDeleteProject }) {
            try await fn(deviceID, id)
        }
    }

    func setSessionPinned(deviceID: String, sessionID: String, pinned: Bool) async throws {
        if let fn = lock.withLock({ onSetSessionPinned }) {
            try await fn(deviceID, sessionID, pinned)
        }
    }

    func reorderSession(deviceID: String, sessionID: String, prevID: String?, nextID: String?) async throws {}
    func markSessionRead(deviceID: String, sessionID: String, unread: Bool) async throws {}

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        if let fn = lock.withLock({ onRenameSession }) {
            try await fn(deviceID, sessionID, title)
        }
    }

    func setSessionArchived(deviceID: String, sessionID: String, archived: Bool) async throws {}
    func deleteSession(deviceID: String, sessionID: String) async throws {}

    func saveCachedDevices(_ devices: [ListDevicesResponseDeviceRecord]) async {}

    func saveCachedSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) async {
        lock.withLock { _savedSlices.append((deviceID, slice)) }
        if let fn = lock.withLock({ onSaveCachedSlice }) {
            await fn(slice, deviceID)
        }
    }

    func deleteCachedSessionSlice(deviceID: String) async {
        lock.withLock { _deletedSlices.append(deviceID) }
    }

    func pruneCachedSessionSlices(keeping validDeviceIDs: Set<String>) async {}
    func loadCachedDevices() async -> [ListDevicesResponseDeviceRecord] {
        if let fn = lock.withLock({ onLoadCachedDevices }) {
            return await fn()
        }
        return []
    }
    func loadCachedSessionSlices(deviceIDs: [String]) async -> [String: DeviceSessionSlice] { [:] }
    func clearConversationSnapshots() async {}
}

/// 100% headless Swift Testing unit tests for pure Core `WorkspaceSyncEngine` and shared Layer 1
/// `ScopedSnapshotHub` (1:1 symmetric with Android `:core/sync/WorkspaceSyncEngineTest.kt`).
///
/// Zero UIKit, zero SwiftUI, zero Network, zero wall-clock sleeps.
@Suite("WorkspaceSyncEngine Pure Core")
struct WorkspaceSyncEngineTests {

    private struct Harness {
        let kernel: AppKernel
        let clock: FakeClockService
        let appRuntime: FakeAppRuntimeService
        let transport: FakeWorkspaceSyncTransport

        var engine: WorkspaceSyncEngine { kernel.workspaceSyncEngine }
        var appScope: Scope { kernel.appScope }
        var accountSession: AccountSessionService { kernel.accountSession }
        var deviceTopology: DeviceTopologyService { kernel.deviceTopology }
        var lanTopology: LanTopologyEngine { kernel.lanTopology }
    }

    private func makeHarness() throws -> Harness {
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let appRuntime = FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi)
        let transport = FakeWorkspaceSyncTransport()
        let drivers = AppKernelDrivers(
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            legacySecrets: MemorySecretStore(),
            clock: clock,
            kvStorage: InMemoryKvStorage(),
            appRuntime: appRuntime,
            lanDiscovery: FakeLanDiscoveryService(),
            cacheStorage: InMemoryCacheStorage(),
            notification: FakeNotificationService(clock: clock),
            workspaceSyncTransport: transport
        )
        let kernel = try AppKernel(drivers: drivers)
        _ = kernel.accountSession.rotateAccountScope("cloud:acct-1")
        return Harness(kernel: kernel, clock: clock, appRuntime: appRuntime, transport: transport)
    }

    private func sampleDevice(
        _ id: String,
        presence: String = "online",
        modeHint: String = "normal"
    ) -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: "Device \(id)",
            platform: "darwin",
            connectorVersion: "3.0.1",
            modeHint: modeHint,
            presence: presence,
            createdAt: "2026-12-25T00:00:00Z",
            lastSeenAt: "2026-12-25T00:00:00Z",
            ownership: "owned"
        )
    }

    private func sampleSession(
        _ id: String,
        title: String = "Title",
        cwd: String = "/repo",
        pinned: Bool = false,
        unread: Bool = false
    ) -> AAPSession {
        AAPSession(
            id: id,
            agent: AAPAgentRef(id: "codex", title: "Codex"),
            title: title,
            cwd: cwd,
            status: "idle",
            createdAt: "2026-12-25T09:00:00Z",
            updatedAt: "2026-12-25T10:00:00Z",
            ext: [
                "aa/pinned": .bool(pinned),
                "aa/unread": .bool(unread),
            ]
        )
    }

    private func sampleWatchDeviceInfo(
        deviceID: String,
        telemetryEnabled: Bool
    ) -> DeviceWatchEventDeviceInfo {
        DeviceWatchEventDeviceInfo(
            deviceID: deviceID,
            deviceName: "Mac",
            platform: "darwin",
            arch: "arm64",
            hostname: "mac",
            osRelease: "15.0",
            nodeVersion: "22.5.0",
            uptimeSeconds: 100,
            maxRpcFileBytes: 10_485_760,
            connectorVersion: "3.0.1",
            mode: "normal",
            allowMcp: true,
            scratchRoot: "/tmp",
            settings: DeviceInfoDeviceSettings(
                sortMode: "recent",
                telemetryEnabled: telemetryEnabled
            )
        )
    }

    @Test("1. Device offline cancels watch streams and pending slice persist and blocks stale events")
    func deviceOfflineCancelsWatchersAndPendingPersist() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1")])

        let snapshotDelivered = SyncTestSignal()
        let sessionsCancelled = SyncTestSignal()
        let deviceWatchCancelled = SyncTestSignal()
        let holdStream = SyncTestSignal()

        h.transport.onStreamDeviceSessions = { _, _, onOpened, onEvent in
            onOpened(OpenedSessionsStreamContext(tunnelID: UUID(), wasEncrypted: false))
            await onEvent(AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [self.sampleSession("s-1", title: "Live")]))
            snapshotDelivered.signal()
            await withTaskCancellationHandler {
                await holdStream.wait()
            } onCancel: {
                sessionsCancelled.signal()
                holdStream.signal()
            }
            if !Task.isCancelled {
                await onEvent(AAPSessionsWatchEvent(type: "session_upsert", session: self.sampleSession("s-stale", title: "Stale")))
            }
        }
        let holdDevWatch = SyncTestSignal()
        h.transport.onStreamDeviceWatch = { _, _, _ in
            await withTaskCancellationHandler {
                await holdDevWatch.wait()
            } onCancel: {
                deviceWatchCancelled.signal()
                holdDevWatch.signal()
            }
        }

        h.engine.syncDeviceWatchers()
        await snapshotDelivered.wait()
        #expect(h.engine.snapshot.mergedSessions.map(\.id) == ["s-1"])
        #expect(h.transport.savedSlices.isEmpty)
        let initialScope = try #require(h.deviceTopology.deviceScope(for: "dev-1"))

        // Take device offline before debounce fires.
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1", presence: "offline")])
        h.engine.syncDeviceWatchers()
        await sessionsCancelled.wait()
        await deviceWatchCancelled.wait()
        h.clock.advanceBy(1_000)

        #expect(initialScope.isDisposed)
        #expect(h.transport.savedSlices.isEmpty, "Pending slice persist must be cancelled when device goes offline")
        #expect(!h.engine.snapshot.mergedSessions.contains(where: { $0.id == "s-stale" }))

        await h.appScope.dispose()
    }

    @Test("2. forceRebuild replaces deviceScope and blocks stale stream from polluting state")
    func forceRebuildReplacesScopeAndBlocksStaleStream() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1")])

        let streamGen = SyncTestCounter()
        let gen1Delivered = SyncTestSignal()
        let gen1Cancelled = SyncTestSignal()
        let gen2Delivered = SyncTestSignal()
        let hold1 = SyncTestSignal()
        let hold2 = SyncTestSignal()

        h.transport.onStreamDeviceSessions = { _, _, onOpened, onEvent in
            let gen = streamGen.increment()
            onOpened(OpenedSessionsStreamContext(tunnelID: UUID(), wasEncrypted: false))
            if gen == 1 {
                await onEvent(AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [self.sampleSession("s-old", title: "Old")]))
                gen1Delivered.signal()
                await withTaskCancellationHandler {
                    await hold1.wait()
                } onCancel: {
                    gen1Cancelled.signal()
                    hold1.signal()
                }
            } else {
                await onEvent(AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [self.sampleSession("s-new", title: "New")]))
                gen2Delivered.signal()
                await withTaskCancellationHandler {
                    await hold2.wait()
                } onCancel: {
                    hold2.signal()
                }
            }
        }

        h.engine.syncDeviceWatchers()
        await gen1Delivered.wait()
        let scope1 = try #require(h.deviceTopology.deviceScope(for: "dev-1"))
        #expect(h.engine.snapshot.mergedSessions.map(\.id) == ["s-old"])

        h.engine.syncDeviceWatchers(forceRebuild: true)
        await gen1Cancelled.wait()
        await gen2Delivered.wait()

        let scope2 = try #require(h.deviceTopology.deviceScope(for: "dev-1"))
        #expect(scope1 !== scope2)
        #expect(scope1.isDisposed)
        #expect(!scope2.isDisposed)
        #expect(h.engine.snapshot.mergedSessions.map(\.id) == ["s-new"])

        await h.appScope.dispose()
    }

    @Test("3. Account rotation auto-resets engine, cancels device scopes and pending persists")
    func accountRotationResetsEngineAndCancelsScopes() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1"), sampleDevice("dev-2")])

        let d1Ready = SyncTestSignal()
        let d2Ready = SyncTestSignal()
        let d1Cancelled = SyncTestSignal()
        let d2Cancelled = SyncTestSignal()
        let hold1 = SyncTestSignal()
        let hold2 = SyncTestSignal()

        h.transport.onStreamDeviceSessions = { deviceID, _, onOpened, onEvent in
            onOpened(OpenedSessionsStreamContext(tunnelID: UUID(), wasEncrypted: false))
            await onEvent(AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [self.sampleSession("s-\(deviceID)")]))
            if deviceID == "dev-1" {
                d1Ready.signal()
                await withTaskCancellationHandler { await hold1.wait() } onCancel: {
                    d1Cancelled.signal()
                    hold1.signal()
                }
            } else {
                d2Ready.signal()
                await withTaskCancellationHandler { await hold2.wait() } onCancel: {
                    d2Cancelled.signal()
                    hold2.signal()
                }
            }
        }

        h.engine.syncDeviceWatchers()
        await d1Ready.wait()
        await d2Ready.wait()
        let dev1Scope = try #require(h.deviceTopology.deviceScope(for: "dev-1"))
        let dev2Scope = try #require(h.deviceTopology.deviceScope(for: "dev-2"))
        #expect(h.engine.snapshot.mergedSessions.count == 2)

        _ = h.accountSession.rotateAccountScope("cloud:acct-2")
        await d1Cancelled.wait()
        await d2Cancelled.wait()
        h.clock.advanceBy(1_000)

        #expect(dev1Scope.isDisposed)
        #expect(dev2Scope.isDisposed)
        #expect(h.transport.savedSlices.isEmpty)
        #expect(h.engine.snapshot.mergedSessions.isEmpty)

        await h.appScope.dispose()
    }

    @Test("4. Background pause cancels watch loops while preserving in-flight cacheSave")
    func backgroundPausePreservesInFlightCacheSave() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1")])

        let snapshotDelivered = SyncTestSignal()
        let watchCancelled = SyncTestSignal()
        let writeStarted = SyncTestSignal()
        let allowWriteFinish = SyncTestSignal()
        let writeCompleted = SyncTestSignal()
        let holdStream = SyncTestSignal()

        h.transport.onStreamDeviceSessions = { _, _, onOpened, onEvent in
            onOpened(OpenedSessionsStreamContext(tunnelID: UUID(), wasEncrypted: false))
            await onEvent(AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [self.sampleSession("s-bg")]))
            snapshotDelivered.signal()
            await withTaskCancellationHandler {
                await holdStream.wait()
            } onCancel: {
                watchCancelled.signal()
                holdStream.signal()
            }
        }
        h.transport.onSaveCachedSlice = { _, _ in
            writeStarted.signal()
            await allowWriteFinish.wait()
            writeCompleted.signal()
        }

        h.engine.syncDeviceWatchers()
        await snapshotDelivered.wait()
        // Wait until the debounced sleep registers on FakeClockService before advancing virtual time.
        while h.clock.pendingSleepCount == 0 {
            await Task.yield()
        }
        h.clock.advanceBy(650)
        await writeStarted.wait()

        // Pause watch loops for background; in-flight disk write MUST survive.
        h.engine.stopAllWatchLoopsForBackground()
        await watchCancelled.wait()
        #expect(!writeCompleted.isSignaled)

        allowWriteFinish.signal()
        await writeCompleted.wait()
        #expect(h.transport.savedSlices.count == 1)

        await h.appScope.dispose()
    }

    @Test("5. updateDeviceTelemetry response after account switch never clobbers new account")
    func updateDeviceTelemetryAfterAccountSwitchDoesNotClobberNewAccount() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1")])

        let rpcStarted = SyncTestSignal()
        let releaseRpc = SyncTestSignal()
        h.transport.onUpdateTelemetry = { _, enabled in
            rpcStarted.signal()
            await releaseRpc.wait()
            return DeviceSettings(sortMode: "recent", telemetryEnabled: enabled)
        }

        let initialInfo = sampleWatchDeviceInfo(deviceID: "dev-1", telemetryEnabled: true)
        h.engine.applyDeviceInfoUpdate(deviceID: "dev-1", info: initialInfo, propagateAppearanceToDeviceList: false)
        #expect(h.engine.snapshot.deviceInfoByID["dev-1"]?.settings.telemetryEnabled == true)

        let task = try h.appScope.launch {
            _ = try? await h.engine.updateDeviceTelemetry(deviceID: "dev-1", enabled: false)
        }
        await rpcStarted.wait()

        // Rotate account while telemetry RPC is in flight.
        _ = h.accountSession.rotateAccountScope("cloud:acct-2")
        #expect(h.engine.snapshot.deviceInfoByID.isEmpty)

        releaseRpc.signal()
        await task.value
        #expect(
            h.engine.snapshot.deviceInfoByID.isEmpty,
            "Late telemetry response from acct-1 must NOT write back into acct-2"
        )

        await h.appScope.dispose()
    }

    @Test("6. Optimistic project and session mutations update immediately and roll back narrowly on failure")
    func optimisticProjectAndSessionMutationsWithRollback() async throws {
        let h = try makeHarness()
        _ = await h.lanTopology.setCloudDevices([sampleDevice("dev-1")])

        _ = h.engine.prependSession(sampleSession("s-1", title: "Original", pinned: false), deviceID: "dev-1")
        #expect(h.engine.snapshot.mergedSessions.first?.title == "Original")
        #expect(h.engine.snapshot.mergedSessions.first?.pinned == false)

        // 1) Optimistic pin -> succeeds.
        let pinEntered = SyncTestSignal()
        let pinRelease = SyncTestSignal()
        h.transport.onSetSessionPinned = { _, _, _ in
            pinEntered.signal()
            await pinRelease.wait()
        }
        let item = try #require(h.engine.snapshot.mergedSessions.first)
        let pinTask = try h.appScope.launch {
            await h.engine.toggleSessionPinned(item)
        }
        await pinEntered.wait()
        #expect(h.engine.snapshot.mergedSessions.first?.pinned == true, "Pin must apply optimistically")
        pinRelease.signal()
        await pinTask.value
        #expect(h.engine.snapshot.mergedSessions.first?.pinned == true)

        // 2) Optimistic rename -> fails and rolls back ONLY title while preserving pinned == true.
        let renameEntered = SyncTestSignal()
        let renameRelease = SyncTestSignal()
        h.transport.onRenameSession = { _, _, _ in
            renameEntered.signal()
            await renameRelease.wait()
            throw SyncTestError(message: "rename boom")
        }
        let renameTask = try h.appScope.launch {
            _ = try? await h.engine.renameSession(deviceID: "dev-1", sessionID: "s-1", title: "Changed")
        }
        await renameEntered.wait()
        #expect(h.engine.snapshot.mergedSessions.first?.title == "Changed")
        renameRelease.signal()
        await renameTask.value
        #expect(h.engine.snapshot.mergedSessions.first?.title == "Original", "Failed rename must roll back")
        #expect(h.engine.snapshot.mergedSessions.first?.pinned == true, "Rollback must NOT clobber pinned")

        // 3) Optimistic project creation + hide -> failure rollback preserves clean project store.
        let createdRecord = makeTestProjectRecord(id: "proj-a", cwd: "/repo/a", name: "Repo A")
        h.transport.onEnsureProject = { _, _, _ in createdRecord }
        h.transport.onListProjects = { _ in [ProjectsListResponseProjectRecord(projectRecord: createdRecord)] }
        let created = try await h.engine.createProject(deviceID: "dev-1", cwd: "/repo/a", name: "Repo A")
        #expect(created?.id == "proj-a")
        #expect(h.engine.snapshot.projectsByDevice["dev-1"]?.map(\.name) == ["Repo A"])

        let hideEntered = SyncTestSignal()
        let hideRelease = SyncTestSignal()
        h.transport.onUpdateProject = { _, _, _, _, _ in
            hideEntered.signal()
            await hideRelease.wait()
            throw SyncTestError(message: "hide failed")
        }
        let hideTask = try h.appScope.launch {
            _ = try? await h.engine.hideProject(deviceID: "dev-1", projectID: "proj-a", cwd: "/repo/a", name: "Repo A")
        }
        await hideEntered.wait()
        #expect(h.engine.snapshot.projectsByDevice["dev-1"]?.first?.archived == true, "Hide must apply optimistically")
        hideRelease.signal()
        await hideTask.value
        #expect(h.engine.snapshot.projectsByDevice["dev-1"]?.first?.archived == false, "Failed hide must roll back")

        await h.appScope.dispose()
    }

    @Test("7. Switching device to encrypted-unpaired clears plaintext slice and stops watchers")
    func encryptedUnpairedTransitionClearsPlaintextSlice() async throws {
        let h = try makeHarness()
        let normalDev = sampleDevice("dev-1", presence: "online", modeHint: "normal")
        await h.engine.applyControlDevicesEvent(WatchDevicesEvent(type: "snapshot", devices: [normalDev]))
        _ = h.engine.prependSession(sampleSession("s-plain", title: "Plaintext"), deviceID: "dev-1")
        #expect(h.engine.snapshot.mergedSessions.map(\.id) == ["s-plain"])

        // Upsert switches device to encrypted without paired trust -> zero-plaintext enforcement.
        let encryptedDev = sampleDevice("dev-1", presence: "online", modeHint: "encrypted")
        await h.engine.applyControlDevicesEvent(WatchDevicesEvent(type: "upsert", device: encryptedDev))

        #expect(h.engine.snapshot.mergedSessions.isEmpty, "Plaintext sessions must be cleared on encrypted-unpaired transition")
        #expect(h.transport.deletedSlices.contains("dev-1"), "Cached plaintext slice must be deleted")
        #expect(h.transport.invalidatedTunnels.contains("dev-1"), "Existing normal tunnel must be invalidated")

        await h.appScope.dispose()
    }

    @Test("8. ScopedSnapshotHub concurrent multi-thread emits with re-entrant dispose stay deadlock-free and monotonic")
    func scopedSnapshotHubConcurrentEmitAndReentrantDispose() async throws {
        let appScope = Scope.root("hub-stress")
        defer { appScope.disposeAsync() }
        let hub = ScopedSnapshotHub<WorkspaceSyncSnapshot>(revisionOf: { $0.revision })

        for round in 0..<12 {
            let childScope = try appScope.fork("round-\(round)")
            let disposedReturned = SyncTestFlag()
            let postDisposeCallbacks = SyncTestCounter()
            let triggerDispose = SyncTestFlag()
            let triggerLock = NSLock()
            let seenRevisions = SyncTestList<UInt64>()
            let seq = SyncTestCounter()

            _ = hub.watch(scope: childScope) { snap in
                if disposedReturned.value {
                    postDisposeCallbacks.increment()
                }
                seenRevisions.append(snap.revision)
                let shouldDispose = triggerLock.withLock { () -> Bool in
                    if !triggerDispose.value {
                        triggerDispose.set(true)
                        return true
                    }
                    return false
                }
                if shouldDispose {
                    childScope.disposeAsync()
                }
            }

            let threadCount = 4
            let readyCount = SyncTestCounter()
            let doneCount = SyncTestCounter()
            let allDone = SyncTestSignal()
            let startGate = DispatchSemaphore(value: 0)

            for _ in 0..<threadCount {
                DispatchQueue.global(qos: .userInitiated).async {
                    if readyCount.increment() == threadCount {
                        for _ in 0..<threadCount { startGate.signal() }
                    }
                    _ = startGate.wait(timeout: .now() + 5)
                    for _ in 0..<25 {
                        let rev = UInt64(seq.increment())
                        hub.emit(WorkspaceSyncSnapshot(revision: rev))
                    }
                    if doneCount.increment() == threadCount {
                        allDone.signal()
                    }
                }
            }

            await allDone.wait()
            await childScope.dispose()
            disposedReturned.set(true)
            hub.emit(WorkspaceSyncSnapshot(revision: 99_999))

            let revs = seenRevisions.all
            #expect(!revs.isEmpty, "Round \(round): expected at least one delivery")
            for idx in 1..<revs.count {
                #expect(revs[idx] > revs[idx - 1], "Round \(round): non-monotonic revisions \(revs)")
            }
            #expect(postDisposeCallbacks.value == 0, "Round \(round): late callback after dispose()")
            #expect(hub.activeCount == 0, "Round \(round): watcher leaked")
        }

        // Direct out-of-order & duplicate revision filtering check.
        let monoScope = try appScope.fork("mono-filter")
        let received = SyncTestList<UInt64>()
        _ = hub.watch(scope: monoScope) { snap in
            received.append(snap.revision)
        }
        for rev: UInt64 in [4, 2, 4, 7, 6, 9, 9] {
            hub.emit(WorkspaceSyncSnapshot(revision: rev))
        }
        #expect(received.all == [4, 7, 9])
        await monoScope.dispose()
        hub.emit(WorkspaceSyncSnapshot(revision: 10))
        #expect(received.all == [4, 7, 9])
        #expect(hub.activeCount == 0)

        await appScope.dispose()
    }

    @Test("9. Detached background thread applies shared device local colors, tracks remote colors, and honors appRuntime background/suspended state")
    func backgroundThreadSharedColorsAndAppRuntimeLifecycleHold() async throws {
        let h = try makeHarness()
        let sharedDev = ListDevicesResponseDeviceRecord(
            id: "shared-1",
            name: "Colleague Mac",
            color: "blue",
            platform: "darwin",
            connectorVersion: "3.0.1",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-25T00:00:00Z",
            lastSeenAt: "2026-12-25T00:00:00Z",
            ownership: "shared"
        )
        h.transport.onLoadCachedDevices = { [sharedDev] }
        h.engine.setLocalSharedDeviceColors(["shared-1": "crimson"])

        let sessionsWatchCount = SyncTestCounter()
        let sessionsWatchStarted = SyncTestSignal()
        let sessionsWatchCancelled = SyncTestSignal()
        let holdStream = SyncTestSignal()
        h.transport.onStreamDeviceSessions = { _, _, onOpened, _ in
            sessionsWatchCount.increment()
            onOpened(OpenedSessionsStreamContext(tunnelID: UUID(), wasEncrypted: false))
            sessionsWatchStarted.signal()
            await withTaskCancellationHandler {
                await holdStream.wait()
            } onCancel: {
                sessionsWatchCancelled.signal()
                holdStream.signal()
            }
        }

        // Run all engine operations from an explicitly detached non-main thread.
        let result = await Task.detached(priority: .utility) { () -> (
            offMain: Bool,
            hydratedColor: String?,
            remoteAfterHydrate: String?,
            updatedColor: String?,
            remoteAfterInfoUpdate: String?,
            isForegroundInBg: Bool,
            isSuspendedAfterSet: Bool
        ) in
            let offMain = !isRunningOnMainThread()
            await h.engine.hydrateOfflineCache(includeCloudDevices: true)
            let hydratedColor = h.lanTopology.snapshot.unifiedDevices.first(where: { $0.id == "shared-1" })?.color
            let remoteAfterHydrate = h.engine.remoteSharedDeviceColor(for: "shared-1")

            // Device/watch info update carrying new remote owner color "emerald" must keep local "crimson"
            // while updating tracked remote color to "emerald".
            var info = self.sampleWatchDeviceInfo(deviceID: "shared-1", telemetryEnabled: true)
            info.deviceColor = "emerald"
            h.engine.applyDeviceInfoUpdate(deviceID: "shared-1", info: info, propagateAppearanceToDeviceList: true)
            let updatedColor = h.lanTopology.snapshot.unifiedDevices.first(where: { $0.id == "shared-1" })?.color
            let remoteAfterInfoUpdate = h.engine.remoteSharedDeviceColor(for: "shared-1")

            // Start watchers in foreground first, then transition appRuntime to background off-main:
            // isForegrounded() must read false and syncDeviceWatchers() must cancel active watch loops.
            h.engine.syncDeviceWatchers()
            await sessionsWatchStarted.wait()

            h.appRuntime.setLifecycle(.background)
            let isForegroundInBg = h.engine.isForegrounded()
            h.engine.syncDeviceWatchers()
            await sessionsWatchCancelled.wait()

            // Return to foreground while suspended == true: syncDeviceWatchers() must stay suppressed off-main.
            h.appRuntime.setLifecycle(.foreground)
            h.engine.setSuspended(true)
            let isSuspendedAfterSet = h.engine.isSuspended()
            h.engine.syncDeviceWatchers()

            return (
                offMain,
                hydratedColor,
                remoteAfterHydrate,
                updatedColor,
                remoteAfterInfoUpdate,
                isForegroundInBg,
                isSuspendedAfterSet
            )
        }.value

        #expect(result.offMain, "Regression test must execute off the main thread")
        #expect(result.hydratedColor == "crimson", "Local shared device color override must apply on background thread")
        #expect(result.remoteAfterHydrate == "blue", "Remote shared device color must be recorded during hydrate")
        #expect(result.updatedColor == "crimson", "Local shared device color override must hold across Device/watch info updates")
        #expect(result.remoteAfterInfoUpdate == "emerald", "Updated remote shared color must be tracked on background thread")
        #expect(h.engine.snapshot.remoteSharedDeviceColors["shared-1"] == "emerald")
        #expect(!result.isForegroundInBg, "isForegrounded() must reflect appRuntime.background off the main thread")
        #expect(result.isSuspendedAfterSet, "setSuspended(true) must be visible off the main thread")
        #expect(sessionsWatchCount.value == 1, "Watchers must not restart while backgrounded or suspended off-main")

        await h.appScope.dispose()
    }
}
