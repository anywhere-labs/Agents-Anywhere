import AAClientCore
import MeshCall
import SwiftUI
import UIKit

/// Native `导出上下文` sheet styled 1:1 with `AccountSettingsSheet` (`WebAlignedList` + `.insetGrouped`).
struct ExportContextSheet: View {
    let snapshot: JSONValue?
    let session: AAPSession?
    let deviceName: String?
    let onCopyMarkdown: (_ artifact: SessionExportArtifact) -> Void
    let onShareFile: (_ artifact: SessionExportArtifact) -> Void
    let onHandoffNewSession: (_ artifact: SessionExportArtifact) -> Void

    @State private var includeMetadata = true
    @State private var includeToolSummary = true

    @Environment(\.dismiss) private var dismiss

    private var artifact: SessionExportArtifact {
        SessionExportBuilder.buildContextMarkdown(
            snapshot: snapshot,
            session: session,
            deviceName: deviceName,
            includeMetadata: includeMetadata,
            includeToolSummary: includeToolSummary
        )
    }

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section("内容选项") {
                    Toggle(isOn: $includeMetadata) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("包含对话信息")
                                .font(.body)
                            Text("标题、设备、Agent 与工作目录")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .appToggleTint()

                    Toggle(isOn: $includeToolSummary) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("包含工具调用摘要")
                                .font(.body)
                            Text("保留工具名称与执行结果概览")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .appToggleTint()
                }

                Section {
                    ScrollView {
                        Text(artifact.content)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 180)
                    .padding(.vertical, 4)
                } header: {
                    HStack {
                        Text(artifact.fileName)
                            .font(.system(.caption, design: .monospaced))
                            .lineLimit(1)
                        Spacer()
                        Text("约 \(artifact.estimatedTokens) tokens")
                            .font(.caption.monospacedDigit())
                    }
                }

                Section("操作") {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        let current = artifact
                        dismiss()
                        onHandoffNewSession(current)
                    } label: {
                        SettingsRow(title: "交接给新对话", symbol: "square.and.pencil")
                    }
                    .buttonStyle(.plain)

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onCopyMarkdown(artifact)
                        dismiss()
                    } label: {
                        SettingsRow(title: "复制 Markdown", symbol: "doc.on.doc")
                    }
                    .buttonStyle(.plain)

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        let current = artifact
                        dismiss()
                        onShareFile(current)
                    } label: {
                        SettingsRow(title: "导出文件…", symbol: "square.and.arrow.up")
                    }
                    .buttonStyle(.plain)
                }
            }
            .navigationTitle("导出上下文")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }
}
