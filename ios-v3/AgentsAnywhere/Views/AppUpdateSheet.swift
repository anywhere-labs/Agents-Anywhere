import AAClientCore
import SwiftUI

// MARK: - Formatting Helpers

enum AppUpdateCopy {
    static let indicatorColor = Color(red: 0x19 / 255.0, green: 0x9E / 255.0, blue: 0x70 / 255.0)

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
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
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
    @Bindable var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var release: GitHubReleaseEntry? {
        model.updateState.latestRelease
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
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Version summary card (aligned with Desktop update dialog)
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("Agents Anywhere v\(release.version)")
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

                        HStack(spacing: 8) {
                            Text("当前 v\(model.updateState.currentVersion)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            AppSymbol("arrow.right", size: 13)
                                .foregroundStyle(.secondary)
                            Spacer(minLength: 4)
                            Text("最新 v\(release.version)")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(AppTheme.appBackground(colorScheme))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )

                        if let dateText = AppUpdateCopy.releaseDateLabel(from: release.releaseDate) {
                            Text(dateText)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(16)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(AppTheme.cardFill(colorScheme))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                    )

                    // Release notes card
                    VStack(alignment: .leading, spacing: 10) {
                        Text("更新内容")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 4)

                        VStack(alignment: .leading, spacing: 8) {
                            if !release.releaseNoteBlocks.isEmpty {
                                ReleaseNotesContentView(blocks: release.releaseNoteBlocks)
                            } else {
                                Text("请前往发布页面查看完整更新说明。")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(AppTheme.cardFill(colorScheme))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }

            Divider()
                .overlay(AppTheme.border(colorScheme))

            VStack(spacing: 10) {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    model.openAppUpdateDestination(for: release)
                } label: {
                    HStack(spacing: 8) {
                        Text("前往更新")
                            .font(.body.weight(.medium))
                        AppSymbol("arrow.up.right", size: 15)
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(.capsule)
                .controlSize(.large)
                .tint(AppTheme.primaryControlBackground(colorScheme))
                .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                .accessibilityIdentifier("updateSheet.goToUpdate")

                HStack(spacing: 10) {
                    if !model.updateState.isIgnored {
                        AppGlassButton("忽略此版本", style: .regular) {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task {
                                await model.ignoreLatestAppUpdate()
                            }
                        }
                        .accessibilityIdentifier("updateSheet.ignoreVersion")
                    }
                    AppGlassButton("稍后再说", style: .regular) {
                        dismiss()
                    }
                    .accessibilityIdentifier("updateSheet.later")
                }

                Text(AppUpdateCopy.destinationHint(for: model.installChannel, appStoreURL: AppModel.configuredAppStoreURL))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.top, 2)
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
            .padding(.bottom, 16)
            .background(AppTheme.appBackground(colorScheme))
        }
    }

    private var emptyBody: some View {
        VStack(spacing: 14) {
            AppSymbol("checkmark.circle", size: 32)
                .foregroundStyle(.secondary)
            Text("当前已是最新版本")
                .font(.headline)
            Text("Agents Anywhere v\(model.updateState.currentVersion)")
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
            AppGlassButton("检查更新", systemImage: "arrow.clockwise", style: .regular, maxWidth: 180) {
                Task { await model.checkForAppUpdates(manual: true) }
            }
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}
