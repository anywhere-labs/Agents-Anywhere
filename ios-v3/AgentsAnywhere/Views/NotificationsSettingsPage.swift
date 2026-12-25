// Notifications & Live Activity settings page (`#1263`).
// Supports both signed-in cloud accounts and LAN-only / signed-out direct workspaces,
// with independent normal-notification, Live Activity, and Push-to-Start controls.

import AAClientCore
import SwiftUI
import UIKit
import UserNotifications

struct NotificationsSettingsPage: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void

    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var authStatus: UNAuthorizationStatus = .notDetermined

    private var anyAlertChannelEnabled: Bool {
        model.pushEnabledByUser || model.liveActivitiesEnabled
    }

    var body: some View {
        WebAlignedList {
            channelsSection
            liveActivitySection
            categoriesSection
            soundSection
            if model.isSignedIn {
                sharedActivitySection
            }
            previewSection
        }
        .settingsPage("通知")
        .task {
            await refreshAuthorizationStatus()
            if model.isSignedIn {
                await model.hydratePushPreferences()
            }
        }
    }

    // MARK: - 1. 普通通知与系统权限

    private var channelsSection: some View {
        Section {
            Toggle(isOn: Binding(
                get: { model.pushEnabledByUser },
                set: { enabled in
                    if enabled { onRequestPushPermission() }
                    Task {
                        await model.setPushEnabled(enabled)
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

            Toggle(isOn: $model.notifyOnlyWhenBackground) {
                SettingsRow(title: "仅在后台提醒", symbol: "moon")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.onlyWhenBackgroundToggle")

            if model.isSignedIn {
                SettingsRow(title: "推送状态", symbol: "cloud", value: pushChannelDescription)
            }
        } header: {
            Text("通知")
        } footer: {
            if !model.isSignedIn {
                Text("局域网直连模式下，应用打开时会在本机发出本地通知，并直接显示对话标题与详情。")
            } else if model.pushEnabledByUser && model.pushState.activeRoute == .disabled {
                Text("当前服务器未开启推送服务，切到后台后无法接收离线通知。端到端加密设备仅提醒状态，不发送对话内容。")
            } else {
                Text("关闭普通通知后，仍可单独使用灵动岛查看运行状态。端到端加密设备仅提醒状态，不发送对话内容。")
            }
        }
    }

    // MARK: - 2. 灵动岛与实时活动

    private var liveActivitySection: some View {
        Section {
            Toggle(isOn: $model.liveActivitiesEnabled) {
                SettingsRow(title: "灵动岛与实时活动", symbol: "bolt")
            }
            .appToggleTint()
            .accessibilityIdentifier("settings.notifications.liveActivitiesEnabledToggle")

            if model.liveActivitiesEnabled {
                if model.isSignedIn {
                    if model.pushState.liveActivityPushToStartEnabled {
                        Toggle(isOn: $model.liveActivityPushToStartEnabled) {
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

                Toggle(isOn: $model.liveActivityExpandOnProgress) {
                    SettingsRow(title: "进度更新时静默展开", symbol: "list.clipboard")
                }
                .appToggleTint()
                .accessibilityIdentifier("settings.notifications.liveActivityExpandOnProgressToggle")

                if model.isSignedIn && !model.pushState.liveActivityPushEnabled {
                    SettingsRow(title: "后台实时更新", symbol: "cloud", value: "暂不可用")
                }
            }

            if !model.liveActivity.isSupportedBySystem {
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
            if !model.isSignedIn {
                Text("局域网直连模式下，应用打开时会在灵动岛跟踪当前对话进度与等待确认，直接显示真实标题，不经过云端服务器。")
            } else if !model.pushState.liveActivityPushEnabled {
                Text("当前服务器未开启实时活动推送，灵动岛仅在应用打开时同步状态，切到后台后不会自动刷新。端到端加密设备不显示对话标题。")
            } else if model.pushState.liveActivityPushToStartEnabled {
                Text("最多同时展示 3 个活跃对话。在其他设备启动任务时可自动在锁屏与灵动岛显示，手动滑走后 10 分钟内不会重复弹出。端到端加密设备不显示对话标题。")
            } else {
                Text("最多同时展示 3 个活跃对话；已上岛的对话在需要确认、完成或出错时会自动展开，不再重复弹出横幅。当前服务器暂不支持其他设备自动上岛，在手机上打开应用后可继续后台刷新。")
            }
        }
    }

    // MARK: - 3. 统一提醒类别

    private var categoriesSection: some View {
        Section {
            Toggle(isOn: $model.notifyOnApproval) {
                SettingsRow(title: "等待审批", symbol: "hand.raised")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.approvalToggle")

            Toggle(isOn: $model.notifyOnQuestion) {
                SettingsRow(title: "Agent 提问", symbol: "questionmark.bubble", value: model.notifyQuestionSound ? nil : "静音")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.questionToggle")

            Toggle(isOn: $model.notifyOnComplete) {
                SettingsRow(title: "完成提醒", symbol: "checkmark.circle")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.completeToggle")

            Toggle(isOn: $model.notifyOnError) {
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

    private var soundSection: some View {
        Section {
            Toggle(isOn: $model.notifySound) {
                SettingsRow(title: "提示音", symbol: "speaker.wave.2")
            }
            .appToggleTint()
            .disabled(!anyAlertChannelEnabled)
            .accessibilityIdentifier("settings.notifications.soundToggle")

            if model.notifySound {
                Toggle(isOn: $model.notifyQuestionSound) {
                    SettingsRow(title: "Agent 提问播放提示音", symbol: "speaker.wave.1")
                }
                .appToggleTint()
                .disabled(!anyAlertChannelEnabled || !model.notifyOnQuestion)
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
                    get: { model.notifySharedActivity },
                    set: { newValue in
                        Task { await model.setNotifySharedActivity(newValue) }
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
                    if model.isSavingNotifySharedActivity {
                        WebSpinner(size: 13, color: .secondary)
                    }
                }
                .padding(.vertical, 2)
            }
            .appToggleTint()
            .disabled(model.isSavingNotifySharedActivity)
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
                    try? await LocalNotificationDispatcher.postTestNotification(from: model)
                    await refreshAuthorizationStatus()
                }
            } label: {
                SettingsRow(title: "发送测试通知", symbol: "bell")
            }
            .disabled(!model.pushEnabledByUser)

            Button {
                if model.liveActivity.isDemoActivity {
                    model.liveActivity.endAll()
                } else {
                    _ = model.liveActivity.startDemoPreview(mode: "running")
                }
            } label: {
                SettingsRow(
                    title: model.liveActivity.isDemoActivity ? "关闭灵动岛预览" : "预览灵动岛效果",
                    symbol: "sparkles"
                )
            }
            .disabled(!model.liveActivitiesEnabled)
        } footer: {
            Text("可分别测试带 Agent 标志的本地通知横幅，以及灵动岛与锁屏实时活动卡片。")
        }
    }

    private var systemPermissionText: String {
        switch authStatus {
        case .authorized, .provisional, .ephemeral: return "已允许"
        case .denied: return "已在系统设置关闭"
        case .notDetermined: return "尚未请求"
        @unknown default: return "未知"
        }
    }

    private var pushChannelDescription: String {
        guard model.pushEnabledByUser else { return "已关闭" }
        if let err = model.pushState.lastError { return "连接失败（\(err)）" }
        switch model.pushState.activeRoute {
        case .disabled:
            return "仅前台可用"
        case .jpush, .apns:
            return model.pushState.registeredToken != nil ? "已就绪" : "正在连接推送服务…"
        }
    }

    private func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authStatus = settings.authorizationStatus
    }
}
