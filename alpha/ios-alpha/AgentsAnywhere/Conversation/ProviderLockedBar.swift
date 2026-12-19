// Liquid Glass composer replacement shown when a Codex session's recorded model provider
// is no longer configured in Codex. Locks input (matching Codex Desktop) while offering
// an interactive picker for Codex's own currently configured/active providers to continue.

import AAClientCore
import SwiftUI

struct ProviderLockedBar: View {
    let agentLabel: String
    let lock: AAPProviderLock
    let continuing: Bool
    let enabled: Bool
    let onContinue: (String, String) -> Void

    @State private var pickedProviderID: String = ""

    private var defaultProviderID: String {
        if let active = lock.activeProvider,
           lock.availableProviders.contains(where: { $0.id == active }) {
            return active
        }
        return lock.availableProviders.first?.id ?? ""
    }

    private var selectedOption: AAPProviderOption? {
        if !pickedProviderID.isEmpty,
           let match = lock.availableProviders.first(where: { $0.id == pickedProviderID }) {
            return match
        }
        let target = defaultProviderID
        return lock.availableProviders.first(where: { $0.id == target }) ?? lock.availableProviders.first
    }

    private var titleText: String {
        if let provider = lock.threadProvider, !provider.isEmpty {
            return "原供应商「\(provider)」当前未在 \(agentLabel) 中配置"
        }
        return "原供应商当前未在 \(agentLabel) 中配置"
    }

    private var descriptionText: String {
        if !lock.availableProviders.isEmpty {
            return "原对话已锁定输入，仅可查看。可基于当前历史，改用 \(agentLabel) 中已启用的供应商创建续聊。"
        }
        return "原对话已锁定输入，仅可查看。请在 \(agentLabel) 中恢复原供应商或启用新供应商后再继续。"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "lock.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.orange)
                    .frame(width: 30, height: 30)
                    .background(Color.orange.opacity(0.14), in: Circle())

                VStack(alignment: .leading, spacing: 3) {
                    Text(titleText)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(descriptionText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let selected = selectedOption {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)

                    if lock.availableProviders.count > 1 {
                        Menu {
                            ForEach(lock.availableProviders) { option in
                                Button {
                                    pickedProviderID = option.id
                                } label: {
                                    let suffix = option.id == lock.activeProvider ? "（当前激活）" : ""
                                    if option.id == selected.id {
                                        Label("\(option.name)\(suffix)", systemImage: "checkmark")
                                    } else {
                                        Text("\(option.name)\(suffix)")
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Text(selected.name)
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                                if selected.id == lock.activeProvider {
                                    Text("当前激活")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 12)
                            .frame(height: 34)
                            .background(.quaternary.opacity(0.6), in: Capsule())
                        }
                        .disabled(!enabled || continuing)
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onContinue(selected.id, selected.name)
                    } label: {
                        HStack(spacing: 6) {
                            if continuing {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.right")
                                    .font(.system(size: 12, weight: .semibold))
                            }
                            Text(
                                continuing
                                    ? "正在创建续聊…"
                                    : lock.availableProviders.count == 1
                                        ? "使用 \(selected.name) 继续"
                                        : "继续对话"
                            )
                            .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(Color(uiColor: .systemBackground))
                        .padding(.horizontal, 14)
                        .frame(height: 34)
                        .background(Color.primary, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled || continuing)
                    .opacity((!enabled || continuing) ? 0.55 : 1)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
    }
}
