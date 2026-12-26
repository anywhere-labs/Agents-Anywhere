// Deterministic concurrency & actor-reentrancy regression tests for P2-2:
// `LiveActivityPushToStartCoordinator` must serialize remote mutations so a stale in-flight PUT
// can never outlive a subsequent disable / sign-out DELETE or leave the server registered.

import Foundation
import Testing
@testable import AAClientCore

private actor MockGatedPushToStartRegistrar: LiveActivityPushToStartRegistrar {
    var clientIDValue = "ios-client-1"
    var serverRegisteredPayload: PutLiveActivityStartTokenRequest?
    var operationLog: [String] = []
    var activeRemoteOps: Int = 0
    var maxConcurrentRemoteOps: Int = 0

    // Optional gate for the next PUT call.
    private var gateNextPut = false
    private var putEnteredWaiter: CheckedContinuation<Void, Never>?
    private var putEnteredCount = 0
    private var suspendedPutResume: CheckedContinuation<Result<Bool, Error>, Never>?

    // Optional gate for the next DELETE call.
    private var gateNextDelete = false
    private var deleteEnteredWaiter: CheckedContinuation<Void, Never>?
    private var deleteEnteredCount = 0
    private var suspendedDeleteResume: CheckedContinuation<Result<Void, Error>, Never>?

    // Optional error to throw on the next DELETE call.
    private var nextDeleteError: Error?

    func armPutGate() {
        gateNextPut = true
    }

    func armDeleteGate() {
        gateNextDelete = true
    }

    func setNextDeleteError(_ error: Error?) {
        nextDeleteError = error
    }

    func waitUntilPutEntered(count target: Int = 1) async {
        if putEnteredCount >= target { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if putEnteredCount >= target {
                cont.resume()
            } else {
                putEnteredWaiter = cont
            }
        }
    }

    func waitUntilDeleteEntered(count target: Int = 1) async {
        if deleteEnteredCount >= target { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if deleteEnteredCount >= target {
                cont.resume()
            } else {
                deleteEnteredWaiter = cont
            }
        }
    }

    func releasePut(result: Result<Bool, Error> = .success(true)) {
        let cont = suspendedPutResume
        suspendedPutResume = nil
        cont?.resume(returning: result)
    }

    func releaseDelete(result: Result<Void, Error> = .success(())) {
        let cont = suspendedDeleteResume
        suspendedDeleteResume = nil
        cont?.resume(returning: result)
    }

    func clientID() async throws -> String {
        clientIDValue
    }

    func putPushToStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> Bool {
        activeRemoteOps += 1
        maxConcurrentRemoteOps = max(maxConcurrentRemoteOps, activeRemoteOps)
        defer { activeRemoteOps -= 1 }

        putEnteredCount += 1
        if let waiter = putEnteredWaiter {
            putEnteredWaiter = nil
            waiter.resume()
        }

        let outcome: Result<Bool, Error>
        if gateNextPut {
            gateNextPut = false
            outcome = await withCheckedContinuation { cont in
                suspendedPutResume = cont
            }
        } else {
            outcome = .success(true)
        }

        switch outcome {
        case .success(let supported):
            operationLog.append("PUT(\(payload.pushToStartToken))")
            if supported {
                serverRegisteredPayload = payload
            }
            return supported
        case .failure(let error):
            // Simulate an ambiguous network failure (e.g., timeout AFTER server already committed PUT).
            operationLog.append("PUT_ERR_COMMITTED(\(payload.pushToStartToken))")
            serverRegisteredPayload = payload
            throw error
        }
    }

    func deletePushToStartToken(clientID: String) async throws {
        activeRemoteOps += 1
        maxConcurrentRemoteOps = max(maxConcurrentRemoteOps, activeRemoteOps)
        defer { activeRemoteOps -= 1 }

        deleteEnteredCount += 1
        if let waiter = deleteEnteredWaiter {
            deleteEnteredWaiter = nil
            waiter.resume()
        }

        if gateNextDelete {
            gateNextDelete = false
            let outcome: Result<Void, Error> = await withCheckedContinuation { cont in
                suspendedDeleteResume = cont
            }
            if case .failure(let err) = outcome {
                throw err
            }
        }

        if let err = nextDeleteError {
            nextDeleteError = nil
            operationLog.append("DELETE_ERR(\(clientID))")
            throw err
        }

        operationLog.append("DELETE(\(clientID))")
        serverRegisteredPayload = nil
    }

    func deleteLiveActivityToken(
        activityID: String,
        dismissed: Bool,
        deviceID: String?,
        sessionID: String?
    ) async throws {}
}

@Suite("P2-2: LiveActivityPushToStartCoordinator Actor Reentrancy & Serialization", .serialized)
struct LiveActivityPushToStartConcurrencyTests {

    private func makeInput(
        isSignedIn: Bool = true,
        liveActivitiesEnabled: Bool = true,
        pushToStartEnabled: Bool = true,
        serverSupportsPushToStart: Bool = true,
        accountID: String? = "acct-1"
    ) -> LiveActivityPushToStartSyncInput {
        LiveActivityPushToStartSyncInput(
            isSignedIn: isSignedIn,
            liveActivitiesEnabled: liveActivitiesEnabled,
            pushToStartEnabled: pushToStartEnabled,
            serverSupportsPushToStart: serverSupportsPushToStart,
            apnsEnvironment: "sandbox",
            alertPreferences: LiveActivityAlertPreferences(),
            accountID: accountID
        )
    }

    private func waitUntilDesiredRevision(
        _ coordinator: LiveActivityPushToStartCoordinator,
        reaches target: UInt64
    ) async {
        while await coordinator.currentDesiredRevision < target {
            await Task.yield()
        }
    }

    @Test("Suspended PUT followed by toggle OFF serializes DELETE after PUT and leaves server UNREGISTERED")
    func suspendedPutThenToggleOffEndsUnregistered() async {
        let registrar = MockGatedPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
        _ = await coordinator.updateToken("AABBCC11")

        await registrar.armPutGate()
        let enabledInput = makeInput(pushToStartEnabled: true)
        let disabledInput = makeInput(pushToStartEnabled: false)

        let putTask = Task { await coordinator.sync(input: enabledInput) }
        await registrar.waitUntilPutEntered(count: 1)
        let revAfterPutStart = await coordinator.currentDesiredRevision

        // Toggle OFF while PUT is suspended in flight and wait until coordinator has recorded it.
        let offTask = Task { await coordinator.sync(input: disabledInput) }
        await waitUntilDesiredRevision(coordinator, reaches: revAfterPutStart + 1)

        // DELETE must NOT race ahead while PUT is still suspended.
        #expect(await registrar.operationLog.isEmpty)

        // Release PUT; coordinator must follow up with DELETE and converge to UNREGISTERED.
        await registrar.releasePut(result: .success(true))
        let putState = await putTask.value
        let offState = await offTask.value

        #expect(putState.registeredPayload == nil)
        #expect(offState.registeredPayload == nil)
        #expect(await coordinator.state.registeredPayload == nil)
        #expect(await registrar.serverRegisteredPayload == nil)
        #expect(await registrar.operationLog == ["PUT(aabbcc11)", "DELETE(ios-client-1)"])
        #expect(await registrar.maxConcurrentRemoteOps == 1)
    }

    @Test("Suspended PUT followed by handleSignOut waits for PUT then DELETE before returning")
    func suspendedPutThenSignOutEndsUnregisteredAndSerializesBeforeReturn() async {
        let registrar = MockGatedPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
        _ = await coordinator.updateToken("AABBCC11")

        await registrar.armPutGate()
        await registrar.armDeleteGate()

        let putTask = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
        await registrar.waitUntilPutEntered(count: 1)
        let revAfterPutStart = await coordinator.currentDesiredRevision

        actor CompletionFlag {
            var completed = false
            func markDone() { completed = true }
        }
        let signOutFlag = CompletionFlag()
        let signOutTask = Task {
            await coordinator.handleSignOut()
            await signOutFlag.markDone()
        }
        await waitUntilDesiredRevision(coordinator, reaches: revAfterPutStart + 1)

        // Release PUT -> coordinator must now enter DELETE while signOutTask is STILL awaiting!
        await registrar.releasePut(result: .success(true))
        await registrar.waitUntilDeleteEntered(count: 1)
        #expect(await signOutFlag.completed == false)

        // Release DELETE -> handleSignOut completes with server strictly UNREGISTERED.
        await registrar.releaseDelete(result: .success(()))
        _ = await putTask.value
        await signOutTask.value

        #expect(await signOutFlag.completed == true)
        #expect(await coordinator.state.registeredPayload == nil)
        #expect(await registrar.serverRegisteredPayload == nil)
        #expect(await registrar.operationLog == ["PUT(aabbcc11)", "DELETE(ios-client-1)"])
        #expect(await registrar.maxConcurrentRemoteOps == 1)
    }

    @Test("Suspended PUT followed by sync(isSignedIn: false) revokes remote token cleanly")
    func suspendedPutThenSignedOutSyncRevokesRemote() async {
        let registrar = MockGatedPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
        _ = await coordinator.updateToken("AABBCC11")

        await registrar.armPutGate()
        let putTask = Task { await coordinator.sync(input: makeInput(isSignedIn: true)) }
        await registrar.waitUntilPutEntered(count: 1)
        let revAfterPutStart = await coordinator.currentDesiredRevision

        let signedOutTask = Task { await coordinator.sync(input: makeInput(isSignedIn: false)) }
        await waitUntilDesiredRevision(coordinator, reaches: revAfterPutStart + 1)
        await registrar.releasePut(result: .success(true))

        _ = await putTask.value
        let finalState = await signedOutTask.value

        #expect(finalState.registeredPayload == nil)
        #expect(finalState.lastError == nil)
        #expect(await registrar.serverRegisteredPayload == nil)
        #expect(await registrar.operationLog == ["PUT(aabbcc11)", "DELETE(ios-client-1)"])
    }

    @Test("Rapid OFF -> ON -> OFF and ON -> OFF -> ON -> OFF toggling converges cleanly")
    func rapidTogglingConvergesCleanly() async {
        // Variant A: starting from REGISTERED, rapid OFF -> ON -> OFF while DELETE is suspended.
        do {
            let registrar = MockGatedPushToStartRegistrar()
            let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
            _ = await coordinator.updateToken("AABBCC11")
            _ = await coordinator.sync(input: makeInput(pushToStartEnabled: true))
            #expect(await registrar.serverRegisteredPayload != nil)

            await registrar.armDeleteGate()
            let off1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
            await registrar.waitUntilDeleteEntered(count: 1)
            let revAfterOff1 = await coordinator.currentDesiredRevision

            // Queue ON then OFF deterministically while DELETE is still in flight.
            let on1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOff1 + 1)
            let off2 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOff1 + 2)

            await registrar.releaseDelete(result: .success(()))
            _ = await off1.value
            _ = await on1.value
            let finalState = await off2.value

            #expect(finalState.registeredPayload == nil)
            #expect(await coordinator.state.registeredPayload == nil)
            #expect(await registrar.serverRegisteredPayload == nil)
            #expect(await registrar.operationLog == ["PUT(aabbcc11)", "DELETE(ios-client-1)"])
            #expect(await registrar.maxConcurrentRemoteOps == 1)
        }

        // Variant B: starting from UNREGISTERED, rapid ON -> OFF -> ON -> OFF while initial PUT is suspended.
        do {
            let registrar = MockGatedPushToStartRegistrar()
            let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
            _ = await coordinator.updateToken("DDEEFF22")

            await registrar.armPutGate()
            let on1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
            await registrar.waitUntilPutEntered(count: 1)
            let revAfterOn1 = await coordinator.currentDesiredRevision

            let off1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOn1 + 1)
            let on2 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOn1 + 2)
            let off2 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOn1 + 3)

            await registrar.releasePut(result: .success(true))
            _ = await on1.value
            _ = await off1.value
            _ = await on2.value
            let finalState = await off2.value

            #expect(finalState.registeredPayload == nil)
            #expect(await coordinator.state.registeredPayload == nil)
            #expect(await registrar.serverRegisteredPayload == nil)
            #expect(await registrar.operationLog == ["PUT(ddeeff22)", "DELETE(ios-client-1)"])
            #expect(await registrar.maxConcurrentRemoteOps == 1)
        }

        // Variant C: starting from REGISTERED, OFF -> ON while DELETE is suspended ends REGISTERED.
        do {
            let registrar = MockGatedPushToStartRegistrar()
            let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
            _ = await coordinator.updateToken("11223344")
            _ = await coordinator.sync(input: makeInput(pushToStartEnabled: true))

            await registrar.armDeleteGate()
            let off1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
            await registrar.waitUntilDeleteEntered(count: 1)
            let revAfterOff1 = await coordinator.currentDesiredRevision

            let on1 = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
            await waitUntilDesiredRevision(coordinator, reaches: revAfterOff1 + 1)

            await registrar.releaseDelete(result: .success(()))
            _ = await off1.value
            let finalState = await on1.value

            #expect(finalState.registeredPayload?.pushToStartToken == "11223344")
            #expect(await registrar.serverRegisteredPayload?.pushToStartToken == "11223344")
            #expect(await registrar.operationLog == ["PUT(11223344)", "DELETE(ios-client-1)", "PUT(11223344)"])
            #expect(await registrar.maxConcurrentRemoteOps == 1)
        }
    }

    @Test("Out-of-order sequence after sign-out is ignored and account switch re-registers new account")
    func sequenceOrderingAndAccountSwitch() async {
        let registrar = MockGatedPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
        _ = await coordinator.updateToken("AABBCC11")

        // Account A registers at seq 1, then signs out at seq 2.
        _ = await coordinator.sync(input: makeInput(accountID: "acct-a"), sequence: 1)
        #expect(await registrar.serverRegisteredPayload != nil)

        await coordinator.handleSignOut(sequence: 2)
        #expect(await registrar.serverRegisteredPayload == nil)
        #expect(await coordinator.state.registeredPayload == nil)

        // A stale pre-sign-out sync with seq 1 arriving late MUST be ignored.
        let staleResult = await coordinator.sync(input: makeInput(accountID: "acct-a"), sequence: 1)
        #expect(staleResult.registeredPayload == nil)
        #expect(await registrar.serverRegisteredPayload == nil)

        // Account B signs in at seq 3 -> registers cleanly.
        let acctBState = await coordinator.sync(input: makeInput(accountID: "acct-b"), sequence: 3)
        #expect(acctBState.registeredPayload?.pushToStartToken == "aabbcc11")
        #expect(await registrar.serverRegisteredPayload != nil)

        // Direct account switch (acct-b -> acct-c) with identical token/prefs MUST still send PUT for acct-c.
        let putCountBefore = await registrar.operationLog.filter { $0.hasPrefix("PUT(") }.count
        _ = await coordinator.sync(input: makeInput(accountID: "acct-c"), sequence: 4)
        let putCountAfter = await registrar.operationLog.filter { $0.hasPrefix("PUT(") }.count
        #expect(putCountAfter == putCountBefore + 1)
    }

    @Test("Ambiguous PUT timeout followed by OFF or caller task cancellation still issues follow-up DELETE")
    func ambiguousPutErrorAndCallerCancellationStillRevoke() async {
        let registrar = MockGatedPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start"), registrar: registrar)
        _ = await coordinator.updateToken("CAFEBABE")

        await registrar.armPutGate()
        let putTask = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: true)) }
        await registrar.waitUntilPutEntered(count: 1)

        // Cancel the original PUT caller's task AND toggle OFF while PUT is suspended.
        let revAfterPutStart = await coordinator.currentDesiredRevision
        putTask.cancel()
        let offTask = Task { await coordinator.sync(input: makeInput(pushToStartEnabled: false)) }
        await waitUntilDesiredRevision(coordinator, reaches: revAfterPutStart + 1)

        // Simulate timeout error even though server received PUT.
        await registrar.releasePut(result: .failure(URLError(.timedOut)))
        _ = await putTask.value
        let offState = await offTask.value

        #expect(offState.registeredPayload == nil)
        #expect(offState.lastError == nil)
        #expect(await coordinator.state.registeredPayload == nil)
        #expect(await registrar.serverRegisteredPayload == nil)
        #expect(await registrar.operationLog == ["PUT_ERR_COMMITTED(cafebabe)", "DELETE(ios-client-1)"])
    }
}
