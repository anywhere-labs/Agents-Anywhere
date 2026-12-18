import AAClientCore
import UIKit
import UserNotifications

/// Bridges APNs / JPush remote notification callbacks into `AppModel`.
///
/// NOTE: `UNUserNotificationCenterDelegate` callbacks intentionally use the classic Objective-C
/// completion-handler signatures (instead of `nonisolated ... async`) so UIKit's completion handlers
/// are guaranteed to run on the main thread under Swift 6 (`SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor`),
/// preventing `EXC_BREAKPOINT` main-thread assertions when opening notifications.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var appModel: AppModel?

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
                await self?.appModel?.handleJPushRegistrationID(registrationID)
            }
        }
        JPushAdapter.shared.startIfConfigured(launchOptions: launchOptions)
        return true
    }

    func attachAppModel(_ model: AppModel) {
        self.appModel = model
        model.onEnsurePushPermissionIfSupported = { [weak self] route in
            self?.ensurePushPermissionIfSupported(activeRoute: route)
        }
        consumePendingPushDestinationIfReady()
    }

    func consumePendingPushDestinationIfReady() {
        guard let model = appModel else { return }
        let ready = model.hasResolvedAuth && model.hasActiveWorkspace
        if let dest = pendingPushQueue.consumeIfReady(isWorkspaceReady: ready) {
            model.handlePushDestination(dest)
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
        guard let model = appModel else { return }
        #if DEBUG
        if DebugLaunch.shouldSkipPushPrompt { return }
        #endif

        let isSignedIn = model.isSignedIn
        let pushEnabledByUser = model.pushEnabledByUser
        let hasRegisteredToken = model.pushState.registeredToken != nil
        guard isSignedIn, pushEnabledByUser, activeRoute != .disabled else { return }

        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let mapped = Self.mapAuthorizationStatus(settings.authorizationStatus)
            DispatchQueue.main.async { [weak self] in
                guard let self, let liveModel = self.appModel else { return }
                let action = PushPermissionPolicy.action(
                    isSignedIn: liveModel.isSignedIn,
                    pushEnabledByUser: liveModel.pushEnabledByUser,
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
                }
            }
        }
    }

    func requestPushPermissionsAndRegister() {
        isRequestingPushPermission = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] granted, _ in
            DispatchQueue.main.async { [weak self] in
                self?.isRequestingPushPermission = false
                guard granted else { return }
                self?.hasTriggeredRemoteRegistration = true
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        JPushAdapter.shared.registerAPNsDeviceToken(deviceToken)
        Task { @MainActor [weak self] in
            await self?.appModel?.handleAPNsDeviceToken(deviceToken)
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
        let userInfo = notification.request.content.userInfo
        let isPreviewBanner = (userInfo["aa_preview_banner"] as? Bool) == true
        let parsedDest = PushNotificationDestination.parse(userInfo: userInfo)
        let rawEvent = (parsedDest?.eventType ?? (userInfo["event_type"] as? String) ?? "").lowercased()
        nonisolated(unsafe) let finish = completionHandler

        DispatchQueue.main.async { [weak self] in
            if isPreviewBanner {
                finish([.banner, .list, .sound])
                return
            }
            guard let model = self?.appModel else {
                finish([.banner, .list, .sound, .badge])
                return
            }
            guard model.pushEnabledByUser else {
                finish([])
                return
            }
            if !model.notifySharedActivity,
               let deviceID = parsedDest?.deviceID,
               model.isSharedDevice(deviceID) {
                finish([])
                return
            }
            if model.liveActivitiesEnabled,
               let dest = parsedDest,
               ["approval", "activity", "error"].contains(rawEvent),
               model.liveActivity.isCoveringSessionOnIsland(
                   deviceID: dest.deviceID,
                   sessionID: dest.sessionID,
                   encrypted: dest.encryptedDevice
               )
            {
                // Avoid stacking a regular notification banner over an active/expanded Dynamic Island for the same session.
                finish([.badge])
                return
            }
            if model.notifyOnlyWhenBackground {
                finish([.badge, .list])
                return
            }
            switch rawEvent {
            case "approval" where !model.notifyOnApproval:
                finish([])
                return
            case "activity" where !model.notifyOnComplete:
                finish([])
                return
            case "error" where !model.notifyOnError:
                finish([])
                return
            default:
                break
            }
            finish(model.notifySound ? [.banner, .list, .sound, .badge] : [.banner, .list, .badge])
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
            let isWorkspaceReady = (self.appModel?.hasResolvedAuth == true && self.appModel?.hasActiveWorkspace == true)
            if let immediate = self.pendingPushQueue.enqueue(dest, isWorkspaceReady: isWorkspaceReady) {
                self.appModel?.handlePushDestination(immediate)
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
