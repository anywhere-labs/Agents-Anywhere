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

/// Top-anchored status banner overlay (error / reconnecting / offline capsule) kept separate from the
/// bottom keyboard-following `ConversationChromeOverlay` so banners stay pinned beneath the navigation bar
/// while the composer glides smoothly up and down with `view.keyboardLayoutGuide`.
struct ConversationBannerOverlay: View {
    @Bindable var conversation: ConversationModel
    @Bindable var appModel: AppModel
    let onRegionsChanged: ([CGRect]) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var deviceOnline: Bool {
        guard let dev = appModel.devices.first(where: { $0.id == conversation.deviceID }) else {
            return !appModel.devicesLoaded
        }
        return dev.presence == "online"
    }

    private var showsOfflineCachedNotice: Bool {
        !deviceOnline || conversation.isStaleOffline
    }

    var body: some View {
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
            } else if deviceOnline && conversation.isReconnecting {
                HStack(spacing: 8) {
                    WebSpinner(size: 14)
                    Text("连接已断开，正在自动重连…")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Button("重试") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        conversation.reconnectIfNeeded(force: true)
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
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
        .frame(maxWidth: .infinity)
        .coordinateSpace(.named(ChromeRegion.space))
        .onPreferenceChange(ChromeRegion.Key.self) { map in
            onRegionsChanged(Array(map.values))
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: conversation.errorBanner)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: conversation.isReconnecting)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: showsOfflineCachedNotice)
    }
}

/// Expands inside `UINavigationBar` so the title & subtitle read from the leading edge
/// rather than being centered like a generic iOS placeholder bar.
final class LeadingTitleView: UIView {
    private let content: UIView

    init(content: UIView) {
        self.content = content
        super.init(frame: .zero)
        clipsToBounds = false
        content.translatesAutoresizingMaskIntoConstraints = false
        addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(equalTo: trailingAnchor),
            content.centerYAnchor.constraint(equalTo: centerYAnchor),
            content.topAnchor.constraint(greaterThanOrEqualTo: topAnchor),
            content.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: CGSize {
        let maxHeight: CGFloat = traitCollection.verticalSizeClass == .compact ? 32 : 44
        return CGSize(width: UIView.layoutFittingExpandedSize.width, height: maxHeight)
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
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @ScaledMetric(relativeTo: .caption) private var subtitleHeight: CGFloat = 15

    private var isCompactHeight: Bool {
        verticalSizeClass == .compact
    }

    private var compactSubtitle: String {
        [header.subtitle, header.status?.title]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    var body: some View {
        if header.title.isEmpty {
            Color.clear.frame(height: 1)
        } else {
            VStack(alignment: .leading, spacing: isCompactHeight ? 0 : 1) {
                Text(header.title)
                    .font(isCompactHeight ? .subheadline.weight(.semibold) : .headline)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)

                if !compactSubtitle.isEmpty || header.status != nil {
                    HStack(spacing: 5) {
                        if let status = header.status {
                            Group {
                                if status.isProgress {
                                    WebSpinner(size: isCompactHeight ? 11 : 12)
                                } else {
                                    AppSymbol(status.symbol, size: isCompactHeight ? 11 : 12)
                                }
                            }
                            .frame(width: 13, height: 13)
                        }

                        if !compactSubtitle.isEmpty {
                            Text(verbatim: compactSubtitle)
                                .font(isCompactHeight ? .caption2 : .caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    .frame(height: isCompactHeight ? 13 : subtitleHeight)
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
                let raw = proxy.frame(in: .named(ChromeRegion.space))
                let rounded = CGRect(
                    x: raw.origin.x.rounded(),
                    y: raw.origin.y.rounded(),
                    width: raw.size.width.rounded(),
                    height: raw.size.height.rounded()
                )
                Color.clear.preference(
                    key: ChromeRegion.Key.self,
                    value: [name: rounded]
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
    let fallbackAgentID: String
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onScrollToBottom: () -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onOpenSlot: (_ slotID: String) -> Void
    let onRegionsChanged: (_ regions: [CGRect], _ bottomBarFrame: CGRect?) -> Void

    @Namespace private var dockGlass
    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var activeSheet: ConversationOverlaySheet?
    @State private var isTodoExpanded = false
    #if DEBUG
    @State private var debugPreviewInteraction: AAPInteraction?
    @State private var debugPreviewToolContext: InteractionToolContext = .empty
    @State private var debugPreviewTotalCount: Int = 1
    @State private var debugPreviewTodoEntries: [AAPChecklistEntry]?
    @State private var debugForceEndButton = false
    #endif
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    private enum PickerKind { case camera, photos, files }
    private enum ConversationOverlaySheet: Identifiable {
        case model
        case deviceFilePicker
        case previewAttachment(DraftAttachment)

        var id: String {
            switch self {
            case .model: "model"
            case .deviceFilePicker: "deviceFilePicker"
            case .previewAttachment(let att): "preview:\(att.id)"
            }
        }
    }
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
        conversation.session?.agent.id ?? fallbackAgentID
    }

    private var agentLabel: String {
        let id = agentID.isEmpty ? "Agent" : agentID
        return SessionAgentIcon.displayName(for: id, fallback: conversation.session?.agent.title)
    }

    var body: some View {
        let maxEditorHeight: CGFloat = verticalSizeClass == .compact ? 72 : 140
        let isComposerExpanded = conversation.draft.isExpanded
        let composerMorphAnimation: Animation? = reduceMotion
            ? nil
            : .spring(response: 0.30, dampingFraction: 1.0)
        VStack(spacing: 0) {
            endButton
            bottomBar(maximumEditorHeight: maxEditorHeight)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .animation(composerMorphAnimation, value: isComposerExpanded)
        .coordinateSpace(.named(ChromeRegion.space))
        .onPreferenceChange(ChromeRegion.Key.self) { map in
            let barFrame = map[ChromeRegion.bottomBar]
            let hitRegions = map.filter { $0.key != ChromeRegion.bottomBar }.map(\.value)
            onRegionsChanged(hitRegions, barFrame)
        }
        .tint(AppTheme.primaryControlBackground(colorScheme))
        .onChange(of: presentation.showsModelSheet) { _, show in
            if show {
                activeSheet = .model
                presentation.showsModelSheet = false
            }
        }
        .onChange(of: effectiveBlockingInteraction != nil) { _, isBlocking in
            if isBlocking {
                editor.finishEditing()
                isTodoExpanded = false
            }
        }
        .onChange(of: isTodoExpanded) { _, expanded in
            if expanded, let slot = conversation.primaryChecklistSlot {
                conversation.startWatchingTodo(slotID: slot.id)
            } else {
                conversation.stopWatchingTodo()
            }
        }
        .onChange(of: conversation.showsTodoPill) { _, shows in
            if !shows && isTodoExpanded {
                isTodoExpanded = false
            }
        }
        .onChange(of: conversation.primaryChecklistSlot?.id) { _, newSlotID in
            if isTodoExpanded {
                if let newSlotID {
                    conversation.startWatchingTodo(slotID: newSlotID, forceRestart: true)
                } else {
                    isTodoExpanded = false
                }
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .model:
                ModelAndThinkingSheet(
                    selections: conversation.session?.selections ?? [],
                    usage: conversation.session?.usage,
                    deviceID: conversation.deviceID,
                    agentID: agentID.isEmpty ? nil : agentID,
                    agentLabel: agentLabel,
                    appModel: appModel,
                    canCompact: conversation.canCompact,
                    onSelectOption: { id, val in
                        Task { await conversation.updateSelection(id: id, value: val) }
                    },
                    onCompactContext: {
                        Task { await conversation.compactContext() }
                    }
                )
            case .deviceFilePicker:
                DeviceFilePickerSheet(
                    model: appModel,
                    deviceID: conversation.deviceID,
                    initialPath: conversation.session?.cwd ?? "~"
                ) { path, filename, sizeBytes in
                    conversation.draft.attachments.append(
                        DraftAttachment(workspacePath: path, filename: filename, sizeBytes: sizeBytes)
                    )
                }
            case .previewAttachment(let att):
                DraftAttachmentPreviewSheet(attachment: att) {
                    conversation.draft.attachments.removeAll { $0.id == att.id }
                }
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
            if let previewKind = env["AA_DEBUG_PREVIEW_INTERACTION"], !previewKind.isEmpty {
                loadDebugPreviewInteraction(kind: previewKind)
            }
            if let todoMode = env["AA_DEBUG_PREVIEW_TODO"], !todoMode.isEmpty {
                loadDebugPreviewTodo(mode: todoMode)
            }
        }
        #endif
    }

    private var effectiveBlockingInteraction: AAPInteraction? {
        #if DEBUG
        if let preview = debugPreviewInteraction, preview.blocking {
            return preview
        }
        #endif
        guard !conversation.isStaleOffline else { return nil }
        return conversation.primaryBlockingInteraction
    }

    private var effectiveNonBlockingInteraction: AAPInteraction? {
        #if DEBUG
        if let preview = debugPreviewInteraction, !preview.blocking {
            return preview
        }
        #endif
        guard !conversation.isStaleOffline else { return nil }
        return conversation.primaryNonBlockingInteraction
    }

    private var effectiveInteractionCount: Int {
        #if DEBUG
        if debugPreviewInteraction != nil {
            return max(1, debugPreviewTotalCount)
        }
        #endif
        return conversation.interactions.count
    }

    private func resolvedToolContext(for interaction: AAPInteraction) -> InteractionToolContext {
        #if DEBUG
        if let preview = debugPreviewInteraction, preview.id == interaction.id {
            return debugPreviewToolContext
        }
        #endif
        return conversation.toolContext(for: interaction)
    }

    private var showsOfflineCachedNotice: Bool {
        !deviceOnline || conversation.isStaleOffline
    }

    @ViewBuilder
    private var endButton: some View {
        #if DEBUG
        ConversationEndPillHost(
            conversation: conversation,
            webHost: webHost,
            isTodoExpanded: $isTodoExpanded,
            onScrollToBottom: onScrollToBottom,
            debugPreviewTodoEntries: debugPreviewTodoEntries,
            debugForceEndButton: debugForceEndButton
        )
        #else
        ConversationEndPillHost(
            conversation: conversation,
            webHost: webHost,
            isTodoExpanded: $isTodoExpanded,
            onScrollToBottom: onScrollToBottom
        )
        #endif
    }

    private func bottomBar(maximumEditorHeight: CGFloat) -> some View {
        let canSend = deviceOnline && !conversation.isStaleOffline && !conversation.isSessionReadOnly
        let canInteract = deviceOnline && conversation.canInteract
        let blockingInteraction = effectiveBlockingInteraction
        let nonBlockingInteraction = blockingInteraction == nil ? effectiveNonBlockingInteraction : nil
        let dockEnabled: Bool = {
            #if DEBUG
            if debugPreviewInteraction != nil { return true }
            #endif
            return canInteract
        }()

        return VStack(spacing: 10) {
            if !conversation.queued.isEmpty {
                queuedStrip
                    .chromeRegion("queued")
            }

            if let nonBlocking = nonBlockingInteraction {
                ApprovalDock(
                    interaction: nonBlocking,
                    toolContext: resolvedToolContext(for: nonBlocking),
                    agentLabel: agentLabel,
                    totalCount: effectiveInteractionCount,
                    isBlocking: false,
                    enabled: dockEnabled,
                    onInteract: handleInteractionSubmit,
                    onOpenURL: onOpenURL,
                    onOpenSlot: onOpenSlot
                )
                .chromeRegion("dock")
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            GlassEffectContainer {
                if let blocking = blockingInteraction {
                    ApprovalDock(
                        interaction: blocking,
                        toolContext: resolvedToolContext(for: blocking),
                        agentLabel: agentLabel,
                        totalCount: effectiveInteractionCount,
                        isBlocking: true,
                        enabled: dockEnabled,
                        glassNamespace: dockGlass,
                        onInteract: handleInteractionSubmit,
                        onOpenURL: onOpenURL,
                        onOpenSlot: onOpenSlot
                    )
                    .transition(.asymmetric(
                        insertion: .move(edge: .bottom).combined(with: .opacity),
                        removal: .opacity
                    ))
                } else {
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
                        placeholder: canSend ? "\(agentLabel)…" : (conversation.isSessionReadOnly ? "当前对话只读" : "设备离线"),
                        maximumEditorHeight: maximumEditorHeight,
                        controls: controls,
                        selections: conversation.session?.selections ?? [],
                        commands: conversation.availableCommands,
                        usage: conversation.session?.usage,
                        canReferenceDeviceFile: deviceOnline && deviceAccessible,
                        canCompact: conversation.canCompact,
                        onSend: onSend,
                        onStop: onStop,
                        onTakePhoto: {
                            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                                pickerKind = .camera
                            } else {
                                conversation.onNotice?("当前设备暂不支持拍照", "info")
                            }
                        },
                        onPickPhotos: { pickerKind = .photos },
                        onPickFiles: { pickerKind = .files },
                        onPickDeviceFile: {
                            editor.finishEditing()
                            activeSheet = .deviceFilePicker
                        },
                        onOpenModelSheet: {
                            editor.finishEditing()
                            activeSheet = .model
                        },
                        onExecuteSlashCommand: { cmd in
                            Task { _ = await conversation.executeActionCommand(cmd) }
                        },
                        onPreviewAttachment: { att in
                            editor.finishEditing()
                            activeSheet = .previewAttachment(att)
                        },
                        onCompactContext: {
                            Task { await conversation.compactContext() }
                        },
                        onDraftTextChanged: { _ in
                            conversation.scheduleDraftPersist()
                        },
                        glassNamespace: dockGlass
                    )
                    .transition(.opacity)
                }
            }
            .chromeRegion("dock_primary")
        }
        .padding(.top, (blockingInteraction == nil && nonBlockingInteraction == nil) ? 0 : 8)
        .frame(maxWidth: ChatControlMetrics.maximumContentWidth)
        .chromeRegion(ChromeRegion.bottomBar)
        .frame(maxWidth: .infinity)
        .animation(
            reduceMotion ? nil : .interactiveSpring(response: 0.34, dampingFraction: 0.86),
            value: blockingInteraction?.id
        )
        .animation(
            reduceMotion ? nil : .smooth(duration: 0.24),
            value: nonBlockingInteraction?.id
        )
    }

    private func handleInteractionSubmit(_ id: String, _ actionID: String, _ input: JSONValue?) {
        #if DEBUG
        if debugPreviewInteraction?.id == id {
            debugPreviewInteraction = nil
            return
        }
        #endif
        Task { await conversation.interact(interactionID: id, actionID: actionID, input: input) }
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

    #if DEBUG
    private func loadDebugPreviewInteraction(kind: String) {
        let jsonString: String
        switch kind {
        case "permission":
            debugPreviewToolContext = InteractionToolContext(
                toolKind: "exec",
                command: "git push origin feat/ios-v3-interaction-dock --force-with-lease",
                cwd: "~/code/github/Agents-Anywhere-ios-v3",
                argumentsPreview: nil
            )
            debugPreviewTotalCount = 2
            jsonString = """
            {
              "id": "debug_perm_1",
              "role": "permission",
              "blocking": true,
              "title": "Run command",
              "badge": { "label": "高风险", "tone": "warning" },
              "actions": [
                { "id": "allow_once", "kind": "button", "label": "允许本次", "tone": "primary" },
                { "id": "allow_always", "kind": "button", "label": "本会话始终允许" },
                { "id": "deny", "kind": "button", "label": "拒绝", "tone": "danger" },
                { "id": "deny_reason", "kind": "text_input", "label": "拒绝并说明原因", "placeholder": "告诉 Agent 为什么拒绝，或改用什么方案…" }
              ],
              "created_at": "2026-12-12T00:00:00Z"
            }
            """
        case "plan":
            debugPreviewToolContext = .empty
            debugPreviewTotalCount = 1
            jsonString = """
            {
              "id": "debug_plan_1",
              "role": "plan_approval",
              "blocking": true,
              "title": "重构 iOS 交互审批底座与多步问答表单",
              "summary": "1. 拆分 AAClientCore 权限推断、Plan A 按钮分组与多步表单状态机，覆盖 33 项单测。\\n2. 在 ApprovalDock 中实现 iOS 26 液态玻璃原生替换形态与按需全屏 Sheet。\\n3. 接线 ConversationModel 工具命令索引与计划槽位跳转。",
              "slot_id": "slot_plan_demo",
              "actions": [
                { "id": "approve_auto", "kind": "button", "label": "按此计划开始执行", "tone": "primary" },
                { "id": "approve_manual", "kind": "button", "label": "逐步审批执行" },
                { "id": "revise", "kind": "text_input", "label": "补充修改意见", "placeholder": "输入要调整的细节，回车直接反馈…" },
                { "id": "reject", "kind": "button", "label": "取消", "tone": "danger" }
              ],
              "created_at": "2026-12-12T00:00:00Z"
            }
            """
        case "form":
            debugPreviewToolContext = .empty
            debugPreviewTotalCount = 1
            jsonString = """
            {
              "id": "debug_form_1",
              "role": "question",
              "blocking": true,
              "title": "确认实现细节",
              "actions": [
                {
                  "id": "submit",
                  "kind": "form",
                  "label": "提交回答",
                  "submit_label": "提交回答",
                  "fields": [
                    {
                      "id": "layout",
                      "label": "权限审批多按钮采用哪种手机端布局？",
                      "description": "当 Agent 同时提供允许本次、始终允许和拒绝时",
                      "required": true,
                      "input": {
                        "type": "single_select",
                        "allow_custom": true,
                        "options": [
                          { "value": "plan_a", "label": "方案 A：分层拇指弧度", "description": "次级选项收进上方轻列表，底部保留 [拒绝] [允许本次] 大胶囊" },
                          { "value": "plan_b", "label": "方案 B：三连胶囊 + 折叠更多", "description": "保持极致紧凑，仅展示主副决策按钮" }
                        ]
                      }
                    },
                    {
                      "id": "channels",
                      "label": "需要同步开启哪些通知方式？",
                      "required": false,
                      "input": {
                        "type": "multi_select",
                        "options": [
                          { "value": "push", "label": "系统推送通知" },
                          { "value": "haptic", "label": "审批到达触觉反馈" }
                        ]
                      }
                    },
                    {
                      "id": "notes",
                      "label": "还有其他补充要求吗？",
                      "required": false,
                      "input": {
                        "type": "text",
                        "placeholder": "可选备注…"
                      }
                    }
                  ]
                },
                { "id": "cancel", "kind": "button", "label": "跳过", "tone": "danger" }
              ],
              "created_at": "2026-12-12T00:00:00Z"
            }
            """
        case "oauth":
            debugPreviewToolContext = .empty
            debugPreviewTotalCount = 1
            jsonString = """
            {
              "id": "debug_oauth_1",
              "role": "auth",
              "blocking": true,
              "title": "连接 GitHub 账号以继续",
              "summary": "Agent 需要读取目标仓库的 Pull Request 变更列表，请在授权页完成登录后回到这里确认。",
              "actions": [
                {
                  "id": "oauth_open",
                  "kind": "open_url",
                  "label": "打开 GitHub 授权页",
                  "url": "https://github.com/login/device?user_code=ABCD-1234",
                  "confirm_label": "我已完成授权"
                },
                { "id": "cancel", "kind": "button", "label": "取消", "tone": "danger" }
              ],
              "created_at": "2026-12-12T00:00:00Z"
            }
            """
        default:
            return
        }
        if let data = jsonString.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(AAPInteraction.self, from: data) {
            debugPreviewInteraction = decoded
        }
    }

    private func loadDebugPreviewTodo(mode: String) {
        debugPreviewTodoEntries = [
            AAPChecklistEntry(id: "t1", text: "统一 ApprovalDock 32 / 18 / 22pt 同心圆角体系", status: "completed"),
            AAPChecklistEntry(id: "t2", text: "去重原生到 WebView 的主题与安全区推送", status: "completed"),
            AAPChecklistEntry(id: "t3", text: "实现滚动到底部同行的液态玻璃待办胶囊与展开清单", status: "in_progress"),
            AAPChecklistEntry(id: "t4", text: "升级 callAsyncJavaScript 与后台大包序列化", status: "pending"),
            AAPChecklistEntry(id: "t5", text: "补齐 WKURLSchemeHandler 二进制旁路并真机安装", status: "pending"),
        ]
        debugForceEndButton = true
        isTodoExpanded = (mode == "expanded")
    }
    #endif
}

/// Isolated subview owning observation of `webHost.showsEndButton` so scrolling the thread
/// (showing/hiding `↓ 到底部`) never invalidates `ChatComposer` or `ApprovalDock`.
private struct ConversationEndPillHost: View {
    @Bindable var conversation: ConversationModel
    let webHost: NativeWebViewHost
    @Binding var isTodoExpanded: Bool
    let onScrollToBottom: () -> Void
    #if DEBUG
    var debugPreviewTodoEntries: [AAPChecklistEntry]? = nil
    var debugForceEndButton: Bool = false
    #endif

    var body: some View {
        let previewEntries: [AAPChecklistEntry]? = {
            #if DEBUG
            return debugPreviewTodoEntries
            #else
            return nil
            #endif
        }()
        let forceEnd: Bool = {
            #if DEBUG
            return debugForceEndButton
            #else
            return false
            #endif
        }()
        let effectiveProgress: AAPChecklistProgress? = {
            if let previewEntries {
                let fakeSlot = AAPSlotSummary(id: "todos", kind: "checklist", status: "running")
                return AAPChecklistLogic.readProgress(slot: fakeSlot, entries: previewEntries)
            }
            return conversation.checklistProgress
        }()
        let showsTodo = (previewEntries != nil) || conversation.showsTodoPill
        let showsEnd = forceEnd || webHost.showsEndButton

        ConversationFloatingPillRow(
            showsTodo: showsTodo,
            progress: effectiveProgress,
            entries: previewEntries ?? conversation.todoEntries,
            isLoadingTodo: previewEntries == nil && conversation.isLoadingTodo,
            todoError: previewEntries == nil ? conversation.todoError : nil,
            showsScrollToBottom: showsEnd,
            isTodoExpanded: $isTodoExpanded,
            onRetryTodo: {
                if let slot = conversation.primaryChecklistSlot {
                    conversation.startWatchingTodo(slotID: slot.id, forceRestart: true)
                }
            },
            onScrollToBottom: onScrollToBottom
        )
    }
}
