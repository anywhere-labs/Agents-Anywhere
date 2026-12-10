import AAClientCore
import SwiftUI

/// Native Commit-Reveal 8-character Crockford Base32 SAS pairing view (`docs/v3/next-architecture-proposal.md` §1.9).
/// Never trusts server-relayed approval status as proof of trust; pins `device_pub` only on human confirmation
/// and verifies the real `Noise_IK` handshake before closing.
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
            VStack(spacing: 24) {
                Spacer(minLength: 12)

                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 48))
                    .foregroundStyle(.green)

                VStack(spacing: 6) {
                    Text("与「\(device.name)」建立端到端加密")
                        .font(.title3.weight(.semibold))
                        .multilineTextAlignment(.center)
                    Text("使用 8 位安全核对码双向验证身份，私钥始终保存在本机钥匙串中。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal)

                phaseBody

                Spacer()
            }
            .padding()
            .navigationTitle("配对加密设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        task?.cancel()
                        dismiss()
                    }
                }
            }
            .onDisappear { task?.cancel() }
        }
    }

    @ViewBuilder
    private var phaseBody: some View {
        switch phase {
        case .idle:
            AppGlassButton("发起配对请求", systemImage: "paperplane.fill", style: .prominent) {
                startPairing()
            }
            .padding(.horizontal, 12)

        case .waitingForAllow:
            VStack(spacing: 12) {
                ProgressView()
                Text("已发送配对请求，请在「\(device.name)」上点击「允许配对」…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

        case .verifyCode(let challenge):
            VStack(spacing: 16) {
                Text("请核对两台设备上显示的验证码是否完全一致")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Text(challenge.sasCode)
                    .font(.system(size: 36, weight: .bold, design: .monospaced))
                    .tracking(2)
                    .padding(.vertical, 16)
                    .frame(maxWidth: .infinity)
                    .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
                Text("设备公钥指纹：\(challenge.deviceKeyFingerprint)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)

                AppGlassButton("验证码一致，确认配对", systemImage: "checkmark.shield", style: .prominent) {
                    confirmAndVerify(challenge)
                }
            }

        case .verifyingHandshake(let challenge):
            VStack(spacing: 12) {
                Text(challenge.sasCode)
                    .font(.system(size: 28, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
                ProgressView()
                Text("请在「\(device.name)」也点击确认，正在建立 Noise_IK 加密隧道…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

        case .paired:
            VStack(spacing: 14) {
                Label("端到端加密已建立", systemImage: "checkmark.circle.fill")
                    .font(.headline)
                    .foregroundStyle(.green)
                AppGlassButton("进入设备", style: .prominent) {
                    model.destination = .device(deviceID: device.id)
                    model.refreshSessionLists()
                    dismiss()
                }
            }

        case .failed(let message):
            VStack(spacing: 14) {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                AppGlassButton("重新发起配对", style: .prominent) {
                    startPairing()
                }
            }
        }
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
                // Wait up to 60s for the remote desktop/CLI to approve, then prove trust via real Noise_IK handshake.
                for _ in 0..<60 {
                    try Task.checkCancellation()
                    let status = try await model.pairing.pollDeviceApprovalStatus(deviceID: device.id, pairingID: challenge.pairingID)
                    if status == "approved" {
                        break
                    }
                    try await Task.sleep(for: .seconds(1))
                }
                _ = try await model.tunnels.verifyPairedConnection(deviceID: device.id)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                phase = .paired
            } catch {
                // Roll back newly pinned record if handshake never succeeded.
                await model.removeDevicePairing(device.id)
                if !Task.isCancelled {
                    phase = .failed(error.localizedDescription)
                }
            }
        }
    }
}
