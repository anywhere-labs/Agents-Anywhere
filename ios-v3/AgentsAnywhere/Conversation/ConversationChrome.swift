// Sibling `ChromeLayerView` + `ConversationChromeOverlay` + `LeadingTitleView` + `PageLeadingTitleView`.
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

/// Expands inside `UINavigationBar` so the title & subtitle read from the leading edge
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
    /// Plan B quick-access model capsule in the top bar so users can view or switch models
    /// even when the bottom split composer is collapsed to ~50pt.
    var modelPillTitle: String?
    @ObservationIgnored var onTapModelPill: (() -> Void)?
}

struct PageLeadingTitleView: View {
    let header: NavigationHeaderModel
    @ScaledMetric(relativeTo: .caption) private var subtitleHeight: CGFloat = 17
    @Environment(\.colorScheme) private var colorScheme

    private var showsModelPill: Bool {
        guard let pill = header.modelPillTitle, !pill.isEmpty else { return false }
        return header.onTapModelPill != nil
    }

    private var compactSubtitle: String {
        if showsModelPill {
            // When the interactive model pill sits beside the agent subtitle, keep status text
            // concise so the pill never gets pushed off screen on 375–393pt iPhones.
            if let status = header.status, !status.isProgress {
                return [header.subtitle, status.title]
                    .compactMap { $0 }
                    .filter { !$0.isEmpty }
                    .joined(separator: " · ")
            }
            return header.subtitle ?? ""
        }
        return [header.subtitle, header.status?.title]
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

                if !compactSubtitle.isEmpty || header.status != nil || showsModelPill {
                    HStack(spacing: 5) {
                        if let status = header.status {
                            Group {
                                if status.isProgress {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    AppSymbol(status.symbol, size: 12)
                                }
                            }
                            .frame(width: 14, height: 14)
                        }

                        if !compactSubtitle.isEmpty {
                            Text(verbatim: compactSubtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }

                        if showsModelPill, let pill = header.modelPillTitle, let action = header.onTapModelPill {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                action()
                            } label: {
                                HStack(spacing: 2.5) {
                                    Text(pill)
                                        .font(.system(size: 11, weight: .medium))
                                        .lineLimit(1)
                                    AppSymbol("chevron.down", size: 9)
                                        .opacity(0.75)
                                }
                                .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.88))
                                .padding(.horizontal, 7)
                                .frame(height: 18)
                                .background(
                                    AppTheme.secondaryFill(colorScheme),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule()
                                        .strokeBorder(AppTheme.border(colorScheme).opacity(0.7), lineWidth: 0.5)
                                )
                                .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .layoutPriority(1)
                            .accessibilityLabel("切换模型：\(pill)")
                            .accessibilityIdentifier("chat.header.modelPill")
                        }
                    }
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

@MainActor
@Observable
final class ConversationChromePresentation {
    var showsModelSheet = false
}

struct ConversationChromeOverlay: View {
    @Bindable var conversation: ConversationModel
    @Bindable var appModel: AppModel
    @Bindable var presentation: ConversationChromePresentation
    let webHost: NativeWebViewHost
    let editor: ComposerEditorController
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onScrollToBottom: () -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onRegionsChanged: (_ regions: [CGRect], _ bottomBarFrame: CGRect?) -> Void

    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var showsDeviceFilePicker = false
    @State private var previewAttachment: DraftAttachment?
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum PickerKind { case camera, photos, files }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    private var deviceRecord: ListDevicesResponseDeviceRecord? {
        appModel.devices.first(where: { $0.id == conversation.deviceID })
    }

    private var deviceOnline: Bool {
        guard let dev = deviceRecord else {
            return !appModel.devicesLoaded
        }
        return dev.presence == "online"
    }

    private var deviceAccessible: Bool {
        deviceRecord.map { appModel.isDeviceAccessible($0) } ?? deviceOnline
    }

    private var agentID: String {
        let summary = appModel.mergedSessions.first {
            $0.deviceID == conversation.deviceID && $0.sessionID == conversation.sessionID
        }
        return conversation.session?.agent.id ?? summary?.agent ?? ""
    }

    private var agentLabel: String {
        let id = agentID.isEmpty ? "Agent" : agentID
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
        .sheet(isPresented: $presentation.showsModelSheet) {
            ModelAndThinkingSheet(
                selections: conversation.session?.selections ?? [],
                usage: conversation.session?.usage,
                deviceID: conversation.deviceID,
                agentID: agentID.isEmpty ? nil : agentID,
                appModel: appModel,
                canCompact: conversation.canCompact,
                onSelectOption: { id, val in
                    Task { await conversation.updateSelection(id: id, value: val) }
                },
                onCompactContext: {
                    Task { await conversation.compactContext() }
                }
            )
        }
        .sheet(isPresented: $showsDeviceFilePicker) {
            DeviceFilePickerSheet(
                model: appModel,
                deviceID: conversation.deviceID,
                initialPath: conversation.session?.cwd ?? "~"
            ) { path, filename, sizeBytes in
                conversation.draft.attachments.append(
                    DraftAttachment(workspacePath: path, filename: filename, sizeBytes: sizeBytes)
                )
            }
        }
        .sheet(item: $previewAttachment) { att in
            DraftAttachmentPreviewSheet(attachment: att) {
                conversation.draft.attachments.removeAll { $0.id == att.id }
            }
        }
        .fullScreenCover(
            isPresented: Binding(get: { pickerKind == .camera }, set: { if !$0 { pickerKind = nil } })
        ) {
            CameraPickerView { data, filename in
                conversation.draft.attachments.append(
                    DraftAttachment(filename: filename, mimeType: "image/jpeg", data: data, thumbnailData: data)
                )
            }
            .ignoresSafeArea()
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
                        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                        let isImage = mime?.hasPrefix("image/") == true
                        conversation.draft.attachments.append(
                            DraftAttachment(
                                filename: url.lastPathComponent,
                                mimeType: mime,
                                data: data,
                                thumbnailData: isImage ? data : nil
                            )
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
            let env = ProcessInfo.processInfo.environment
            if let text = env["AA_DEBUG_DRAFT_TEXT"], !text.isEmpty {
                conversation.draft.text = text
            }
            if env["AA_DEBUG_ATTACH_DEMO"] == "1", conversation.draft.attachments.isEmpty {
                conversation.draft.attachments.append(
                    DraftAttachment(workspacePath: "/repo/ios-v3/ChatComposer.swift", filename: "ChatComposer.swift", sizeBytes: 14_200)
                )
            }
            if env["AA_DEBUG_FOCUS_COMPOSER"] == "1" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) {
                    editor.focus()
                }
            }
            if DebugLaunch.shouldOpenOptionsSheetOnLaunch || env["AA_DEBUG_OPEN_MODEL_SHEET"] == "1" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) {
                    presentation.showsModelSheet = true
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
        let canSend = deviceOnline && !conversation.isStaleOffline && !conversation.isSessionReadOnly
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
                canQueue: conversation.canQueue,
                canSteer: conversation.canSteer,
                sendWhileRunning: appModel.sendWhileRunning,
                agentLabel: agentLabel,
                placeholder: canSend ? "给 \(agentLabel) 发消息…" : (conversation.isSessionReadOnly ? "当前对话只读" : "设备离线"),
                maximumEditorHeight: maximumEditorHeight,
                controls: controls,
                selections: conversation.session?.selections ?? [],
                commands: conversation.availableCommands,
                usage: conversation.session?.usage,
                canReferenceDeviceFile: deviceOnline && deviceAccessible,
                canCompact: conversation.canCompact,
                onSend: onSend,
                onStop: onStop,
                onTakePhoto: { pickerKind = .camera },
                onPickPhotos: { pickerKind = .photos },
                onPickFiles: { pickerKind = .files },
                onPickDeviceFile: {
                    editor.finishEditing()
                    showsDeviceFilePicker = true
                },
                onOpenModelSheet: {
                    editor.finishEditing()
                    presentation.showsModelSheet = true
                },
                onSelectOption: { id, val in
                    Task { await conversation.updateSelection(id: id, value: val) }
                },
                onExecuteSlashCommand: { cmd in
                    Task { _ = await conversation.executeActionCommand(cmd) }
                },
                onPreviewAttachment: { att in
                    editor.finishEditing()
                    previewAttachment = att
                },
                onCompactContext: {
                    Task { await conversation.compactContext() }
                },
                onDraftTextChanged: { _ in
                    conversation.scheduleDraftPersist()
                }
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
