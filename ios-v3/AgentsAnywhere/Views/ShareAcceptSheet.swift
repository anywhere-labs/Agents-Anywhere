// Native Device Share invite preview & acceptance sheet (`/share/accept`), aligned 1:1 with
// `web-v3/app/share/accept/page.tsx` (PR #1067).
// Handles Universal Links (`https://<host>/share/accept?token=...` or `#token=...`), custom URL schemes
// (`agents-anywhere://share/accept?token=...`), and pasted links, including account switching when an
// invite is restricted to a different email (`invite_email_mismatch`) or issued by self (`cannot_share_self`).

import AAClientCore
import SwiftUI
import UIKit

struct ShareAcceptSheet: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    let invite: ShareInviteDeepLink

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private enum ViewState {
        case checking
        case confirm(ShareInvitePreviewResponse)
        case accepted(deviceID: String, deviceName: String, requiresHostPairing: Bool)
        case invalid(message: String, allowAccountSwitch: Bool)
    }

    @State private var state: ViewState = .checking
    @State private var isAccepting = false
    @State private var confirmsSwitchAccount = false

    private var serverMismatchWarning: String? {
        guard let inviteOrigin = invite.serverOrigin?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/")),
              !inviteOrigin.isEmpty
        else { return nil }
        let currentOrigin = workspace.serverURLText.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !currentOrigin.isEmpty, inviteOrigin != currentOrigin else { return nil }
        return "此邀请来自 \(inviteOrigin)，当前登录服务器为 \(currentOrigin)。如核验失败，请切换账号至目标服务器。"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    if let warning = serverMismatchWarning {
                        HStack(alignment: .top, spacing: 8) {
                            AppSymbol("exclamationmark.triangle", size: 15)
                                .foregroundStyle(.orange)
                                .padding(.top, 2)
                            Text(warning)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(14)
                        .background(
                            Color.orange.opacity(colorScheme == .dark ? 0.14 : 0.10),
                            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                        )
                    }

                    switch state {
                    case .checking:
                        VStack(spacing: 14) {
                            WebSpinner(size: 22)
                            Text("正在核验共享邀请…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 60)

                    case .confirm(let preview):
                        confirmContent(preview: preview)

                    case .accepted(let deviceID, let deviceName, let requiresHostPairing):
                        acceptedContent(
                            deviceID: deviceID,
                            deviceName: deviceName,
                            requiresHostPairing: requiresHostPairing
                        )

                    case .invalid(let message, let allowAccountSwitch):
                        invalidContent(message: message, allowAccountSwitch: allowAccountSwitch)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
            .navigationTitle("接受设备共享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar {
                    navigation.pendingShareInvite = nil
                    dismiss()
                }
            }
        }
        .appSheetPresentation(.expanded)
        .task(id: "\(invite.token):\(workspace.currentUser?.id ?? "")") {
            await loadPreview()
        }
        .alert("切换账号？", isPresented: $confirmsSwitchAccount) {
            Button("取消", role: .cancel) {}
            Button("退出并切换账号", role: .destructive) {
                Task {
                    dismiss()
                    await navigation.switchAccountForShareInvite(workspace: workspace)
                }
            }
        } message: {
            Text("将退出当前账号并返回登录页；登录新账号后会自动继续验证此共享邀请。")
        }
    }

    // MARK: - States

    @ViewBuilder
    private func confirmContent(preview: ShareInvitePreviewResponse) -> some View {
        let encrypted = preview.deviceModeHint == "encrypted"
        let online = preview.devicePresence == "online"

        VStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "person.2")
                    .font(.caption.weight(.semibold))
                Text("由 \(preview.ownerDisplayName) 共享")
                    .font(.caption.weight(.medium))
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(AppTheme.secondaryFill(colorScheme), in: Capsule())

            Text("邀请你协作使用这台设备")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            Text(preview.deviceName)
                .font(.title2.weight(.semibold))
                .multilineTextAlignment(.center)
                .foregroundStyle(.primary)
        }
        .padding(.top, 4)

        // Device summary card
        HStack(spacing: 12) {
            Image(systemName: "laptopcomputer")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(.primary)
                .frame(width: 40, height: 40)
                .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            VStack(alignment: .leading, spacing: 3) {
                Text(preview.deviceName)
                    .font(.body.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text("\(Self.formatPlatform(preview.devicePlatform)) · \(online ? "在线" : "离线")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 8)

            HStack(spacing: 4) {
                AppSymbol(encrypted ? "lock" : "checkmark.shield", size: 12)
                    .foregroundStyle(encrypted ? Color.green : .secondary)
                Text(encrypted ? "端到端加密" : "标准保护")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.primary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
        }
        .padding(16)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))

        // Collaborator permission scope card
        VStack(alignment: .leading, spacing: 10) {
            Text("协作者权限说明")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)

            permissionBullet("查看并参与这台电脑上的对话、项目与终端", allowed: true)
            permissionBullet("浏览、编辑工作区文件，并创建仅自己可见的私有端口预览", allowed: true)
            permissionBullet("无法修改设备设置、查看运行日志或更改 Agent 与模型网关", allowed: false)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))

        if encrypted || preview.requiresHostPairing {
            HStack(alignment: .top, spacing: 10) {
                AppSymbol("lock", size: 15)
                    .foregroundStyle(.green)
                    .padding(.top, 2)
                Text("这台电脑已开启端到端加密。接受后，你需要在侧边栏点击该设备发起配对，并请对方在电脑上核对 8 位安全码。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }

        accountCard(disabled: isAccepting)

        VStack(spacing: 10) {
            AppGlassButton(
                isAccepting ? "正在加入…" : "接受共享",
                systemImage: "checkmark",
                style: .prominent,
                isLoading: isAccepting,
                disabled: isAccepting
            ) {
                Task { await acceptInvite() }
            }

            Button {
                navigation.pendingShareInvite = nil
                dismiss()
            } label: {
                Text("暂不加入")
                    .font(.body.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
            }
            .buttonStyle(.plain)
            .disabled(isAccepting)
        }
    }

    @ViewBuilder
    private func acceptedContent(
        deviceID: String,
        deviceName: String,
        requiresHostPairing: Bool
    ) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 46))
                .foregroundStyle(.green)
                .padding(.top, 16)

            Text("已加入「\(deviceName)」")
                .font(.title3.weight(.semibold))
                .multilineTextAlignment(.center)

            Text(
                requiresHostPairing
                    ? "这台加密设备已加入侧边栏。打开设备后发起配对，请对方核对 8 位安全码即可连接。"
                    : "这台设备已出现在侧边栏的工作设备列表中。"
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 8)
        }

        VStack(spacing: 10) {
            if requiresHostPairing,
               let dev = workspace.devices.first(where: { $0.id == deviceID }),
               dev.presence == "online" {
                AppGlassButton("核对安全码并连接", systemImage: "checkmark.shield", style: .prominent) {
                    navigation.pendingShareInvite = nil
                    dismiss()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                        navigation.pairingDeviceTarget = dev
                    }
                }
            }

            AppGlassButton(
                "打开设备",
                systemImage: "desktopcomputer",
                style: requiresHostPairing ? .regular : .prominent
            ) {
                navigation.pendingShareInvite = nil
                navigation.destination = .device(deviceID: deviceID)
                dismiss()
            }

            Button {
                navigation.pendingShareInvite = nil
                dismiss()
            } label: {
                Text("返回工作台")
                    .font(.body.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
            }
            .buttonStyle(.plain)
        }
        .padding(.top, 8)
    }

    @ViewBuilder
    private func invalidContent(message: String, allowAccountSwitch: Bool) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 44))
                .foregroundStyle(.orange)
                .padding(.top, 16)

            Text("无法使用此邀请链接")
                .font(.title3.weight(.semibold))

            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 8)
        }

        if allowAccountSwitch {
            accountCard(disabled: false, showSwitchButton: false)
        }

        VStack(spacing: 10) {
            if allowAccountSwitch {
                AppGlassButton("切换账号", systemImage: "person.crop.circle", style: .prominent) {
                    confirmsSwitchAccount = true
                }
            }

            AppGlassButton("返回工作台", style: allowAccountSwitch ? .regular : .prominent) {
                navigation.pendingShareInvite = nil
                dismiss()
            }
        }
        .padding(.top, 8)
    }

    private func permissionBullet(_ text: String, allowed: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: allowed ? "checkmark.circle" : "minus.circle")
                .font(.subheadline)
                .foregroundStyle(allowed ? Color.primary : Color.secondary)
                .padding(.top, 1)
            Text(text)
                .font(.footnote)
                .foregroundStyle(allowed ? .primary : .secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private func accountCard(disabled: Bool, showSwitchButton: Bool = true) -> some View {
        if let user = workspace.currentUser {
            HStack(spacing: 12) {
                AccountAvatarView(
                    displayName: user.label,
                    avatarURL: workspace.currentUserAvatarURL,
                    size: 36
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text(user.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if !user.email.isEmpty {
                        Text(user.email)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                if showSwitchButton {
                    Button("切换账号") {
                        confirmsSwitchAccount = true
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .buttonStyle(.plain)
                    .disabled(disabled)
                }
            }
            .padding(14)
            .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }

    // MARK: - Networking

    private func loadPreview() async {
        #if DEBUG
        if invite.token.hasPrefix("debug_preview_") {
            let mode = String(invite.token.dropFirst("debug_preview_".count))
            switch mode {
            case "encrypted":
                state = .confirm(
                    ShareInvitePreviewResponse(
                        inviteID: "inv_demo",
                        deviceID: "dev_shared_demo",
                        deviceName: "Alice's Mac Studio",
                        devicePlatform: "macos",
                        deviceModeHint: "encrypted",
                        devicePresence: "online",
                        ownerDisplayName: "Alice",
                        inviteeEmail: nil,
                        role: "collaborator",
                        expiresAt: "2026-12-20T00:00:00Z",
                        requiresHostPairing: true,
                        alreadyAccepted: false
                    )
                )
                return
            case "error":
                state = .invalid(
                    message: "此邀请限定其他邮箱接收，请切换至对应账号后重试。",
                    allowAccountSwitch: true
                )
                return
            default:
                state = .confirm(
                    ShareInvitePreviewResponse(
                        inviteID: "inv_demo",
                        deviceID: "dev_shared_demo",
                        deviceName: "Team Linux Build Box",
                        devicePlatform: "linux",
                        deviceModeHint: "normal",
                        devicePresence: "online",
                        ownerDisplayName: "Alice",
                        inviteeEmail: nil,
                        role: "collaborator",
                        expiresAt: "2026-12-20T00:00:00Z",
                        requiresHostPairing: false,
                        alreadyAccepted: false
                    )
                )
                return
            }
        }
        #endif

        state = .checking
        do {
            let preview = try await workspace.kernel.auth.previewShareInvite(inviteToken: invite.token)
            if preview.alreadyAccepted {
                await workspace.refreshDevicesOnce()
                state = .accepted(
                    deviceID: preview.deviceID,
                    deviceName: preview.deviceName,
                    requiresHostPairing: preview.requiresHostPairing
                )
            } else {
                state = .confirm(preview)
            }
        } catch {
            let mapped = MappedShareInviteError.map(error)
            state = .invalid(message: mapped.message, allowAccountSwitch: mapped.allowAccountSwitch)
        }
    }

    private func acceptInvite() async {
        guard !isAccepting else { return }
        isAccepting = true
        defer { isAccepting = false }

        #if DEBUG
        if invite.token.hasPrefix("debug_preview_") {
            state = .accepted(
                deviceID: "dev_shared_demo",
                deviceName: "Alice's Mac Studio",
                requiresHostPairing: invite.token.contains("encrypted")
            )
            return
        }
        #endif

        do {
            let res = try await workspace.kernel.auth.acceptShareInvite(inviteToken: invite.token)
            await workspace.refreshDevicesOnce()
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            state = .accepted(
                deviceID: res.device.id,
                deviceName: res.device.name,
                requiresHostPairing: res.requiresHostPairing
            )
        } catch {
            let mapped = MappedShareInviteError.map(error)
            state = .invalid(message: mapped.message, allowAccountSwitch: mapped.allowAccountSwitch)
        }
    }

    private static func formatPlatform(_ raw: String) -> String {
        switch raw.lowercased() {
        case "macos", "darwin": return "macOS"
        case "windows", "win32": return "Windows"
        case "linux": return "Linux"
        default: return raw
        }
    }
}
