import AAClientCore
import UIKit
import UserNotifications

/// Bridges APNs / JPush remote notification callbacks into `AppModel`.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var appModel: AppModel?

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

    func requestPushPermissionsAndRegister() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async {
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
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        if (userInfo["aa_preview_banner"] as? Bool) == true {
            return [.banner, .list, .sound]
        }
        let parsedDest = PushNotificationDestination.parse(userInfo: userInfo)
        let rawEvent = (parsedDest?.eventType ?? (userInfo["event_type"] as? String) ?? "").lowercased()
        return await MainActor.run { [weak self] in
            guard let model = self?.appModel else {
                return [.banner, .list, .sound, .badge]
            }
            guard model.pushEnabledByUser else { return [] }
            if !model.notifySharedActivity,
               let deviceID = parsedDest?.deviceID,
               model.isSharedDevice(deviceID) {
                return []
            }
            if model.notifyOnlyWhenBackground {
                return [.badge, .list]
            }
            switch rawEvent {
            case "approval" where !model.notifyOnApproval:
                return []
            case "activity" where !model.notifyOnComplete:
                return []
            case "error" where !model.notifyOnError:
                return []
            default:
                break
            }
            return model.notifySound ? [.banner, .list, .sound, .badge] : [.banner, .list, .badge]
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        guard let dest = PushNotificationDestination.parse(userInfo: userInfo) else { return }
        await MainActor.run { [weak self] in
            self?.appModel?.handlePushDestination(dest)
        }
    }
}
