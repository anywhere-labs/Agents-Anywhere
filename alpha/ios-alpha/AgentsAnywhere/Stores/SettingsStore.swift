// iOS SwiftUI/UIKit platform extension for pure Core `AAClientCore.SettingsStore`:
// - SwiftUI display mappings (`AppAppearance.colorScheme`, `NewSessionComposerPlacement.resolved`)
// - iOS-specific config keys (`IOSConfigKeys`)
// - In-app update check scheduling & destination opening (`AppUpdateChecker`)
// - Anonymous telemetry lifecycle (`TelemetryReporter`)
// - ActivityKit island alert / push-to-start notification event bridging

import AAClientCore
import Foundation
import SwiftUI
import UIKit

typealias AppAppearance = AAClientCore.AppAppearance
typealias ChatFontSize = AAClientCore.ChatFontSize
typealias ChatStepDetail = AAClientCore.ChatStepDetail
typealias SendWhileRunningMode = AAClientCore.SendWhileRunningMode
typealias NewSessionComposerPlacement = AAClientCore.NewSessionComposerPlacement
typealias SettingsStore = AAClientCore.SettingsStore

extension AppAppearance {
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

extension NewSessionComposerPlacement {
    @MainActor
    func resolved(for horizontalSizeClass: UserInterfaceSizeClass?) -> NewSessionComposerPlacement {
        switch self {
        case .centered:
            return .centered
        case .bottom:
            return .bottom
        case .automatic:
            if UIDevice.current.userInterfaceIdiom == .pad, horizontalSizeClass != .compact {
                return .centered
            }
            return .bottom
        }
    }
}

@MainActor
extension SettingsStore {
    // MARK: - iOS Shell Config Keys

    var panelSheetPrefersLargeDetent: Bool { kernel.localConfig.get(IOSConfigKeys.panelSheetDetent) == "large" }
    func setPanelSheetDetent(isLarge: Bool) { kernel.localConfig.set(IOSConfigKeys.panelSheetDetent, isLarge ? "large" : "medium") }
    func loadNewSessionLastStartJSON() -> String? { kernel.localConfig.get(IOSConfigKeys.newSessionLastStart) }
    func saveNewSessionLastStartJSON(_ json: String) { kernel.localConfig.set(IOSConfigKeys.newSessionLastStart, json) }

    func isPickerUsageExpanded(deviceID: String, agentID: String) -> Bool {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return false }
        let view = kernel.localConfig.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: kernel.appScope)
        return view.get(IOSConfigKeys.pickerUsageExpandedForAgent(deviceID: deviceID, agentID: agentID))
    }

    func setPickerUsageExpanded(deviceID: String, agentID: String, expanded: Bool) {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return }
        let view = kernel.localConfig.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: kernel.appScope)
        let key = IOSConfigKeys.pickerUsageExpandedForAgent(deviceID: deviceID, agentID: agentID)
        if expanded { view.set(key, true) } else { view.remove(key) }
    }

    // MARK: - Bundle Metadata & In-App Update Coordinator

    static var currentAppVersion: String {
        if let display = Bundle.main.object(forInfoDictionaryKey: "AADisplayVersion") as? String {
            let trimmed = display.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            let trimmed = short.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return "3.0.0"
    }

    static var configuredAppStoreURL: URL? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "AAAppStoreURL") as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return URL(string: trimmed)
    }

    func startAppUpdateChecksIfNeeded(
        updateChecker: AppUpdateChecker,
        isAppInForeground: @escaping @MainActor () -> Bool
    ) {
        guard !hasStartedUpdateChecks else { return }
        hasStartedUpdateChecks = true
        updateScheduleSlot.replace(under: kernel.appScope, name: "app-update-schedule") { @MainActor [weak self] slotScope in
            guard let self, !slotScope.isDisposed else { return }
            self.installChannel = await AppInstallChannel.detectCurrentApp()
            try? await Task.sleep(for: .seconds(AppUpdateChecker.defaultStartupDelaySeconds))
            guard !Task.isCancelled, !slotScope.isDisposed else { return }
            if isAppInForeground() {
                await self.checkForAppUpdates(manual: false, updateChecker: updateChecker)
            }
            while !Task.isCancelled && !slotScope.isDisposed {
                let remaining = await updateChecker.secondsUntilNextPeriodicCheck()
                let sleepSeconds = max(remaining, 60)
                try? await Task.sleep(for: .seconds(sleepSeconds))
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
                guard await updateChecker.isPeriodicCheckDue() else { continue }
                if isAppInForeground() {
                    await self.checkForAppUpdates(manual: false, updateChecker: updateChecker)
                }
            }
        }
    }

    func checkForAppUpdates(manual: Bool, updateChecker: AppUpdateChecker) async {
        if manual || updateState.status != .available {
            updateState = AppUpdateState(
                currentVersion: updateState.currentVersion,
                status: .checking,
                latestRelease: updateState.latestRelease,
                allowPrerelease: updateState.allowPrerelease,
                ignoredVersions: updateState.ignoredVersions,
                isIgnored: updateState.isIgnored,
                lastCheckedAt: updateState.lastCheckedAt,
                errorMessage: nil
            )
        }
        let next = await updateChecker.check(manual: manual)
        #if DEBUG
        if debugPinnedUpdatePreview { return }
        #endif
        let live = await updateChecker.currentState()
        updateState = live == next ? next : live
    }

    func setAllowPrereleaseUpdates(_ allow: Bool, updateChecker: AppUpdateChecker) async {
        let next = await updateChecker.setAllowPrerelease(allow)
        updateState = await updateChecker.currentState()
        if next.status == .idle {
            await checkForAppUpdates(manual: false, updateChecker: updateChecker)
        }
    }

    func ignoreLatestAppUpdate(updateChecker: AppUpdateChecker, onDismissSheet: () -> Void) async {
        guard let version = updateState.latestRelease?.version else { return }
        #if DEBUG
        debugPinnedUpdatePreview = false
        #endif
        _ = await updateChecker.ignoreVersion(version)
        updateState = await updateChecker.currentState()
        onDismissSheet()
    }

    func openAppUpdateDestination(for release: GitHubReleaseEntry) {
        let plan = AppUpdateOpenPlan.resolve(
            for: release,
            channel: installChannel,
            appStoreURL: Self.configuredAppStoreURL
        )
        UIApplication.shared.open(plan.primaryURL, options: [:]) { success in
            if !success, let fallback = plan.fallbackURL {
                DispatchQueue.main.async {
                    UIApplication.shared.open(fallback, options: [:], completionHandler: nil)
                }
            }
        }
    }

    #if DEBUG
    func applyDebugUpdatePreview(version: String, openSheet: Bool = false, onOpenSheet: () -> Void) {
        debugPinnedUpdatePreview = true
        let appDisplayName = AppChannelConfig.current.displayName
        let sampleHTML = """
        <h2>\(appDisplayName) v\(version)</h2>
        <h3>主要更新</h3>
        <ul>
          <li><strong>应用内更新提醒</strong>：自动检测 GitHub Releases 新版本，侧边栏底部账号右侧安静提示并支持查看完整更新说明。</li>
          <li><strong>端到端加密与共享体验</strong>：修复多端同步边界情况，优化 <code>WorkBuddy</code> 图标与消息顺序。</li>
          <li><strong>性能优化</strong>：降低后台轮询开销，进一步减少长时间对话时的发热。</li>
        </ul>
        <h3>CLI &amp; Connector</h3>
        <div class="highlight"><pre>npm install -g anywhere-cli@beta</pre></div>
        """
        let cleaned = ReleaseNotesHTMLCleaner.clean(sampleHTML)
        let tag = version.hasPrefix("v") ? version : "v\(version)"
        let release = GitHubReleaseEntry(
            tag: tag,
            version: version.hasPrefix("v") ? String(version.dropFirst()) : version,
            title: "\(appDisplayName) \(tag)",
            htmlURL: URL(string: "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/\(tag)")!,
            releaseDate: "2026-12-15T08:00:00Z",
            releaseNotes: cleaned.markdown,
            releaseNoteBlocks: cleaned.blocks
        )
        updateState = AppUpdateState(
            currentVersion: Self.currentAppVersion,
            status: .available,
            latestRelease: release,
            allowPrerelease: updateState.allowPrerelease,
            ignoredVersions: updateState.ignoredVersions,
            isIgnored: false,
            lastCheckedAt: kernel.peripherals.clock.nowDate(),
            errorMessage: nil
        )
        if openSheet { onOpenSheet() }
    }
    #endif

    // MARK: - Live Activity Notification Hooks

    func bindLiveActivityNotificationHooks(
        liveActivity: LiveActivityCoordinator,
        telemetry: TelemetryReporter
    ) {
        let notifEngine = kernel.notificationEngine
        notifEngine.setIslandAlertCheck { [weak liveActivity] deviceID, sessionID, encrypted, kind in
            guard let liveActivity else { return false }
            return await MainActor.run {
                liveActivity.didAlertOnIslandRecently(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    encrypted: encrypted,
                    kind: kind
                )
            }
        }
        _ = kernel.appScope.effect { [weak notifEngine] in
            notifEngine?.setIslandAlertCheck(nil)
        }
        onNotificationPolicyEvent = { [weak self, weak liveActivity, weak telemetry] event in
            guard let self else { return }
            switch event {
            case .syncPushToStart(let force, let signedIn, let liveEnabled, let ptsEnabled, let serverSupportsPTS, let prefs, let accountID):
                _ = try? self.kernel.appScope.launchMainActor { [weak liveActivity] in
                    await liveActivity?.syncPushToStartRegistration(
                        isSignedIn: signedIn,
                        liveActivitiesEnabled: liveEnabled,
                        pushToStartEnabled: ptsEnabled,
                        serverSupportsPushToStart: serverSupportsPTS,
                        alertPreferences: prefs,
                        accountID: accountID,
                        force: force
                    )
                }
            case .featureUsed(let feature):
                if feature == "push_notifications", let telemetry {
                    self.recordTelemetryFeature(.pushNotifications, telemetry: telemetry)
                }
            case .clientError(let module, let errorCode):
                if module == "push", let telemetry {
                    self.recordTelemetryClientError(module: .push, errorCode: errorCode, telemetry: telemetry)
                }
            case .toastMessage, .ensurePushPermission, .ensureLocalPermission:
                break
            }
        }
    }

    // MARK: - Anonymous Telemetry Lifecycle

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
            getServerURL: { [auth] in await auth.serverURL?.absoluteString },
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

    func startTelemetryIfNeeded(telemetry: TelemetryReporter) {
        _ = try? kernel.appScope.launch {
            await telemetry.start()
            await telemetry.recordClientActive()
        }
    }

    func handleTelemetryForegroundWake(telemetry: TelemetryReporter) {
        _ = try? kernel.appScope.launch { await telemetry.recordClientActive() }
    }

    func handleTelemetryDidEnterBackground(telemetry: TelemetryReporter) {
        let app = UIApplication.shared
        var bgTaskID: UIBackgroundTaskIdentifier = .invalid
        bgTaskID = app.beginBackgroundTask(withName: "aa.telemetry.flush") {
            if bgTaskID != .invalid {
                app.endBackgroundTask(bgTaskID)
                bgTaskID = .invalid
            }
        }
        _ = try? kernel.appScope.launchMainActor {
            await telemetry.flushNow()
            if bgTaskID != .invalid {
                app.endBackgroundTask(bgTaskID)
                bgTaskID = .invalid
            }
        }
    }

    func setAppTelemetryEnabled(_ enabled: Bool, telemetry: TelemetryReporter) {
        telemetryEnabled = enabled
        _ = try? kernel.appScope.launch {
            await telemetry.setEnabled(enabled)
            if enabled { await telemetry.recordClientActive() }
        }
    }

    func recordTelemetryFeature(_ feature: TelemetryFeature, telemetry: TelemetryReporter) {
        _ = try? kernel.appScope.launch { await telemetry.recordFeatureUsed(feature) }
    }

    func recordTelemetryClientError(module: TelemetryClientErrorModule, errorCode: String?, telemetry: TelemetryReporter) {
        _ = try? kernel.appScope.launch { await telemetry.recordClientError(module: module, errorCode: errorCode) }
    }

    func recordTelemetryDestination(_ destination: MainDestination, telemetry: TelemetryReporter) {
        switch destination {
        case .orches: recordTelemetryFeature(.orchesCloud, telemetry: telemetry)
        case .drive: recordTelemetryFeature(.files, telemetry: telemetry)
        case .newSession, .conversation, .device: break
        }
    }

    func recordTelemetryPanelTab(_ tab: String, telemetry: TelemetryReporter) {
        switch tab.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "terminal": recordTelemetryFeature(.terminal, telemetry: telemetry)
        case "files", "file": recordTelemetryFeature(.files, telemetry: telemetry)
        case "diff", "changes": recordTelemetryFeature(.gitDiff, telemetry: telemetry)
        default: break
        }
    }
}
