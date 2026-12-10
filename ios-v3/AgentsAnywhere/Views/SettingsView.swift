import AAClientCore
import SwiftUI

/// Native iOS Settings sheet covering account, push route diagnostics, paired E2EE devices and offline cache management.
struct SettingsView: View {
    @Bindable var model: AppModel
    let onRequestPushPermission: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var pairedRecords: [DeviceTrustRecord] = []
    @State private var cacheClearedNotice = false

    var body: some View {
        NavigationStack {
            List {
                if let user = model.currentUser {
                    Section("账号") {
                        LabeledContent("用户", value: user.label)
                        LabeledContent("邮箱", value: user.email)
                        if !model.serverURLText.isEmpty {
                            LabeledContent("服务器", value: model.serverURLText)
                        }
                    }
                }

                Section("通知推送") {
                    Toggle("接收审批与状态通知", isOn: Binding(
                        get: { model.pushEnabledByUser },
                        set: { newValue in
                            if newValue { onRequestPushPermission() }
                            Task { await model.setPushEnabled(newValue) }
                        }
                    ))
                    LabeledContent("当前推送通道", value: pushRouteLabel(model.pushState.activeRoute))
                    if let err = model.pushState.lastError {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }

                Section("已配对的加密设备（绿锁）") {
                    if pairedRecords.isEmpty {
                        Text("暂无已配对的加密设备")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(pairedRecords, id: \.deviceID) { rec in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(rec.deviceNameHint ?? rec.deviceID)
                                        .font(.body)
                                    Text(rec.deviceID)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "lock.fill")
                                    .foregroundStyle(.green)
                            }
                            .swipeActions(edge: .trailing) {
                                Button("移除", role: .destructive) {
                                    Task {
                                        await model.removeDevicePairing(rec.deviceID)
                                        pairedRecords = model.trust.allRecords()
                                    }
                                }
                            }
                        }
                    }
                }

                Section("本地离线缓存") {
                    Button("清空离线缓存") {
                        Task {
                            await model.clearCache()
                            cacheClearedNotice = true
                        }
                    }
                    if cacheClearedNotice {
                        Text("已清空本地缓存")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Section {
                    Button("退出登录", role: .destructive) {
                        Task {
                            await model.signOut()
                            dismiss()
                        }
                    }
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .onAppear {
                pairedRecords = model.trust.allRecords()
            }
        }
    }

    private func pushRouteLabel(_ route: IosPushRoute) -> String {
        switch route {
        case .apns: return "APNs 直连"
        case .jpush: return "极光推送（JPush）"
        case .disabled: return "服务端未开启"
        }
    }
}
