import AAClientCore
import SwiftUI

// MARK: - 关于与更新子页面 (`about` / `changelog`)

struct SettingsAboutPage: View {
    @Environment(SettingsStore.self) private var settings
    @Environment(NavigationStore.self) private var navigation
    @Environment(\.aaUpdateChecker) private var updateChecker
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.closeSettings) private var closeSettings
    @State private var showingFullReleaseSheet = false

    private var updateState: AppUpdateState { settings.updateState }

    private var allowPrereleaseBinding: Binding<Bool> {
        Binding(
            get: { settings.updateState.allowPrerelease },
            set: { newValue in
                Task {
                    if let updateChecker {
                        await settings.setAllowPrereleaseUpdates(newValue, updateChecker: updateChecker)
                    }
                }
            }
        )
    }

    var body: some View {
        WebAlignedList {
            Section {
                LabeledContent("当前版本") {
                    Text("v\(updateState.currentVersion)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                if AppChannelConfig.current.isAlpha {
                    LabeledContent("发布通道") {
                        Text("Alpha")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                LabeledContent("构建号") {
                    Text(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                updateStatusRow

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task {
                        if let updateChecker {
                            await settings.checkForAppUpdates(manual: true, updateChecker: updateChecker)
                        }
                    }
                } label: {
                    HStack(spacing: 10) {
                        if updateState.status == .checking {
                            WebSpinner(size: 16, color: .secondary)
                                .frame(width: 22, alignment: .center)
                        } else {
                            AppSymbol("arrow.clockwise", size: 17)
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                .frame(width: 22, alignment: .center)
                        }
                        Text(updateState.status == .checking ? "正在检查更新…" : "检查更新")
                            .font(.body)
                            .foregroundStyle(.primary)
                        Spacer(minLength: 8)
                        if let checkedLabel = AppUpdateCopy.lastCheckedLabel(from: updateState.lastCheckedAt),
                           updateState.status != .checking {
                            Text(checkedLabel)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .disabled(updateState.status == .checking)
                .accessibilityIdentifier("settings.about.checkUpdates")

                if !AppChannelConfig.current.isAlpha {
                    Toggle(isOn: allowPrereleaseBinding) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("接收测试版更新")
                                .font(.body)
                            Text("包含 Alpha、Beta 与 RC 测试版本提醒")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .appToggleTint()
                    .accessibilityIdentifier("settings.about.prereleaseToggle")
                }
            } header: {
                Text("版本与更新")
            }

            Section("v3 新特性概览") {
                aboutHighlight(
                    title: "液态玻璃工作台",
                    detail: "原生侧滑导航与液态玻璃控件，顺滑切换对话、终端与云盘。"
                )
                aboutHighlight(
                    title: "端到端加密与 8 位安全码配对",
                    detail: "只有经你核对批准的设备才能访问电脑，连服务器也无法读取对话与目录。"
                )
                aboutHighlight(
                    title: "模型网关跨端同步",
                    detail: "统一管理 Tokens Anywhere 与自定义模型密钥，一键配置到各台电脑上的 Agent。"
                )
            }

            Section {
                NavigationLink(value: SettingsSubpageRoute.privacy) {
                    SettingsRow(title: PrivacyPolicyCopy.title, symbol: "hand.raised")
                }

                NavigationLink {
                    ScrollView {
                        Text(lucideLicense)
                            .font(.footnote.monospaced())
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .textSelection(.enabled)
                            .padding(20)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .background(AppTheme.appBackground(colorScheme))
                    .navigationTitle("开源许可声明")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton(action: closeSettings)
                        }
                    }
                } label: {
                    SettingsRow(title: "开源许可声明", symbol: "doc.text")
                }
            }
        }
        .settingsPage("关于")
        .sheet(isPresented: $showingFullReleaseSheet) {
            AppUpdateSheet()
                .tint(.primary)
        }
    }

    @ViewBuilder
    private var updateStatusRow: some View {
        switch updateState.status {
        case .available:
            if let release = updateState.latestRelease {
                VStack(alignment: .leading, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .center, spacing: 8) {
                            Circle()
                                .fill(updateState.isIgnored ? AppTheme.mutedForeground(colorScheme) : AppTheme.statusPositive)
                                .frame(width: 7, height: 7)
                            Text("发现新版本 v\(release.version)")
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.primary)
                            if UpdateVersion.isPrerelease(release.version) {
                                Text("测试版")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(AppTheme.secondaryFill(colorScheme))
                                    )
                            }
                            if updateState.isIgnored {
                                Text("已忽略")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 4)
                        }

                        if let dateLabel = AppUpdateCopy.releaseDateLabel(from: release.releaseDate) {
                            Text(dateLabel)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if !release.releaseNoteBlocks.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            ReleaseNotesContentView(blocks: release.releaseNoteBlocks, maxBlocks: 5)
                            if release.releaseNoteBlocks.count > 5 {
                                Button {
                                    showingFullReleaseSheet = true
                                } label: {
                                    HStack(spacing: 4) {
                                        Text("查看完整更新说明")
                                            .font(.caption.weight(.medium))
                                        AppSymbol("chevron.right", size: 11)
                                    }
                                    .foregroundStyle(.primary)
                                }
                                .buttonStyle(.plain)
                                .padding(.top, 2)
                            }
                        }
                    }

                    HStack(spacing: 10) {
                        AppGlassButton(
                            "前往更新",
                            systemImage: "arrow.up.right",
                            style: .prominent,
                            controlSize: .regular
                        ) {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            settings.openAppUpdateDestination(for: release)
                        }
                        .accessibilityIdentifier("settings.about.goToUpdate")

                        if !updateState.isIgnored {
                            AppGlassButton(
                                "忽略此版本",
                                style: .regular,
                                controlSize: .regular
                            ) {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                Task {
                                    if let updateChecker {
                                        await settings.ignoreLatestAppUpdate(updateChecker: updateChecker) {
                                            navigation.showingUpdateSheet = false
                                        }
                                    }
                                }
                            }
                            .accessibilityIdentifier("settings.about.ignoreVersion")
                        }
                    }

                    Text(AppUpdateCopy.destinationHint(for: settings.installChannel, appStoreURL: SettingsStore.configuredAppStoreURL))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 6)
            }

        case .upToDate:
            HStack(spacing: 8) {
                AppSymbol("checkmark.circle", size: 16)
                    .foregroundStyle(AppTheme.statusPositive)
                Text("已是最新版本")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)

        case .error:
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    AppSymbol("exclamationmark.circle", size: 15)
                        .foregroundStyle(.red)
                    Text(updateState.errorMessage ?? "暂时无法检查更新，请检查网络后重试。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 2)

        case .idle, .checking:
            EmptyView()
        }
    }

    private func aboutHighlight(title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.subheadline.weight(.semibold))
            Text(detail)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)
    }

    static var version: String {
        SettingsStore.currentAppVersion
    }

    private var lucideLicense: String {
        Bundle.main.url(forResource: "Lucide", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            ?? "Lucide · ISC License"
    }
}
