// `v3poc/ios` sibling `ChromeLayerView` + `ConversationChromeOverlay` + `LeadingTitleView` + `ChatToolbarSubtitle`.
// Placed as a sibling above the single persistent `WKWebView`; intercepts touches ONLY inside `.chromeRegion`
// frames so WebKit owns 100% of thread touches.

import AAClientCore
import MeshCall
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

final class ChromeLayerView: UIView {
    var regions: [CGRect] = []

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard regions.contains(where: { $0.contains(point) }) else { return nil }
        return super.hitTest(point, with: event)
    }
}

/// Expands inside `UINavigationBar` so the title & subtitle read from the leading edge (`v3poc/ios`)
/// rather than being centered like a generic iOS placeholder bar.
final class LeadingTitleView: UIView {
    init(content: UIView) {
        super.init(frame: .zero)
        content.translatesAutoresizingMaskIntoConstraints = false
        addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(equalTo: trailingAnchor),
            content.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.layoutFittingExpandedSize.width, height: 44)
    }
}

enum ChatHeaderStatus: Equatable {
    case working
    case waitingForResponse
    case failed(String)
    case deviceOffline

    var title: String {
        switch self {
        case .working: "正在处理任务"
        case .waitingForResponse: "等待回应"
        case .failed(let message): message
        case .deviceOffline: "设备离线"
        }
    }

    var symbol: String {
        switch self {
        case .deviceOffline: "desktopcomputer"
        case .waitingForResponse: "hand.raised"
        case .failed: "exclamationmark.circle"
        case .working: "info.circle"
        }
    }

    var isProgress: Bool { self == .working }
}

@MainActor
@Observable
final class NavigationHeaderModel {
    var title: String = ""
    var subtitle: String?
    var status: ChatHeaderStatus?
}

struct PageLeadingTitleView: View {
    let header: NavigationHeaderModel
    @ScaledMetric(relativeTo: .caption) private var subtitleHeight: CGFloat = 16

    private var combinedSubtitle: String {
        [header.subtitle, header.status?.title]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    var body: some View {
        if header.title.isEmpty {
            Color.clear.frame(height: 1)
        } else {
            VStack(alignment: .leading, spacing: 1) {
                Text(header.title)
                    .font(.headline)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)

                if !combinedSubtitle.isEmpty || header.status != nil {
                    HStack(spacing: 4) {
                        if let status = header.status {
                            Group {
                                if status.isProgress {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    AppSymbol(status.symbol, size: 12)
                                }
                            }
                            .frame(width: subtitleHeight, height: subtitleHeight)
                        }
                        Text(verbatim: combinedSubtitle)
                            .lineLimit(1)
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(height: subtitleHeight)
                }
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

enum ChromeRegion {
    static let space = "aa.chrome"
    static let bottomBar = "layout.bottomBar"

    struct Key: PreferenceKey {
        static let defaultValue: [String: CGRect] = [:]
        static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
            value.merge(nextValue()) { $1 }
        }
    }
}

extension View {
    func chromeRegion(_ name: String) -> some View {
        background {
            GeometryReader { proxy in
                Color.clear.preference(
                    key: ChromeRegion.Key.self,
                    value: [name: proxy.frame(in: .named(ChromeRegion.space))]
                )
            }
        }
    }
}

struct ConversationChromeOverlay: View {
    @Bindable var conversation: ConversationModel
    @Bindable var appModel: AppModel
    let webHost: NativeWebViewHost
    let editor: ComposerEditorController
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onScrollToBottom: () -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onRegionsChanged: (_ regions: [CGRect], _ bottomBarFrame: CGRect?) -> Void

    @State private var showsOptions = false
    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum PickerKind { case photos, files }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    private var deviceOnline: Bool {
        guard let dev = appModel.devices.first(where: { $0.id == conversation.deviceID }) else {
            return !appModel.devicesLoaded
        }
        return dev.presence == "online"
    }

    private var agentLabel: String {
        let summary = appModel.mergedSessions.first {
            $0.deviceID == conversation.deviceID && $0.sessionID == conversation.sessionID
        }
        let id = conversation.session?.agent.id ?? summary?.agent ?? "Agent"
        return SessionAgentIcon.displayName(for: id, fallback: conversation.session?.agent.title)
    }

    var body: some View {
        GeometryReader { geometry in
            VStack(spacing: 0) {
                bannerView
                Spacer(minLength: 0)
                endButton
                bottomBar(maximumEditorHeight: min(160, max(72, geometry.size.height * 0.30)))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .coordinateSpace(.named(ChromeRegion.space))
        .onPreferenceChange(ChromeRegion.Key.self) { map in
            let barFrame = map[ChromeRegion.bottomBar]
            let hitRegions = map.filter { $0.key != ChromeRegion.bottomBar }.map(\.value)
            onRegionsChanged(hitRegions, barFrame)
        }
        .tint(AppTheme.primaryControlBackground(colorScheme))
        .sheet(isPresented: $showsOptions) {
            ComposerOptionsSheet(
                selections: conversation.session?.selections ?? [],
                usage: conversation.session?.usage,
                onPhotos: {
                    showsOptions = false
                    pickerKind = .photos
                },
                onFiles: {
                    showsOptions = false
                    pickerKind = .files
                },
                onSelectOption: { id, val in
                    Task { await conversation.updateSelection(id: id, value: val) }
                }
            )
        }
        .photosPicker(
            isPresented: Binding(get: { pickerKind == .photos }, set: { if !$0 { pickerKind = nil } }),
            selection: $pickedPhotos,
            maxSelectionCount: 6,
            matching: .images
        )
        .fileImporter(
            isPresented: Binding(get: { pickerKind == .files }, set: { if !$0 { pickerKind = nil } }),
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            if case .success(let urls) = result {
                for url in urls {
                    let accessed = url.startAccessingSecurityScopedResource()
                    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                    if let data = try? Data(contentsOf: url) {
                        conversation.draft.attachments.append(
                            DraftAttachment(filename: url.lastPathComponent, mimeType: nil, data: data)
                        )
                    }
                }
            }
        }
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            let captured = items
            pickedPhotos = []
            Task {
                for (index, item) in captured.enumerated() {
                    if let data = try? await item.loadTransferable(type: Data.self) {
                        conversation.draft.attachments.append(
                            DraftAttachment(
                                filename: "photo-\(Int(Date().timeIntervalSince1970))-\(index + 1).jpg",
                                mimeType: "image/jpeg",
                                data: data,
                                thumbnailData: data
                            )
                        )
                    }
                }
            }
        }
        #if DEBUG
        .onAppear {
            if DebugLaunch.shouldOpenOptionsSheetOnLaunch {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                    showsOptions = true
                }
            }
        }
        #endif
    }

    private var showsOfflineCachedNotice: Bool {
        !deviceOnline || conversation.isStaleOffline
    }

    @ViewBuilder
    private var bannerView: some View {
        ZStack {
            if let banner = conversation.errorBanner {
                HStack(spacing: 8) {
                    AppSymbol("exclamationmark.triangle", size: 15)
                        .foregroundStyle(.orange)
                    Text(banner)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(2)
                    Button {
                        conversation.errorBanner = nil
                    } label: {
                        AppSymbol("xmark", size: 14)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .glassEffect(.regular, in: .capsule)
                .chromeRegion("banner")
                .padding(.top, 8)
                .padding(.horizontal, 18)
                .transition(.move(edge: .top).combined(with: .opacity))
            } else if showsOfflineCachedNotice {
                HStack(spacing: 8) {
                    AppSymbol("wifi.slash", size: 15)
                        .foregroundStyle(.secondary)
                    Text("设备离线，正在显示缓存的对话，只能查看。")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
                .glassEffect(.regular, in: .capsule)
                .chromeRegion("banner")
                .padding(.top, 8)
                .padding(.horizontal, 18)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: conversation.errorBanner)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: showsOfflineCachedNotice)
    }

    @ViewBuilder
    private var endButton: some View {
        ZStack {
            if webHost.showsEndButton {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onScrollToBottom()
                } label: {
                    Label("到底部", appSymbol: "arrow.down")
                        .font(.footnote.weight(.medium))
                        .padding(.horizontal, 14)
                        .frame(minHeight: 34)
                        .glassEffect(.regular.interactive(), in: .capsule)
                        .frame(minHeight: 44)
                        .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .chromeRegion("pill")
                .padding(.bottom, 6)
                .transition(.scale(scale: 0.8).combined(with: .opacity))
                .accessibilityLabel("滚动到底部")
            }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: webHost.showsEndButton)
    }

    private func bottomBar(maximumEditorHeight: CGFloat) -> some View {
        let canSend = deviceOnline && !conversation.isStaleOffline
        return VStack(spacing: 10) {
            if !conversation.queued.isEmpty {
                queuedStrip
                    .chromeRegion("queued")
            }

            if let interaction = conversation.primaryBlockingInteraction, !conversation.isStaleOffline {
                ApprovalDock(
                    interaction: interaction,
                    agentLabel: agentLabel,
                    totalCount: conversation.interactions.count,
                    enabled: canSend,
                    onInteract: { id, actionID, input in
                        Task { await conversation.interact(interactionID: id, actionID: actionID, input: input) }
                    },
                    onOpenURL: onOpenURL
                )
                .chromeRegion("dock")
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            ChatComposer(
                draft: conversation.draft,
                editor: editor,
                isStreaming: conversation.isStreaming,
                isSending: conversation.isSending,
                isUploading: conversation.isUploadingAttachment,
                canSend: canSend,
                canSteer: conversation.canSteer,
                placeholder: canSend ? "询问 Agents" : "设备离线，暂时不能发送",
                maximumEditorHeight: maximumEditorHeight,
                controls: controls,
                onSend: onSend,
                onStop: onStop,
                onOpenOptions: { showsOptions = true }
            )
            .chromeRegion("composer")
        }
        .padding(.top, conversation.primaryBlockingInteraction == nil ? 0 : 8)
        .frame(maxWidth: ChatControlMetrics.maximumContentWidth)
        .chromeRegion(ChromeRegion.bottomBar)
        .frame(maxWidth: .infinity)
        .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: conversation.primaryBlockingInteraction?.id)
    }

    private var queuedStrip: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(conversation.queued) { item in
                HStack(spacing: 8) {
                    AppSymbol("clock", size: 14)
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
                        AppSymbol("xmark.circle", size: 15)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .glassEffect(.regular, in: .capsule)
            }
        }
        .padding(.horizontal, 24)
    }

    private func queuePreviewText(_ item: AAPQueuedMessage) -> String {
        for part in item.parts {
            if case .text(let t) = part, !t.isEmpty { return t }
        }
        return "待发送附件"
    }
}
