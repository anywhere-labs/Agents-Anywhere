// Shared Product Improvement Program (anonymous telemetry & diagnostics) disclosure and settings views:
// - `TelemetryCopy`: calm, jargon-free bilingual (`zh-CN` / `en`) copy aligned with `apple-ux-writing`.
// - `TelemetryDisclosureSection`: reusable transparent two-part disclosure (Collected vs Never Collected).
// - `DeviceTelemetrySettingsSection`: Entry Point 1 inside `DeviceSettingsSheet` for owner devices.
// - `AppTelemetrySettingsPage`: Entry Point 2 inside `AccountSettingsSheet` (`此应用 › 用户体验改进计划`).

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
        isEnglish ? "Share Anonymous Diagnostics" : "参与用户体验改进计划"
    }

    static var appToggleSubtitle: String {
        isEnglish
            ? "Send anonymous usage counts and crash categories to improve this app. Turn off anytime."
            : "发送匿名使用计数与错误分类，帮助改进此应用的体验，可随时关闭。"
    }

    static var deviceToggleSubtitle: String {
        isEnglish
            ? "Controls anonymous usage and diagnostics for this computer. Turn off anytime."
            : "仅控制这台电脑的匿名统计与诊断上报，可随时关闭。"
    }

    static var appEnvDisabledCaption: String {
        isEnglish
            ? "Turned off by an environment variable (AA_TELEMETRY or DO_NOT_TRACK)."
            : "已通过环境变量（AA_TELEMETRY 或 DO_NOT_TRACK）关闭，无法在界面开启。"
    }

    static var deviceEnvDisabledCaption: String {
        isEnglish
            ? "Disabled on this computer by an environment variable (AA_TELEMETRY or DO_NOT_TRACK)."
            : "这台电脑已通过环境变量（AA_TELEMETRY 或 DO_NOT_TRACK）关闭，界面开关已锁定。"
    }

    static var deviceOfflineCaption: String {
        isEnglish
            ? "Connect to this computer to change its improvement program setting."
            : "设备当前离线或未完成配对，连接后可修改这台电脑的改进计划设置。"
    }

    static var appFooterNote: String {
        isEnglish
            ? "Applies to this iPhone or iPad only and doesn't change your computers' settings. Sent anonymously only while connected to a server, with no account details."
            : "仅控制此应用的匿名统计，不影响各台电脑的独立设置。仅在已连接服务器时匿名上报，不携带登录凭据。"
    }

    static var saveFailedToast: String {
        isEnglish ? "Couldn't save setting. Please try again." : "未能保存设置，请稍后重试。"
    }

    static var collectedHeading: String {
        isEnglish ? "Collected (Anonymous Counts & Environment)" : "会收集（匿名计数与运行环境）"
    }

    static var notCollectedHeading: String {
        isEnglish ? "Never Collected (Redacted or Blocked Locally)" : "不会收集（自动脱敏或本地拦截）"
    }

    static var collectedItems: [DisclosureItem] {
        if isEnglish {
            return [
                DisclosureItem(
                    id: "env",
                    title: "App Version & System Environment",
                    detail: "App version, major OS version, release channel, and device type."
                ),
                DisclosureItem(
                    id: "agents",
                    title: "Built-in Agent Usage",
                    detail: "Install, launch, and session counts for built-in agents to guide compatibility."
                ),
                DisclosureItem(
                    id: "features",
                    title: "Core Feature Counts",
                    detail: "Usage counts for Terminal, Files, Port Previews, Live Activities, and Notifications."
                ),
                DisclosureItem(
                    id: "stability",
                    title: "Stability & Error Categories",
                    detail: "Connection type, coarse latency ranges, and predefined error categories."
                ),
            ]
        }
        return [
            DisclosureItem(
                id: "env",
                title: "版本与系统环境",
                detail: "应用版本、系统主版本、发布通道与设备形态。"
            ),
            DisclosureItem(
                id: "agents",
                title: "内置 Agent 生态",
                detail: "内置 Agent 的安装、启动与会话计数，用于评估兼容优先级。"
            ),
            DisclosureItem(
                id: "features",
                title: "核心功能频次",
                detail: "终端、文件、端口预览、灵动岛与通知等核心功能的使用次数。"
            ),
            DisclosureItem(
                id: "stability",
                title: "稳定性与错误分类",
                detail: "连接方式、粗粒度耗时区间，以及经归类后的有限错误类型。"
            ),
        ]
    }

    static var notCollectedItems: [DisclosureItem] {
        if isEnglish {
            return [
                DisclosureItem(
                    id: "content",
                    title: "Conversations & Code",
                    detail: "Never collects prompts, messages, conversation titles, source code, or attachments."
                ),
                DisclosureItem(
                    id: "identity",
                    title: "Paths & Personal Identity",
                    detail: "Never collects folder paths, repository names, email, account, device name, or IP address."
                ),
                DisclosureItem(
                    id: "secrets",
                    title: "Credentials & Custom Names",
                    detail: "Never collects model keys, tokens, or command arguments; custom agents are recorded only as \"custom\"."
                ),
                DisclosureItem(
                    id: "anon",
                    title: "Monthly Rotating Anonymous ID",
                    detail: "A random anonymous ID resets every month, stays separate from your account and devices, and requests carry no sign-in credentials."
                ),
            ]
        }
        return [
            DisclosureItem(
                id: "content",
                title: "对话与代码内容",
                detail: "绝不收集提示词、对话正文、会话标题、源代码或附件。"
            ),
            DisclosureItem(
                id: "identity",
                title: "路径与个人身份",
                detail: "绝不收集项目路径、仓库名、邮箱、账号、设备名或 IP 地址。"
            ),
            DisclosureItem(
                id: "secrets",
                title: "凭据与自定义名称",
                detail: "绝不收集模型密钥、令牌或命令行参数；所有自定义 Agent 统一记为「自定义」。"
            ),
            DisclosureItem(
                id: "anon",
                title: "定期轮转匿名标识",
                detail: "随机匿名标识每月自动重置，与你的账号和设备彻底隔离，上报不携带登录凭据。"
            ),
        ]
    }
}

// MARK: - Shared Two-Part Transparent Disclosure View

/// Reusable two-part disclosure detailing what the Product Improvement Program collects and never collects.
/// Designed to sit directly inside a `Section` of any `WebAlignedList` (Device Settings & App Settings).
struct TelemetryDisclosureSection: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            disclosureGroup(
                symbol: "checkmark.circle",
                tint: AppTheme.statusPositive,
                heading: TelemetryCopy.collectedHeading,
                items: TelemetryCopy.collectedItems
            )

            Divider()
                .overlay(AppTheme.border(colorScheme))

            disclosureGroup(
                symbol: "xmark.circle",
                tint: AppTheme.mutedForeground(colorScheme),
                heading: TelemetryCopy.notCollectedHeading,
                items: TelemetryCopy.notCollectedItems
            )
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("telemetry.disclosure")
    }

    @ViewBuilder
    private func disclosureGroup(
        symbol: String,
        tint: Color,
        heading: String,
        items: [TelemetryCopy.DisclosureItem]
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                AppSymbol(symbol, size: 15)
                    .foregroundStyle(tint)
                Text(heading)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 8) {
                ForEach(items) { item in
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
                    .padding(.leading, 22)
                }
            }
        }
    }
}

// MARK: - Entry Point 1: Device Settings Section (Owner Devices Only)

struct DeviceTelemetrySettingsSection: View {
    @Bindable var model: AppModel
    let deviceID: String

    @Environment(\.colorScheme) private var colorScheme
    @State private var optimisticEnabled: Bool?
    @State private var isSaving = false
    @State private var isRefreshingInfo = false

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == deviceID })
    }

    private var deviceInfo: DeviceWatchEventDeviceInfo? {
        model.deviceInfos[deviceID]
    }

    private var isAccessible: Bool {
        guard let device else { return false }
        return device.presence == "online" && model.isDeviceAccessible(device)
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

    var body: some View {
        Section {
            Toggle(
                isOn: Binding(
                    get: { effectiveEnabled },
                    set: { nextValue in
                        updateDeviceTelemetry(nextValue)
                    }
                )
            ) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(TelemetryCopy.toggleTitle)
                            .font(.body)
                            .foregroundStyle(.primary)
                        if isSaving || (isRefreshingInfo && deviceInfo == nil) {
                            WebSpinner(size: 13)
                        }
                    }
                    Text(TelemetryCopy.deviceToggleSubtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 2)
            }
            .appToggleTint()
            .disabled(!canToggle)
            .accessibilityIdentifier("deviceSettings.telemetryToggle")

            if isEnvDisabled {
                statusNoticeRow(
                    symbol: "info.circle",
                    text: TelemetryCopy.deviceEnvDisabledCaption
                )
            } else if !isAccessible {
                statusNoticeRow(
                    symbol: "wifi.slash",
                    text: TelemetryCopy.deviceOfflineCaption
                )
            }

            TelemetryDisclosureSection()
        } header: {
            Text(TelemetryCopy.title)
        }
        .task(id: deviceID) {
            optimisticEnabled = nil
            guard isAccessible else { return }
            isRefreshingInfo = true
            defer { isRefreshingInfo = false }
            await model.refreshDeviceMetadata(deviceID: deviceID)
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
                _ = try await model.setDeviceTelemetryEnabled(deviceID: deviceID, enabled: nextValue)
                optimisticEnabled = nil
            } catch {
                optimisticEnabled = (previous == remoteEnabled) ? nil : previous
                UINotificationFeedbackGenerator().notificationOccurred(.error)
                model.showToast(TelemetryCopy.saveFailedToast, tone: "error")
            }
        }
    }

    @ViewBuilder
    private func statusNoticeRow(symbol: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            AppSymbol(symbol, size: 14)
                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                .padding(.top, 1.5)
            Text(text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Entry Point 2: App Settings Page (`设置 › 此应用 › 用户体验改进计划`)

struct AppTelemetrySettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme

    private var isEnvDisabled: Bool {
        TelemetryReporter.isTelemetryDisabledByEnv()
    }

    private var effectiveEnabled: Bool {
        isEnvDisabled ? false : model.telemetryEnabled
    }

    var body: some View {
        WebAlignedList {
            Section {
                Toggle(
                    isOn: Binding(
                        get: { effectiveEnabled },
                        set: { nextValue in
                            guard !isEnvDisabled else { return }
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            model.setAppTelemetryEnabled(nextValue)
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(TelemetryCopy.toggleTitle)
                            .font(.body)
                            .foregroundStyle(.primary)
                        Text(TelemetryCopy.appToggleSubtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                }
                .appToggleTint()
                .disabled(isEnvDisabled)
                .accessibilityIdentifier("settings.telemetry.toggle")

                if isEnvDisabled {
                    HStack(alignment: .top, spacing: 8) {
                        AppSymbol("info.circle", size: 14)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                            .padding(.top, 1.5)
                        Text(TelemetryCopy.appEnvDisabledCaption)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                }

                TelemetryDisclosureSection()
            } header: {
                Text(TelemetryCopy.title)
            } footer: {
                Text(TelemetryCopy.appFooterNote)
            }
        }
        .settingsPage(TelemetryCopy.title)
    }
}
