import AAClientCore
import MeshCall
import SwiftUI
import UIKit

/// Native `导出上下文` sheet synced with Web v3's export/handoff workflow:
/// - Toggle metadata & tool summaries
/// - Preview generated Markdown and estimated token size
/// - Copy Markdown, share `.md` via iOS native Share Sheet, or hand off directly to a New Session.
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
    @Environment(\.colorScheme) private var colorScheme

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
            ScrollView {
                VStack(spacing: 14) {
                    VStack(spacing: 0) {
                        Toggle(isOn: $includeMetadata) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("包含对话信息")
                                    .font(.subheadline)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                Text("标题、设备、Agent 与工作目录")
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)

                        Divider()
                            .overlay(AppTheme.border(colorScheme))
                            .padding(.leading, 14)

                        Toggle(isOn: $includeToolSummary) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("包含工具调用摘要")
                                    .font(.subheadline)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                Text("保留工具名称与执行结果概览")
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                    .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                    )

                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(artifact.fileName)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .lineLimit(1)
                            Spacer()
                            Text("约 \(artifact.estimatedTokens) tokens")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }

                        ScrollView {
                            Text(artifact.content)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: 200)
                        .padding(12)
                        .background(AppTheme.appBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.5)
                        )
                    }
                    .padding(14)
                    .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                    )

                    VStack(spacing: 10) {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            let current = artifact
                            dismiss()
                            onHandoffNewSession(current)
                        } label: {
                            HStack(spacing: 8) {
                                AppSymbol("square.and.pencil", size: 16)
                                Text("交接给新对话")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(AppTheme.primaryControlBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                        .buttonStyle(.plain)

                        HStack(spacing: 10) {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onCopyMarkdown(artifact)
                                dismiss()
                            } label: {
                                HStack(spacing: 6) {
                                    AppSymbol("doc.on.doc", size: 15)
                                    Text("复制")
                                        .font(.subheadline.weight(.medium))
                                }
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .strokeBorder(AppTheme.borderStrong(colorScheme), lineWidth: 0.75)
                                )
                            }
                            .buttonStyle(.plain)

                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                let current = artifact
                                dismiss()
                                onShareFile(current)
                            } label: {
                                HStack(spacing: 6) {
                                    AppSymbol("square.and.arrow.up", size: 15)
                                    Text("导出文件…")
                                        .font(.subheadline.weight(.medium))
                                }
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .strokeBorder(AppTheme.borderStrong(colorScheme), lineWidth: 0.75)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(16)
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle("导出上下文")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.appBackground(colorScheme))
    }
}
