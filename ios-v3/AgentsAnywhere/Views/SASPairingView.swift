// V2-styled Add Device guide + Commit-Reveal 8-character Crockford Base32 SAS E2EE pairing sheet (`SASPairingView`).
// Uses Web's Lucide vector icons (`AppSymbol`), `SheetCloseToolbar`, and `AppGlassButton`.

import AAClientCore
import SwiftUI
import UIKit

struct AddDeviceGuideSheet: View {
    @Bindable var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var shareLinkInput = ""
    @State private var shareLinkError: String?

    private var unpairedEncryptedDevices: [ListDevicesResponseDeviceRecord] {
        model.devices.filter { $0.modeHint == "encrypted" && !model.isDevicePaired($0.id) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if !unpairedEncryptedDevices.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("待完成加密配对的设备")
                                .font(.headline)
                            Text("以下设备已登录当前账号并开启了端到端加密，点按即可核对 8 位安全码：")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)

                            ForEach(unpairedEncryptedDevices, id: \.id) { device in
                                AppGlassButton(
                                    "配对 \(device.name)",
                                    systemImage: "checkmark.shield",
                                    style: .prominent
                                ) {
                                    dismiss()
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                        model.pairingDeviceTarget = device
                                    }
                                }
                            }
                        }

                        Divider()
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Image(systemName: "wifi")
                                .font(.title3.weight(.semibold))
                            Text("内网 / VPN 直连设备")
                                .font(.title3.weight(.bold))
                        }
                        Text("在同一局域网或 Tailscale、ZeroTier、WireGuard 等虚拟内网中直接加密连接电脑，无需经云端转发。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        AppGlassButton("扫描或添加内网设备", systemImage: "wifi", style: .prominent) {
                            dismiss()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                model.showingLanConnectSheet = true
                            }
                        }
                    }

                    Divider()

                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Image(systemName: "person.2")
                                .font(.title3.weight(.semibold))
                            Text("加入他人共享的设备")
                                .font(.title3.weight(.bold))
                        }
                        Text("粘贴设备所有者发给你的邀请链接，核对权限后即可加入协作。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        HStack(spacing: 8) {
                            TextField("粘贴共享邀请链接或凭证", text: $shareLinkInput)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(.subheadline)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(
                                    AppTheme.cardFill(colorScheme),
                                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                                )
                            Button {
                                if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
                                    shareLinkInput = pasted
                                    shareLinkError = nil
                                }
                            } label: {
                                Text("粘贴")
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 10)
                                    .background(
                                        AppTheme.secondaryFill(colorScheme),
                                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                        if let shareLinkError {
                            Text(shareLinkError)
                                .font(.footnote)
                                .foregroundStyle(.red)
                        }
                        AppGlassButton("查看邀请", systemImage: "arrow.right", style: .prominent) {
                            if let parsed = ShareInviteDeepLink.parseRawInput(shareLinkInput) {
                                shareLinkError = nil
                                dismiss()
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                    model.pendingShareInvite = parsed
                                }
                            } else {
                                shareLinkError = "无法识别邀请链接，请确认已复制完整的 /share/accept 链接。"
                            }
                        }
                        .disabled(shareLinkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    Divider()

                    VStack(alignment: .leading, spacing: 12) {
                        Label("通过桌面应用接入", appSymbol: "desktopcomputer")
                            .font(.title3.weight(.bold))
                        Text("在 macOS、Windows 或 Linux 上安装 Agents Anywhere Desktop，使用同一服务器地址登录当前账号，设备会自动出现在侧栏。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        if !model.serverURLText.isEmpty {
                            HStack(spacing: 8) {
                                Text(model.serverURLText)
                                    .font(.system(.footnote, design: .monospaced))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer()
                                Button("复制", appSymbol: "doc.on.doc") {
                                    UIPasteboard.general.string = model.serverURLText
                                }
                                .font(.footnote.weight(.medium))
                            }
                            .padding(12)
                            .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                        AppGlassButton("获取桌面应用", systemImage: "arrow.up.right.square") {
                            if let url = URL(string: "https://agents-anywhere.com") {
                                openURL(url)
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Label("通过命令行接入远程主机", appSymbol: "terminal")
                            .font(.title3.weight(.bold))
                        Text("在无图形界面的服务器或开发机安装 anywhere-cli（npm install -g anywhere-cli）后运行：")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)

                        let cmd = model.serverURLText.isEmpty
                            ? "anywhere-cli login"
                            : "anywhere-cli login --server \(model.serverURLText)"
                        HStack(spacing: 10) {
                            Text(cmd)
                                .font(.system(.footnote, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                UIPasteboard.general.string = cmd
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            } label: {
                                AppSymbol("doc.on.doc", size: 16)
                                    .frame(width: 32, height: 32)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(14)
                        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                }
                .padding(22)
                .frame(maxWidth: 560, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle("配对设备")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }
}

/// Commit-Reveal 8-character Crockford Base32 SAS pairing sheet (`docs/v3/next-architecture-proposal.md` §1.9).
/// Never trusts server-relayed approval status as proof of trust; pins `device_pub` only on human confirmation
/// and verifies the real `Noise_IK` handshake before completing.
struct SASPairingView: View {
    @Bindable var model: AppModel
    let device: ListDevicesResponseDeviceRecord
    @Environment(\.dismiss) private var dismiss

    enum Phase {
        case idle
        case waitingForAllow
        case verifyCode(SASPairingChallenge)
        case verifyingHandshake(SASPairingChallenge)
        case paired
        case failed(String)
    }

    @State private var phase: Phase = .idle
    @State private var task: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 26) {
                    VStack(spacing: 14) {
                        AppSymbol("checkmark.shield", size: 44)
                            .foregroundStyle(.green)

                        VStack(spacing: 8) {
                            Text("与「\(device.name)」建立端到端加密")
                                .font(.title3.weight(.bold))
                                .multilineTextAlignment(.center)
                            Text("核对两台屏幕上的 8 位安全校验码，确认一致后再锁定设备公钥。本机私钥始终保存在系统钥匙串中。")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.top, 12)

                    phaseBody
                }
                .padding(24)
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle("端到端加密配对")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar {
                    task?.cancel()
                    dismiss()
                }
            }
            .onDisappear { task?.cancel() }
        }
        .appSheetPresentation(.compact)
    }

    @ViewBuilder
    private var phaseBody: some View {
        switch phase {
        case .idle:
            AppGlassButton("发起配对请求", systemImage: "key", style: .prominent) {
                startPairing()
            }

        case .waitingForAllow:
            VStack(spacing: 14) {
                WebSpinner(size: 20)
                Text("已向「\(device.name)」发起配对请求，请在电脑桌面端或终端确认响应…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(.vertical, 12)

        case .verifyCode(let challenge):
            VStack(spacing: 18) {
                Text("请确认电脑与手机显示的 8 位安全码完全一致")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)

                Text(formattedSAS(challenge.sasCode))
                    .font(.system(size: 36, weight: .bold, design: .monospaced))
                    .tracking(3)
                    .padding(.vertical, 20)
                    .frame(maxWidth: .infinity)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22))

                Text("公钥指纹：\(challenge.deviceKeyFingerprint)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)

                AppGlassButton("安全码一致，确认配对", systemImage: "checkmark.shield", style: .prominent) {
                    confirmAndVerify(challenge)
                }
            }

        case .verifyingHandshake(let challenge):
            VStack(spacing: 14) {
                Text(formattedSAS(challenge.sasCode))
                    .font(.system(size: 28, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
                WebSpinner(size: 20)
                Text("正在等待电脑端确认并验证 Noise_IK 端到端加密握手…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

        case .paired:
            VStack(spacing: 16) {
                HStack(spacing: 8) {
                    AppSymbol("checkmark.circle", size: 20)
                        .foregroundStyle(.green)
                    Text("端到端加密隧道已验证")
                        .font(.headline)
                        .foregroundStyle(.green)
                }
                AppGlassButton("进入设备", systemImage: "arrow.right", style: .prominent) {
                    model.destination = .device(deviceID: device.id)
                    model.syncDeviceSessionWatchers()
                    model.refreshSessionLists()
                    dismiss()
                }
            }

        case .failed(let message):
            VStack(spacing: 16) {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                AppGlassButton("重新发起配对", systemImage: "arrow.clockwise", style: .prominent) {
                    startPairing()
                }
            }
        }
    }

    private func formattedSAS(_ raw: String) -> String {
        let clean = raw.replacingOccurrences(of: "-", with: "")
        guard clean.count == 8 else { return raw }
        let idx = clean.index(clean.startIndex, offsetBy: 4)
        return "\(clean[..<idx])-\(clean[idx...])"
    }

    private func startPairing() {
        task?.cancel()
        phase = .waitingForAllow
        task = Task {
            do {
                let challenge = try await model.pairing.requestChallenge(
                    deviceID: device.id,
                    clientLabel: UIDevice.current.name
                )
                phase = .verifyCode(challenge)
            } catch {
                if !Task.isCancelled {
                    phase = .failed(error.localizedDescription)
                }
            }
        }
    }

    private func confirmAndVerify(_ challenge: SASPairingChallenge) {
        task?.cancel()
        phase = .verifyingHandshake(challenge)
        task = Task {
            do {
                _ = try await model.pairing.confirmAndPin(challenge: challenge, deviceNameHint: device.name)
                for _ in 0..<60 {
                    try Task.checkCancellation()
                    let status = try await model.pairing.pollDeviceApprovalStatus(
                        deviceID: device.id,
                        pairingID: challenge.pairingID
                    )
                    if status == "approved" {
                        break
                    }
                    try await Task.sleep(for: .seconds(1))
                }
                _ = try await model.tunnels.verifyPairedConnection(deviceID: device.id)
                model.notifyTrustStateChanged()
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                phase = .paired
            } catch {
                await model.removeDevicePairing(device.id)
                if !Task.isCancelled {
                    phase = .failed(error.localizedDescription)
                }
            }
        }
    }
}
