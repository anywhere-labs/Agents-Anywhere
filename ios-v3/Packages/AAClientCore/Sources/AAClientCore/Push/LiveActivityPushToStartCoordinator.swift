// Pure, testable iOS 17.2+ ActivityKit Push-to-Start & Live Activity dismissal coordinator.
// Drives `PUT/DELETE /push/live-activity-start-token` and `DELETE /push/live-activity?dismissed=1`
// with automatic token rotation, immediate preference re-sync, sign-out revocation, and graceful
// HTTP 404/405 degradation against older `server-v3` deployments.

import Foundation

public protocol LiveActivityPushToStartRegistrar: Sendable {
    func clientID() async throws -> String
    func putPushToStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> Bool
    func deletePushToStartToken(clientID: String) async throws
    func deleteLiveActivityToken(
        activityID: String,
        dismissed: Bool,
        deviceID: String?,
        sessionID: String?
    ) async throws
}

public struct AuthSessionLiveActivityPushToStartRegistrar: LiveActivityPushToStartRegistrar {
    private let auth: AuthSession

    public init(auth: AuthSession) {
        self.auth = auth
    }

    public func clientID() async throws -> String {
        try await auth.clientID()
    }

    public func putPushToStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> Bool {
        let response = try await auth.putLiveActivityStartToken(payload)
        return response != nil
    }

    public func deletePushToStartToken(clientID: String) async throws {
        _ = try await auth.deleteLiveActivityStartToken(clientID: clientID)
    }

    public func deleteLiveActivityToken(
        activityID: String,
        dismissed: Bool,
        deviceID: String?,
        sessionID: String?
    ) async throws {
        _ = try await auth.deleteLiveActivityToken(
            activityID: activityID,
            dismissed: dismissed,
            deviceID: deviceID,
            sessionID: sessionID
        )
    }
}

public struct LiveActivityPushToStartSyncInput: Equatable, Sendable {
    public var isSignedIn: Bool
    public var liveActivitiesEnabled: Bool
    public var pushToStartEnabled: Bool
    public var serverSupportsPushToStart: Bool
    public var apnsEnvironment: String
    public var alertPreferences: LiveActivityAlertPreferences
    public var accountID: String?

    public init(
        isSignedIn: Bool,
        liveActivitiesEnabled: Bool,
        pushToStartEnabled: Bool,
        serverSupportsPushToStart: Bool,
        apnsEnvironment: String,
        alertPreferences: LiveActivityAlertPreferences,
        accountID: String? = nil
    ) {
        self.isSignedIn = isSignedIn
        self.liveActivitiesEnabled = liveActivitiesEnabled
        self.pushToStartEnabled = pushToStartEnabled
        self.serverSupportsPushToStart = serverSupportsPushToStart
        self.apnsEnvironment = apnsEnvironment
        self.alertPreferences = alertPreferences
        self.accountID = accountID
    }
}

public struct LiveActivityPushToStartState: Equatable, Sendable {
    public var currentToken: String?
    public var registeredPayload: PutLiveActivityStartTokenRequest?
    public var isServerEndpointUnsupported: Bool
    public var lastError: String?

    public init(
        currentToken: String? = nil,
        registeredPayload: PutLiveActivityStartTokenRequest? = nil,
        isServerEndpointUnsupported: Bool = false,
        lastError: String? = nil
    ) {
        self.currentToken = currentToken
        self.registeredPayload = registeredPayload
        self.isServerEndpointUnsupported = isServerEndpointUnsupported
        self.lastError = lastError
    }
}

public actor LiveActivityPushToStartCoordinator {
    private enum DesiredOperation: Equatable {
        case none
        case sync(LiveActivityPushToStartSyncInput)
        case revoke(ifSignedIn: Bool)
        case signOut
    }

    private struct Waiter {
        let id: UInt64
        let targetRevision: UInt64
        let continuation: CheckedContinuation<Void, Never>
    }

    private let registrar: any LiveActivityPushToStartRegistrar
    public private(set) var state = LiveActivityPushToStartState()
    private var lastSyncInput: LiveActivityPushToStartSyncInput?
    private var desiredOperation: DesiredOperation = .none
    private var forceNextPut: Bool = false
    private var highestObservedSequence: UInt64 = 0

    // Tracks server-side registration truth independently of exposed UI state so a late PUT
    // finishing after OFF / sign-out is always followed up with a serialized DELETE.
    private var remoteRegisteredPayload: PutLiveActivityStartTokenRequest?
    private var remoteRegisteredAccountID: String?
    private var lastAttemptedClientID: String?
    private var remoteRegistrationUncertain: Bool = false
    private var didAttemptPutOrUnknownRemote: Bool = true

    // Single-flight serialized reconciliation loop (prevents actor reentrancy races across await).
    private var desiredRevision: UInt64 = 0
    private var settledRevision: UInt64 = 0
    private var reconcileTask: Task<Void, Never>?
    private var nextWaiterID: UInt64 = 1
    private var waiters: [Waiter] = []

    private let ownerScope: Scope

    /// Internal revision counter exposed for deterministic concurrency tests.
    internal var currentDesiredRevision: UInt64 { desiredRevision }

    public init(ownerScope: Scope, registrar: any LiveActivityPushToStartRegistrar) {
        self.registrar = registrar
        self.ownerScope = ownerScope
        _ = ownerScope.effect { [weak self] in
            await self?.cancelAllWaiters()
        }
    }

    /// Records a newly issued or rotated Push-to-Start token from `Activity.pushToStartTokenUpdates`.
    @discardableResult
    public func updateToken(_ tokenHex: String?) async -> LiveActivityPushToStartState {
        let cleaned = tokenHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nextToken = (cleaned?.isEmpty == false) ? cleaned : nil
        state.currentToken = nextToken

        if case .sync = desiredOperation {
            let targetRev = enqueueReconciliation()
            await waitForRevision(targetRev)
        }
        return state
    }

    /// Synchronizes Push-to-Start registration with `server-v3`.
    /// - Registers / updates `PUT /push/live-activity-start-token` whenever enabled, signed in, and supported.
    /// - Revokes `DELETE /push/live-activity-start-token` whenever disabled, signed out, or token cleared.
    /// - Immediately re-uploads whenever ANY preference or token changes, while deduplicating identical payloads.
    /// - Serializes all remote mutations through a coalesced reconciliation loop so a late `PUT` can never
    ///   outlive a subsequent disable or sign-out `DELETE`.
    @discardableResult
    public func sync(
        input: LiveActivityPushToStartSyncInput,
        force: Bool = false,
        sequence: UInt64? = nil
    ) async -> LiveActivityPushToStartState {
        if let sequence {
            if sequence < highestObservedSequence {
                return state
            }
            highestObservedSequence = sequence
        }

        let previousServerSupported = lastSyncInput?.serverSupportsPushToStart ?? false
        let previousAccountID = lastSyncInput?.accountID
        if (input.serverSupportsPushToStart && !previousServerSupported) || input.accountID != previousAccountID {
            // Re-enable probe if server config upgraded or account changed.
            state.isServerEndpointUnsupported = false
            if input.accountID != previousAccountID {
                didAttemptPutOrUnknownRemote = true
            }
        }
        lastSyncInput = input
        desiredOperation = .sync(input)
        if force {
            forceNextPut = true
        }

        let targetRev = enqueueReconciliation()
        await waitForRevision(targetRev)
        return state
    }

    /// Explicitly revokes the Push-to-Start token on sign-out or opt-out.
    public func revoke(ifSignedIn: Bool = true) async {
        desiredOperation = .revoke(ifSignedIn: ifSignedIn)
        forceNextPut = false
        let targetRev = enqueueReconciliation()
        await waitForRevision(targetRev)
    }

    /// Reports a Live Activity termination or user manual swipe-dismissal to `DELETE /push/live-activity`,
    /// attaching `dismissed=1&device_id=...&session_id=...` (strictly omitting `session_id` on E2EE)
    /// so `server-v3` enforces the 10-minute Push-to-Start dismissal cooldown.
    public func reportActivityEnded(
        activityID: String,
        dismissed: Bool,
        deviceID: String?,
        sessionID: String?,
        encrypted: Bool
    ) async {
        let safeSessionID = encrypted ? nil : sessionID
        do {
            try await registrar.deleteLiveActivityToken(
                activityID: activityID,
                dismissed: dismissed,
                deviceID: dismissed ? deviceID : nil,
                sessionID: dismissed ? safeSessionID : nil
            )
        } catch {
            // Best-effort server cleanup; Redis TTL ensures eventual expiry.
        }
    }

    /// Clears all state on sign-out after revoking server registration through the serialized sync loop,
    /// ensuring any in-flight `PUT` completes and is followed by `DELETE` before credentials are cleared.
    public func handleSignOut(sequence: UInt64? = nil) async {
        if let sequence {
            if sequence < highestObservedSequence {
                return
            }
            highestObservedSequence = sequence
        }
        lastSyncInput = nil
        desiredOperation = .signOut
        forceNextPut = false
        let targetRev = enqueueReconciliation()
        await waitForRevision(targetRev)
    }

    // MARK: - Serialized Reconciliation Loop

    private func enqueueReconciliation() -> UInt64 {
        desiredRevision &+= 1
        let target = desiredRevision
        if reconcileTask == nil {
            reconcileTask = try? ownerScope.launch {
                await self.runReconcileLoop()
            }
        }
        return target
    }

    private func waitForRevision(_ targetRevision: UInt64) async {
        if settledRevision >= targetRevision || Task.isCancelled || ownerScope.isDisposed || reconcileTask == nil {
            return
        }
        let waiterID = nextWaiterID
        nextWaiterID &+= 1
        let scope = ownerScope
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if settledRevision >= targetRevision || Task.isCancelled || ownerScope.isDisposed || reconcileTask == nil {
                    continuation.resume()
                } else {
                    waiters.append(Waiter(
                        id: waiterID,
                        targetRevision: targetRevision,
                        continuation: continuation
                    ))
                }
            }
        } onCancel: {
            scope.scheduleCleanup { await self.cancelWaiter(id: waiterID) }
        }
    }

    private func cancelAllWaiters() {
        reconcileTask?.cancel()
        reconcileTask = nil
        let pending = waiters
        waiters.removeAll()
        for waiter in pending {
            waiter.continuation.resume()
        }
    }

    private func cancelWaiter(id: UInt64) {
        guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
        let waiter = waiters.remove(at: idx)
        waiter.continuation.resume()
    }

    private func resumeWaiters(upTo revision: UInt64) {
        guard !waiters.isEmpty else { return }
        var remaining: [Waiter] = []
        remaining.reserveCapacity(waiters.count)
        for waiter in waiters {
            if waiter.targetRevision <= revision {
                waiter.continuation.resume()
            } else {
                remaining.append(waiter)
            }
        }
        waiters = remaining
    }

    private func isLatestDesiredStateEnabled(matchingAccountID: String? = nil) -> Bool {
        guard case .sync(let latest) = desiredOperation else { return false }
        let enabled = latest.isSignedIn
            && latest.liveActivitiesEnabled
            && latest.pushToStartEnabled
            && latest.serverSupportsPushToStart
            && state.currentToken != nil
        guard enabled else { return false }
        if let matchingAccountID {
            return latest.accountID == matchingAccountID
        }
        return true
    }

    private func runReconcileLoop() async {
        while settledRevision < desiredRevision {
            let stepRevision = desiredRevision
            let operation = desiredOperation
            let force = forceNextPut
            forceNextPut = false

            switch operation {
            case .none:
                break

            case .sync(let input):
                await performSyncStep(input: input, force: force, stepRevision: stepRevision)

            case .revoke(let ifSignedIn):
                await performRevokeStep(
                    ifSignedIn: ifSignedIn,
                    isSignOut: false,
                    forceDeleteWhenUnknown: true,
                    allowBestEffortDeleteWhenSignedOut: false,
                    stepRevision: stepRevision
                )

            case .signOut:
                await performRevokeStep(
                    ifSignedIn: true,
                    isSignOut: true,
                    forceDeleteWhenUnknown: true,
                    allowBestEffortDeleteWhenSignedOut: false,
                    stepRevision: stepRevision
                )
                if desiredRevision == stepRevision {
                    lastSyncInput = nil
                    desiredOperation = .none
                    state.registeredPayload = nil
                    state.isServerEndpointUnsupported = false
                    state.lastError = nil
                }
            }

            settledRevision = stepRevision
            resumeWaiters(upTo: settledRevision)
        }
        reconcileTask = nil
        resumeWaiters(upTo: settledRevision)
    }

    private func performSyncStep(
        input: LiveActivityPushToStartSyncInput,
        force: Bool,
        stepRevision: UInt64
    ) async {
        let shouldBeRegistered = input.isSignedIn
            && input.liveActivitiesEnabled
            && input.pushToStartEnabled
            && input.serverSupportsPushToStart
            && state.currentToken != nil

        if !shouldBeRegistered {
            let explicitOptOutWhileSignedIn = input.isSignedIn
                && (!input.liveActivitiesEnabled || !input.pushToStartEnabled)
            let hasKnownOrUncertainRemote = remoteRegisteredPayload != nil || remoteRegistrationUncertain
            if hasKnownOrUncertainRemote || (explicitOptOutWhileSignedIn && didAttemptPutOrUnknownRemote) {
                await performRevokeStep(
                    ifSignedIn: input.isSignedIn,
                    isSignOut: false,
                    forceDeleteWhenUnknown: explicitOptOutWhileSignedIn,
                    allowBestEffortDeleteWhenSignedOut: hasKnownOrUncertainRemote,
                    stepRevision: stepRevision
                )
            } else {
                state.registeredPayload = nil
                if !input.isSignedIn {
                    state.lastError = nil
                }
            }
            return
        }

        if state.isServerEndpointUnsupported && !force {
            return
        }

        guard let token = state.currentToken else { return }
        let clientID: String
        do {
            clientID = try await registrar.clientID()
        } catch {
            if desiredRevision == stepRevision {
                state.lastError = error.localizedDescription
            }
            return
        }

        // Re-check after awaiting `clientID()`: avoid sending a stale PUT if desired state already changed.
        if desiredRevision != stepRevision {
            if force {
                forceNextPut = true
            }
            return
        }

        let prefs = input.alertPreferences
        let payload = PutLiveActivityStartTokenRequest(
            clientID: clientID,
            pushToStartToken: token,
            apnsEnvironment: input.apnsEnvironment,
            enabled: true,
            expandOnProgress: prefs.expandOnProgress,
            expandOnAlerts: prefs.expandOnAlertsAny,
            expandOnApproval: prefs.expandOnApprovalEffective,
            expandOnQuestion: prefs.expandOnQuestionEffective,
            expandOnComplete: prefs.expandOnCompleteEffective,
            expandOnError: prefs.expandOnErrorEffective,
            alertSoundEnabled: prefs.soundEnabled,
            questionSoundEnabled: prefs.questionSoundEnabled,
            notificationsEnabled: prefs.notificationsEnabled
        )

        if !force,
           !remoteRegistrationUncertain,
           remoteRegisteredPayload == payload,
           remoteRegisteredAccountID == input.accountID
        {
            state.registeredPayload = payload
            state.lastError = nil
            return
        }

        // Mark remote state uncertain BEFORE awaiting PUT so even an ambiguous timeout error
        // triggers a follow-up DELETE if the user toggled OFF or signed out mid-flight.
        didAttemptPutOrUnknownRemote = true
        remoteRegistrationUncertain = true
        lastAttemptedClientID = clientID

        do {
            let supported = try await registrar.putPushToStartToken(payload)
            if supported {
                remoteRegisteredPayload = payload
                remoteRegisteredAccountID = input.accountID
                remoteRegistrationUncertain = false
                state.isServerEndpointUnsupported = false
                if desiredRevision == stepRevision {
                    state.registeredPayload = payload
                    state.lastError = nil
                } else if !isLatestDesiredStateEnabled() {
                    // Desired state became disabled/signed-out while PUT was in flight: keep
                    // `remoteRegisteredPayload` so the next loop iteration issues DELETE,
                    // while never exposing the stale registration locally.
                    state.registeredPayload = nil
                }
            } else {
                // Legacy server (HTTP 404/405): degrade cleanly without errors.
                remoteRegisteredPayload = nil
                remoteRegisteredAccountID = nil
                remoteRegistrationUncertain = false
                didAttemptPutOrUnknownRemote = false
                state.registeredPayload = nil
                state.isServerEndpointUnsupported = true
                state.lastError = nil
            }
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            remoteRegisteredPayload = nil
            remoteRegisteredAccountID = nil
            remoteRegistrationUncertain = false
            didAttemptPutOrUnknownRemote = false
            state.registeredPayload = nil
            state.isServerEndpointUnsupported = true
            state.lastError = nil
        } catch {
            if desiredRevision == stepRevision {
                state.lastError = error.localizedDescription
            }
        }
    }

    private func performRevokeStep(
        ifSignedIn: Bool,
        isSignOut: Bool,
        forceDeleteWhenUnknown: Bool,
        allowBestEffortDeleteWhenSignedOut: Bool,
        stepRevision: UInt64
    ) async {
        let hadRemote = remoteRegisteredPayload != nil || remoteRegistrationUncertain
        let knownClientID = remoteRegisteredPayload?.clientID ?? lastAttemptedClientID
        state.registeredPayload = nil

        guard ifSignedIn || allowBestEffortDeleteWhenSignedOut else {
            remoteRegisteredPayload = nil
            remoteRegisteredAccountID = nil
            remoteRegistrationUncertain = false
            lastAttemptedClientID = nil
            didAttemptPutOrUnknownRemote = false
            state.lastError = nil
            return
        }

        let shouldSendDelete = hadRemote
            || (forceDeleteWhenUnknown && didAttemptPutOrUnknownRemote && !state.isServerEndpointUnsupported)
        guard shouldSendDelete else {
            if desiredRevision == stepRevision {
                state.lastError = nil
            }
            return
        }

        do {
            let cid: String
            if let knownClientID {
                cid = knownClientID
            } else {
                cid = try await registrar.clientID()
                if !isSignOut,
                   desiredRevision != stepRevision,
                   isLatestDesiredStateEnabled(matchingAccountID: remoteRegisteredAccountID)
                {
                    return
                }
            }

            try await registrar.deletePushToStartToken(clientID: cid)
            remoteRegisteredPayload = nil
            remoteRegisteredAccountID = nil
            remoteRegistrationUncertain = false
            lastAttemptedClientID = nil
            didAttemptPutOrUnknownRemote = false
            state.registeredPayload = nil
            if desiredRevision == stepRevision {
                state.lastError = nil
            }
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            remoteRegisteredPayload = nil
            remoteRegisteredAccountID = nil
            remoteRegistrationUncertain = false
            lastAttemptedClientID = nil
            didAttemptPutOrUnknownRemote = false
            state.registeredPayload = nil
            state.isServerEndpointUnsupported = true
            state.lastError = nil
        } catch let err as ControlHTTPError where !ifSignedIn && err.isAuthFailure {
            remoteRegisteredPayload = nil
            remoteRegisteredAccountID = nil
            remoteRegistrationUncertain = false
            lastAttemptedClientID = nil
            didAttemptPutOrUnknownRemote = false
            state.registeredPayload = nil
            state.lastError = nil
        } catch {
            if isSignOut {
                remoteRegisteredPayload = nil
                remoteRegisteredAccountID = nil
                remoteRegistrationUncertain = false
                lastAttemptedClientID = nil
                didAttemptPutOrUnknownRemote = true
                state.registeredPayload = nil
                state.lastError = nil
            } else if desiredRevision == stepRevision {
                state.lastError = error.localizedDescription
            }
        }
    }
}
