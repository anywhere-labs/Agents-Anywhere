import Foundation
import Testing
@testable import AAClientCore

private final class ConvTestSignal: @unchecked Sendable {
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

private final class ConvCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var raw = 0
    @discardableResult func increment() -> Int { lock.withLock { raw += 1; return raw } }
    var value: Int { lock.withLock { raw } }
}

private func awaitConvCondition(
    maxIterations: Int = 5_000,
    _ predicate: @Sendable () -> Bool
) async {
    for _ in 0..<maxIterations {
        if predicate() { return }
        await Task.yield()
        try? await Task.sleep(for: .milliseconds(1))
    }
}

/// 0ms deterministic unit tests for Layer 4 `ConversationSyncService`
/// (1:1 mirror of Android `ConversationSyncServiceTest.kt`).
@Suite("ConversationSyncService")
struct ConversationSyncServiceTests {

    @Test("1. openConversation switch atomically disposes previous scope, cancels child slots, and resets phase")
    func openConversationSwitchDisposesOldAndResetsPhase() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        accountSession.rotateAccountScope("cloud:user-1")

        let h1 = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-1"))
        #expect(conversationSync.currentConversation === h1)
        #expect(conversationSync.currentPhase == .live)

        conversationSync.beginManualReconnect(hasExistingSnapshot: true)
        #expect(conversationSync.currentPhase == .reconnecting)
        #expect(conversationSync.awaitingFreshSnapshot)

        let watchCancelled = ConvTestSignal()
        h1.watchSlot.replace(under: h1.scope, name: "watch") { scope in
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                watchCancelled.signal()
            }
        }
        await awaitConvCondition { fakeClock.pendingSleepCount == 1 }

        // Switching to (dev-1, s-2) atomically tears down h1 and resets state machine to .live.
        let h2 = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-2"))
        await watchCancelled.wait()
        await awaitConvCondition { fakeClock.pendingSleepCount == 0 }

        #expect(h1.scope.isDisposed)
        #expect(!h1.isLive)
        #expect(h1.scope.abortListenerCountForTest == 0)
        #expect(conversationSync.currentConversation === h2)
        #expect(h2.sessionID == "s-2")
        #expect(conversationSync.currentPhase == .live)
        #expect(!conversationSync.awaitingFreshSnapshot)

        await appScope.dispose()
        #expect(h2.scope.isDisposed)
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("2. scheduleSyncClear fires at 50ms via FakeClock and cancels cleanly on reconnect or transport drop")
    func scheduleSyncClearFiresAt50msAndCancelsOnReconnectOrDrop() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        accountSession.rotateAccountScope("cloud:user-1")
        _ = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-1"))

        let clearCount = ConvCounter()
        _ = try #require(
            conversationSync.scheduleSyncClear(delayMs: 50) {
                clearCount.increment()
            }
        )
        await awaitConvCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(49)
        await Task.yield()
        #expect(clearCount.value == 0)

        fakeClock.advanceBy(1)
        await awaitConvCondition { clearCount.value == 1 }
        #expect(fakeClock.pendingSleepCount == 0)

        // Mid-delay beginManualReconnect cancels pending sync-clear so it never fires late.
        _ = try #require(
            conversationSync.scheduleSyncClear(delayMs: 50) {
                clearCount.increment()
            }
        )
        await awaitConvCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(25)
        #expect(conversationSync.beginManualReconnect(hasExistingSnapshot: true) == .reconnecting)
        await awaitConvCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(100)
        await Task.yield()
        #expect(clearCount.value == 1)

        // Mid-delay handleTransportDropped also cancels pending sync-clear so it never fires late.
        _ = try #require(
            conversationSync.scheduleSyncClear(delayMs: 50) {
                clearCount.increment()
            }
        )
        await awaitConvCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(25)
        #expect(conversationSync.handleTransportDropped(deviceOnline: true) == .reconnecting)
        await awaitConvCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(100)
        await Task.yield()
        #expect(clearCount.value == 1)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("3. accountScope rotation cascades active conversation teardown with zero abort listener leaks")
    func accountRotationCascadesConversationTeardownZeroLeaks() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        let accountScope = try #require(accountSession.rotateAccountScope("cloud:user-1"))

        let handle = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-1"))
        let clearFired = ConvCounter()
        let watchCancelled = ConvTestSignal()
        let todoCancelled = ConvTestSignal()

        conversationSync.scheduleSyncClear(delayMs: 50) { clearFired.increment() }
        handle.watchSlot.replace(under: handle.scope, name: "watch") { scope in
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                watchCancelled.signal()
            }
        }
        handle.todoWatchSlot.replace(under: handle.scope, name: "todo") { scope in
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                todoCancelled.signal()
            }
        }
        await awaitConvCondition { fakeClock.pendingSleepCount == 3 }

        accountSession.rotateAccountScope("signed_out")
        await watchCancelled.wait()
        await todoCancelled.wait()
        await awaitConvCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(1_000)
        await Task.yield()

        #expect(clearFired.value == 0)
        #expect(handle.scope.isDisposed)
        #expect(conversationSync.currentConversation == nil)
        #expect(conversationSync.currentPhase == .live)
        #expect(handle.scope.abortListenerCountForTest == 0)
        #expect(accountScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("4. multi-window concurrency isolates switches, protects ifMatching close, and cascades all windows on account rotation")
    func multiWindowIsolationIfMatchingAndAccountCascade() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        let accountScope = try #require(accountSession.rotateAccountScope("cloud:user-1"))

        let primaryA = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-A", windowID: "primary"))
        let secondaryB = try #require(conversationSync.openConversation(deviceID: "dev-2", sessionID: "s-B", windowID: "window-2"))
        let sheetC = try #require(conversationSync.openConversation(deviceID: "dev-3", sessionID: "s-C", windowID: "sheet:sub"))
        #expect(conversationSync.activeWindowIDs == Set(["primary", "window-2", "sheet:sub"]))
        #expect(conversationSync.activeConversationCount == 3)

        let primaryACancelled = ConvTestSignal()
        let secondaryBCancelled = ConvTestSignal()
        let sheetCCancelled = ConvTestSignal()
        primaryA.watchSlot.replace(under: primaryA.scope, name: "watch") { scope in
            do { try await fakeClock.sleep(ms: 60_000, scope: scope) } catch { primaryACancelled.signal() }
        }
        secondaryB.watchSlot.replace(under: secondaryB.scope, name: "watch") { scope in
            do { try await fakeClock.sleep(ms: 60_000, scope: scope) } catch { secondaryBCancelled.signal() }
        }
        sheetC.watchSlot.replace(under: sheetC.scope, name: "watch") { scope in
            do { try await fakeClock.sleep(ms: 60_000, scope: scope) } catch { sheetCCancelled.signal() }
        }
        await awaitConvCondition { fakeClock.pendingSleepCount == 3 }

        // Switching primary A -> A2 disposes ONLY primaryA; window-2 & sheet:sub remain live untouched.
        let primaryA2 = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-A2", windowID: "primary"))
        await primaryACancelled.wait()
        await awaitConvCondition { fakeClock.pendingSleepCount == 2 }
        #expect(primaryA.scope.isDisposed)
        #expect(primaryA2.isLive)
        #expect(secondaryB.isLive)
        #expect(sheetC.isLive)

        // Stale closeConversation(ifMatching: primaryA) MUST NOT close primaryA2!
        conversationSync.closeConversation(windowID: "primary", ifMatching: primaryA)
        #expect(conversationSync.conversation(windowID: "primary") === primaryA2)
        #expect(primaryA2.isLive)

        // Independent phase state per window.
        #expect(primaryA2.beginManualReconnect(hasExistingSnapshot: true) == .reconnecting)
        #expect(secondaryB.currentPhase == .live)

        // Rotating accountScope cascades teardown across ALL open windows with zero abort leaks.
        accountSession.rotateAccountScope("cloud:user-2")
        await secondaryBCancelled.wait()
        await sheetCCancelled.wait()
        await awaitConvCondition { fakeClock.pendingSleepCount == 0 }
        #expect(primaryA2.scope.isDisposed)
        #expect(secondaryB.scope.isDisposed)
        #expect(sheetC.scope.isDisposed)
        #expect(conversationSync.activeConversationCount == 0)
        #expect(primaryA2.scope.abortListenerCountForTest == 0)
        #expect(secondaryB.scope.abortListenerCountForTest == 0)
        #expect(sheetC.scope.abortListenerCountForTest == 0)
        #expect(accountScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("5. disposed parent refuses openConversation with zero orphans and late handle callbacks are deterministic no-ops")
    func disposedParentRefusesOpenAndLateCallbacksNoop() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let accountSession = try AccountSessionService.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        let accountScope = try #require(accountSession.rotateAccountScope("cloud:user-1"))

        let handle = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-1"))
        handle.beginManualReconnect(hasExistingSnapshot: true)
        handle.handleStreamOpened(hasExistingSnapshot: true)

        // Dispose accountScope directly -> handle is disposed; late callbacks MUST be strict no-ops.
        await accountScope.dispose()
        #expect(handle.scope.isDisposed)
        #expect(!handle.isLive)
        #expect(handle.currentPhase == .live)
        #expect(!handle.awaitingFreshSnapshot)
        #expect(!handle.handleSnapshotReceived(loadState: "ready"))
        #expect(!handle.handleLoadStateEvent("ready"))
        #expect(handle.beginManualReconnect(hasExistingSnapshot: true) == .live)
        #expect(handle.handleTransportDropped(deviceOnline: true) == .live)
        let lateClearFired = ConvCounter()
        #expect(handle.scheduleSyncClear(delayMs: 50) { lateClearFired.increment() } == nil)
        #expect(fakeClock.pendingSleepCount == 0)
        fakeClock.advanceBy(200)
        await Task.yield()
        #expect(lateClearFired.value == 0)

        // Opening a conversation while accountScope is disposed MUST return nil (never mint Scope.root!).
        #expect(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-orphan") == nil)
        #expect(conversationSync.activeConversationCount == 0)

        // Disposing appScope also refuses openConversation cleanly.
        await appScope.dispose()
        #expect(conversationSync.openConversation(deviceID: "dev-1", sessionID: "s-orphan-2") == nil)
        #expect(appScope.abortListenerCountForTest == 0)
    }
}
