// V2 `AccountSettingsSheet` + `SettingsComponents` adapted to v3 (`AppAppearance`, Sidebar preferences,
// dual-channel APNs / JPush push status, Control-Plane server details, `TrustStore` Noise_IK E2EE devices,
// offline cache management, and `Lucide.txt` open-source notices).

import AAClientCore
import SwiftUI
import UIKit

struct SettingsRow: View {
    let title: String
    let symbol: String
    var value: String? = nil

    var body: some View {
        if let value, !value.isEmpty {
            LabeledContent {
                Text(value)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            } label: {
                Label(title, appSymbol: symbol)
            }
        } else {
            Label(title, appSymbol: symbol)
        }
    }
}

struct AccountSettingsSheet: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void = {}

    @Environment(\.dismiss) private var dismiss
    @AppStorage(SidebarPreferences.sessionListKey) private var showsSessionList = false
    @AppStorage(SidebarPreferences.compactSessionListKey) private var compactSessionList = false

    @State private var confirmsSignOut = false
    @State private var cacheClearedNotice = false

    var body: some View {
        NavigationStack {
            List {
                if let me = model.currentUser {
                    Section {
                        HStack(spacing: 16) {
                            AccountAvatarView(displayName: me.label, size: 60)
                            VStack(alignment: .leading, spacing: 5) {
                                Text(me.label)
                                    .font(.title3.weight(.semibold))
                                Text(me.email)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                Text(me.isAdmin == true ? "管理员" : "成员")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 10)
                    }
                    .listRowSeparator(.hidden)
                }

                Section("应用") {
                    NavigationLink {
                        AppearanceSettingsPage(model: model)
                    } label: {
                        SettingsRow(
                            title: "外观",
                            symbol: "circle.lefthalf.filled",
                            value: model.appearance.title
                        )
                    }

                    NavigationLink {
                        SettingsLanguagePage()
                    } label: {
                        SettingsRow(
                            title: "语言",
                            symbol: "globe",
                            value: SettingsLanguagePage.currentLanguage
                        )
                    }

                    Toggle(isOn: Binding(
                        get: { !showsSessionList },
                        set: { showsSessionList = !$0 }
                    )) {
                        Label("项目模式", appSymbol: "folder")
                            .labelStyle(.titleAndIcon)
                    }
                    .tint(.green)

                    Toggle(isOn: $compactSessionList) {
                        Label("单行会话", appSymbol: "sidebar.left")
                            .labelStyle(.titleAndIcon)
                    }
                    .tint(.green)
                    .disabled(!showsSessionList)

                    Toggle(isOn: Binding(
                        get: { model.pushEnabledByUser },
                        set: { enabled in
                            if enabled { onRequestPushPermission() }
                            Task { await model.setPushEnabled(enabled) }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Label("消息与审批推送", appSymbol: "bell")
                                .labelStyle(.titleAndIcon)
                            if let pushSummary = pushRouteSummary {
                                Text(pushSummary)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .tint(.green)
                }

                Section("工作区与安全") {
                    NavigationLink {
                        SettingsServerPage(model: model)
                    } label: {
                        SettingsRow(
                            title: "服务器",
                            symbol: "server.rack",
                            value: URL(string: model.serverURLText)?.host ?? model.serverURLText
                        )
                    }

                    NavigationLink {
                        TrustedDevicesSettingsPage(model: model)
                    } label: {
                        let pinnedCount = model.trust.allRecords().count
                        SettingsRow(
                            title: "端到端加密信任设备",
                            symbol: "checkmark.shield",
                            value: pinnedCount > 0 ? "\(pinnedCount) 台" : "未配对"
                        )
                    }

                    Button {
                        Task {
                            await model.clearCache()
                            UINotificationFeedbackGenerator().notificationOccurred(.success)
                            cacheClearedNotice = true
                        }
                    } label: {
                        SettingsRow(
                            title: "清空本地离线缓存",
                            symbol: "trash",
                            value: cacheClearedNotice ? "已清空" : nil
                        )
                    }
                    .foregroundStyle(.primary)
                }

                Section {
                    NavigationLink {
                        SettingsAboutPage()
                    } label: {
                        SettingsRow(title: "关于", symbol: "info.circle")
                    }
                }

                Section {
                    Button(role: .destructive) {
                        confirmsSignOut = true
                    } label: {
                        SettingsRow(title: "退出登录", symbol: "rectangle.portrait.and.arrow.forward")
                            .foregroundStyle(.red)
                    }
                } footer: {
                    Text("Agents Anywhere · \(SettingsAboutPage.version)")
                        .font(.footnote)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 16)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
            .alert("退出登录？", isPresented: $confirmsSignOut) {
                Button("取消", role: .cancel) {}
                Button("退出登录", role: .destructive) {
                    Task {
                        await model.signOut()
                        dismiss()
                    }
                }
            } message: {
                Text("当前账号的登录令牌将从本机移除，重新登录前无法接收远程会话通知。")
            }
        }
        .appSheetPresentation(.expanded)
    }

    private var pushRouteSummary: String? {
        guard model.pushEnabledByUser else { return "已关闭" }
        if let err = model.pushState.lastError {
            return "注册失败：\(err)"
        }
        let route = model.pushState.activeRoute
        if route == .disabled { return "服务端未启用推送" }
        let label = (route == .jpush) ? "极光推送 (JPush)" : "Apple 推送 (APNs)"
        return model.pushState.registeredToken != nil ? "\(label) · 已就绪" : "\(label) · 等待令牌"
    }
}

private struct AppearanceSettingsPage: View {
    @Bindable var model: AppModel

    var body: some View {
        List {
            Section {
                ForEach(AppAppearance.allCases) { option in
                    InlineSelectionButton(
                        title: option.title,
                        isSelected: model.appearance == option
                    ) {
                        model.appearance = option
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("外观")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct SettingsLanguagePage: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        List {
            Section {
                LabeledContent("当前语言", value: Self.currentLanguage)
                Button("前往系统设置切换语言") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                }
            } footer: {
                Text("可在 iOS 系统设置中为 Agents Anywhere 单独选择简体中文或 English；未指定时默认跟随系统语言。")
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("语言")
        .navigationBarTitleDisplayMode(.inline)
    }

    static var currentLanguage: String {
        Bundle.main.preferredLocalizations.first?.hasPrefix("en") == true ? "English" : "简体中文"
    }
}

private struct SettingsServerPage: View {
    let model: AppModel
    @State private var clientFingerprint: String = ""

    var body: some View {
        List {
            Section("连接") {
                LabeledContent("状态", value: model.devicesError == nil ? "已连接" : "重连中")
                if !model.serverURLText.isEmpty {
                    Text(model.serverURLText)
                        .font(.callout.monospaced())
                        .textSelection(.enabled)
                    Button("复制服务器地址", appSymbol: "doc.on.doc") {
                        UIPasteboard.general.string = model.serverURLText
                    }
                }
            }
            if !clientFingerprint.isEmpty {
                Section("本机端到端加密身份") {
                    LabeledContent("X25519 公钥") {
                        Text(clientFingerprint)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Button("复制本机公钥", appSymbol: "key") {
                        UIPasteboard.general.string = clientFingerprint
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("服务器")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if let pub = try? model.identity.publicKey() {
                clientFingerprint = pub
            }
        }
    }
}

private struct TrustedDevicesSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var records: [DeviceTrustRecord] = []

    var body: some View {
        List {
            Section {
                if records.isEmpty {
                    Text("尚未固定任何 Noise_IK 端到端加密设备密钥。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(records, id: \.deviceID) { rec in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                AppSymbol("lock", size: 15)
                                    .foregroundStyle(.green)
                                Text(rec.deviceNameHint ?? rec.deviceID)
                                    .font(.body.weight(.medium))
                                Spacer()
                                Button("移除信任", role: .destructive) {
                                    Task {
                                        await model.removeDevicePairing(rec.deviceID)
                                        reload()
                                    }
                                }
                                .font(.caption)
                                .buttonStyle(.borderless)
                            }
                            Text(rec.devicePub)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(.vertical, 4)
                    }
                }
            } header: {
                Text("已验证密钥的设备")
            } footer: {
                Text("已配对的加密设备受防降级保护：即使控制面被篡改，客户端也会拒绝任何非 Noise_IK 的明文回退。")
            }

            let unpairedEncrypted = model.devices.filter { $0.modeHint == "encrypted" && !model.isDevicePaired($0.id) }
            if !unpairedEncrypted.isEmpty {
                Section("待配对的加密设备") {
                    ForEach(unpairedEncrypted, id: \.id) { dev in
                        Button {
                            dismiss()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                                model.pairingDeviceTarget = dev
                            }
                        } label: {
                            HStack(spacing: 10) {
                                AppSymbol("exclamationmark.shield", size: 16)
                                    .foregroundStyle(.orange)
                                Text(dev.name)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Text("去配对")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.secondary)
                                AppSymbol("chevron.right", size: 14)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("端到端加密信任")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear(perform: reload)
    }

    private func reload() {
        records = model.trust.allRecords()
    }
}

private struct SettingsAboutPage: View {
    var body: some View {
        List {
            Section {
                LabeledContent("版本", value: Self.version)
                LabeledContent("构建号", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1")
            }
            Section {
                NavigationLink {
                    ScrollView {
                        Text(lucideLicense)
                            .font(.footnote.monospaced())
                            .textSelection(.enabled)
                            .padding(22)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .navigationTitle("开源许可声明")
                    .navigationBarTitleDisplayMode(.inline)
                } label: {
                    SettingsRow(title: "开源许可声明", symbol: "doc.text")
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("关于")
        .navigationBarTitleDisplayMode(.inline)
    }

    static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "3.0.0"
    }

    private var lucideLicense: String {
        Bundle.main.url(forResource: "Lucide", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            ?? "Lucide · ISC License"
    }
}
