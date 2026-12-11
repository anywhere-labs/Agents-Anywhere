import AAClientCore
import SwiftUI
import UIKit

/// Native conversation details sheet triggered from the synced top-right `...` menu (`详情`).
struct SessionDetailsSheet: View {
    let deviceID: String
    let deviceName: String
    let sessionID: String
    let session: AAPSession?
    let onCopy: (_ label: String, _ value: String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    sectionCard {
                        detailRow(label: "标题", value: session?.title.isEmpty == false ? session!.title : "未命名对话")
                        divider
                        copyableRow(label: "对话 ID", value: sessionID, monospaced: true)
                        if let nativeID = session?.nativeSessionID, !nativeID.isEmpty, nativeID != sessionID {
                            divider
                            copyableRow(label: "原生会话 ID", value: nativeID, monospaced: true)
                        }
                    }

                    sectionCard {
                        detailRow(label: "设备", value: deviceName)
                        if let agent = session?.agent {
                            divider
                            detailRow(
                                label: "Agent",
                                value: SessionAgentIcon.displayName(for: agent.id, fallback: agent.title)
                            )
                        }
                        if let cwd = session?.cwd, !cwd.isEmpty {
                            divider
                            copyableRow(label: "工作目录", value: cwd, monospaced: true)
                        }
                        if let branch = session?.branch, !branch.isEmpty {
                            divider
                            detailRow(label: "分支", value: branch, monospaced: true)
                        }
                    }

                    if let session {
                        sectionCard {
                            if let turns = session.turnCount {
                                detailRow(label: "对话轮次", value: "\(turns)")
                                divider
                            }
                            if let usage = session.usage,
                               let used = usage.contextUsedTokens,
                               let limit = usage.contextLimitTokens,
                               limit > 0 {
                                let pct = Int((Double(used) / Double(limit) * 100).rounded())
                                detailRow(label: "上下文用量", value: "\(pct)%（\(used / 1000)k / \(limit / 1000)k）")
                                divider
                            }
                            detailRow(label: "创建时间", value: Self.formatISO(session.createdAt))
                            divider
                            detailRow(label: "最近更新", value: Self.formatISO(session.updatedAt))
                        }
                    }
                }
                .padding(16)
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle("对话详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.appBackground(colorScheme))
    }

    private func sectionCard<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(spacing: 0) {
            content()
        }
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    private var divider: some View {
        Divider()
            .overlay(AppTheme.border(colorScheme))
            .padding(.leading, 14)
    }

    private func detailRow(label: String, value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(label)
                .font(.footnote)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? .system(.footnote, design: .monospaced) : .footnote)
                .foregroundStyle(AppTheme.primaryText(colorScheme))
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }

    private func copyableRow(label: String, value: String, monospaced: Bool = false) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onCopy(label, value)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Text(label)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                Spacer(minLength: 8)
                Text(value)
                    .font(monospaced ? .system(.footnote, design: .monospaced) : .footnote)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
                    .truncationMode(.middle)
                AppSymbol("doc.on.doc", size: 13)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .padding(.top, 1)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private static func formatISO(_ iso: String) -> String {
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = f1.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
            return iso
        }
        let display = DateFormatter()
        display.locale = Locale(identifier: "zh_CN")
        display.dateStyle = .medium
        display.timeStyle = .short
        return display.string(from: date)
    }
}
