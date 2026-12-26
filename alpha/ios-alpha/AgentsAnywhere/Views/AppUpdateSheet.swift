import AAClientCore
import SwiftUI

// MARK: - Formatting Helpers

enum AppUpdateCopy {
    static var indicatorColor: Color { AppTheme.statusPositive }

    static func lastCheckedLabel(from date: Date?, now: Date = Date()) -> String? {
        guard let date else { return nil }
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 60 {
            return "刚刚检查"
        }
        let minutes = seconds / 60
        if minutes < 60 {
            return "\(minutes) 分钟前检查"
        }
        let hours = minutes / 60
        if hours < 48 {
            return "\(hours) 小时前检查"
        }
        let days = hours / 24
        return "\(days) 天前检查"
    }

    static func releaseDateLabel(from isoString: String?) -> String? {
        guard let raw = isoString?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let parsed = iso.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
        guard let date = parsed else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy 年 M 月 d 日"
        return "发布于 \(formatter.string(from: date))"
    }

    static func destinationHint(for channel: AppInstallChannel, appStoreURL: URL?) -> String {
        switch channel {
        case .testFlight:
            return "将尝试打开 TestFlight 查看并更新，若未安装则前往发布页面。"
        case .appStore where appStoreURL != nil:
            return "将前往 App Store 查看并更新此版本。"
        default:
            return "将在浏览器中打开发布页面查看更新内容。"
        }
    }
}

// MARK: - Structured Release Notes Renderer (Zero Raw HTML)

struct ReleaseNotesContentView: View {
    let blocks: [ReleaseNoteBlock]
    var maxBlocks: Int? = nil

    @Environment(\.colorScheme) private var colorScheme

    private var visibleBlocks: ArraySlice<ReleaseNoteBlock> {
        guard let maxBlocks, blocks.count > maxBlocks else {
            return blocks[...]
        }
        var end = maxBlocks
        // Avoid leaving an orphaned section heading right above "查看完整更新说明".
        while end > 1, case .heading = blocks[end - 1] {
            end -= 1
        }
        return blocks.prefix(end)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(visibleBlocks.enumerated()), id: \.offset) { idx, block in
                blockView(block, isFirst: idx == 0)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: ReleaseNoteBlock, isFirst: Bool) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(inlineMarkdown(text))
                .font(level <= 2 ? .subheadline.weight(.semibold) : .footnote.weight(.semibold))
                .foregroundStyle(.primary)
                .padding(.top, isFirst ? 0 : 6)
                .fixedSize(horizontal: false, vertical: true)

        case .paragraph(let text):
            Text(inlineMarkdown(text))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)

        case .bullet(let text):
            HStack(alignment: .top, spacing: 8) {
                Text("•")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(inlineMarkdown(text))
                    .font(.footnote)
                    .foregroundStyle(.primary.opacity(0.88))
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

        case .codeBlock(let code):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.caption.monospaced())
                    .foregroundStyle(.primary)
                    .textSelection(.enabled)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(AppTheme.mutedFill(colorScheme))
            )
        }
    }

    private func inlineMarkdown(_ raw: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
        if let parsed = try? AttributedString(markdown: raw, options: options) {
            return parsed
        }
        return AttributedString(raw)
    }
}

// MARK: - Update Detail Sheet

struct AppUpdateSheet: View {
    @Environment(SettingsStore.self) private var settings
    @Environment(NavigationStore.self) private var navigation
    @Environment(\.aaUpdateChecker) private var updateChecker
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var release: GitHubReleaseEntry? {
        settings.updateState.latestRelease
    }

    var body: some View {
        NavigationStack {
            Group {
                if let release {
                    releaseDetailBody(release)
                } else {
                    emptyBody
                }
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle("发现新版本")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    SheetCloseButton { dismiss() }
                }
            }
        }
        .appSheetPresentation(.compact, preferLarge: true)
    }

    private func releaseDetailBody(_ release: GitHubReleaseEntry) -> some View {
        WebAlignedList {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(AppChannelConfig.current.displayName) v\(release.version)")
                            .font(.headline)
                            .foregroundStyle(.primary)
                            .monospacedDigit()
                        if UpdateVersion.isPrerelease(release.version) {
                            Text("测试版")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(AppTheme.secondaryFill(colorScheme))
                                )
                        }
                        Spacer(minLength: 4)
                    }

                    Text("新版本已发布，更新以获得最新功能与修复。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    if let dateText = AppUpdateCopy.releaseDateLabel(from: release.releaseDate) {
                        Text(dateText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.top, 2)
                    }
                }
                .padding(.vertical, 4)

                LabeledContent("当前版本") {
                    Text("v\(settings.updateState.currentVersion)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                LabeledContent("最新版本") {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(AppTheme.statusPositive)
                            .frame(width: 6, height: 6)
                        Text("v\(release.version)")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.primary)
                    }
                }
            }

            Section("更新内容") {
                if !release.releaseNoteBlocks.isEmpty {
                    ReleaseNotesContentView(blocks: release.releaseNoteBlocks)
                        .padding(.vertical, 4)
                } else {
                    Text("请前往发布页面查看完整更新说明。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.vertical, 4)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 10) {
                AppGlassButton("前往更新", systemImage: "arrow.up.right", style: .prominent) {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    settings.openAppUpdateDestination(for: release)
                }
                .accessibilityIdentifier("updateSheet.goToUpdate")

                HStack(spacing: 10) {
                    if !settings.updateState.isIgnored {
                        AppGlassButton("忽略此版本", style: .regular) {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task {
                                if let updateChecker {
                                    await settings.ignoreLatestAppUpdate(updateChecker: updateChecker) {
                                        navigation.showingUpdateSheet = false
                                    }
                                }
                            }
                        }
                        .accessibilityIdentifier("updateSheet.ignoreVersion")
                    }
                    AppGlassButton("稍后再说", style: .regular) {
                        dismiss()
                    }
                    .accessibilityIdentifier("updateSheet.later")
                }

                Text(AppUpdateCopy.destinationHint(for: settings.installChannel, appStoreURL: SettingsStore.configuredAppStoreURL))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.top, 2)
            }
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 18)
            .padding(.top, 18)
            .padding(.bottom, 16)
            .background {
                LinearGradient(
                    colors: [
                        AppTheme.appBackground(colorScheme).opacity(0),
                        AppTheme.appBackground(colorScheme).opacity(0.92),
                        AppTheme.appBackground(colorScheme),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .ignoresSafeArea(edges: .bottom)
            }
        }
    }

    private var emptyBody: some View {
        VStack(spacing: 14) {
            AppSymbol("checkmark.circle", size: 32)
                .foregroundStyle(.secondary)
            Text("当前已是最新版本")
                .font(.headline)
            Text("\(AppChannelConfig.current.displayName) v\(settings.updateState.currentVersion)")
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
            AppGlassButton("检查更新", systemImage: "arrow.clockwise", style: .regular, maxWidth: 180) {
                Task {
                    if let updateChecker {
                        await settings.checkForAppUpdates(manual: true, updateChecker: updateChecker)
                    }
                }
            }
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}
