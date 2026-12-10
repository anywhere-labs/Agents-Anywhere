// Sibling chrome container overlaid on top of the WKWebView thread.
// Only intercepts touches inside reported `.chromeRegion` bounds; all other touches fall through to WKWebView.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

final class ChromeLayerView: UIView {
    var regions: [CGRect] = []

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard regions.contains(where: { $0.contains(point) }) else { return nil }
        return super.hitTest(point, with: event)
    }
}

private struct ChromeRegionsKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

extension View {
    func chromeRegion(_ id: String) -> some View {
        background(
            GeometryReader { geo in
                Color.clear.preference(key: ChromeRegionsKey.self, value: [id: geo.frame(in: .named("chromeLayer"))])
            }
        )
    }
}

struct ConversationChromeOverlay: View {
    @Bindable var conversation: ConversationModel
    let editor: ComposerEditorController
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onOpenOptions: () -> Void
    let onScrollToBottom: () -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onRegionsChanged: (_ regions: [CGRect], _ bottomInsetHeight: CGFloat) -> Void

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        VStack(spacing: 8) {
            Spacer(minLength: 0)

            if let banner = conversation.errorBanner {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(banner)
                        .font(.caption)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                        conversation.errorBanner = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .modifier(GlassSurfaceModifier(cornerRadius: 14, reduceTransparency: reduceTransparency))
                .padding(.horizontal, 18)
                .chromeRegion("banner")
            }

            if !conversation.isAtBottom {
                HStack {
                    Spacer()
                    AppGlassButton(systemImage: "arrow.down") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onScrollToBottom()
                    }
                    .chromeRegion("scrollBottom")
                    Spacer()
                }
            }

            VStack(spacing: 8) {
                if !conversation.queued.isEmpty {
                    queuedStrip
                        .chromeRegion("queued")
                }

                if let interaction = conversation.primaryBlockingInteraction, !conversation.isStaleOffline {
                    ApprovalDock(
                        interaction: interaction,
                        totalCount: conversation.interactions.count,
                        enabled: !conversation.isStaleOffline,
                        onInteract: { id, actionID, input in
                            Task { await conversation.interact(interactionID: id, actionID: actionID, input: input) }
                        },
                        onOpenURL: onOpenURL
                    )
                    .chromeRegion("dock")
                }

                ChatComposer(
                    draft: conversation.draft,
                    editor: editor,
                    isStreaming: conversation.isStreaming,
                    isSending: conversation.isSending,
                    isUploading: conversation.isUploadingAttachment,
                    canSend: !conversation.isStaleOffline,
                    canSteer: conversation.canSteer,
                    placeholder: conversation.isStaleOffline ? "离线只读模式" : "向 Agent 发送消息…",
                    onSend: onSend,
                    onStop: onStop,
                    onOpenOptions: onOpenOptions
                )
                .chromeRegion("composer")
            }
            .background(
                GeometryReader { geo in
                    Color.clear.preference(key: ChromeRegionsKey.self, value: ["__bottomStack": geo.frame(in: .named("chromeLayer"))])
                }
            )
        }
        .coordinateSpace(name: "chromeLayer")
        .onPreferenceChange(ChromeRegionsKey.self) { map in
            let bottomHeight = map["__bottomStack"]?.height ?? 0
            let hitRects = map.filter { $0.key != "__bottomStack" }.values.map { $0 }
            onRegionsChanged(hitRects, bottomHeight)
        }
    }

    private var queuedStrip: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(conversation.queued) { item in
                HStack(spacing: 8) {
                    Image(systemName: "clock")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(queuePreviewText(item))
                        .font(.caption)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if conversation.canSteer {
                        Button("插话") {
                            Task { await conversation.promoteQueued(queueID: item.id, mode: "steer") }
                        }
                        .font(.caption.weight(.semibold))
                    }
                    Button {
                        Task { await conversation.cancelQueued(queueID: item.id) }
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .modifier(GlassSurfaceModifier(cornerRadius: 14, reduceTransparency: reduceTransparency))
            }
        }
        .padding(.horizontal, 18)
    }

    private func queuePreviewText(_ item: AAPQueuedMessage) -> String {
        for part in item.parts {
            if case .text(let t) = part, !t.isEmpty { return t }
        }
        return "待发送附件"
    }
}
