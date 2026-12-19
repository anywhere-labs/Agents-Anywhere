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

    public init(
        isSignedIn: Bool,
        liveActivitiesEnabled: Bool,
        pushToStartEnabled: Bool,
        serverSupportsPushToStart: Bool,
        apnsEnvironment: String,
        alertPreferences: LiveActivityAlertPreferences
    ) {
        self.isSignedIn = isSignedIn
        self.liveActivitiesEnabled = liveActivitiesEnabled
        self.pushToStartEnabled = pushToStartEnabled
        self.serverSupportsPushToStart = serverSupportsPushToStart
        self.apnsEnvironment = apnsEnvironment
        self.alertPreferences = alertPreferences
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
    private let registrar: any LiveActivityPushToStartRegistrar
    public private(set) var state = LiveActivityPushToStartState()
    private var lastSyncInput: LiveActivityPushToStartSyncInput?

    public init(registrar: any LiveActivityPushToStartRegistrar) {
        self.registrar = registrar
    }

    /// Records a newly issued or rotated Push-to-Start token from `Activity.pushToStartTokenUpdates`.
    @discardableResult
    public func updateToken(_ tokenHex: String?) async -> LiveActivityPushToStartState {
        let cleaned = tokenHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nextToken = (cleaned?.isEmpty == false) ? cleaned : nil
        state.currentToken = nextToken

        if let input = lastSyncInput {
            return await sync(input: input)
        }
        return state
    }

    /// Synchronizes Push-to-Start registration with `server-v3`.
    /// - Registers / updates `PUT /push/live-activity-start-token` whenever enabled, signed in, and supported.
    /// - Revokes `DELETE /push/live-activity-start-token` whenever disabled, signed out, or token cleared.
    /// - Immediately re-uploads whenever ANY preference or token changes, while deduplicating identical payloads.
    @discardableResult
    public func sync(input: LiveActivityPushToStartSyncInput, force: Bool = false) async -> LiveActivityPushToStartState {
        let previousServerSupported = lastSyncInput?.serverSupportsPushToStart ?? false
        if input.serverSupportsPushToStart && !previousServerSupported {
            // Re-enable probe if server config just upgraded.
            state.isServerEndpointUnsupported = false
        }
        lastSyncInput = input

        let shouldBeRegistered = input.isSignedIn
            && input.liveActivitiesEnabled
            && input.pushToStartEnabled
            && input.serverSupportsPushToStart
            && state.currentToken != nil

        if !shouldBeRegistered {
            if state.registeredPayload != nil || (!input.liveActivitiesEnabled || !input.pushToStartEnabled) && input.isSignedIn {
                await revoke(ifSignedIn: input.isSignedIn)
            }
            return state
        }

        if state.isServerEndpointUnsupported && !force {
            return state
        }

        guard let token = state.currentToken else { return state }
        let clientID: String
        do {
            clientID = try await registrar.clientID()
        } catch {
            state.lastError = error.localizedDescription
            return state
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

        if !force, state.registeredPayload == payload {
            state.lastError = nil
            return state
        }

        do {
            let supported = try await registrar.putPushToStartToken(payload)
            if supported {
                state.registeredPayload = payload
                state.isServerEndpointUnsupported = false
                state.lastError = nil
            } else {
                // Legacy server (HTTP 404/405): degrade cleanly without errors.
                state.registeredPayload = nil
                state.isServerEndpointUnsupported = true
                state.lastError = nil
            }
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            state.registeredPayload = nil
            state.isServerEndpointUnsupported = true
            state.lastError = nil
        } catch {
            state.lastError = error.localizedDescription
        }
        return state
    }

    /// Explicitly revokes the Push-to-Start token on sign-out or opt-out.
    public func revoke(ifSignedIn: Bool = true) async {
        let hadRegistration = state.registeredPayload != nil
        state.registeredPayload = nil
        guard ifSignedIn else {
            state.lastError = nil
            return
        }
        guard hadRegistration || !state.isServerEndpointUnsupported else { return }
        do {
            let cid = try await registrar.clientID()
            try await registrar.deletePushToStartToken(clientID: cid)
            state.lastError = nil
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            state.isServerEndpointUnsupported = true
            state.lastError = nil
        } catch {
            state.lastError = error.localizedDescription
        }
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

    /// Clears all state on sign-out after revoking server registration.
    public func handleSignOut() async {
        await revoke(ifSignedIn: true)
        lastSyncInput = nil
        state.registeredPayload = nil
        state.isServerEndpointUnsupported = false
        state.lastError = nil
    }
}
