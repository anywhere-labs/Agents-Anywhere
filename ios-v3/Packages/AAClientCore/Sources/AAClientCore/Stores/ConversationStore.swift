import Foundation
import Observation

/// Pure UI reactive Store owning active conversation observation handles, foreground/background
/// context, active terminal flags, and conversation-level notification / Live Activity forwarders.
///
/// 1:1 symmetric with Android `stores/ConversationStore.kt`.
///
/// Invariants:
/// - Zero business state machines; delegates live conversation streaming to Core
///   `AppKernel.conversationSync` and `AppKernel.notificationEngine`.
/// - Independent `@MainActor @Observable` state so foreground/conversation state transitions
///   never invalidate `NavigationStore` or `SettingsStore`.
/// - Pure Foundation + Observation (zero UIKit/SwiftUI coupling, zero raw `Task {`, zero `Date()`).
@MainActor
@Observable
public final class ConversationStore {
    @ObservationIgnored public let kernel: AppKernel
    @ObservationIgnored public weak var observedConversationObject: AnyObject?

    public var isAppInForeground: Bool {
        didSet { kernel.notificationEngine.setForegroundOverride(isAppInForeground) }
    }
    public var backgroundedAt: Date?
    public var activeDeviceID: String?
    public var activeSessionID: String?
    public var hasActiveTerminals = false

    public init(kernel: AppKernel) {
        self.kernel = kernel
        self.isAppInForeground = kernel.peripherals.appRuntime.snapshot.isForeground
    }

    public func syncViewingConversation(deviceID: String?, sessionID: String?) {
        activeDeviceID = deviceID
        activeSessionID = sessionID
    }

    public func prependSession(
        _ session: AAPSession,
        deviceID: String,
        previewTitle: String? = nil,
        forkedFromSessionID: String? = nil
    ) {
        let item = kernel.workspaceSyncEngine.prependSession(session, deviceID: deviceID, previewTitle: previewTitle)
        seedForkedOrCreatedSession(item, inheritedFrom: forkedFromSessionID)
    }

    public func bumpSessionToFrontOnSend(deviceID: String, sessionID: String, autoReorder: Bool) {
        guard autoReorder else { return }
        kernel.workspaceSyncEngine.bumpSessionToFrontOnSend(deviceID: deviceID, sessionID: sessionID)
    }

    public func markSessionInterrupted(deviceID: String, sessionID: String) {
        kernel.notificationEngine.markSessionInterrupted(deviceID: deviceID, sessionID: sessionID)
    }

    public func clearSessionInterrupted(deviceID: String, sessionID: String) {
        kernel.notificationEngine.clearSessionInterrupted(deviceID: deviceID, sessionID: sessionID)
    }

    public func syncUnreadBadgeCount() {
        kernel.notificationEngine.syncUnreadBadgeCount()
    }

    public func seedObservedSessionStates(_ sessions: [MergedSessionItem], deviceID: String? = nil) {
        kernel.notificationEngine.seedObservedSessionStates(sessions, deviceID: deviceID)
    }

    public func seedForkedOrCreatedSession(_ session: MergedSessionItem, inheritedFrom parentSessionID: String? = nil) {
        kernel.notificationEngine.seedForkedOrCreatedSession(session, inheritedFrom: parentSessionID)
    }

    public func removeObservedSessionState(deviceID: String, sessionID: String) {
        kernel.notificationEngine.removeObservedSessionState(deviceID: deviceID, sessionID: sessionID)
    }

    @discardableResult
    public func evaluateLiveSessionUpsert(deviceID: String, session: MergedSessionItem) -> Bool {
        kernel.notificationEngine.evaluateLiveSessionUpsert(deviceID: deviceID, session: session)
    }

    public func syncLiveActivity(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) {
        kernel.notificationEngine.syncLiveActivity(explicitInteractionAlerts: explicitInteractionAlerts)
    }

    public func syncLiveActivityNow(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) async {
        await kernel.notificationEngine.syncLiveActivityNow(explicitInteractionAlerts: explicitInteractionAlerts)
    }
}
