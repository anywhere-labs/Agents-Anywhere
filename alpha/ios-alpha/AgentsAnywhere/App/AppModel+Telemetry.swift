// AppModel anonymous telemetry lifecycle, preference sync, and lightweight feature/error hooks.

import AAClientCore
import Foundation
import UIKit

@MainActor
extension AppModel {
    static func makeTelemetryReporter(
        ownerScope: Scope,
        auth: AuthSession,
        config: any LocalConfigDomain,
        clock: any ClockService
    ) -> TelemetryReporter {
        let idiom = UIDevice.current.userInterfaceIdiom
        let formFactor: TelemetryFormFactor = switch idiom {
        case .pad: .tablet
        case .phone: .phone
        default: .unknown
        }
        let systemName = idiom == .pad ? "iPadOS" : "iOS"
        let majorVersion = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        return TelemetryReporter(
            ownerScope: ownerScope,
            preferences: LocalConfigTelemetryPreferencesStore(config: config),
            getServerURL: { [auth] in
                await auth.serverURL?.absoluteString
            },
            httpService: URLSessionHttpService.ephemeralAnonymous(),
            clock: clock,
            channel: AppChannelConfig.current.channel,
            platform: "ios",
            appVersion: Self.currentAppVersion,
            osVersion: TelemetryReporter.defaultOSVersion(systemName: systemName, majorVersion: majorVersion),
            webviewMajor: nil,
            formFactor: formFactor,
            envProvider: { ProcessInfo.processInfo.environment }
        )
    }

    func startTelemetryIfNeeded() {
        Task { [telemetry] in
            await telemetry.start()
            await telemetry.recordClientActive()
        }
    }

    func handleTelemetryForegroundWake() {
        Task { [telemetry] in
            await telemetry.recordClientActive()
        }
    }

    func handleTelemetryDidEnterBackground() {
        let app = UIApplication.shared
        var bgTaskID: UIBackgroundTaskIdentifier = .invalid
        bgTaskID = app.beginBackgroundTask(withName: "aa.telemetry.flush") {
            if bgTaskID != .invalid {
                app.endBackgroundTask(bgTaskID)
                bgTaskID = .invalid
            }
        }
        Task { [telemetry] in
            await telemetry.flushNow()
            if bgTaskID != .invalid {
                app.endBackgroundTask(bgTaskID)
                bgTaskID = .invalid
            }
        }
    }

    func setAppTelemetryEnabled(_ enabled: Bool) {
        telemetryEnabled = enabled
        Task { [telemetry] in
            await telemetry.setEnabled(enabled)
            if enabled {
                await telemetry.recordClientActive()
            }
        }
    }

    /// Updates a Connector host device's Product Improvement Program preference via `aa.v3.Device/update_settings`.
    func setDeviceTelemetryEnabled(deviceID: String, enabled: Bool) async throws -> DeviceSettings {
        let updated = try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.updateSettings(telemetryEnabled: enabled)
        }
        if var info = deviceInfos[deviceID] {
            info.settings.telemetryEnabled = updated.telemetryEnabled ?? enabled
            if let envDisabled = updated.telemetryEnvDisabled {
                info.settings.telemetryEnvDisabled = envDisabled
            }
            deviceInfos[deviceID] = info
        }
        return updated
    }

    func recordTelemetryFeature(_ feature: TelemetryFeature) {
        Task { [telemetry] in
            await telemetry.recordFeatureUsed(feature)
        }
    }

    func recordTelemetryClientError(module: TelemetryClientErrorModule, errorCode: String?) {
        Task { [telemetry] in
            await telemetry.recordClientError(module: module, errorCode: errorCode)
        }
    }

    func recordTelemetryDestination(_ destination: MainDestination) {
        switch destination {
        case .orches:
            recordTelemetryFeature(.orchesCloud)
        case .drive:
            recordTelemetryFeature(.files)
        case .newSession, .conversation, .device:
            break
        }
    }

    func recordTelemetryPanelTab(_ tab: String) {
        switch tab.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "terminal":
            recordTelemetryFeature(.terminal)
        case "files", "file":
            recordTelemetryFeature(.files)
        case "diff", "changes":
            recordTelemetryFeature(.gitDiff)
        default:
            break
        }
    }

    func recordTelemetryPushActiveIfNeeded() {
        guard !hasRecordedPushTelemetryThisSession else { return }
        hasRecordedPushTelemetryThisSession = true
        recordTelemetryFeature(.pushNotifications)
    }
}
