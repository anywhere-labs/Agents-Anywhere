// Shared Product Improvement Program (anonymous telemetry & diagnostics) UI:
// - Normal state everywhere: a single clean switch row with a quiet inline `了解详情` / `Learn more` link.
// - Tapping the link opens `TelemetryInfoSheet`, explaining in plain human language what the program does,
//   what it collects, what it never collects, and how data is handled.

import AAClientCore
import SwiftUI
import UIKit

enum TelemetryCopy {
    private static var isEnglish: Bool {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return true }
            if preferred.hasPrefix("zh") { return false }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true
    }

    struct DisclosureItem: Identifiable {
        let id: String
        let title: String
        let detail: String
    }

    static var title: String {
        isEnglish ? "Product Improvement" : "用户体验改进计划"
    }

    static var statusOn: String {
        isEnglish ? "On" : "已开启"
    }

    static var statusOff: String {
        isEnglish ? "Off" : "已关闭"
    }

    static var toggleTitle: String {
        isEnglish ? "Product Improvement" : "用户体验改进计划"
    }

    static var learnMore: String {
        isEnglish ? "Learn more" : "了解详情"
    }

    static var gotIt: String {
        isEnglish ? "Got It" : "知道了"
    }

    static var appToggleSubtitle: String {
        isEnglish
            ? "Helps improve app stability and core features. Turn off anytime."
            : "帮助改进此应用的稳定性与常用功能，可随时关闭。"
    }

    static var deviceToggleSubtitle: String {
        isEnglish
            ? "Helps improve connection stability and Agent compatibility on this computer. Turn off anytime."
            : "帮助改进这台电脑的连接稳定性与 Agent 兼容性，可随时关闭。"
    }

    static var appEnvDisabledCaption: String {
        isEnglish
            ? "Turned off by an environment variable on this device."
            : "已通过环境变量关闭，无法在此修改。"
    }

    static var deviceEnvDisabledCaption: String {
        isEnglish
            ? "Turned off via environment variable on this computer."
            : "这台电脑已通过环境变量关闭，无法在此修改。"
    }

    static var deviceOfflineCaption: String {
        isEnglish
            ? "Connect to this computer to change this setting."
            : "设备当前离线，连接后可修改此设置。"
    }

    static var saveFailedToast: String {
        isEnglish ? "Couldn't save setting. Please try again." : "未能保存设置，请稍后重试。"
    }

    static var dialogIntro: String {
        isEnglish
            ? "When turned on, anonymous counts and stability signals help us see which features matter most, fix bugs faster, and improve Agent compatibility. You can turn it off anytime."
            : "开启后，应用会匿名告诉我们哪些功能常用、哪些地方容易卡顿或出错，帮助我们优先修问题、适配更多 Agent，并把常用体验做得更顺手。你可以随时关闭。"
    }

    static var collectedHeading: String {
        isEnglish ? "What's Collected" : "会收集什么"
    }

    static var notCollectedHeading: String {
        isEnglish ? "What's Never Collected" : "不会收集什么"
    }

    static var handlingHeading: String {
        isEnglish ? "How Data Is Handled" : "数据如何处理"
    }

    static var handlingBody: String {
        isEnglish
            ? "Sensitive details are stripped locally before anything leaves your device. Reports use a random anonymous ID that rotates every month, carry no sign-in credentials, and can't be linked to your account or tracked across months. We only look at overall trends; turning the switch off stops reporting immediately and clears unsent local data."
            : "所有信息都会先在本地去掉敏感内容，再通过每月自动更换的随机匿名编号发送，不带你的登录账号，无法关联到你本人，也无法跨月追踪设备。我们只汇总统计整体趋势；关闭开关后会立刻停止发送并清空本地未发出的缓存。"
    }

    static var collectedItems: [DisclosureItem] {
        if isEnglish {
            return [
                DisclosureItem(
                    id: "env",
                    title: "App & System Environment",
                    detail: "App version, operating system, device type, and release channel."
                ),
                DisclosureItem(
                    id: "agents",
                    title: "Built-in Agent Usage",
                    detail: "Which built-in Agents are installed or used, launch and session counts, and connection type."
                ),
                DisclosureItem(
                    id: "features",
                    title: "Core Feature Counts",
                    detail: "How often features like Terminal, Files, Port Previews, Live Activities, and Notifications are opened."
                ),
                DisclosureItem(
                    id: "stability",
                    title: "Stability & Error Types",
                    detail: "Coarse connection latency ranges and general categories when an action or screen fails."
                ),
            ]
        }
        return [
            DisclosureItem(
                id: "env",
                title: "版本与运行环境",
                detail: "应用版本、操作系统类型和版本、设备类型以及所处发布通道。"
            ),
            DisclosureItem(
                id: "agents",
                title: "内置 Agent 使用情况",
                detail: "安装了哪些内置 Agent、启动和使用的次数，以及当前使用的连接方式。"
            ),
            DisclosureItem(
                id: "features",
                title: "常用功能频次",
                detail: "终端、文件浏览、端口预览、灵动岛与推送通知等常用功能的打开次数。"
            ),
            DisclosureItem(
                id: "stability",
                title: "稳定性与出错类型",
                detail: "连接大致耗时区间，以及连接或界面出错时的粗略分类。"
            ),
        ]
    }

    static var notCollectedItems: [DisclosureItem] {
        if isEnglish {
            return [
                DisclosureItem(
                    id: "content",
                    title: "Conversations & Code",
                    detail: "Never reads or sends your prompts, replies, conversation titles, source code, files, or terminal output."
                ),
                DisclosureItem(
                    id: "identity",
                    title: "Paths & Personal Identity",
                    detail: "Never collects folder paths, repository names, computer names, emails, sign-in credentials, or IP addresses."
                ),
                DisclosureItem(
                    id: "secrets",
                    title: "Keys & Custom Details",
                    detail: "Never collects model keys, tokens, or command arguments; custom Agents are recorded only as \"Custom\"."
                ),
            ]
        }
        return [
            DisclosureItem(
                id: "content",
                title: "对话与代码内容",
                detail: "绝不读取或发送你的提问、回复、对话标题、源代码、文件内容或终端输出。"
            ),
            DisclosureItem(
                id: "identity",
                title: "路径与个人身份",
                detail: "不收集文件夹路径、仓库名、电脑名称、账号邮箱、登录状态或网络地址。"
            ),
            DisclosureItem(
                id: "secrets",
                title: "密钥与自定义信息",
                detail: "不收集模型密钥、令牌或命令行参数；自定义 Agent 统一只记为「自定义」。"
            ),
        ]
    }
}

// MARK: - Plain-Language Info Modal Sheet

struct TelemetryInfoSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text(TelemetryCopy.dialogIntro)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    infoGroup(
                        symbol: "checkmark",
                        tint: AppTheme.statusPositive,
                        heading: TelemetryCopy.collectedHeading,
                        items: TelemetryCopy.collectedItems
                    )

                    Divider()
                        .overlay(AppTheme.border(colorScheme))

                    infoGroup(
                        symbol: "minus",
                        tint: AppTheme.mutedForeground(colorScheme),
                        heading: TelemetryCopy.notCollectedHeading,
                        items: TelemetryCopy.notCollectedItems
                    )

                    Divider()
                        .overlay(AppTheme.border(colorScheme))

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TelemetryCopy.handlingHeading)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text(TelemetryCopy.handlingBody)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
            }
            .navigationTitle(TelemetryCopy.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TelemetryCopy.gotIt) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("telemetry.infoSheet")
    }

    @ViewBuilder
    private func infoGroup(
        symbol: String,
        tint: Color,
        heading: String,
        items: [TelemetryCopy.DisclosureItem]
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(heading)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)

            VStack(alignment: .leading, spacing: 10) {
                ForEach(items) { item in
                    HStack(alignment: .top, spacing: 10) {
                        AppSymbol(symbol, size: 12)
                            .foregroundStyle(tint)
                            .frame(width: 16, alignment: .center)
                            .padding(.top, 3)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                            Text(item.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Single Compact Switch Row + Learn More Link

private struct TelemetryCompactToggleRow: View {
    let subtitle: String
    let isOn: Bool
    let isDisabled: Bool
    let isBusy: Bool
    let accessibilityId: String
    let onToggle: (Bool) -> Void

    @State private var showInfo = false

    var body: some View {
        Toggle(
            isOn: Binding(
                get: { isOn },
                set: { nextValue in onToggle(nextValue) }
            )
        ) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(TelemetryCopy.toggleTitle)
                        .font(.body)
                        .foregroundStyle(.primary)
                    if isBusy {
                        WebSpinner(size: 13)
                    }
                }
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    showInfo = true
                } label: {
                    Text(TelemetryCopy.learnMore)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.primary)
                        .underline()
                }
                .buttonStyle(.plain)
                .padding(.top, 1)
                .accessibilityIdentifier("\(accessibilityId).learnMore")
            }
            .padding(.vertical, 2)
        }
        .appToggleTint()
        .disabled(isDisabled)
        .accessibilityIdentifier(accessibilityId)
        .sheet(isPresented: $showInfo) {
            TelemetryInfoSheet()
        }
    }
}

// MARK: - Entry Point 1: Device Settings Section (Owner Devices Only)

struct DeviceTelemetrySettingsSection: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    let deviceID: String

    @State private var optimisticEnabled: Bool?
    @State private var isSaving = false
    @State private var isRefreshingInfo = false

    private var device: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == deviceID })
    }

    private var deviceInfo: DeviceWatchEventDeviceInfo? {
        workspace.deviceInfos[deviceID]
    }

    private var isAccessible: Bool {
        guard let device else { return false }
        return device.presence == "online" && workspace.isDeviceAccessible(device)
    }

    private var isEnvDisabled: Bool {
        deviceInfo?.settings.telemetryEnvDisabled == true
    }

    private var remoteEnabled: Bool {
        deviceInfo?.settings.telemetryEnabled ?? TelemetryContract.defaultEnabled
    }

    private var effectiveEnabled: Bool {
        if isEnvDisabled { return false }
        return optimisticEnabled ?? remoteEnabled
    }

    private var canToggle: Bool {
        isAccessible && !isEnvDisabled && !isSaving
    }

    private var subtitle: String {
        if isEnvDisabled { return TelemetryCopy.deviceEnvDisabledCaption }
        if !isAccessible { return TelemetryCopy.deviceOfflineCaption }
        return TelemetryCopy.deviceToggleSubtitle
    }

    var body: some View {
        Section {
            TelemetryCompactToggleRow(
                subtitle: subtitle,
                isOn: effectiveEnabled,
                isDisabled: !canToggle,
                isBusy: isSaving || (isRefreshingInfo && deviceInfo == nil),
                accessibilityId: "deviceSettings.telemetryToggle"
            ) { nextValue in
                updateDeviceTelemetry(nextValue)
            }
        }
        .task(id: deviceID) {
            optimisticEnabled = nil
            guard isAccessible else { return }
            isRefreshingInfo = true
            defer { isRefreshingInfo = false }
            await workspace.refreshDeviceMetadata(deviceID: deviceID)
        }
    }

    private func updateDeviceTelemetry(_ nextValue: Bool) {
        guard canToggle else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        let previous = effectiveEnabled
        optimisticEnabled = nextValue
        isSaving = true
        Task {
            defer { isSaving = false }
            do {
                _ = try await workspace.setDeviceTelemetryEnabled(deviceID: deviceID, enabled: nextValue)
                optimisticEnabled = nil
            } catch {
                optimisticEnabled = (previous == remoteEnabled) ? nil : previous
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                navigation.showToast(TelemetryCopy.saveFailedToast, tone: "error")
            }
        }
    }
}

// MARK: - Entry Point 2: App Settings Inline Row & Deep-Link Page

struct AppTelemetryInlineRow: View {
    @Environment(SettingsStore.self) private var settings
    @Environment(\.aaTelemetry) private var telemetry

    private var isEnvDisabled: Bool {
        TelemetryReporter.isTelemetryDisabledByEnv(ProcessInfo.processInfo.environment)
    }

    private var effectiveEnabled: Bool {
        isEnvDisabled ? false : settings.telemetryEnabled
    }

    var body: some View {
        TelemetryCompactToggleRow(
            subtitle: isEnvDisabled ? TelemetryCopy.appEnvDisabledCaption : TelemetryCopy.appToggleSubtitle,
            isOn: effectiveEnabled,
            isDisabled: isEnvDisabled,
            isBusy: false,
            accessibilityId: "settings.telemetry"
        ) { nextValue in
            guard !isEnvDisabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let telemetry {
                settings.setAppTelemetryEnabled(nextValue, telemetry: telemetry)
            }
        }
    }
}

struct AppTelemetrySettingsPage: View {
    var body: some View {
        WebAlignedList {
            Section {
                AppTelemetryInlineRow()
            }
        }
        .settingsPage(TelemetryCopy.title)
    }
}
