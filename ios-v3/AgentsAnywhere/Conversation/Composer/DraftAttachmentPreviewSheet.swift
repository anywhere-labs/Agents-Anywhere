import AAClientCore
import SwiftUI
import UIKit

/// Quick preview sheet for attached drafts, styled 1:1 with `AccountSettingsSheet` (`WebAlignedList` + `.insetGrouped`).
struct DraftAttachmentPreviewSheet: View {
    let attachment: DraftAttachment
    let onRemove: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section {
                    if let imgData = attachment.thumbnailData ?? (attachment.isImage ? attachment.localData : nil),
                       let uiImg = UIImage(data: imgData) {
                        Image(uiImage: uiImg)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: .infinity, maxHeight: 360)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .listRowInsets(EdgeInsets(top: 10, leading: 10, bottom: 10, trailing: 10))
                    } else if let text = attachment.textPreviewSnippet {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(text)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(.primary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(.vertical, 4)
                    } else {
                        VStack(spacing: 8) {
                            AppSymbol(
                                attachment.isWorkspaceReference ? "folder" : AppFileSymbol.name(for: attachment.filename),
                                size: 32
                            )
                            .foregroundStyle(.secondary)
                            Text(attachment.filename)
                                .font(.headline)
                                .multilineTextAlignment(.center)
                            if let path = attachment.workspacePath {
                                Text(path)
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 20)
                    }
                }

                Section("附件信息") {
                    infoRow(label: "来源", value: attachment.isWorkspaceReference ? "设备工作区引用" : "本地上传")
                    infoRow(label: "大小", value: attachment.formattedSize)
                    if !attachment.isWorkspaceReference {
                        infoRow(
                            label: "传输方式",
                            value: attachment.transfersViaCloudDrive
                                ? "大于 10 MiB，经云盘中转"
                                : "10 MiB 以内，经设备隧道直传"
                        )
                    }
                    if let path = attachment.workspacePath {
                        infoRow(label: "路径", value: path, monospaced: true)
                    }
                }

                Section {
                    Button(role: .destructive) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onRemove()
                        dismiss()
                    } label: {
                        SettingsRow(title: "移除此附件", symbol: "trash", iconTint: .red)
                    }
                    .buttonStyle(.plain)
                }
            }
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle(attachment.filename)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func infoRow(label: String, value: String, monospaced: Bool = false) -> some View {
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
}
