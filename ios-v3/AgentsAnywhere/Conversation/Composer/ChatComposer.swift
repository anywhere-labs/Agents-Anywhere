// Iconic v2 / v3poc Liquid Glass composer (pill -> rounded card morph, persistent UITextView,
// attachment thumbnails, send/queue/long-press-steer/stop controls, iOS 18 material fallback).

import SwiftUI

struct ChatComposer: View {
    @Bindable var draft: ComposerDraft
    let editor: ComposerEditorController
    let isStreaming: Bool
    let isSending: Bool
    let isUploading: Bool
    let canSend: Bool
    let canSteer: Bool
    let placeholder: String
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onOpenOptions: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private let maximumEditorHeight: CGFloat = 132

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !draft.attachments.isEmpty {
                attachmentStrip
            }

            HStack(alignment: .bottom, spacing: 8) {
                Button(action: onOpenOptions) {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .medium))
                        .frame(width: 36, height: 36)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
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
                .padding(.vertical, 6)

                trailingActionButton
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .modifier(GlassSurfaceModifier(
            cornerRadius: draft.isExpanded ? 24 : 26,
            interactive: true,
            reduceTransparency: reduceTransparency
        ))
        .padding(.horizontal, draft.isExpanded ? 14 : 18)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .animation(reduceMotion ? nil : .smooth(duration: 0.22), value: draft.isExpanded)
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.attachments) { att in
                    HStack(spacing: 6) {
                        if let thumb = att.thumbnailData, let img = UIImage(data: thumb) {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 24, height: 24)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                        } else {
                            Image(systemName: "doc.fill")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            Text(att.filename)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                            Text(att.formattedSize)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: 120, alignment: .leading)

                        Button {
                            draft.attachments.removeAll { $0.id == att.id }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(uiColor: .secondarySystemFill), in: RoundedRectangle(cornerRadius: 12))
                }
            }
        }
    }

    @ViewBuilder
    private var trailingActionButton: some View {
        let hasPayload = canSend && draft.canAttemptSend && !isSending
        if isStreaming && !hasPayload {
            Button(action: onStop) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                    .frame(width: 34, height: 34)
                    .background(AppTheme.primaryControlBackground(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止执行")
        } else if isStreaming && hasPayload {
            // Running turn with text in composer: tap queues (default); menu allows immediate steer or stop.
            Menu {
                Button {
                    onSend("queue")
                } label: {
                    Label("加入队列发送", systemImage: "text.append")
                }
                if canSteer {
                    Button {
                        onSend("steer")
                    } label: {
                        Label("立即插话", systemImage: "bolt.fill")
                    }
                }
                Divider()
                Button(role: .destructive, action: onStop) {
                    Label("停止当前轮次", systemImage: "stop.circle")
                }
            } label: {
                sendCircle(enabled: true, icon: "arrow.up")
            } primaryAction: {
                onSend("queue")
            }
            .accessibilityLabel("排队发送（长按可插话或停止）")
        } else {
            Button {
                onSend("auto")
            } label: {
                if isSending || isUploading {
                    ProgressView()
                        .scaleEffect(0.75)
                        .frame(width: 34, height: 34)
                } else {
                    sendCircle(enabled: hasPayload, icon: "arrow.up")
                }
            }
            .buttonStyle(.plain)
            .disabled(!hasPayload)
            .accessibilityLabel("发送消息")
        }
    }

    private func sendCircle(enabled: Bool, icon: String) -> some View {
        Image(systemName: icon)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
            .frame(width: 34, height: 34)
            .background(
                AppTheme.primaryControlBackground(colorScheme).opacity(enabled ? 1 : 0.35),
                in: Circle()
            )
    }
}

/// Applies iOS 26 Liquid Glass with automatic `.ultraThinMaterial` fallback on iOS 18–25 and opaque fallback for Reduce Transparency.
struct GlassSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat
    var interactive: Bool = false
    let reduceTransparency: Bool

    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: cornerRadius))
                .overlay(RoundedRectangle(cornerRadius: cornerRadius).strokeBorder(Color(uiColor: .separator), lineWidth: 0.5))
        } else if #available(iOS 26.0, *) {
            if interactive {
                content.glassEffect(.regular.interactive(), in: .rect(cornerRadius: cornerRadius))
            } else {
                content.glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))
            }
        } else {
            content
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius))
                .overlay(RoundedRectangle(cornerRadius: cornerRadius).strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5))
        }
    }
}
