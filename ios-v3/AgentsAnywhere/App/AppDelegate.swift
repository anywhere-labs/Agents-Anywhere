import AAClientCore
import UIKit
import UserNotifications

/// Bridges APNs / JPush remote notification callbacks into `AppKernel` and the UI Stores.
///
/// NOTE: `UNUserNotificationCenterDelegate` callbacks intentionally use the classic Objective-C
/// completion-handler signatures (instead of `nonisolated ... async`) so UIKit's completion handlers
/// are guaranteed to run on the main thread under Swift 6 (`SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor`),
/// preventing `EXC_BREAKPOINT` main-thread assertions when opening notifications.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var kernel: AppKernel?
    weak var navigation: NavigationStore?
    weak var workspace: WorkspaceStore?
    weak var settings: SettingsStore?
    weak var liveActivity: LiveActivityCoordinator?

    private var pendingPushQueue = PendingPushDestinationQueue()
    private var isRequestingPushPermission = false
    private var hasTriggeredRemoteRegistration = false

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // Align native iOS 26 Liquid Glass UISwitch track & thumb with Web v3's monochrome palette
        // without wrapping or intercepting SwiftUI Toggle hit-testing.
        UISwitch.appearance().onTintColor = UIColor { $0.userInterfaceStyle == .dark ? .white : .black }
        UISwitch.appearance().thumbTintColor = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }
        UNUserNotificationCenter.current().delegate = self
        JPushAdapter.shared.onRegistrationID = { [weak self] registrationID in
            Task { @MainActor in
                if let publisher = self?.kernel?.peripherals.notification as? any PushTokenPublishing {
                    publisher.publishPushToken(
                        PushTokenUpdate(provider: .jpush, token: registrationID, environment: nil)
                    )
                } else {
                    await self?.settings?.handleJPushRegistrationID(registrationID)
                }
            }
        }
        JPushAdapter.shared.startIfConfigured(launchOptions: launchOptions)
        return true
    }

    func attach(assembly: AppShellAssembly) {
        self.kernel = assembly.kernel
        self.navigation = assembly.navigation
        self.workspace = assembly.workspace
        self.settings = assembly.settings
        self.liveActivity = assembly.liveActivity
        assembly.settings.onEnsurePushPermissionIfSupported = { [weak self] route in
            self?.ensurePushPermissionIfSupported(activeRoute: route)
        }
        assembly.settings.onEnsureLocalNotificationPermission = { [weak self] in
            self?.ensureLocalNotificationPermissionIfNeeded()
        }
        consumePendingPushDestinationIfReady()
    }

    func consumePendingPushDestinationIfReady() {
        guard let workspace, let navigation else { return }
        let ready = workspace.hasResolvedAuth && workspace.hasActiveWorkspace
        if let dest = pendingPushQueue.consumeIfReady(isWorkspaceReady: ready) {
            navigation.handlePushDestination(dest)
        }
    }

    func clearPendingPushDestination() {
        pendingPushQueue.clear()
    }

    /// Evaluates system notification authorization status once the connected server confirms push support:
    /// - `.notDetermined`: actively prompts the user once and registers for APNs if granted;
    /// - `.authorized` / `.provisional` / `.ephemeral`: silently ensures APNs registration without re-prompting;
    /// - `.denied` or server push disabled: no-op.
    func ensurePushPermissionIfSupported(activeRoute: IosPushRoute) {
        guard let workspace, let settings else { return }
        #if DEBUG
        if DebugLaunch.shouldSkipPushPrompt { return }
        #endif

        let isSignedIn = workspace.isSignedIn
        let pushEnabledByUser = settings.pushEnabledByUser
        let hasRegisteredToken = settings.pushState.registeredToken != nil
        guard isSignedIn, pushEnabledByUser, activeRoute != .disabled else { return }

        UNUserNotificationCenter.current().getNotificationSettings { [weak self] notifSettings in
            let mapped = Self.mapAuthorizationStatus(notifSettings.authorizationStatus)
            DispatchQueue.main.async { [weak self] in
                guard let self, let liveWorkspace = self.workspace, let liveSettings = self.settings else { return }
                let action = PushPermissionPolicy.action(
                    isSignedIn: liveWorkspace.isSignedIn,
                    pushEnabledByUser: liveSettings.pushEnabledByUser,
                    activeRoute: activeRoute,
                    authorizationStatus: mapped
                )
                switch action {
                case .none:
                    break
                case .requestAuthorizationAndRegister:
                    guard !self.isRequestingPushPermission else { return }
                    self.requestPushPermissionsAndRegister()
                case .registerForRemoteNotificationsSilently:
                    guard !self.hasTriggeredRemoteRegistration || !hasRegisteredToken else { return }
                    self.hasTriggeredRemoteRegistration = true
                    UIApplication.shared.registerForRemoteNotifications()
                case .requestLocalAuthorizationOnly:
                    guard !self.isRequestingPushPermission else { return }
                    self.requestLocalNotificationPermissionOnly()
                }
            }
        }
    }

    /// Requests local `UNUserNotificationCenter` permission cleanly in LAN-only / signed-out mode
    /// without calling `registerForRemoteNotifications()`.
    func ensureLocalNotificationPermissionIfNeeded() {
        guard let workspace, let settings else { return }
        #if DEBUG
        if DebugLaunch.shouldSkipPushPrompt { return }
        #endif

        guard workspace.hasActiveWorkspace, settings.pushEnabledByUser else { return }
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] notifSettings in
            let mapped = Self.mapAuthorizationStatus(notifSettings.authorizationStatus)
            DispatchQueue.main.async { [weak self] in
                guard let self, let liveWorkspace = self.workspace, let liveSettings = self.settings else { return }
                let action = PushPermissionPolicy.localAction(
                    isWorkspaceActive: liveWorkspace.hasActiveWorkspace,
                    pushEnabledByUser: liveSettings.pushEnabledByUser,
                    authorizationStatus: mapped
                )
                if action == .requestLocalAuthorizationOnly, !self.isRequestingPushPermission {
                    self.requestLocalNotificationPermissionOnly()
                }
            }
        }
    }

    func requestLocalNotificationPermissionOnly() {
        isRequestingPushPermission = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] _, _ in
            DispatchQueue.main.async { [weak self] in
                self?.isRequestingPushPermission = false
            }
        }
    }

    func requestPushPermissionsAndRegister() {
        isRequestingPushPermission = true
        let shouldRegisterRemote = (workspace?.isSignedIn == true)
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] granted, _ in
            DispatchQueue.main.async { [weak self] in
                self?.isRequestingPushPermission = false
                guard granted, shouldRegisterRemote else { return }
                self?.hasTriggeredRemoteRegistration = true
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        JPushAdapter.shared.registerAPNsDeviceToken(deviceToken)
        Task { @MainActor [weak self] in
            guard let self, let settings = self.settings else { return }
            if let publisher = self.kernel?.peripherals.notification as? any PushTokenPublishing {
                let hex = PushCoordinator.hexToken(from: deviceToken)
                publisher.publishPushToken(
                    PushTokenUpdate(provider: .apns, token: hex, environment: settings.apnsBuildEnvironment)
                )
            } else {
                await settings.handleAPNsDeviceToken(deviceToken)
            }
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Simulator or unsigned builds do not support APNs; no-op without breaking startup.
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let content = notification.request.content
        let userInfo = content.userInfo
        let isPreviewBanner = (userInfo["aa_preview_banner"] as? Bool) == true
        let isLocalDispatched = (userInfo["aa_local_dispatched"] as? Bool) == true
        let parsedDest = PushNotificationDestination.parse(userInfo: userInfo)
        let rawEvent = (parsedDest?.eventType ?? (userInfo["event_type"] as? String) ?? "").lowercased()
        let contentTitle = content.title
        let contentBody = content.body
        nonisolated(unsafe) let finish = completionHandler

        DispatchQueue.main.async { [weak self] in
            if isPreviewBanner {
                let silent = parsedDest?.isSilent == true
                finish(silent ? [.banner, .list] : [.banner, .list, .sound])
                return
            }
            guard let self,
                  let kernel = self.kernel,
                  let workspace = self.workspace,
                  let settings = self.settings
            else {
                let silent = parsedDest?.isSilent == true
                finish(silent ? [.banner, .list, .badge] : [.banner, .list, .sound, .badge])
                return
            }
            guard settings.pushEnabledByUser else {
                finish([])
                return
            }

            // Local notifications dispatched by `NotificationPolicyEngine` have already passed dedup & channel policy;
            // still re-check viewing-target suppression in case the user navigated during the async hop.
            if isLocalDispatched {
                if let dest = parsedDest,
                   settings.isViewingTarget(
                       deviceID: dest.deviceID,
                       sessionID: dest.sessionID,
                       encrypted: dest.encryptedDevice
                   )
                {
                    finish([])
                    return
                }
                let silent = parsedDest?.isSilent == true
                    || !settings.notifySound
                    || (rawEvent == "question" && !settings.notifyQuestionSound)
                finish(silent ? [.banner, .list, .badge] : [.banner, .list, .sound, .badge])
                return
            }

            // Incoming REMOTE APNs / JPush notification: enforce full foreground/background policy,
            // category toggles, collaborator isolation, and shared cross-channel `event_id` deduplication.
            if let parsedEvent = NotificationEventType(rawValue: rawEvent), parsedEvent.isLiveActivityOnly {
                finish([])
                return
            }

            let categoryEnabled: Bool = {
                switch rawEvent {
                case "approval": return settings.notifyOnApproval
                case "question": return settings.notifyOnQuestion
                case "activity": return settings.notifyOnComplete
                case "error": return settings.notifyOnError
                default: return true
                }
            }()
            guard categoryEnabled else {
                finish([])
                return
            }

            if !settings.notifySharedActivity, let dest = parsedDest {
                if !NotificationChannelPolicy.isCollaboratorEventAllowed(
                    actorRole: dest.actorRole,
                    notifySharedActivity: false
                ) {
                    finish([])
                    return
                }
                if workspace.isSharedDevice(dest.deviceID) {
                    finish([])
                    return
                }
                if let sid = dest.sessionID,
                   let matched = workspace.mergedSessions.first(where: { $0.deviceID == dest.deviceID && $0.sessionID == sid }),
                   SessionNotificationPolicy.isSharedActivitySession(
                       isSharedDevice: false,
                       lastActorRole: matched.lastActorRole,
                       lastActorUserID: matched.lastActorUserID,
                       currentUserID: workspace.currentUser?.id
                   )
                {
                    finish([])
                    return
                }
            }

            let viewingTarget: Bool = {
                guard let dest = parsedDest else { return false }
                return settings.isViewingTarget(
                    deviceID: dest.deviceID,
                    sessionID: dest.sessionID,
                    encrypted: dest.encryptedDevice
                )
            }()

            let islandCovering: Bool = {
                guard settings.liveActivitiesEnabled,
                      let liveActivity = self.liveActivity,
                      let dest = parsedDest,
                      ["approval", "question", "activity", "error"].contains(rawEvent)
                else { return false }
                return liveActivity.isCoveringSessionOnIsland(
                    deviceID: dest.deviceID,
                    sessionID: dest.sessionID,
                    encrypted: dest.encryptedDevice
                )
            }()

            let decision = NotificationChannelPolicy.evaluate(ChannelPolicyInput(
                eventType: rawEvent.isEmpty ? "activity" : rawEvent,
                appInForeground: true,
                viewingTargetSession: viewingTarget,
                onlyWhenBackground: settings.notifyOnlyWhenBackground,
                notificationsEnabled: settings.pushEnabledByUser,
                categoryEnabled: categoryEnabled,
                soundEnabled: settings.notifySound && (parsedDest?.isSilent != true),
                questionSoundEnabled: settings.notifyQuestionSound,
                hasActiveLiveActivity: islandCovering,
                liveActivityExpandEnabled: islandCovering && categoryEnabled
            ))

            guard decision.showBanner else {
                // Viewing target conversation, `onlyWhenBackground == true`, disabled category,
                // or already covered by active expanding Live Activity -> suppress banner/sound/list cleanly.
                finish([])
                return
            }

            // Cross-channel dedup against local watch & Live Activity alerts via shared `NotificationEventDedup`.
            if let dest = parsedDest {
                let legacyKey = NotificationEventDedup.makeLegacyKey(
                    deviceID: dest.deviceID,
                    sessionID: dest.sessionID,
                    eventType: rawEvent,
                    title: contentTitle,
                    body: contentBody
                )
                if !kernel.eventDedup.claim(eventID: dest.eventID, legacyKey: legacyKey) {
                    finish([])
                    return
                }
                if (rawEvent == "activity" || rawEvent == "error"),
                   !kernel.eventDedup.claimTurnCompletionBridge(
                       deviceID: dest.deviceID,
                       sessionID: dest.sessionID,
                       eventType: rawEvent
                   )
                {
                    finish([])
                    return
                }
            }

            finish(decision.playSound ? [.banner, .list, .sound, .badge] : [.banner, .list, .badge])
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let dest = PushNotificationDestination.parse(userInfo: response.notification.request.content.userInfo)
        nonisolated(unsafe) let finish = completionHandler

        DispatchQueue.main.async { [weak self] in
            defer { finish() }
            guard let self, let dest else { return }
            let isWorkspaceReady = (self.workspace?.hasResolvedAuth == true && self.workspace?.hasActiveWorkspace == true)
            if let immediate = self.pendingPushQueue.enqueue(dest, isWorkspaceReady: isWorkspaceReady) {
                self.navigation?.handlePushDestination(immediate)
            }
        }
    }

    private nonisolated static func mapAuthorizationStatus(_ status: UNAuthorizationStatus) -> PushPermissionDecisionStatus {
        switch status {
        case .notDetermined:
            return .notDetermined
        case .denied:
            return .denied
        case .authorized:
            return .authorized
        case .provisional:
            return .provisional
        case .ephemeral:
            return .ephemeral
        @unknown default:
            return .denied
        }
    }
}
