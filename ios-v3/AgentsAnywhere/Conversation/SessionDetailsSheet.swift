import AAClientCore
import SwiftUI
import UIKit

/// Native conversation details sheet triggered from the synced top-right `...` menu (`详情`).
/// Styled 1:1 with `AccountSettingsSheet` (`WebAlignedList` + `.listStyle(.insetGrouped)` + trailing `SheetCloseToolbar`).
struct SessionDetailsSheet: View {
    let deviceID: String
    let deviceName: String
    let sessionID: String
    let session: AAPSession?
    let onCopy: (_ label: String, _ value: String) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section {
                    detailRow(label: "标题", value: session?.title.isEmpty == false ? session!.title : "未命名对话")
                    copyableRow(label: "对话 ID", value: sessionID, monospaced: true)
                    if let nativeID = session?.nativeSessionID, !nativeID.isEmpty, nativeID != sessionID {
                        copyableRow(label: "原生会话 ID", value: nativeID, monospaced: true)
                    }
                }

                Section("运行环境") {
                    detailRow(label: "设备", value: deviceName)
                    if let agent = session?.agent {
                        detailRow(
                            label: "Agent",
                            value: SessionAgentIcon.displayName(for: agent.id, fallback: agent.title)
                        )
                    }
                    if let cwd = session?.cwd, !cwd.isEmpty {
                        copyableRow(label: "工作目录", value: cwd, monospaced: true)
                    }
                    if let branch = session?.branch, !branch.isEmpty {
                        detailRow(label: "分支", value: branch, monospaced: true)
                    }
                }

                if let session {
                    Section("统计") {
                        if let turns = session.turnCount {
                            detailRow(label: "对话轮次", value: "\(turns)")
                        }
                        if let usage = session.usage,
                           let used = usage.contextUsedTokens,
                           let limit = usage.contextLimitTokens,
                           limit > 0 {
                            let pct = Int((Double(used) / Double(limit) * 100).rounded())
                            detailRow(label: "上下文用量", value: "\(pct)%（\(used / 1000)k / \(limit / 1000)k）")
                        }
                        detailRow(label: "创建时间", value: Self.formatISO(session.createdAt))
                        detailRow(label: "最近更新", value: Self.formatISO(session.updatedAt))
                    }
                }
            }
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle("对话详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func detailRow(label: String, value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .font(.body)
                .foregroundStyle(.primary)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? .system(.subheadline, design: .monospaced) : .subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .padding(.vertical, 2)
    }

    private func copyableRow(label: String, value: String, monospaced: Bool = false) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onCopy(label, value)
        } label: {
            HStack(alignment: .center, spacing: 10) {
                Text(label)
                    .font(.body)
                    .foregroundStyle(.primary)
                Spacer(minLength: 8)
                Text(value)
                    .font(monospaced ? .system(.subheadline, design: .monospaced) : .subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
                    .truncationMode(.middle)
                AppSymbol("doc.on.doc", size: 14)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoBasic = ISO8601DateFormatter()
    private static let displayFormatter: DateFormatter = {
        let d = DateFormatter()
        d.locale = Locale(identifier: "zh_CN")
        d.dateStyle = .medium
        d.timeStyle = .short
        return d
    }()

    private static func formatISO(_ iso: String) -> String {
        guard let date = isoWithFractional.date(from: iso) ?? isoBasic.date(from: iso) else {
            return iso
        }
        return displayFormatter.string(from: date)
    }
}
