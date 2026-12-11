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
        let rawEvent = (userInfo["event_type"] as? String)?.lowercased() ?? ""
        return await MainActor.run { [weak self] in
            guard let model = self?.appModel else {
                return [.banner, .sound, .badge]
            }
            guard model.pushEnabledByUser else { return [] }
            if model.notifyOnlyWhenBackground {
                return [.badge]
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
            return model.notifySound ? [.banner, .sound, .badge] : [.banner, .badge]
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
