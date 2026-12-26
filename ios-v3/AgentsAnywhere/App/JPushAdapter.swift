// Pluggable JPush adapter for CN App Store / JPush-enabled builds.
//
// When the JPush iOS SDK (`JPush`) is linked AND `Info.plist` defines `AAJPushAppKey`,
// this adapter initializes JPush at launch, forwards the APNs device token, and delivers
// the JPush `registrationID` to `SettingsStore.handleJPushRegistrationID(_:)` so `PushCoordinator`
// can dynamically route between direct APNs and JPush based on `GET /push/config`.
//
// When JPush is not linked (default open-source / direct-APNs build), this adapter compiles cleanly
// as an explicit no-op and reports `isSDKLinked == false`.

import Foundation
import UIKit

#if canImport(JPush)
import JPush
#endif

@MainActor
final class JPushAdapter {
    static let shared = JPushAdapter()

    var onRegistrationID: ((String) -> Void)?

    var isSDKLinked: Bool {
        #if canImport(JPush)
        return true
        #else
        return false
        #endif
    }

    var configuredAppKey: String? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "AAJPushAppKey") as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    func startIfConfigured(launchOptions: [UIApplication.LaunchOptionsKey: Any]?) {
        #if canImport(JPush)
        guard let appKey = configuredAppKey else { return }
        let channel = (Bundle.main.object(forInfoDictionaryKey: "AAJPushChannel") as? String) ?? "AppStore"
        #if DEBUG
        let isProduction = false
        #else
        let isProduction = true
        #endif
        JPUSHService.setup(
            withOption: launchOptions,
            appKey: appKey,
            channel: channel,
            apsForProduction: isProduction
        )
        JPUSHService.registrationIDCompletionHandler { [weak self] code, registrationID in
            guard code == 0, let registrationID, !registrationID.isEmpty else { return }
            Task { @MainActor in
                self?.onRegistrationID?(registrationID)
            }
        }
        #else
        _ = launchOptions
        #endif
    }

    func registerAPNsDeviceToken(_ deviceToken: Data) {
        #if canImport(JPush)
        guard configuredAppKey != nil else { return }
        JPUSHService.registerDeviceToken(deviceToken)
        #else
        _ = deviceToken
        #endif
    }
}
