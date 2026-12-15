// 1:1 port of V2 `PrivacyPolicySheet` + `PrivacyPolicyContent` (reused pre-sign-in on `SignInView`
// and inside `AccountSettingsSheet` › 关于 › 隐私政策).

import SwiftUI

struct PrivacyPolicySheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            PrivacyPolicyContent()
                .navigationTitle(PrivacyPolicyCopy.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetCloseToolbar { dismiss() }
                }
        }
        .appSheetPresentation(.expanded)
    }
}

struct PrivacyPolicyContent: View {
    var body: some View {
        List {
            Section {
                paragraph(PrivacyPolicyCopy.introduction)
            } header: {
                Text(verbatim: "Agents Anywhere")
            } footer: {
                Text(PrivacyPolicyCopy.updated)
            }

            Section(PrivacyPolicyCopy.serverTitle) {
                paragraph(PrivacyPolicyCopy.serverBody)
            }

            Section(PrivacyPolicyCopy.agentsTitle) {
                paragraph(PrivacyPolicyCopy.agentsBody)
                paragraph(PrivacyPolicyCopy.externalContentBody)
            }

            Section(PrivacyPolicyCopy.localStorageTitle) {
                paragraph(PrivacyPolicyCopy.localStorageBody)
            }

            Section(PrivacyPolicyCopy.permissionsTitle) {
                paragraph(PrivacyPolicyCopy.permissionsBody)
            }

            Section(PrivacyPolicyCopy.retentionTitle) {
                paragraph(PrivacyPolicyCopy.retentionBody)
            }

            Section(PrivacyPolicyCopy.contactTitle) {
                paragraph(PrivacyPolicyCopy.contactBody)
                if let url = URL(string: "https://github.com/anywhere-labs/Agents-Anywhere") {
                    Link(destination: url) {
                        Label(PrivacyPolicyCopy.projectSupport, appSymbol: "arrow.up.right")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .webAlignedListStyle()
    }

    private func paragraph(_ text: String) -> some View {
        Text(text)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}

enum PrivacyPolicyCopy {
    private static var isEnglish: Bool {
        Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true
            || Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true
    }

    static var title: String {
        isEnglish ? "Privacy Policy" : "隐私政策"
    }

    static var updated: String {
        isEnglish ? "Last updated: December 11, 2026" : "更新日期：2026 年 12 月 11 日"
    }

    static var introduction: String {
        isEnglish
            ? "This policy explains how the Agents Anywhere app for iPhone and iPad handles information. The server you connect to, connected devices and model services may be operated by different parties and have their own privacy policies."
            : "本政策说明 Agents Anywhere 的 iPhone 与 iPad 客户端如何处理信息。你连接的服务器、设备和模型服务可能由不同主体运营，并有各自的隐私政策。"
    }

    static var serverTitle: String {
        isEnglish ? "Information sent to your server" : "发送到服务器的信息"
    }

    static var serverBody: String {
        isEnglish
            ? "To sign in and use the service, the app exchanges account details, authorization credentials, device and project information, messages and attachments with the server you choose. Model provider keys you choose to sync are also stored on that server (optionally sealed with your passphrase). The server receives connection information such as your IP address."
            : "登录与使用服务时，客户端会与你选择的服务器交换账户资料、登录授权信息、设备和项目数据、消息及附件。你选择同步的模型供应商配置也会保存在该服务器上（可选使用口令加密保护）。服务器还会接收到 IP 地址等连接信息。"
    }

    static var agentsTitle: String {
        isEnglish ? "Agents and external services" : "Agent 与外部服务"
    }

    static var agentsBody: String {
        isEnglish
            ? "Your tasks are delivered to the device and agent you select (with end-to-end encryption available for paired encrypted devices). Depending on their configuration, agents may send messages, attachments and workspace content to model providers or a custom gateway under their own policies."
            : "任务会发送给你选中的设备和 Agent（已配对的加密设备全程采用端到端加密连接）。Agent 可能根据配置，将消息、附件及工作目录中的相关内容发送给模型供应商或自定义网关，这些服务按各自的政策处理信息。"
    }

    static var externalContentBody: String {
        isEnglish
            ? "Displaying remote images or web previews and opening external links may connect to the corresponding website, which can receive connection information such as your IP address."
            : "显示远程图片、网页预览或打开外部链接时，客户端可能连接相应网站，该网站可以接收到 IP 地址等连接信息。"
    }

    static var localStorageTitle: String {
        isEnglish ? "Information on this device" : "本设备保存的信息"
    }

    static var localStorageBody: String {
        isEnglish
            ? "Sign-in tokens, device identity keys and paired device trust records are stored in the system Keychain on this device only. The app also saves preferences and cached device and session data locally to restore your workspace and display previously loaded content offline."
            : "登录令牌、本机加密身份密钥与已配对设备信任记录仅保存在本设备的系统钥匙串中。客户端也会在本设备保存偏好设置及已加载的设备与会话缓存，用于恢复工作区和离线显示内容。"
    }

    static var permissionsTitle: String {
        isEnglish ? "System permissions" : "系统权限"
    }

    static var permissionsBody: String {
        isEnglish
            ? "Local network access is used to connect to servers on your local network. Camera access is used to scan login QR codes or capture photos you attach. Notifications alert you when tasks await approval or finish. You can manage granted permissions in system settings."
            : "本地网络权限用于连接局域网中的服务器，相机权限用于扫描登录二维码或拍摄你主动添加的照片，通知权限用于提醒待审批和已完成的任务。你可以在系统设置中随时管理已授予的权限。"
    }

    static var retentionTitle: String {
        isEnglish ? "Retention and deletion" : "保存与删除"
    }

    static var retentionBody: String {
        isEnglish
            ? "Signing out removes the app's saved sign-in credentials from this device and clears the current account's local session cache. It does not delete your account or content already stored on servers, connected devices or model services; contact the relevant operator to request deletion."
            : "退出登录会移除 App 在本设备保存的登录凭据。你也可以在设置中随时清空本地离线缓存或重置本机加密密钥库。这不会删除你的账号，也不会删除已保存在服务器、连接设备或模型服务中的内容；如需删除服务端数据，请联系相应运营者。"
    }

    static var contactTitle: String {
        isEnglish ? "Contact and updates" : "联系与更新"
    }

    static var contactBody: String {
        isEnglish
            ? "For questions about the client's handling of information, use the project's support channels. For access to, correction or deletion of information held by a server or model service, contact its operator. Policy updates will be reflected in the date above."
            : "如对客户端的信息处理有疑问，可以通过项目支持渠道联系我们。如需访问、更正或删除服务器、模型服务保存的信息，请联系其运营者。政策更新时会同步修改上方日期。"
    }

    static var projectSupport: String {
        isEnglish ? "Project support" : "项目支持"
    }
}
