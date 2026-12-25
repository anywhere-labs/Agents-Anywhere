import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private final class RegistrySignal: @unchecked Sendable {
    private let lock = NSLock()
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
            if signaled { return [] }
            signaled = true
            let w = waiters
            waiters.removeAll()
            return w
        }
        for c in toResume {
            c.resume()
        }
    }

    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let alreadyDone: Bool = lock.withLock {
                if signaled { return true }
                waiters.append(continuation)
                return false
            }
            if alreadyDone {
                continuation.resume()
            }
        }
    }
}

private final class ValueLog<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []

    func append(_ value: T) {
        lock.withLock { items.append(value) }
    }

    func snapshot() -> [T] {
        lock.withLock { items }
    }
}

private func suspendUntilCancelled(
    started: RegistrySignal,
    cancelled: RegistrySignal,
    release: RegistrySignal
) async {
    started.signal()
    await withTaskCancellationHandler {
        await release.wait()
    } onCancel: {
        cancelled.signal()
        release.signal()
    }
}

@Suite("ScopedTaskSlot & ScopedKeyedRegistry Lifecycle")
struct ScopedRegistryTests {
    @Test("1. ScopedTaskSlot replaces prior task atomically without old completion clobbering new scope")
    func taskSlotReplaceAndNaturalFinish() async {
        let parent = Scope.root("account")
        let slot = ScopedTaskSlot()

        let firstStarted = RegistrySignal()
        let firstCancelled = RegistrySignal()
        let firstRelease = RegistrySignal()
        let secondStarted = RegistrySignal()
        let secondRelease = RegistrySignal()
        let secondFinished = RegistrySignal()

        let firstScope = slot.replace(under: parent, name: "devices-watch") { _ in
            await suspendUntilCancelled(started: firstStarted, cancelled: firstCancelled, release: firstRelease)
        }
        #expect(firstScope != nil)
        #expect(slot.isActive)
        await firstStarted.wait()

        // Replace with a second task: first must cancel immediately while slot stays bound to second.
        let secondScope = slot.replace(under: parent, name: "devices-watch") { _ in
            secondStarted.signal()
            await secondRelease.wait()
            secondFinished.signal()
        }
        #expect(secondScope != nil)
        #expect(firstScope?.isDisposed == true)
        await firstCancelled.wait()
        await secondStarted.wait()
        #expect(slot.currentScope === secondScope)

        // Allow second task to complete naturally; slot clears and disposes its scope cleanly.
        secondRelease.signal()
        await secondFinished.wait()
        await secondScope?.dispose()
        #expect(!slot.isActive)

        await parent.dispose()
    }

    @Test("2. ScopedKeyedRegistry same-key replacement cancels old key while preserving sibling keys")
    func keyedRegistrySameKeyReplaceAndSiblingPreservation() async {
        let account = Scope.root("account")
        let registry = ScopedKeyedRegistry<String>()

        let d1OldStarted = RegistrySignal()
        let d1OldCancelled = RegistrySignal()
        let d1OldRelease = RegistrySignal()

        let d2Started = RegistrySignal()
        let d2Cancelled = RegistrySignal()
        let d2Release = RegistrySignal()

        let d1NewStarted = RegistrySignal()
        let d1NewCancelled = RegistrySignal()
        let d1NewRelease = RegistrySignal()

        let oldD1 = registry.launch(for: "dev-1", under: account, name: "device:dev-1") { _ in
            await suspendUntilCancelled(started: d1OldStarted, cancelled: d1OldCancelled, release: d1OldRelease)
        }
        let d2Scope = registry.launch(for: "dev-2", under: account, name: "device:dev-2") { _ in
            await suspendUntilCancelled(started: d2Started, cancelled: d2Cancelled, release: d2Release)
        }
        await d1OldStarted.wait()
        await d2Started.wait()
        #expect(registry.activeKeys == Set(["dev-1", "dev-2"]))

        // Replace dev-1 only: old dev-1 cancels immediately, dev-2 remains completely untouched.
        let newD1 = registry.launch(for: "dev-1", under: account, name: "device:dev-1") { _ in
            await suspendUntilCancelled(started: d1NewStarted, cancelled: d1NewCancelled, release: d1NewRelease)
        }
        await d1OldCancelled.wait()
        await d1NewStarted.wait()

        #expect(oldD1?.isDisposed == true)
        #expect(newD1?.isDisposed == false)
        #expect(d2Scope?.isDisposed == false)
        #expect(registry.scope(for: "dev-1") === newD1)
        #expect(registry.scope(for: "dev-2") === d2Scope)

        // Single-key dispose(for:) only tears down dev-2.
        registry.dispose(for: "dev-2")
        await d2Cancelled.wait()
        #expect(d2Scope?.isDisposed == true)
        #expect(registry.activeKeys == Set(["dev-1"]))
        #expect(newD1?.isDisposed == false)

        // Prune keeping empty set clears dev-1.
        registry.prune(keeping: [])
        await d1NewCancelled.wait()
        #expect(registry.count == 0)

        await account.dispose()
    }

    @Test("3. Disposing parent accountScope cascades device, LAN peer, and bridge sub-scopes in one shot")
    func parentAccountScopeCascadesAllSubScopes() async throws {
        let appScope = Scope.root("app")
        let accountScope = try appScope.fork("account:alice")

        let deviceScopes = ScopedKeyedRegistry<String>()
        let lanPeerScopes = ScopedKeyedRegistry<String>()
        let bridgeSlot = ScopedTaskSlot()
        let terminalDisposes = ValueLog<String>()

        let devStarted = RegistrySignal()
        let devCancelled = RegistrySignal()
        let devRelease = RegistrySignal()

        let lanStarted = RegistrySignal()
        let lanCancelled = RegistrySignal()
        let lanRelease = RegistrySignal()

        let rpcStarted = RegistrySignal()
        let rpcCancelled = RegistrySignal()
        let rpcRelease = RegistrySignal()
        let bridgeMessages = ValueLog<NativeToWebMessage>()

        // 1. Device watcher + debounced cache-save child under deviceScope
        let createdDev = deviceScopes.getOrCreate(for: "dev-a", under: accountScope, name: "device:dev-a")
        #expect(createdDev?.created == true)
        let cacheSlot = ScopedTaskSlot()
        let cacheStarted = RegistrySignal()
        let cacheCancelled = RegistrySignal()
        let cacheRelease = RegistrySignal()

        try createdDev!.scope.launch {
            await suspendUntilCancelled(started: devStarted, cancelled: devCancelled, release: devRelease)
        }
        cacheSlot.replace(under: createdDev!.scope, name: "cache-save:dev-a") { _ in
            await suspendUntilCancelled(started: cacheStarted, cancelled: cacheCancelled, release: cacheRelease)
        }

        // 2. LAN peer scope under accountScope
        lanPeerScopes.launch(for: "lan-host", under: accountScope, name: "lan-peer:lan-host") { _ in
            await suspendUntilCancelled(started: lanStarted, cancelled: lanCancelled, release: lanRelease)
        }

        // 3. Bridge dispatcher forked under accountScope
        let bridgeScope = try #require(bridgeSlot.replaceScope(under: accountScope, name: "bridge-main"))
        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { bridgeMessages.append($0) },
            invokeUnary: { _, _, _, _ in
                await suspendUntilCancelled(started: rpcStarted, cancelled: rpcCancelled, release: rpcRelease)
                throw CancellationError()
            },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            proxyHTTP: { _, _, _, _ in ProxiedHTTPResponse(status: 200, headers: [:], body: Data()) },
            onDisposeTerminals: { terminalDisposes.append("detached") }
        )
        dispatcher.handle(.rpcUnary(
            reqID: "r-1",
            deviceID: "dev-a",
            service: "aa.v3.Device",
            method: "info",
            payload: .object([:])
        ))

        await devStarted.wait()
        await cacheStarted.wait()
        await lanStarted.wait()
        await rpcStarted.wait()

        // Single accountScope disposal cascades everything synchronously & cleanly!
        await accountScope.dispose()

        await devCancelled.wait()
        await cacheCancelled.wait()
        await lanCancelled.wait()
        await rpcCancelled.wait()

        #expect(deviceScopes.count == 0)
        #expect(lanPeerScopes.count == 0)
        #expect(!bridgeSlot.isActive)
        #expect(!cacheSlot.isActive)
        #expect(bridgeScope.isDisposed)
        #expect(bridgeMessages.snapshot().isEmpty)
        #expect(terminalDisposes.snapshot() == ["detached"])
        #expect(appScope.isLive)

        await appScope.dispose()
    }

    @Test("4. Late async write-back after accountScope reset is deterministically ignored")
    func staleWriteBackIgnoredAfterScopeDispose() async throws {
        let appScope = Scope.root("app")
        let accountA = try appScope.fork("account:A")
        let writes = ValueLog<String>()

        let inflightEntered = RegistrySignal()
        let resumeInflight = RegistrySignal()
        let inflightDone = RegistrySignal()

        // Simulate an in-flight network request started under account A that resolves AFTER account switch.
        let staleTask = Task {
            inflightEntered.signal()
            await resumeInflight.wait()
            guard !accountA.isDisposed else {
                inflightDone.signal()
                return
            }
            writes.append("stale-from-A")
            inflightDone.signal()
        }

        await inflightEntered.wait()

        // Switch account: dispose A synchronously and fork B.
        accountA.disposeAsync()
        let accountB = try appScope.fork("account:B")
        if !accountB.isDisposed {
            writes.append("fresh-from-B")
        }

        // Now allow the stale network call from A to resume and finish.
        resumeInflight.signal()
        await inflightDone.wait()
        _ = await staleTask.value

        #expect(writes.snapshot() == ["fresh-from-B"])
        await appScope.dispose()
    }

    @Test("5. ScopedTaskSlot replaceScope respects disposed parent vs fallbackToRoot")
    func replaceScopeFallbackBehavior() async {
        let disposedParent = Scope.root("old-account")
        await disposedParent.dispose()

        let slot = ScopedTaskSlot()
        #expect(slot.replaceScope(under: disposedParent, name: "no-fallback", fallbackToRoot: false) == nil)
        #expect(!slot.isActive)

        let fallback = slot.replaceScope(under: disposedParent, name: "with-fallback", fallbackToRoot: true)
        #expect(fallback != nil)
        #expect(fallback?.parent == nil)
        #expect(slot.isActive)

        slot.clear()
        #expect(fallback?.isDisposed == true)
        #expect(!slot.isActive)
    }
}
