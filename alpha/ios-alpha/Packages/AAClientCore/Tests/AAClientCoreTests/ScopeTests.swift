import Foundation
import Testing
@testable import AAClientCore

private actor EventLog {
    var items: [String] = []
    func append(_ value: String) { items.append(value) }
    func snapshot() -> [String] { items }
}

private actor CounterBox {
    var value: Int = 0
    var maxSeen: Int = 0
    var lastLabel: String?

    func increment(label: String? = nil) -> Int {
        value += 1
        if value > maxSeen { maxSeen = value }
        if let label { lastLabel = label }
        return value
    }

    func decrement() -> Int {
        value -= 1
        return value
    }

    func snapshot() -> (Int, Int, String?) {
        (value, maxSeen, lastLabel)
    }
}

private struct AuthInfo: Sendable, Equatable { let user: String }
private struct StorageInfo: Sendable, Equatable { let db: String }
private struct ConfigInfo: Sendable, Equatable { let env: String }
private struct TokenInfo: Sendable, Equatable { let v: String }
private struct TestBoom: Error, CustomStringConvertible {
    let description: String
}

private func sleepMs(_ ms: UInt64) async {
    try? await Task.sleep(nanoseconds: ms * 1_000_000)
}

@Suite("CordisLite Swift 6 Conformance")
struct ScopeTests {
    @Test("1. hierarchical cascade tears down grandchildren -> children -> parent LIFO")
    func hierarchicalCascade() async throws {
        let log = EventLog()
        let root = Scope.root("app")
        root.effect { await log.append("root-1") }
        root.effect { await log.append("root-2") }

        let childA = try root.fork("childA")
        childA.effect { await log.append("childA") }

        let childB = try root.fork("childB")
        childB.effect { await log.append("childB") }

        let grand = try childB.fork("grand")
        grand.effect { await log.append("grand") }

        await root.dispose()

        #expect(await log.snapshot() == ["grand", "childB", "childA", "root-2", "root-1"])
        #expect(root.state == .disposed)
        #expect(childA.isDisposed)
        #expect(grand.isDisposed)
    }

    @Test("2. concurrent and repeated dispose() runs cleanups once and awaits completion")
    func concurrentDispose() async {
        let counter = CounterBox()
        let root = Scope.root()
        root.effect {
            _ = await counter.increment()
            await sleepMs(30)
        }

        async let d1: Void = root.dispose()
        async let d2: Void = root.dispose()
        _ = await (d1, d2)
        await root.dispose()

        let (runs, _, _) = await counter.snapshot()
        #expect(runs == 1)
    }

    @Test("3. early manual effect disposal runs once and skips during scope dispose")
    func earlyManualEffectDisposal() async {
        let counter = CounterBox()
        let root = Scope.root()
        let stop = root.effect {
            _ = await counter.increment()
        }
        stop()
        stop()
        await sleepMs(20)
        await root.dispose()

        let (runs, _, _) = await counter.snapshot()
        #expect(runs == 1)
    }

    @Test("4. effect on disposed scope invokes immediately; fork throws ScopeError.disposed")
    func zeroLeakOnDisposedScope() async {
        let root = Scope.root()
        await root.dispose()

        let log = EventLog()
        root.effect { await log.append("cleaned") }
        await sleepMs(20)
        #expect(await log.snapshot() == ["cleaned"])

        #expect(throws: ScopeError.self) {
            _ = try root.fork("late")
        }
    }

    @Test("5. dispose cancels launched tasks, fires onAbort, and drains active task() before effects")
    func cancellationAndTaskDrain() async throws {
        let log = EventLog()
        let root = Scope.root()
        root.onAbort {
            Task { await log.append("aborted") }
        }
        try root.launch {
            do {
                try await Task.sleep(nanoseconds: 10_000_000_000)
            } catch {
                await log.append("task-cancelled")
            }
        }
        root.effect { await log.append("effect") }

        let tracked = Task {
            try await root.task {
                await sleepMs(35)
                #expect(root.isDisposed)
                await log.append("tracked-end")
                return 42
            }
        }

        await sleepMs(10)
        await root.dispose()

        #expect(try await tracked.value == 42)
        let events = await log.snapshot()
        #expect(events.contains("task-cancelled"))
        #expect(events.contains("tracked-end"))
        #expect(events.last == "effect")
    }

    @Test("6. ServiceKeys with identical diagnostic names do not collide")
    func serviceKeyIdentity() async throws {
        let root = Scope.root()
        let keyA = ServiceKey<AuthInfo>("auth")
        let keyB = ServiceKey<AuthInfo>("auth")
        try root.provide(keyA, AuthInfo(user: "a"))
        try root.provide(keyB, AuthInfo(user: "b"))

        #expect(root.get(keyA) == AuthInfo(user: "a"))
        #expect(root.inject(keyA) == AuthInfo(user: "a"))
        #expect(root.get(keyB) == AuthInfo(user: "b"))
        #expect(throws: ScopeError.self) {
            _ = try root.require(ServiceKey<AuthInfo>("auth"))
        }
        await root.dispose()
    }

    @Test("7. whenReady mounts immediately if present and waits for late multi-key arrival")
    func whenReadyPresentAndLate() async throws {
        let root = Scope.root()
        let keyA = ServiceKey<AuthInfo>("A")
        let keyB = ServiceKey<StorageInfo>("B")
        let log = EventLog()

        try root.provide(keyA, AuthInfo(user: "a1"))
        try root.whenReady(keyA) { _, a in await log.append("single:\(a.user)") }
        try root.whenReady(keyA, keyB) { _, a, b in await log.append("pair:\(a.user)+\(b.db)") }
        await root.settle()
        #expect(await log.snapshot() == ["single:a1"])

        try root.provide(keyB, StorageInfo(db: "b1"))
        await root.settle()
        #expect(await log.snapshot() == ["single:a1", "pair:a1+b1"])
        await root.dispose()
    }

    @Test("8. dynamic withdrawal disposes sub-scope and re-provision mounts fresh sub-scope")
    func withdrawalAndReprovision() async throws {
        let root = Scope.root()
        let authKey = ServiceKey<AuthInfo>("auth")
        let log = EventLog()

        try root.whenReady(authKey) { sub, auth in
            await log.append("mount:\(auth.user)")
            sub.effect { await log.append("dispose:\(auth.user)") }
        }

        let revoke1 = try root.provide(authKey, AuthInfo(user: "alice"))
        await root.settle()
        await revoke1()
        try root.provide(authKey, AuthInfo(user: "bob"))
        await root.settle()
        await root.dispose()

        #expect(await log.snapshot() == ["mount:alice", "dispose:alice", "mount:bob", "dispose:bob"])
    }

    @Test("9. transitive reverse-dependency teardown disposes Tunnel -> Account -> Storage")
    func transitiveReverseTeardown() async throws {
        let root = Scope.root()
        let storageKey = ServiceKey<StorageInfo>("storage")
        let accountKey = ServiceKey<AuthInfo>("account")
        let log = EventLog()

        // Register Tunnel BEFORE Account
        try root.whenReady(accountKey) { tunnelScope, acct in
            await log.append("mount:tunnel(\(acct.user))")
            tunnelScope.effect {
                await sleepMs(15)
                await log.append("dispose:tunnel")
            }
        }
        try root.whenReady(storageKey) { acctScope, storage in
            await log.append("mount:account(\(storage.db))")
            acctScope.effect {
                await sleepMs(15)
                await log.append("dispose:account")
            }
            try acctScope.provideToParent(accountKey, AuthInfo(user: "u1"))
        }

        root.effect { await log.append("dispose:storage") }
        try root.provide(storageKey, StorageInfo(db: "sqlite"))
        await root.settle()
        await root.settle()

        await root.dispose()
        #expect(
            await log.snapshot() == [
                "mount:account(sqlite)",
                "mount:tunnel(u1)",
                "dispose:tunnel",
                "dispose:account",
                "dispose:storage",
            ]
        )
    }

    @Test("10. lexical shadowing overrides parent for descendants and falls back on revoke")
    func lexicalShadowing() async throws {
        let root = Scope.root()
        let configKey = ServiceKey<ConfigInfo>("config")
        let child = try root.fork("child")
        let log = EventLog()

        try root.provide(configKey, ConfigInfo(env: "global"))
        try child.whenReady(configKey) { sub, cfg in
            await log.append("mount:\(cfg.env)")
            sub.effect { await log.append("dispose:\(cfg.env)") }
        }
        await root.settle()
        #expect(root.get(configKey)?.env == "global")
        #expect(child.get(configKey)?.env == "global")

        let revokeLocal = try child.provide(configKey, ConfigInfo(env: "local"))
        await root.settle()
        #expect(root.get(configKey)?.env == "global")
        #expect(child.get(configKey)?.env == "local")

        await revokeLocal()
        await root.settle()
        #expect(child.get(configKey)?.env == "global")

        await root.dispose()
        #expect(
            await log.snapshot() == [
                "mount:global",
                "dispose:global",
                "mount:local",
                "dispose:local",
                "mount:global",
                "dispose:global",
            ]
        )
    }

    @Test("11. error isolation and failed setup rollback")
    func errorIsolationAndRollback() async throws {
        let errors = EventLog()
        let log = EventLog()
        let root = Scope.root("app") { err, ctx in
            Task { await errors.append("\(ctx):\(err)") }
        }
        let keyA = ServiceKey<AuthInfo>("a")

        try root.whenReady(keyA) { sub, _ in
            sub.effect { await log.append("partial-rollback") }
            throw TestBoom(description: "boom-setup")
        }
        try root.whenReady(keyA) { sub, _ in
            await log.append("sibling-mounted")
            sub.effect { await log.append("sibling-disposed") }
        }

        try root.provide(keyA, AuthInfo(user: "ok"))
        await root.settle()

        root.effect { await log.append("effect-1") }
        root.effect {
            await log.append("effect-2-throws")
            throw TestBoom(description: "boom-effect")
        }

        await root.dispose()
        await sleepMs(15)

        let events = await log.snapshot()
        let errEvents = await errors.snapshot()
        #expect(events.contains("partial-rollback"))
        #expect(events.contains("sibling-mounted"))
        #expect(events.contains("sibling-disposed"))
        #expect(events.firstIndex(of: "effect-2-throws")! < events.firstIndex(of: "effect-1")!)
        #expect(errEvents.contains { $0.contains("boom-setup") })
        #expect(errEvents.contains { $0.contains("boom-effect") })
    }

    @Test("12. rapid provide/revoke/provide serializes transitions and settles on final value")
    func rapidProvideRevokeRace() async throws {
        let root = Scope.root()
        let tokenKey = ServiceKey<TokenInfo>("token")
        let counter = CounterBox()

        try root.whenReady(tokenKey) { sub, tok in
            _ = await counter.increment(label: tok.v)
            sub.effect {
                await sleepMs(20)
                _ = await counter.decrement()
            }
        }

        let r1 = try root.provide(tokenKey, TokenInfo(v: "v1"))
        await sleepMs(10)
        async let p1: Void = r1()
        let r2 = try root.provide(tokenKey, TokenInfo(v: "v2"))
        async let p2: Void = r2()
        try root.provide(tokenKey, TokenInfo(v: "v3"))

        _ = await (p1, p2)
        await root.settle()

        let (active, maxSeen, last) = await counter.snapshot()
        #expect(maxSeen == 1)
        #expect(active == 1)
        #expect(last == "v3")

        await root.dispose()
        let (finalActive, _, _) = await counter.snapshot()
        #expect(finalActive == 0)
    }

    @Test("13. disposeAsync() synchronously propagates isDisposed and abort to descendants and coalesces with dispose()")
    func syncDisposeAsyncPropagation() async throws {
        let root = Scope.root("app")
        let account = try root.fork("account")
        let conv = try account.fork("conversation")
        let counter = CounterBox()
        let abortFired = CounterBox()

        conv.onAbort {
            Task { _ = await abortFired.increment() }
        }
        conv.effect {
            _ = await counter.increment()
            await sleepMs(25)
        }

        let handle = account.disposeAsync()
        // Synchronously visible BEFORE awaiting teardown!
        #expect(account.isDisposed)
        #expect(conv.isDisposed)
        #expect(conv.state == .disposing)
        #expect(throws: ScopeError.self) {
            _ = try conv.fork("late")
        }

        async let concurrent: Void = account.dispose()
        await handle.value
        await concurrent

        let (runs, _, _) = await counter.snapshot()
        let (aborts, _, _) = await abortFired.snapshot()
        #expect(runs == 1)
        #expect(aborts == 1)
        #expect(account.state == .disposed)
        #expect(conv.state == .disposed)
        await root.dispose()
    }

    @Test("14. runCancellable throws CancellationError when non-cooperative operation returns a value after scope dispose")
    func runCancellableRejectsNonCooperativeReturnAfterDispose() async throws {
        let root = Scope.root("run-cancellable-noncoop")
        let child = try root.fork("child")
        let started = AsyncGate()
        let release = AsyncGate()

        let task = Task<String, Error> {
            try await child.runCancellable {
                await started.open()
                // Deliberately ignore Task cancellation (non-cooperative underlying call) and return a value.
                await release.wait()
                return "stale-value-must-never-escape"
            }
        }

        await started.wait()
        await child.dispose()
        await release.open()

        do {
            let escaped = try await task.value
            Issue.record("runCancellable must not return '\(escaped)' to a disposed Scope")
        } catch is CancellationError {
            // Expected
        }
        #expect(child.abortListenerCountForTest == 0)
        await root.dispose()
    }

    @Test("15. scheduleCleanup executes reliably during/after disposal and early deallocation with zero latch leaks")
    func scheduleCleanupReliabilityAndLatchCleanup() async throws {
        // Case A: Live scope drains tracked scheduleCleanup during dispose and clears latches to 0.
        let root = Scope.root("cleanup-live")
        let cleanupGate = AsyncGate()
        let cleanupStarted = AsyncGate()
        let liveRuns = CounterBox()

        root.scheduleCleanup {
            await cleanupStarted.open()
            await cleanupGate.wait()
            _ = await liveRuns.increment()
        }
        await cleanupStarted.wait()
        #expect(root.activeTaskLatchCountForTest == 1)

        let disposeTask = root.disposeAsync()
        await cleanupGate.open()
        await disposeTask.value
        #expect(root.activeTaskLatchCountForTest == 0)
        let (liveCount, _, _) = await liveRuns.snapshot()
        #expect(liveCount == 1)

        // Case B: scheduleCleanup on an already-disposed scope whose strong reference is dropped immediately
        // MUST still execute cleanup reliably (never skipped by `[weak self]` deallocation).
        let disposedDone = AsyncGate()
        let disposedRuns = CounterBox()
        do {
            let ephemeral = Scope.root("ephemeral-disposed")
            await ephemeral.dispose()
            ephemeral.scheduleCleanup {
                _ = await disposedRuns.increment()
                await disposedDone.open()
            }
        }
        await disposedDone.wait()
        let (disposedCount, _, _) = await disposedRuns.snapshot()
        #expect(disposedCount == 1)
    }
}

private actor AsyncGate {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func open() {
        guard !isOpen else { return }
        isOpen = true
        let pending = waiters
        waiters.removeAll()
        for w in pending { w.resume() }
    }

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiters.append($0) }
    }
}
