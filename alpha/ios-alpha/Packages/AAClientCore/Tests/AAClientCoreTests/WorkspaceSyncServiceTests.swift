import Foundation
import MeshCall
import Network
import Testing
@testable import AAClientCore

private final class SyncTestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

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

private final class SyncPortSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var port: UInt16?
    private var waiters: [CheckedContinuation<UInt16, Never>] = []

    func resolve(_ p: UInt16) {
        let pending = lock.withLock { () -> [CheckedContinuation<UInt16, Never>] in
            guard port == nil else { return [] }
            port = p
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in pending { w.resume(returning: p) }
    }

    func wait() async -> UInt16 {
        await withCheckedContinuation { cont in
            let existing = lock.withLock { () -> UInt16? in
                if let port { return port }
                waiters.append(cont)
                return nil
            }
            if let existing { cont.resume(returning: existing) }
        }
    }
}

private final class SyncCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var raw = 0
    @discardableResult func increment() -> Int { lock.withLock { raw += 1; return raw } }
    var value: Int { lock.withLock { raw } }
}

private final class LockedWatchEvents: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [DeviceWatchEvent] = []
    func append(_ event: DeviceWatchEvent) { lock.withLock { events.append(event) } }
    var snapshot: [DeviceWatchEvent] { lock.withLock { events } }
}

private final class LockedErrorBox: @unchecked Sendable {
    private let lock = NSLock()
    private var err: (any Error)?
    func set(_ value: any Error) { lock.withLock { err = value } }
    var value: (any Error)? { lock.withLock { err } }
}

/// Programmable loopback MeshCall WebSocket server for deterministic `Device/watch` server-stream testing.
private final class WorkspaceSyncLoopbackServer: @unchecked Sendable {
    enum WatchAttemptMode: Sendable {
        case fail(code: String, message: String)
        case openStream
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "test.workspace.sync.loopback")
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    private var activeWatchStream: (conn: NWConnection, callID: String, nextSeq: Int64)?
    private var _watchAttempts = 0
    private let handler: @Sendable (Int) -> WatchAttemptMode
    private(set) var wsURL: String = ""

    let attempt4Opened = SyncTestSignal()
    let attempt5Opened = SyncTestSignal()

    init(handler: @escaping @Sendable (Int) -> WatchAttemptMode) async throws {
        self.handler = handler
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        listener = try NWListener(using: params, on: .any)

        let ready = SyncPortSignal()
        listener.stateUpdateHandler = { [weak listener] state in
            if case .ready = state, let port = listener?.port?.rawValue {
                ready.resolve(port)
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.accept(conn)
        }
        listener.start(queue: queue)
        let port = await ready.wait()
        self.wsURL = "ws://127.0.0.1:\(port)/mesh"
    }

    var watchAttempts: Int {
        lock.withLock { _watchAttempts }
    }

    func pushEvent(type: String) {
        let target: (NWConnection, String, Int64)? = lock.withLock {
            guard var active = activeWatchStream else { return nil }
            let seq = active.nextSeq
            active.nextSeq += 1
            activeWatchStream = active
            return (active.conn, active.callID, seq)
        }
        guard let (conn, callID, seq) = target else { return }
        sendJSON(conn, [
            "kind": .string("stream.item"),
            "call_id": .string(callID),
            "direction": .string("server"),
            "sequence": .int(seq),
            "payload": .object(["type": .string(type)]),
        ])
    }

    func failActiveStream(code: String, message: String) {
        let target: (NWConnection, String)? = lock.withLock {
            guard let active = activeWatchStream else { return nil }
            activeWatchStream = nil
            return (active.conn, active.callID)
        }
        guard let (conn, callID) = target else { return }
        sendJSON(conn, [
            "kind": .string("call.error"),
            "call_id": .string(callID),
            "error": .object(["code": .string(code), "message": .string(message)]),
        ])
    }

    func close() {
        listener.cancel()
        let copy = lock.withLock {
            let c = connections
            connections.removeAll()
            activeWatchStream = nil
            return c
        }
        for c in copy { c.cancel() }
    }

    private func accept(_ conn: NWConnection) {
        lock.withLock { connections.append(conn) }
        conn.start(queue: queue)
        receiveLoop(conn)
    }

    private func receiveLoop(_ conn: NWConnection) {
        conn.receiveMessage { [weak self] data, _, _, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                self.handleData(conn, data)
            }
            if error == nil {
                self.receiveLoop(conn)
            }
        }
    }

    private func handleData(_ conn: NWConnection, _ data: Data) {
        guard let value = try? JSONValue(json: data),
              case .object(let obj) = value,
              let kind = obj["kind"]?.stringValue
        else { return }
        switch kind {
        case "hello":
            sendJSON(conn, [
                "kind": .string("hello.ack"),
                "protocol": .string("meshcall/1"),
                "connection_id": .string("workspace-sync-test"),
            ])
        case "call.open":
            guard let callID = obj["call_id"]?.stringValue else { return }
            let service = obj["service"]?.stringValue ?? ""
            let method = obj["method"]?.stringValue ?? ""
            if service.hasPrefix("meshcall.router.") {
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object(["code": .string("method_not_found"), "message": .string("ignored")]),
                ])
                return
            }
            guard service == "aa.v3.Device" && method == "watch" else {
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object(["code": .string("method_not_found"), "message": .string("unknown")]),
                ])
                return
            }
            let attempt = lock.withLock { () -> Int in
                _watchAttempts += 1
                return _watchAttempts
            }
            switch handler(attempt) {
            case .fail(let code, let message):
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object(["code": .string(code), "message": .string(message)]),
                ])
            case .openStream:
                lock.withLock { activeWatchStream = (conn, callID, 0) }
                if attempt == 4 { attempt4Opened.signal() }
                if attempt >= 5 { attempt5Opened.signal() }
            }
        default:
            break
        }
    }

    private func sendJSON(_ conn: NWConnection, _ fields: [String: JSONValue]) {
        guard let data = try? JSONValue.object(fields).jsonData() else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let ctx = NWConnection.ContentContext(identifier: "meshcall", metadata: [meta])
        conn.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
    }
}

private func awaitCondition(
    maxIterations: Int = 5_000,
    _ predicate: @Sendable () -> Bool
) async {
    for _ in 0..<maxIterations {
        if predicate() { return }
        await Task.yield()
        try? await Task.sleep(for: .milliseconds(1))
    }
}

/// 0ms deterministic unit tests for Layer 4 `WorkspaceSyncService`
/// (1:1 mirror of Android `WorkspaceSyncServiceTest.kt`).
@Suite("WorkspaceSyncService")
struct WorkspaceSyncServiceTests {

    @Test("1. startDeviceWatch receives events and backs off 1s -> 2s -> 4s in 0ms then resets after 10s healthy")
    func startDeviceWatchBackoffAndHealthyReset() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000, initialMonotonicMs: 0)
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let server = try await WorkspaceSyncLoopbackServer { attempt in
            switch attempt {
            case 1, 2, 3:
                return .fail(code: "unavailable", message: "transient-\(attempt)")
            default:
                return .openStream
            }
        }
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        defer { server.close() }

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { _ in mesh }
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )
        try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            workspaceSync: workspaceSync
        )

        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-1", online: true)])

        let receivedEvents = LockedWatchEvents()
        let retryableCount = SyncCounter()

        let rawWatchScope = workspaceSync.startDeviceWatch(
            for: "dev-1",
            retryPolicy: WatchRetryPolicy(
                initialBackoffMs: 1_000,
                maxBackoffMs: 15_000,
                healthyResetMs: 10_000,
                maxJitterMs: 0
            ),
            onEvent: { ev in receivedEvents.append(ev) },
            onRetryableError: { _ in retryableCount.increment() }
        )
        let watchScope = try #require(rawWatchScope)
        #expect(watchScope.isLive)

        // Attempt 1 fails immediately -> parks in 1,000ms FakeClock sleep.
        await awaitCondition { retryableCount.value == 1 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(999)
        await Task.yield()
        #expect(server.watchAttempts == 1)
        fakeClock.advanceBy(1)

        // Attempt 2 fails immediately -> parks in 2,000ms FakeClock sleep.
        await awaitCondition { retryableCount.value == 2 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(1_999)
        await Task.yield()
        #expect(server.watchAttempts == 2)
        fakeClock.advanceBy(1)

        // Attempt 3 fails immediately -> parks in 4,000ms FakeClock sleep.
        await awaitCondition { retryableCount.value == 3 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(3_999)
        await Task.yield()
        #expect(server.watchAttempts == 3)
        fakeClock.advanceBy(1)

        // Attempt 4 stays healthy >= 10s, delivers events, then drops -> backoff resets back to 1,000ms!
        await server.attempt4Opened.wait()
        server.pushEvent(type: "snapshot")
        await awaitCondition { receivedEvents.snapshot.count == 1 }
        #expect(receivedEvents.snapshot[0].type == "snapshot")

        fakeClock.advanceBy(10_000)
        server.pushEvent(type: "paired_clients_updated")
        await awaitCondition { receivedEvents.snapshot.count == 2 }
        #expect(receivedEvents.snapshot[1].type == "paired_clients_updated")

        server.failActiveStream(code: "unavailable", message: "post-healthy-drop")
        await awaitCondition { retryableCount.value == 4 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(999)
        await Task.yield()
        #expect(server.watchAttempts == 4)
        fakeClock.advanceBy(1)

        // Attempt 5 starts right at 1,000ms (proving backoff reset from 4s -> 1s).
        await server.attempt5Opened.wait()
        #expect(server.watchAttempts == 5)

        await appScope.dispose()
        #expect(fakeClock.pendingSleepCount == 0)
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("2. Terminal errors method_not_found, permission_denied, and tunnelRevoked stop immediately with zero retries")
    func terminalErrorsStopImmediatelyWithZeroRetries() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let oldServer = try await WorkspaceSyncLoopbackServer { _ in .fail(code: "method_not_found", message: "missing") }
        let deniedServer = try await WorkspaceSyncLoopbackServer { _ in .fail(code: "permission_denied", message: "denied") }
        let revokedServer = try await WorkspaceSyncLoopbackServer { _ in .fail(code: "unavailable", message: "closed") }
        defer {
            oldServer.close()
            deniedServer.close()
            revokedServer.close()
        }

        let oldMesh = try Mesh(Router(oldServer.wsURL), options: MeshOptions(pingInterval: nil))
        let deniedMesh = try Mesh(Router(deniedServer.wsURL), options: MeshOptions(pingInterval: nil))
        let revokedMesh = try Mesh(Router(revokedServer.wsURL), options: MeshOptions(pingInterval: nil))

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { id in
            switch id {
            case "dev-old": return oldMesh
            case "dev-denied": return deniedMesh
            default: return revokedMesh
            }
        }
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )

        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.setCloudDevices([
            CloudDeviceInput(deviceID: "dev-old", online: true),
            CloudDeviceInput(deviceID: "dev-denied", online: true),
            CloudDeviceInput(deviceID: "dev-revoked", online: true),
        ])

        let unsupportedSignal = SyncTestSignal()
        let deniedSignal = SyncTestSignal()
        let revokedSignal = SyncTestSignal()
        let deniedErrBox = LockedErrorBox()
        let revokedErrBox = LockedErrorBox()
        let retryableCount = SyncCounter()

        workspaceSync.startDeviceWatch(
            for: "dev-old",
            onEvent: { _ in },
            onUnsupported: { unsupportedSignal.signal() },
            onRetryableError: { _ in retryableCount.increment() }
        )
        workspaceSync.startDeviceWatch(
            for: "dev-denied",
            onEvent: { _ in },
            onTerminalError: { err in
                deniedErrBox.set(err)
                deniedSignal.signal()
            },
            onRetryableError: { _ in retryableCount.increment() }
        )
        workspaceSync.startDeviceWatch(
            for: "dev-revoked",
            classifyError: { _ in PairingError(.tunnelRevoked, "revoked") },
            onEvent: { _ in },
            onTerminalError: { err in
                revokedErrBox.set(err)
                revokedSignal.signal()
            },
            onRetryableError: { _ in retryableCount.increment() }
        )

        await unsupportedSignal.wait()
        await deniedSignal.wait()
        await revokedSignal.wait()

        #expect(retryableCount.value == 0)
        #expect(fakeClock.pendingSleepCount == 0)
        #expect(oldServer.watchAttempts == 1)
        #expect(deniedServer.watchAttempts == 1)
        #expect(revokedServer.watchAttempts == 1)
        #expect((deniedErrBox.value as? MeshCallError)?.code == .permissionDenied)
        #expect((revokedErrBox.value as? PairingError)?.code == .tunnelRevoked)
        #expect(WatchErrorClassifier.classify(MeshCallError(.methodNotFound, "x")) == .unsupported)
        #expect(WatchErrorClassifier.classify(MeshCallError(.permissionDenied, "x")) == .terminal)
        #expect(WatchErrorClassifier.classify(PairingError(.tunnelRevoked, "x")) == .terminal)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("3. Device removal and accountScope rotation cancel watches and FakeClock sleeps with zero abort listener leaks")
    func deviceRemovalAndAccountRotationCancelWatchesZeroLeaks() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let server = try await WorkspaceSyncLoopbackServer { _ in .fail(code: "unavailable", message: "drop") }
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        defer { server.close() }

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { _ in mesh }
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )

        let accountScope = try #require(accountSession.rotateAccountScope("cloud:user-1"))
        deviceTopology.setCloudDevices([
            CloudDeviceInput(deviceID: "dev-1", online: true),
            CloudDeviceInput(deviceID: "dev-2", online: true),
        ])

        let dev1Scope = try #require(deviceTopology.deviceScope(for: "dev-1"))
        let dev2Scope = try #require(deviceTopology.deviceScope(for: "dev-2"))
        let controlCancelled = SyncTestSignal()
        let sessionsCancelled = SyncTestSignal()

        let rawControlScope = workspaceSync.controlWatchSlot.replace(under: accountScope, name: "control-watch") { scope in
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                controlCancelled.signal()
            }
        }
        let controlScope = try #require(rawControlScope)
        let rawSessionsScope = workspaceSync.sessionsListSlot.replace(under: accountScope, name: "sessions-list") { scope in
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                sessionsCancelled.signal()
            }
        }
        let sessionsScope = try #require(rawSessionsScope)

        let rawDev1Watch = workspaceSync.startDeviceWatch(for: "dev-1", retryPolicy: WatchRetryPolicy(maxJitterMs: 0), onEvent: { _ in })
        let dev1Watch = try #require(rawDev1Watch)
        let rawDev2Watch = workspaceSync.startDeviceWatch(for: "dev-2", retryPolicy: WatchRetryPolicy(maxJitterMs: 0), onEvent: { _ in })
        let dev2Watch = try #require(rawDev2Watch)

        await awaitCondition { fakeClock.pendingSleepCount == 4 }
        #expect(workspaceSync.isControlWatchActive)
        #expect(workspaceSync.isSessionsListActive)
        #expect(workspaceSync.isDeviceWatchActive(for: "dev-1"))
        #expect(workspaceSync.isDeviceWatchActive(for: "dev-2"))

        // Removing ONLY dev-1 disposes dev1Scope and cancels ONLY dev-1's backoff sleep.
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-2", online: true)])
        #expect(dev1Scope.isDisposed)
        #expect(dev1Watch.isDisposed)
        await awaitCondition { fakeClock.pendingSleepCount == 3 }
        #expect(dev1Scope.abortListenerCountForTest == 0)
        #expect(dev1Watch.abortListenerCountForTest == 0)
        #expect(dev2Scope.isLive && dev2Watch.isLive)

        // Rotating accountScope tears down dev-2, controlWatchSlot, and sessionsListSlot atomically.
        accountSession.rotateAccountScope("signed_out")
        await controlCancelled.wait()
        await sessionsCancelled.wait()
        await awaitCondition { fakeClock.pendingSleepCount == 0 }
        #expect(!workspaceSync.isControlWatchActive)
        #expect(!workspaceSync.isSessionsListActive)
        #expect(dev2Scope.isDisposed)
        #expect(dev2Watch.isDisposed)
        #expect(controlScope.isDisposed)
        #expect(sessionsScope.isDisposed)
        #expect(dev2Scope.abortListenerCountForTest == 0)
        #expect(dev2Watch.abortListenerCountForTest == 0)
        #expect(controlScope.abortListenerCountForTest == 0)
        #expect(sessionsScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("5. background pause preserves cacheSave while route switch and disposal cancel all slots cleanly")
    func backgroundPausePreservesCacheSaveWhileRouteSwitchCancelsAll() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let server = try await WorkspaceSyncLoopbackServer { _ in .fail(code: "unavailable", message: "drop") }
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        defer { server.close() }

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { _ in mesh }
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )

        _ = try #require(accountSession.rotateAccountScope("cloud:user-1"))
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-1", online: true)])

        let (devScope, slots) = try #require(workspaceSync.ensureDeviceSlots(for: "dev-1"))
        let sessionCancelled = SyncTestSignal()
        let cacheFlushed = SyncTestSignal()

        slots.sessionWatch.replace(under: devScope, name: "sessions-watch:dev-1") { s in
            do { try await fakeClock.sleep(ms: 60_000, scope: s) } catch { sessionCancelled.signal() }
        }
        _ = workspaceSync.startDeviceWatch(for: "dev-1", retryPolicy: WatchRetryPolicy(maxJitterMs: 0), onEvent: { _ in })
        slots.cacheSave.replace(under: devScope, name: "cache-save:dev-1") { s in
            do {
                try await fakeClock.sleep(ms: 600, scope: s)
                if !Task.isCancelled && !s.isDisposed && !devScope.isDisposed {
                    cacheFlushed.signal()
                }
            } catch {}
        }
        await awaitCondition { fakeClock.pendingSleepCount == 3 }

        // Step 1: pauseDeviceSettingsWatchers cancels ONLY deviceWatch.
        workspaceSync.pauseDeviceSettingsWatchers()
        await awaitCondition { fakeClock.pendingSleepCount == 2 }
        #expect(!workspaceSync.isDeviceWatchActive(for: "dev-1"))
        #expect(workspaceSync.isSessionWatchActive(for: "dev-1"))
        #expect(workspaceSync.isCacheSaveActive(for: "dev-1"))
        #expect(devScope.isLive)

        // Step 2: pauseAllWatchLoopsForBackground cancels sessionWatch too, preserving cacheSave.
        workspaceSync.pauseAllWatchLoopsForBackground()
        await sessionCancelled.wait()
        await awaitCondition { fakeClock.pendingSleepCount == 1 }
        #expect(!workspaceSync.isSessionWatchActive(for: "dev-1"))
        #expect(workspaceSync.isCacheSaveActive(for: "dev-1"))
        #expect(devScope.isLive)

        fakeClock.advanceBy(600)
        await cacheFlushed.wait()
        await awaitCondition { fakeClock.pendingSleepCount == 0 }

        // Step 3: Cloud -> Direct LAN route switch recycles devScope and cancels queued cacheSave.
        let cacheCancelledOnSwitch = SyncTestSignal()
        slots.cacheSave.replace(under: devScope, name: "cache-save:dev-1") { s in
            do { try await fakeClock.sleep(ms: 600, scope: s) } catch { cacheCancelledOnSwitch.signal() }
        }
        await awaitCondition { fakeClock.pendingSleepCount == 1 }

        deviceTopology.reconcileTopology(
            cloud: [CloudDeviceInput(deviceID: "dev-1", online: true)],
            directLan: [DirectLanDeviceInput(deviceID: "dev-1", reachable: true)],
            relayedLan: []
        )
        await cacheCancelledOnSwitch.wait()
        #expect(devScope.isDisposed)
        #expect(devScope.abortListenerCountForTest == 0)
        #expect(fakeClock.pendingSleepCount == 0)
        #expect(try #require(deviceTopology.deviceScope(for: "dev-1")).isLive)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }
}
