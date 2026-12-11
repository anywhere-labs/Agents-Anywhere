import SwiftUI
import UIKit

/// Signature V2 / v3poc animated Liquid Glass `ChatComposer`:
/// - Resting (unfocused & empty): compact single-row Liquid Glass capsule pill (`collapsedHorizontalInset`).
/// - Focused, non-empty, or with attachments (`draft.isExpanded`): smoothly morphs (`.smooth(duration: 0.24)`)
///   into a wider 2-row Liquid Glass card (`expandedHorizontalInset`), preserving the single persistent
///   `UITextView` instance and live IME marked text while revealing optional bottom-row accessories.
struct ChatComposer<ExpandedAccessory: View>: View {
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
    var collapsedHorizontalInset: CGFloat = ChatControlMetrics.collapsedHorizontalInset
    var expandedHorizontalInset: CGFloat = ChatControlMetrics.expandedHorizontalInset
    var topPadding: CGFloat = 8
    var bottomPadding: CGFloat = 10
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onOpenOptions: () -> Void
    let expandedAccessory: ExpandedAccessory

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass

    init(
        draft: ComposerDraft,
        editor: ComposerEditorController,
        isStreaming: Bool,
        isSending: Bool = false,
        isUploading: Bool = false,
        canSend: Bool = true,
        canSteer: Bool = false,
        placeholder: String = "询问 Agents",
        maximumEditorHeight: CGFloat,
        controls: ChatControlMetrics,
        collapsedHorizontalInset: CGFloat = ChatControlMetrics.collapsedHorizontalInset,
        expandedHorizontalInset: CGFloat = ChatControlMetrics.expandedHorizontalInset,
        topPadding: CGFloat = 8,
        bottomPadding: CGFloat = 10,
        onSend: @escaping (_ delivery: String) -> Void,
        onStop: @escaping () -> Void,
        onOpenOptions: @escaping () -> Void,
        @ViewBuilder expandedAccessory: () -> ExpandedAccessory = { EmptyView() }
    ) {
        self.draft = draft
        self.editor = editor
        self.isStreaming = isStreaming
        self.isSending = isSending
        self.isUploading = isUploading
        self.canSend = canSend
        self.canSteer = canSteer
        self.placeholder = placeholder
        self.maximumEditorHeight = maximumEditorHeight
        self.controls = controls
        self.collapsedHorizontalInset = collapsedHorizontalInset
        self.expandedHorizontalInset = expandedHorizontalInset
        self.topPadding = topPadding
        self.bottomPadding = bottomPadding
        self.onSend = onSend
        self.onStop = onStop
        self.onOpenOptions = onOpenOptions
        self.expandedAccessory = expandedAccessory()
    }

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
        GlassEffectContainer(spacing: 12) {
            VStack(spacing: 0) {
                if !draft.attachments.isEmpty {
                    attachmentTray
                }

                ComposerLayout(
                    expanded: draft.isExpanded,
                    maximumEditorHeight: maximumEditorHeight,
                    controls: controls
                ) {
                    Button(action: onOpenOptions) {
                        AppSymbol("plus", size: 22)
                            .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.86))
                            .frame(width: controls.touchTarget, height: controls.touchTarget)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSending || isUploading)
                    .accessibilityLabel("附件与对话选项")
                    .accessibilityIdentifier("chat.composer.options")

                    ZStack(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text(placeholder)
                                .font(.body)
                                .lineLimit(1)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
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
                                .contentTransition(.symbolEffect(.replace))
                                .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            }
                        }
                        .frame(width: controls.sendDiameter, height: controls.sendDiameter)
                        .background(
                            AppTheme.primaryControlBackground(colorScheme).opacity(primaryEnabled ? 1 : 0.36),
                            in: Circle()
                        )
                        .frame(width: controls.touchTarget, height: controls.touchTarget)
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!primaryEnabled)
                    .accessibilityLabel(showsStopAction ? "停止生成" : (isStreaming ? "排队发送" : "发送消息"))
                    .accessibilityIdentifier("chat.composer.send")

                    HStack(spacing: 4) {
                        expandedAccessory
                        Spacer(minLength: 0)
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
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .opacity(draft.isExpanded ? 1 : 0)
                    .allowsHitTesting(draft.isExpanded)
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    editor.focus()
                }
            }
            .glassEffect(
                .regular.interactive(),
                in: .rect(cornerRadius: draft.isExpanded ? controls.expandedCornerRadius : controls.collapsedCornerRadius)
            )
            .glassEffectID("composer", in: glass)
        }
        .padding(
            .horizontal,
            draft.isExpanded ? expandedHorizontalInset : collapsedHorizontalInset
        )
        .padding(.top, topPadding)
        .padding(.bottom, bottomPadding)
        .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: draft.isExpanded)
    }

    private var attachmentTray: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.attachments) { att in
                    HStack(spacing: 6) {
                        if let thumbData = att.thumbnailData, let uiImg = UIImage(data: thumbData) {
                            Image(uiImage: uiImg)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 24, height: 24)
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        } else {
                            AppSymbol(AppFileSymbol.name(for: att.filename), size: 15)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(att.filename)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .lineLimit(1)
                            Text(att.formattedSize)
                                .font(.caption2)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        Button {
                            draft.attachments.removeAll { $0.id == att.id }
                        } label: {
                            AppSymbol("xmark", size: 12)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .frame(width: 22, height: 22)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("移除附件 \(att.filename)")
                    }
                    .padding(.leading, 10)
                    .padding(.trailing, 6)
                    .padding(.vertical, 5)
                    .background(AppTheme.secondaryFill(colorScheme).opacity(0.85), in: Capsule())
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 12)
    }
}
