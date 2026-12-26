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
    @Bindable var workspace: WorkspaceStore
    @Bindable var navigation: NavigationStore
    let onRegionsChanged: ([CGRect]) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if DEBUG
    @State private var debugSyncPhaseOverride: ConversationSyncPhase?
    #endif

    private var effectiveSyncPhase: ConversationSyncPhase {
        #if DEBUG
        if let override = debugSyncPhaseOverride {
            return override
        }
        #endif
        return conversation.syncPhase
    }

    private var deviceRecord: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == conversation.deviceID })
    }

    private var deviceOnline: Bool {
        guard let dev = deviceRecord else {
            return !workspace.devicesLoaded
        }
        return dev.presence == "online"
    }

    private var isDeviceDowngraded: Bool {
        deviceRecord.map { workspace.isDeviceDowngraded($0) } ?? false
    }

    private var isDeviceUnpairedEncrypted: Bool {
        guard let dev = deviceRecord else { return false }
        return dev.modeHint == "encrypted" && !workspace.isDevicePaired(dev.id)
    }

    private var showsOfflineCachedNotice: Bool {
        !deviceOnline || conversation.isStaleOffline
    }

    var body: some View {
        ZStack {
            if isDeviceDowngraded {
                HStack(spacing: 8) {
                    AppSymbol("exclamationmark.shield", size: 15)
                        .foregroundStyle(.orange)
                    Text("已切回标准保护并拦截")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Button("以标准保护重新连接") {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        navigation.requestNormalModeFallbackPrompt(deviceID: conversation.deviceID)
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.orange)
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
                .glassEffect(.regular, in: .capsule)
                .chromeRegion("banner")
                .padding(.top, 8)
                .padding(.horizontal, 18)
                .transition(.move(edge: .top).combined(with: .opacity))
            } else if isDeviceUnpairedEncrypted, let dev = deviceRecord {
                HStack(spacing: 8) {
                    AppSymbol("lock", size: 14)
                        .foregroundStyle(.secondary)
                    Text("设备未配对")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if dev.presence == "online" {
                        Button("重新配对") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            navigation.pairingDeviceTarget = dev
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.primary)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 9)
                .glassEffect(.regular, in: .capsule)
                .chromeRegion("banner")
                .padding(.top, 8)
                .padding(.horizontal, 18)
                .transition(.move(edge: .top).combined(with: .opacity))
            } else if let banner = conversation.errorBanner {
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
            } else if deviceOnline && effectiveSyncPhase.isVisibleBanner {
                HStack(spacing: 8) {
                    WebSpinner(size: 14)
                    Text(effectiveSyncPhase.bannerText)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .contentTransition(.opacity)
                    if effectiveSyncPhase.showsRetryAction {
                        Button("重试") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            conversation.reconnectIfNeeded(force: true)
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                        .transition(.opacity)
                    }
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
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: effectiveSyncPhase)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: showsOfflineCachedNotice)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: isDeviceDowngraded)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: isDeviceUnpairedEncrypted)
        #if DEBUG
        .task {
            guard let mode = ProcessInfo.processInfo.environment["AA_DEBUG_PREVIEW_SYNC_PHASE"], !mode.isEmpty else {
                return
            }
            switch mode {
            case "reconnecting":
                try? await Task.sleep(for: .milliseconds(600))
                debugSyncPhaseOverride = .reconnecting
            case "syncing_reconnect":
                try? await Task.sleep(for: .milliseconds(600))
                debugSyncPhaseOverride = .syncing(afterReconnect: true)
            case "syncing_refresh":
                try? await Task.sleep(for: .milliseconds(600))
                debugSyncPhaseOverride = .syncing(afterReconnect: false)
            case "cycle":
                try? await Task.sleep(for: .milliseconds(800))
                debugSyncPhaseOverride = .reconnecting
                try? await Task.sleep(for: .milliseconds(1600))
                debugSyncPhaseOverride = .syncing(afterReconnect: true)
                try? await Task.sleep(for: .milliseconds(1600))
                debugSyncPhaseOverride = .live
            default:
                break
            }
        }
        #endif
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
    /// True on `.conversation` routes to render the Desktop-aligned leading identity mark
    /// (Agent icon + bottom-right 6pt device color dot, or 8pt device color dot when no agent).
    var showsIdentityMark: Bool = false
    var agentID: String?
    var agentName: String?
    var deviceID: String?
    var deviceName: String?
    var deviceColor: String?
}

struct PageLeadingTitleView: View {
    let header: NavigationHeaderModel
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.colorScheme) private var colorScheme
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
            HStack(alignment: .center, spacing: 9) {
                if header.showsIdentityMark {
                    conversationIdentityMark
                }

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

    @ViewBuilder
    private var conversationIdentityMark: some View {
        let dotColor = DevicePalette.resolve(
            deviceID: header.deviceID ?? "",
            customColorID: header.deviceColor
        ).color(for: colorScheme)
        let accessibilityText: String = {
            let parts = [header.agentName ?? header.agentID, header.deviceName]
                .compactMap { $0 }
                .filter { !$0.isEmpty }
            return parts.isEmpty ? "对话标识" : parts.joined(separator: " · ")
        }()

        Group {
            if let agentID = header.agentID, !agentID.isEmpty {
                let iconSize: CGFloat = isCompactHeight ? 16 : 18
                ZStack(alignment: .bottomTrailing) {
                    SessionAgentIcon(agent: agentID, name: header.agentName, size: iconSize)
                        .foregroundStyle(.primary)
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                        .overlay(
                            Circle()
                                .stroke(AppTheme.appBackground(colorScheme), lineWidth: 1)
                        )
                        .offset(x: 2, y: 1.5)
                }
                .frame(width: iconSize, height: iconSize)
            } else {
                Circle()
                    .fill(dotColor)
                    .frame(width: 8, height: 8)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }
}

enum ChromeRegion {
    static let space = "aa.chrome"
    static let bottomBar = "layout.bottomBar"
    static let composerPopover = "layout.composerPopover"

    struct Key: PreferenceKey {
        static let defaultValue: [String: CGRect] = [:]
        static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
            value.merge(nextValue()) { $1 }
        }
    }
}

struct ConversationBottomBarMetrics: Equatable {
    let barFrame: CGRect
    /// Persistent `ChatComposer` height excluding floating slash/mention popovers (`nil` when replaced by a blocking dock).
    let composerHeight: CGFloat?
    /// Measured blocking `ApprovalDock` height when replacing `ChatComposer` (`nil` when composer is active).
    let blockingDockHeight: CGFloat?
    let composerExpanded: Bool
    let hasBlockingInteraction: Bool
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
    @Bindable var workspace: WorkspaceStore
    @Bindable var settings: SettingsStore
    @Bindable var presentation: ConversationChromePresentation
    let webHost: NativeWebViewHost
    let editor: ComposerEditorController
    let fallbackAgentID: String
    let onSend: (_ delivery: String) -> Void
    let onStop: () -> Void
    let onScrollToBottom: () -> Void
    let onOpenURL: (_ url: URL) -> Void
    let onOpenSlot: (_ slotID: String) -> Void
    let onRegionsChanged: (_ regions: [CGRect], _ metrics: ConversationBottomBarMetrics?) -> Void

    @Namespace private var dockGlass
    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var imageIntake = AttachmentImageIntakeCoordinator()
    @State private var activeSheet: ConversationOverlaySheet?
    @State private var isTodoExpanded = false
    @State private var busyQueueActionKey: String?
    #if DEBUG
    @State private var debugPreviewInteraction: AAPInteraction?
    @State private var debugPreviewToolContext: InteractionToolContext = .empty
    @State private var debugPreviewTotalCount: Int = 1
    @State private var debugPreviewTodoEntries: [AAPChecklistEntry]?
    @State private var debugForceEndButton = false
    @State private var debugPreviewQueued: [AAPQueuedMessage]?
    #endif
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    private enum PickerKind { case camera, photos }
    private enum ConversationOverlaySheet: Identifiable {
        case model
        case deviceFilePicker
        case documentPicker
        case mentionFilePicker(device: ListDevicesResponseDeviceRecord, cwd: String)
        case previewAttachment(DraftAttachment)

        var id: String {
            switch self {
            case .model: "model"
            case .deviceFilePicker: "deviceFilePicker"
            case .documentPicker: "documentPicker"
            case .mentionFilePicker(let dev, let cwd): "mentionFilePicker:\(dev.id):\(cwd)"
            case .previewAttachment(let att): "preview:\(att.id)"
            }
        }
    }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    private var deviceRecord: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == conversation.deviceID })
    }

    private var deviceOnline: Bool {
        guard let dev = deviceRecord else {
            return !workspace.devicesLoaded
        }
        return dev.presence == "online"
    }

    private var deviceAccessible: Bool {
        deviceRecord.map { workspace.isDeviceAccessible($0) } ?? deviceOnline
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
            let hitRegions = map.filter { !$0.key.hasPrefix("layout.") }.map(\.value)
            let popoverExtra: CGFloat = map[ChromeRegion.composerPopover].map { $0.height + 8 } ?? 0
            let hasBlocking = effectiveBlockingInteraction != nil
            let metrics: ConversationBottomBarMetrics? = map[ChromeRegion.bottomBar].map { rawBar in
                let persistentHeight = max(0, rawBar.height - popoverExtra)
                let adjustedBar = CGRect(
                    x: rawBar.minX,
                    y: rawBar.minY + popoverExtra,
                    width: rawBar.width,
                    height: persistentHeight
                )
                let primarySlotH = map["dock_primary"].map { max(0, $0.height - popoverExtra) }
                let composerH: CGFloat? = hasBlocking ? nil : primarySlotH
                let blockingDockH: CGFloat? = hasBlocking ? primarySlotH : nil
                return ConversationBottomBarMetrics(
                    barFrame: adjustedBar,
                    composerHeight: composerH,
                    blockingDockHeight: blockingDockH,
                    composerExpanded: conversation.draft.isExpanded,
                    hasBlockingInteraction: hasBlocking
                )
            }
            onRegionsChanged(hitRegions, metrics)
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
                    workspace: workspace,
                    settings: settings,
                    canCompact: conversation.canCompact,
                    canEditSelections: conversation.canEditSelections,
                    selectionError: conversation.selectionErrorMessage,
                    onSelectOption: { id, val in
                        Task { await conversation.updateSelection(id: id, value: val) }
                    },
                    onCompactContext: {
                        Task { await conversation.compactContext() }
                    }
                )
            case .deviceFilePicker:
                DeviceFilePickerSheet(
                    tunnels: workspace.kernel.tunnels,
                    deviceID: conversation.deviceID,
                    initialPath: conversation.session?.cwd ?? "~"
                ) { path, filename, sizeBytes in
                    conversation.draft.attachments.append(
                        DraftAttachment(workspacePath: path, filename: filename, sizeBytes: sizeBytes)
                    )
                }
            case .documentPicker:
                DocumentPickerView { urls in
                    guard !urls.isEmpty else { return }
                    Task {
                        let loaded = await DocumentPickerView.loadAttachments(from: urls)
                        if let errorMessage = loaded.errorMessage {
                            conversation.errorBanner = errorMessage
                        }
                        if !loaded.inputs.isEmpty {
                            imageIntake.ingest(
                                loaded.inputs,
                                onAppend: { conversation.draft.attachments.append(contentsOf: $0) },
                                onError: { conversation.errorBanner = $0 }
                            )
                        }
                    }
                }
                .ignoresSafeArea()
            case .mentionFilePicker(let device, let cwd):
                DeviceFilePickerSheet(
                    tunnels: workspace.kernel.tunnels,
                    deviceID: device.id,
                    initialPath: cwd
                ) { path, filename, _ in
                    let mention = ComposerMention.file(
                        path: path,
                        label: filename,
                        isDir: false,
                        deviceId: device.id,
                        deviceName: device.name,
                        deviceColor: device.color ?? workspace.deviceInfos[device.id]?.settings.deviceColor,
                        deviceEncrypted: device.modeHint == "encrypted" || workspace.isDevicePaired(device.id)
                    )
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        editor.replaceActiveTrigger(with: mention)
                        conversation.scheduleDraftPersist()
                    }
                }
            case .previewAttachment(let att):
                DraftAttachmentPreviewSheet(
                    attachment: att,
                    onRemove: {
                        conversation.draft.attachments.removeAll { $0.id == att.id }
                    },
                    onReplace: { converted in
                        if let idx = conversation.draft.attachments.firstIndex(where: { $0.id == att.id }) {
                            conversation.draft.attachments[idx] = converted
                        }
                    }
                )
            }
        }
        .fullScreenCover(
            isPresented: Binding(get: { pickerKind == .camera }, set: { if !$0 { pickerKind = nil } })
        ) {
            CameraPickerView { data, filename in
                imageIntake.ingest(
                    [RawAttachmentInput(data: data, filename: filename, mimeType: "image/jpeg", normalizeExtensionFromContent: true)],
                    onAppend: { conversation.draft.attachments.append(contentsOf: $0) },
                    onError: { conversation.errorBanner = $0 }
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
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            let captured = items
            pickedPhotos = []
            Task {
                let ts = Int(Date().timeIntervalSince1970)
                var rawInputs: [RawAttachmentInput] = []
                for (index, item) in captured.enumerated() {
                    if let data = try? await item.loadTransferable(type: Data.self) {
                        rawInputs.append(
                            RawAttachmentInput(
                                data: data,
                                filename: "photo-\(ts)-\(index + 1).jpg",
                                mimeType: nil,
                                normalizeExtensionFromContent: true
                            )
                        )
                    }
                }
                imageIntake.ingest(
                    rawInputs,
                    onAppend: { conversation.draft.attachments.append(contentsOf: $0) },
                    onError: { conversation.errorBanner = $0 }
                )
            }
        }
        .imageCompatibilityAlert(coordinator: imageIntake)
        #if DEBUG
        .onAppear {
            let env = ProcessInfo.processInfo.environment
            if let text = env["AA_DEBUG_DRAFT_TEXT"], !text.isEmpty {
                conversation.draft.setPlainText(text)
            }
            if let mentionMode = env["AA_DEBUG_PREVIEW_MENTIONS"], !mentionMode.isEmpty {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    if mentionMode == "pills" {
                        editor.setSegments([
                            .text("请参考 "),
                            .mention(.session(
                                sessionId: "antigravity:demo-1",
                                label: "Android v3 架构设计",
                                agent: "antigravity",
                                agentName: "Antigravity",
                                cwd: "/Users/me/Agents-Anywhere",
                                deviceId: "mac",
                                deviceName: "mac",
                                deviceColor: "rose"
                            )),
                            .text(" 修改 "),
                            .mention(.file(
                                path: "/Users/me/Agents-Anywhere/ios-v3/ChatComposer.swift",
                                label: "ChatComposer.swift",
                                isDir: false,
                                deviceId: "mac",
                                deviceName: "mac",
                                deviceColor: "rose"
                            )),
                            .text(" 并核对 "),
                            .mention(.device(
                                deviceId: "win-enc",
                                deviceName: "HUAWEI-MateBook-Pro",
                                deviceColor: "blue",
                                deviceEncrypted: true,
                                presence: "online"
                            )),
                            .text(" 状态"),
                        ], focus: false)
                    } else if mentionMode == "picker" {
                        editor.setText("请参考 @", focus: true)
                    }
                }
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
            if env["AA_DEBUG_KB_CYCLE"] == "1" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.6) {
                    editor.focus()
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 4.8) {
                    editor.finishEditing()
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
            if let queuedMode = env["AA_DEBUG_PREVIEW_QUEUED"], !queuedMode.isEmpty {
                loadDebugPreviewQueued(mode: queuedMode)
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

    private var effectiveQueued: [AAPQueuedMessage] {
        #if DEBUG
        if let preview = debugPreviewQueued {
            return preview
        }
        #endif
        return conversation.queued
    }

    private var effectiveCanSteer: Bool {
        #if DEBUG
        if debugPreviewQueued != nil {
            return true
        }
        #endif
        return conversation.canSteer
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
        let isDowngraded = deviceRecord.map { workspace.isDeviceDowngraded($0) } ?? false
        let isUnpairedEncrypted = deviceRecord.map { $0.modeHint == "encrypted" && !workspace.isDevicePaired($0.id) } ?? false
        let canSend = deviceOnline && deviceAccessible && !conversation.isStaleOffline && !conversation.isSessionReadOnly
        let canInteract = deviceOnline && deviceAccessible && conversation.canInteract
        let composerPlaceholderCandidates: [String] = {
            if canSend { return ComposerPlaceholderPolicy.readyCandidates(agentLabel: agentLabel) }
            if isDowngraded { return ["请确认更新信任后再连接"] }
            if isUnpairedEncrypted { return ["配对加密设备后即可发送"] }
            if conversation.isSessionReadOnly { return ["当前对话只读"] }
            return ["设备离线"]
        }()
        let blockingInteraction = effectiveBlockingInteraction
        let nonBlockingInteraction = blockingInteraction == nil ? effectiveNonBlockingInteraction : nil
        let dockEnabled: Bool = {
            #if DEBUG
            if debugPreviewInteraction != nil { return true }
            #endif
            return canInteract
        }()

        let queuedItems = effectiveQueued
        let hasUpperDock = !queuedItems.isEmpty || nonBlockingInteraction != nil

        return VStack(spacing: 8) {
            if !queuedItems.isEmpty {
                queuedTray(items: queuedItems)
                    .chromeRegion("queued")
                    .transition(.move(edge: .bottom).combined(with: .opacity))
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
                } else if conversation.isProviderUnavailable, let lock = conversation.providerLock {
                    ProviderLockedBar(
                        agentLabel: agentLabel,
                        lock: lock,
                        continuing: conversation.isContinuingWithProvider,
                        enabled: deviceOnline && deviceAccessible && !conversation.isStaleOffline,
                        onContinue: { providerID, providerName in
                            Task {
                                await conversation.continueWithProvider(
                                    providerID: providerID,
                                    providerName: providerName
                                )
                            }
                        }
                    )
                    .chromeRegion("composer")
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
                        sendWhileRunning: settings.sendWhileRunning,
                        agentLabel: agentLabel,
                        placeholder: composerPlaceholderCandidates.first ?? "\(agentLabel)…",
                        placeholderCandidates: composerPlaceholderCandidates,
                        maximumEditorHeight: maximumEditorHeight,
                        controls: controls,
                        topPadding: hasUpperDock ? 0 : 8,
                        selections: conversation.session?.selections ?? [],
                        canEditSelections: conversation.canEditSelections,
                        commands: conversation.availableCommands,
                        usage: conversation.session?.usage,
                        canReferenceDeviceFile: deviceOnline && deviceAccessible,
                        canCompact: conversation.canCompact,
                        mentionWorkspace: workspace,
                        mentionContext: MentionContextInfo(
                            deviceID: conversation.deviceID,
                            cwd: conversation.session?.cwd,
                            sessionID: conversation.sessionID,
                            isOrchesAssistant: false
                        ),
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
                        onPickFiles: {
                            editor.finishEditing()
                            activeSheet = .documentPicker
                        },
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
                        onBrowseMentionFiles: { device, cwd in
                            activeSheet = .mentionFilePicker(device: device, cwd: cwd)
                        },
                        onDraftChanged: {
                            conversation.scheduleDraftPersist()
                        },
                        glassNamespace: dockGlass
                    )
                    .transition(.opacity)
                }
            }
            .chromeRegion("dock_primary")
        }
        .padding(.top, (blockingInteraction == nil && !hasUpperDock) ? 0 : 4)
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
        .animation(
            reduceMotion ? nil : .smooth(duration: 0.24),
            value: queuedItems.map(\.id)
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

    private var queueTrailingInset: CGFloat {
        max(6, (controls.diameter - controls.actionCircleDiameter) / 2)
    }

    private var queuePrimaryCircleFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.09)
    }

    private var queueSecondaryCircleFill: Color {
        colorScheme == .dark ? Color.white.opacity(0.065) : Color.black.opacity(0.045)
    }

    /// Unified Liquid Glass queue tray matching `ChatComposer`'s exact outer width (`14pt` horizontal inset,
    /// spanning `[+] + [composer]`), single-row thickness (`controls.diameter` = 48pt), corner geometry
    /// (`controls.collapsedCornerRadius` = 24pt), and 34pt circular action icons aligned with the Send/Stop circle below.
    private func queuedTray(items: [AAPQueuedMessage]) -> some View {
        let content = VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Rectangle()
                        .fill(AppTheme.border(colorScheme))
                        .frame(height: 0.5)
                        .padding(.horizontal, controls.textInset)
                }
                queuedRow(item)
            }
        }

        return Group {
            if items.count > 3 {
                ScrollView(.vertical, showsIndicators: false) {
                    content
                }
                .frame(maxHeight: controls.diameter * 3 + 12)
            } else {
                content
            }
        }
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .rect(cornerRadius: controls.collapsedCornerRadius))
        .padding(.horizontal, ChatControlMetrics.collapsedHorizontalInset)
    }

    @ViewBuilder
    private func queuedRow(_ item: AAPQueuedMessage) -> some View {
        let preview = queuePreviewText(item)
        let attachmentCount = queueAttachmentCount(item)
        let steerKey = "steer:\(item.id)"
        let editKey = "edit:\(item.id)"
        let cancelKey = "cancel:\(item.id)"
        let rowBusy = busyQueueActionKey == steerKey || busyQueueActionKey == editKey || busyQueueActionKey == cancelKey

        HStack(spacing: 10) {
            AppSymbol("clock", size: 17)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                .frame(width: 20, height: 20)

            HStack(spacing: 6) {
                Text(preview)
                    .font(.callout)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if attachmentCount > 0 {
                    HStack(spacing: 3) {
                        AppSymbol("doc", size: 12)
                        Text("\(attachmentCount)")
                            .font(.caption2.weight(.medium))
                            .monospacedDigit()
                    }
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(queueSecondaryCircleFill, in: Capsule())
                    .fixedSize()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                if effectiveCanSteer {
                    queuedActionCircleButton(
                        symbol: "bolt",
                        iconSize: 16,
                        isPrimary: true,
                        isLoading: busyQueueActionKey == steerKey,
                        disabled: rowBusy,
                        accessibilityLabel: "立即插话"
                    ) {
                        performSteerQueued(item)
                    }
                }

                queuedActionCircleButton(
                    symbol: "pencil",
                    iconSize: 15.5,
                    isPrimary: false,
                    isLoading: busyQueueActionKey == editKey,
                    disabled: rowBusy,
                    accessibilityLabel: "编辑排队消息"
                ) {
                    performEditQueued(item)
                }

                queuedActionCircleButton(
                    symbol: "xmark",
                    iconSize: 16,
                    isPrimary: false,
                    isLoading: busyQueueActionKey == cancelKey,
                    disabled: rowBusy,
                    accessibilityLabel: "取消排队"
                ) {
                    performCancelQueued(item)
                }
            }
        }
        .padding(.leading, controls.textInset)
        .padding(.trailing, queueTrailingInset)
        .frame(maxWidth: .infinity, minHeight: controls.diameter, alignment: .leading)
        .contentShape(Rectangle())
        .contextMenu {
            if effectiveCanSteer {
                Button {
                    performSteerQueued(item)
                } label: {
                    MenuSymbolLabel("立即插话", appSymbol: "bolt")
                }
                .disabled(rowBusy)
            }
            Button {
                performEditQueued(item)
            } label: {
                MenuSymbolLabel("编辑并撤回输入框", appSymbol: "pencil")
            }
            .disabled(rowBusy)
            if let copyText = queueCopyableText(item), !copyText.isEmpty {
                Button {
                    UIPasteboard.general.string = copyText
                } label: {
                    MenuSymbolLabel("复制内容", appSymbol: "doc.on.doc")
                }
            }
            Divider()
            Button(role: .destructive) {
                performCancelQueued(item)
            } label: {
                MenuSymbolLabel("移出队列", appSymbol: "trash")
            }
            .disabled(rowBusy)
        }
    }

    @ViewBuilder
    private func queuedActionCircleButton(
        symbol: String,
        iconSize: CGFloat,
        isPrimary: Bool,
        isLoading: Bool,
        disabled: Bool,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            ZStack {
                Circle()
                    .fill(isPrimary ? queuePrimaryCircleFill : queueSecondaryCircleFill)
                if isLoading {
                    WebSpinner(size: 15, color: isPrimary ? .primary : AppTheme.secondaryText(colorScheme))
                } else {
                    AppSymbol(symbol, size: iconSize)
                        .foregroundStyle(isPrimary ? AnyShapeStyle(.primary) : AnyShapeStyle(AppTheme.secondaryText(colorScheme)))
                }
            }
            .frame(width: controls.actionCircleDiameter, height: controls.actionCircleDiameter)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled && !isLoading ? 0.5 : 1)
        .accessibilityLabel(accessibilityLabel)
    }

    private func performSteerQueued(_ item: AAPQueuedMessage) {
        #if DEBUG
        if var preview = debugPreviewQueued {
            preview.removeAll { $0.id == item.id }
            debugPreviewQueued = preview.isEmpty ? nil : preview
            return
        }
        #endif
        let key = "steer:\(item.id)"
        busyQueueActionKey = key
        Task {
            defer { if busyQueueActionKey == key { busyQueueActionKey = nil } }
            _ = await conversation.promoteQueued(queueID: item.id, mode: "steer")
        }
    }

    private func performEditQueued(_ item: AAPQueuedMessage) {
        #if DEBUG
        if var preview = debugPreviewQueued {
            preview.removeAll { $0.id == item.id }
            debugPreviewQueued = preview.isEmpty ? nil : preview
            conversation.restoreQueuedItemIntoDraft(item)
            editor.focus()
            return
        }
        #endif
        let key = "edit:\(item.id)"
        busyQueueActionKey = key
        Task {
            defer { if busyQueueActionKey == key { busyQueueActionKey = nil } }
            if await conversation.editQueued(item) {
                editor.focus()
            }
        }
    }

    private func performCancelQueued(_ item: AAPQueuedMessage) {
        #if DEBUG
        if var preview = debugPreviewQueued {
            preview.removeAll { $0.id == item.id }
            debugPreviewQueued = preview.isEmpty ? nil : preview
            return
        }
        #endif
        let key = "cancel:\(item.id)"
        busyQueueActionKey = key
        Task {
            defer { if busyQueueActionKey == key { busyQueueActionKey = nil } }
            _ = await conversation.cancelQueued(queueID: item.id)
        }
    }

    private func queuePreviewText(_ item: AAPQueuedMessage) -> String {
        for part in item.parts {
            if case .text(let t) = part {
                let readable = ComposerMentions.parseCompiledComposerPrompt(t)?.displayText ?? t
                let singleLine = readable
                    .replacingOccurrences(of: "\n", with: " ")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !singleLine.isEmpty { return singleLine }
            }
        }
        for part in item.parts {
            switch part {
            case .attachment(_, _, let name, _) where name != nil && !(name ?? "").isEmpty:
                return name ?? "待发送附件"
            case .fileRef(let path, let label, _, _):
                return label ?? (path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path)
            default:
                break
            }
        }
        return "待发送附件"
    }

    private func queueAttachmentCount(_ item: AAPQueuedMessage) -> Int {
        item.parts.reduce(into: 0) { count, part in
            switch part {
            case .attachment, .fileRef:
                count += 1
            default:
                break
            }
        }
    }

    private func queueCopyableText(_ item: AAPQueuedMessage) -> String? {
        let chunks = item.parts.compactMap { part -> String? in
            if case .text(let t) = part, !t.isEmpty {
                return ComposerMentions.parseCompiledComposerPrompt(t)?.displayText ?? t
            }
            return nil
        }
        return chunks.isEmpty ? nil : chunks.joined(separator: "\n")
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

    private func loadDebugPreviewQueued(mode: String) {
        let single = AAPQueuedMessage(
            id: "debug_q_1",
            clientMsgID: "debug_q_1",
            parts: [.text("这是一条排队消息，完成后请继续验证真机效果")],
            command: nil,
            createdAt: "2026-12-12T13:00:00Z"
        )
        let second = AAPQueuedMessage(
            id: "debug_q_2",
            clientMsgID: "debug_q_2",
            parts: [
                .text("顺便帮我看一下第二个附件的构建日志"),
                .fileRef(path: "/repo/build.log", label: "build.log", startLine: nil, endLine: nil),
            ],
            command: nil,
            createdAt: "2026-12-12T13:01:00Z"
        )
        debugPreviewQueued = (mode == "2" || mode == "multi") ? [single, second] : [single]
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
