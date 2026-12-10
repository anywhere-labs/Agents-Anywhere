import SwiftUI
import UIKit

/// V2 / v3poc `ChatComposer` (Liquid Glass pill -> expanded card, one persistent `UITextView`),
/// extended with attachment chips and optional steer delivery while streaming.
struct ChatComposer: View {
    @Bindable var draft: ComposerDraft
    let editor: ComposerEditorController
    let isStreaming: Bool
    var isSending: Bool = false
    var isUploading: Bool = false
    var canSend: Bool = true
    var canSteer: Bool = false
    var placeholder: String = "询问 Agents"
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onOpenOptions: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass

    private var showsStopAction: Bool {
        isStreaming && !draft.canAttemptSend && !isSending && !isUploading
    }

    private var showsSteerButton: Bool {
        isStreaming && canSteer && draft.canAttemptSend && canSend && !isSending && !isUploading
    }

    private var primaryEnabled: Bool {
        if isSending || isUploading { return false }
        return showsStopAction || (canSend && draft.canAttemptSend)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !draft.attachments.isEmpty {
                attachmentStrip
            }

            GlassEffectContainer(spacing: 12) {
                ComposerLayout(
                    expanded: draft.isExpandedForTextLayout,
                    maximumEditorHeight: maximumEditorHeight,
                    controls: controls
                ) {
                    Button(action: onOpenOptions) {
                        AppSymbol("plus", size: 24)
                            .frame(width: controls.touchTarget, height: controls.touchTarget)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSending || isUploading)
                    .accessibilityLabel("附件与对话选项")

                    ZStack(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text(placeholder)
                                .font(.body)
                                .lineLimit(1)
                                .foregroundStyle(.secondary)
                                .allowsHitTesting(false)
                        }
                        NativeComposerEditor(
                            draft: draft,
                            controller: editor,
                            maximumHeight: maximumEditorHeight,
                            onCommandSend: { onSend("auto") }
                        )
                    }

                    Button {
                        if showsStopAction {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            onStop()
                        } else {
                            onSend("auto")
                        }
                    } label: {
                        Group {
                            if isSending || isUploading {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(AppTheme.primaryControlForeground(colorScheme))
                            } else {
                                AppSymbol(
                                    showsStopAction ? "stop.fill" : "arrow.up",
                                    size: showsStopAction ? 13 : 18
                                )
                                .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            }
                        }
                        .frame(width: controls.sendDiameter, height: controls.sendDiameter)
                        .background(
                            AppTheme.primaryControlBackground(colorScheme).opacity(primaryEnabled ? 1 : 0.42),
                            in: Circle()
                        )
                        .frame(width: controls.touchTarget, height: controls.touchTarget)
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!primaryEnabled)
                    .accessibilityLabel(showsStopAction ? "停止生成" : (isStreaming ? "排队发送" : "发送消息"))

                    if showsSteerButton {
                        Button {
                            onSend("steer")
                        } label: {
                            AppSymbol("bolt", size: 18)
                                .foregroundStyle(.orange)
                                .frame(width: controls.touchTarget, height: controls.touchTarget)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("立即插话发送")
                    }
                }
                .glassEffect(
                    .regular.interactive(),
                    in: .rect(cornerRadius: draft.isExpandedForTextLayout ? controls.expandedCornerRadius : controls.collapsedCornerRadius)
                )
                .glassEffectID("composer", in: glass)
            }
        }
        .padding(
            .horizontal,
            draft.isExpanded
                ? ChatControlMetrics.expandedHorizontalInset
                : ChatControlMetrics.collapsedHorizontalInset
        )
        .padding(.top, 8)
        .padding(.bottom, 10)
        .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: draft.isExpanded)
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.attachments) { att in
                    HStack(spacing: 6) {
                        if let thumbData = att.thumbnailData, let uiImg = UIImage(data: thumbData) {
                            Image(uiImage: uiImg)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 22, height: 22)
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        } else {
                            AppSymbol(AppFileSymbol.name(for: att.filename), size: 15)
                                .foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(att.filename)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                            Text(att.formattedSize)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Button {
                            draft.attachments.removeAll { $0.id == att.id }
                        } label: {
                            AppSymbol("xmark", size: 13)
                                .foregroundStyle(.secondary)
                                .frame(width: 22, height: 22)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.leading, 10)
                    .padding(.trailing, 6)
                    .padding(.vertical, 5)
                    .glassEffect(.regular, in: .capsule)
                }
            }
            .padding(.horizontal, 4)
        }
    }
}
