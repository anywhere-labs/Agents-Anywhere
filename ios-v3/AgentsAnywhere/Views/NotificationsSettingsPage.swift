// Notifications & Live Activity settings page (`#1263`).
// Supports both signed-in cloud accounts and LAN-only / signed-out direct workspaces,
// with independent normal-notification, Live Activity, and Push-to-Start controls.

import AAClientCore
import SwiftUI
import UIKit

struct NotificationsSettingsPage: View {
    @Environment(SettingsStore.self) private var settings
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(\.aaLiveActivity) private var liveActivity
    var onRequestPushPermission: () -> Void

    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var authStatus: NotificationPermissionState = .notDetermined

    private var anyAlertChannelEnabled: Bool {
        settings.pushEnabledByUser || settings.liveActivitiesEnabled
    }

    var body: some View {
        @Bindable var settings = settings
        WebAlignedList {
            channelsSection(settings: settings)
            liveActivitySection(settings: settings)
            categoriesSection(settings: settings)
            soundSection(settings: settings)
            if workspace.isSignedIn {
                sharedActivitySection
            }
            previewSection
        }
        .settingsPage("通知")
        .task {
            await refreshAuthorizationStatus()
            if workspace.isSignedIn {
                await settings.hydratePushPreferences()
            }
        }
    }

    // MARK: - 1. 普通通知与系统权限

    private func channelsSection(settings: SettingsStore) -> some View {
        @Bindable var settings = settings
        return Section {
            Toggle(isOn: Binding(
                get: { settings.pushEnabledByUser },
                set: { enabled in
                    if enabled { onRequestPushPermission() }
                    Task {
                        await settings.setPushEnabled(enabled)
                        await refreshAuthorizationStatus()
                    }
                }
            )) {
                SettingsRow(title: "普通通知", symbol: "bell")
            }
            .appToggleTint()
            .accessibilityIdentifier("settings.notifications.pushEnabledToggle")

            SettingsRow(title: "系统通知权限", symbol: "checkmark.shield", value: systemPermissionText)

            if authStatus == .denied {
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                } label: {
                    SettingsRow(title: "前往系统设置开启通知", symbol: "arrow.up.right.square")
                }
            } else if authStatus == .notDetermined {
                Button {
                    onRequestPushPermission()
                    Task {
                        try? await Task.sleep(for: .milliseconds(600))
                        await refreshAuthorizationStatus()
                    }
                } label: {
                    SettingsRow(title: "允许本机发送通知", symbol: "bell.badge")
                }
            }

            Toggle(isOn: $settings.notifyOnlyWhenBackground) {
                SettingsRow(title: "仅在后台提醒", symbol: "moon")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.onlyWhenBackgroundToggle")

            if workspace.isSignedIn {
                SettingsRow(title: "推送状态", symbol: "cloud", value: pushChannelDescription)
            }
        } header: {
            Text("通知")
        } footer: {
            if !workspace.isSignedIn {
                Text("局域网直连模式下，应用打开时会在本机发出本地通知，并直接显示对话标题与详情。")
            } else if settings.pushEnabledByUser && settings.pushState.activeRoute == .disabled {
                Text("当前服务器未开启推送服务，切到后台后无法接收离线通知。端到端加密设备仅提醒状态，不发送对话内容。")
            } else {
                Text("关闭普通通知后，仍可单独使用灵动岛查看运行状态。端到端加密设备仅提醒状态，不发送对话内容。")
            }
        }
    }

    // MARK: - 2. 灵动岛与实时活动

    private func liveActivitySection(settings: SettingsStore) -> some View {
        @Bindable var settings = settings
        return Section {
            Toggle(isOn: $settings.liveActivitiesEnabled) {
                SettingsRow(title: "灵动岛与实时活动", symbol: "bolt")
            }
            .appToggleTint()
            .accessibilityIdentifier("settings.notifications.liveActivitiesEnabledToggle")

            if settings.liveActivitiesEnabled {
                if workspace.isSignedIn {
                    if settings.pushState.liveActivityPushToStartEnabled {
                        Toggle(isOn: $settings.liveActivityPushToStartEnabled) {
                            SettingsRow(title: "跨设备自动上岛", symbol: "iphone.radiowaves.left.and.right")
                        }
                        .appToggleTint()
                        .accessibilityIdentifier("settings.notifications.pushToStartToggle")
                    } else {
                        SettingsRow(
                            title: "跨设备自动上岛",
                            symbol: "iphone.radiowaves.left.and.right",
                            value: "服务器暂不支持"
                        )
                    }
                }

                Toggle(isOn: $settings.liveActivityExpandOnProgress) {
                    SettingsRow(title: "进度更新时静默展开", symbol: "list.clipboard")
                }
                .appToggleTint()
                .accessibilityIdentifier("settings.notifications.liveActivityExpandOnProgressToggle")

                if workspace.isSignedIn && !settings.pushState.liveActivityPushEnabled {
                    SettingsRow(title: "后台实时更新", symbol: "cloud", value: "暂不可用")
                }
            }

            if let liveActivity, !liveActivity.isSupportedBySystem {
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                } label: {
                    SettingsRow(title: "在系统设置中开启实时活动", symbol: "arrow.up.right.square")
                }
            }
        } header: {
            Text("灵动岛")
        } footer: {
            if !workspace.isSignedIn {
                Text("局域网直连模式下，应用打开时会在灵动岛跟踪当前对话进度与等待确认，直接显示真实标题，不经过云端服务器。")
            } else if !settings.pushState.liveActivityPushEnabled {
                Text("当前服务器未开启实时活动推送，灵动岛仅在应用打开时同步状态，切到后台后不会自动刷新。端到端加密设备不显示对话标题。")
            } else if settings.pushState.liveActivityPushToStartEnabled {
                Text("最多同时展示 3 个活跃对话。在其他设备启动任务时可自动在锁屏与灵动岛显示，手动滑走后 10 分钟内不会重复弹出。端到端加密设备不显示对话标题。")
            } else {
                Text("最多同时展示 3 个活跃对话；已上岛的对话在需要确认、完成或出错时会自动展开，不再重复弹出横幅。当前服务器暂不支持其他设备自动上岛，在手机上打开应用后可继续后台刷新。")
            }
        }
    }

    // MARK: - 3. 统一提醒类别

    private func categoriesSection(settings: SettingsStore) -> some View {
        @Bindable var settings = settings
        return Section {
            Toggle(isOn: $settings.notifyOnApproval) {
                SettingsRow(title: "等待审批", symbol: "hand.raised")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.approvalToggle")

            Toggle(isOn: $settings.notifyOnQuestion) {
                SettingsRow(title: "Agent 提问", symbol: "questionmark.bubble", value: settings.notifyQuestionSound ? nil : "静音")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.questionToggle")

            Toggle(isOn: $settings.notifyOnComplete) {
                SettingsRow(title: "完成提醒", symbol: "checkmark.circle")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.completeToggle")

            Toggle(isOn: $settings.notifyOnError) {
                SettingsRow(title: "出错提醒", symbol: "exclamationmark.circle")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.errorToggle")
        } header: {
            Text("提醒类别")
        } footer: {
            Text("关闭某类提醒后，灵动岛仍会静默更新状态，但不会响铃、自动展开或弹出横幅。Agent 提问不会打断当前执行，默认保持静音。")
        }
    }

    // MARK: - 4. 提示音

    private func soundSection(settings: SettingsStore) -> some View {
        @Bindable var settings = settings
        return Section {
            Toggle(isOn: $settings.notifySound) {
                SettingsRow(title: "提示音", symbol: "speaker.wave.2")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.soundToggle")

            if settings.notifySound {
                Toggle(isOn: $settings.notifyQuestionSound) {
                    SettingsRow(title: "Agent 提问播放提示音", symbol: "speaker.wave.1")
                }
                .appToggleTint()
                .disabled(!anyAlertChannelEnabled || !settings.notifyOnQuestion)
                .accessibilityIdentifier("settings.notifications.questionSoundToggle")
            }
        } header: {
            Text("声音")
        } footer: {
            Text("等待审批、完成和出错提醒默认播放提示音；Agent 提问默认静音，需要时可单独开启。")
        }
    }

    // MARK: - 5. 共享设备动态（仅云端登录态显示）

    private var sharedActivitySection: some View {
        Section {
            Toggle(
                isOn: Binding(
                    get: { settings.notifySharedActivity },
                    set: { newValue in
                        Task { await settings.setNotifySharedActivity(newValue) }
                    }
                )
            ) {
                HStack(spacing: 12) {
                    Image(systemName: "person.2")
                        .font(.system(size: 16, weight: .regular))
                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                        .frame(width: 22, alignment: .center)
                    Text("共享设备动态")
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if settings.isSavingNotifySharedActivity {
                        WebSpinner(size: 13, color: .secondary)
                    }
                }
                .padding(.vertical, 2)
            }
            .appToggleTint()
            .disabled(settings.isSavingNotifySharedActivity)
            .accessibilityIdentifier("settings.notifications.sharedActivityToggle")
        } header: {
            Text("共享与协作")
        } footer: {
            Text("协作者使用你的设备，或他人共享给你的设备产生动态时提醒。")
        }
    }

    // MARK: - 6. 测试与预览

    private var previewSection: some View {
        Section {
            Button {
                Task {
                    try? await LocalNotificationDispatcher.postTestNotification(workspace: workspace, settings: settings)
                    await refreshAuthorizationStatus()
                }
            } label: {
                SettingsRow(title: "发送测试通知", symbol: "bell")
            }
            .disabled(!settings.pushEnabledByUser)

            Button {
                guard let liveActivity else { return }
                if liveActivity.isDemoActivity {
                    liveActivity.endAll()
                } else {
                    _ = liveActivity.startDemoPreview(mode: "running")
                }
            } label: {
                SettingsRow(
                    title: (liveActivity?.isDemoActivity == true) ? "关闭灵动岛预览" : "预览灵动岛效果",
                    symbol: "sparkles"
                )
            }
            .disabled(!settings.liveActivitiesEnabled)
        } footer: {
            Text("可分别测试带 Agent 标志的本地通知横幅，以及灵动岛与锁屏实时活动卡片。")
        }
    }

    private var systemPermissionText: String {
        switch authStatus {
        case .authorized, .provisional: return "已允许"
        case .denied: return "已在系统设置关闭"
        case .notDetermined: return "尚未请求"
        case .unsupported: return "当前设备不支持"
        case .unknown: return "未知"
        }
    }

    private var pushChannelDescription: String {
        guard settings.pushEnabledByUser else { return "已关闭" }
        if let err = settings.pushState.lastError { return "连接失败（\(err)）" }
        switch settings.pushState.activeRoute {
        case .disabled:
            return "仅前台可用"
        case .jpush, .apns:
            return settings.pushState.registeredToken != nil ? "已就绪" : "正在连接推送服务…"
        }
    }

    private func refreshAuthorizationStatus() async {
        authStatus = await settings.kernel.peripherals.notification.permissionState()
    }
}
