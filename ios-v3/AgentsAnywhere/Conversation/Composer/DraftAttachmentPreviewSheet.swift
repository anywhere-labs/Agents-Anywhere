import AAClientCore
import SwiftUI
import UIKit

/// Quick preview modal for tapping any attached draft chip (image, text/code snippet, or device file ref)
/// so users can verify what they're sending without removing and re-picking.
struct DraftAttachmentPreviewSheet: View {
    let attachment: DraftAttachment
    let onRemove: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if let imgData = attachment.thumbnailData ?? (attachment.isImage ? attachment.localData : nil),
                       let uiImg = UIImage(data: imgData) {
                        Image(uiImage: uiImg)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: .infinity, maxHeight: 420)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                            )
                    } else if let text = attachment.textPreviewSnippet {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(text)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(14)
                        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )
                    } else {
                        VStack(spacing: 10) {
                            AppSymbol(
                                attachment.isWorkspaceReference ? "folder" : AppFileSymbol.name(for: attachment.filename),
                                size: 36
                            )
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            Text(attachment.filename)
                                .font(.headline)
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .multilineTextAlignment(.center)
                            if let path = attachment.workspacePath {
                                Text(path)
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                        .padding(.horizontal, 16)
                        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )
                    }

                    metadataCard

                    Button(role: .destructive) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onRemove()
                        dismiss()
                    } label: {
                        HStack(spacing: 8) {
                            AppSymbol("trash", size: 16)
                            Text("移除此附件")
                                .font(.subheadline.weight(.medium))
                        }
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                }
                .padding(16)
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle(attachment.filename)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.appBackground(colorScheme))
    }

    private var metadataCard: some View {
        VStack(spacing: 0) {
            infoRow(label: "来源", value: attachment.isWorkspaceReference ? "设备工作区引用" : "本地上传")
            Divider().overlay(AppTheme.border(colorScheme)).padding(.leading, 14)
            infoRow(label: "大小", value: attachment.formattedSize)
            if !attachment.isWorkspaceReference {
                Divider().overlay(AppTheme.border(colorScheme)).padding(.leading, 14)
                infoRow(
                    label: "传输方式",
                    value: attachment.transfersViaCloudDrive
                        ? "大于 10 MiB，自动经云盘中转"
                        : "10 MiB 以内，经设备隧道直传"
                )
            }
            if let path = attachment.workspacePath {
                Divider().overlay(AppTheme.border(colorScheme)).padding(.leading, 14)
                infoRow(label: "路径", value: path, monospaced: true)
            }
        }
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    private func infoRow(label: String, value: String, monospaced: Bool = false) -> some View {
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
}
