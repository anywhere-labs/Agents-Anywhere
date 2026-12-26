// iOS platform extension for pure Core `AAClientCore.ConversationStore`:
// - Strongly-typed `observedConversation: ConversationModel?` wrapper.
// - ActivityKit Live Activity synchronization callback bridging Core `NotificationPolicyEngine`
//   and `LiveActivityCoordinator`.

import AAClientCore
import Foundation

typealias ConversationStore = AAClientCore.ConversationStore

@MainActor
extension ConversationStore {
    var observedConversation: ConversationModel? {
        get { observedConversationObject as? ConversationModel }
        set { observedConversationObject = newValue }
    }

    /// Invoked exclusively by `IOSNotificationService.syncLiveActivity` after confirming
    /// `liveActivitiesEnabled` and `coordinator.isSupportedBySystem`.
    func performLiveActivityCoordinatorSync(
        liveActivity: LiveActivityCoordinator,
        workspace: WorkspaceStore,
        navigation: NavigationStore,
        settings: SettingsStore,
        explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert]
    ) {
        guard workspace.hasActiveWorkspace, settings.liveActivitiesEnabled else { return }
        let notifEngine = kernel.notificationEngine
        liveActivity.sync(
            enabled: true,
            isSignedIn: workspace.isSignedIn,
            devices: workspace.devices,
            mergedSessions: workspace.mergedSessions,
            currentDestination: navigation.destination,
            observedConversation: observedConversation,
            notifySharedActivity: settings.notifySharedActivity,
            currentUserID: workspace.currentUser?.id,
            alertPreferences: settings.currentLiveActivityAlertPreferences(),
            notifyOnlyWhenBackground: settings.notifyOnlyWhenBackground,
            isLanDirectDevice: { notifEngine.isLanDirectOrLanOnly($0) },
            isSessionManuallyInterrupted: { notifEngine.isSessionManuallyInterrupted(deviceID: $0, sessionID: $1) },
            explicitInteractionAlerts: explicitInteractionAlerts
        )
    }
}
