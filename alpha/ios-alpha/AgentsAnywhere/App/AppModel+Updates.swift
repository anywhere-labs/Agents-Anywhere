// App update polling, prerelease preferences, ignored version handling, and store/release routing.

import AAClientCore
import Foundation
import UIKit

@MainActor
extension AppModel {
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

    var updateSidebarAccessibilityLabel: String {
        if let version = updateState.latestRelease?.version {
            return "发现新版本 v\(version)，点击查看更新详情"
        }
        return "发现新版本，点击查看更新详情"
    }

    func startAppUpdateChecksIfNeeded() {
        guard !hasStartedUpdateChecks else { return }
        hasStartedUpdateChecks = true
        updateScheduleTask?.cancel()
        updateScheduleTask = Task { @MainActor [weak self] in
            guard let self else { return }
            self.installChannel = await AppInstallChannel.detectCurrentApp()
            // Delay the initial silent check so cold launch stays focused on auth and first render.
            try? await Task.sleep(for: .seconds(AppUpdateChecker.defaultStartupDelaySeconds))
            guard !Task.isCancelled else { return }
            if self.isAppInForeground {
                await self.checkForAppUpdates(manual: false)
            }
            // Wall-clock-verified 4-hour periodic loop (re-arms if monotonic sleep wakes early).
            while !Task.isCancelled {
                let remaining = await self.updateChecker.secondsUntilNextPeriodicCheck()
                let sleepSeconds = max(remaining, 60)
                try? await Task.sleep(for: .seconds(sleepSeconds))
                guard !Task.isCancelled else { return }
                guard await self.updateChecker.isPeriodicCheckDue() else { continue }
                if self.isAppInForeground {
                    await self.checkForAppUpdates(manual: false)
                }
            }
        }
    }

    func checkForAppUpdates(manual: Bool) async {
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
        if debugPinnedUpdatePreview {
            return
        }
        #endif
        let live = await updateChecker.currentState()
        updateState = live == next ? next : live
    }

    func setAllowPrereleaseUpdates(_ allow: Bool) async {
        let next = await updateChecker.setAllowPrerelease(allow)
        updateState = await updateChecker.currentState()
        if next.status == .idle {
            await checkForAppUpdates(manual: false)
        }
    }

    func ignoreLatestAppUpdate() async {
        guard let version = updateState.latestRelease?.version else { return }
        #if DEBUG
        debugPinnedUpdatePreview = false
        #endif
        _ = await updateChecker.ignoreVersion(version)
        updateState = await updateChecker.currentState()
        showingUpdateSheet = false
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
    func applyDebugUpdatePreview(version: String, openSheet: Bool = false) {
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
            lastCheckedAt: Date(),
            errorMessage: nil
        )
        if openSheet {
            showingUpdateSheet = true
        }
    }
    #endif
}
