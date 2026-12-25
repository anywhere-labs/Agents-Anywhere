// Real AAP v0.1 conversation controller driving both the native UI (Plan B Composer, ApprovalDock, Queue,
// Model/Thinking Sheet, Slash Commands, Top Bar) and the embedded WebView (raw AAP snapshot / live watch events).

import AAClientCore
import Foundation
import MeshCall
import Observation

struct DraftAttachment: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case localFile(data: Data)
        case workspaceFile(path: String, sizeBytes: Int?)
        case uploadedAttachment(path: String, mediaType: String?, sizeBytes: Int?)
    }

    let id = UUID()
    let filename: String
    let mimeType: String?
    let source: Source
    var thumbnailData: Data?
    /// Non-empty when the user explicitly chose「保留原图」on an image with compatibility warnings
    /// (e.g. HDR, >8-bit, HEIC, CMYK), enabling a one-tap convert option in `DraftAttachmentPreviewSheet`.
    var compatibilityIssues: [ImageCompatibilityIssue] = []

    init(
        filename: String,
        mimeType: String?,
        data: Data,
        thumbnailData: Data? = nil,
        compatibilityIssues: [ImageCompatibilityIssue] = []
    ) {
        self.filename = filename
        self.mimeType = mimeType
        self.source = .localFile(data: data)
        self.thumbnailData = thumbnailData
        self.compatibilityIssues = compatibilityIssues
    }

    init(workspacePath: String, filename: String? = nil, sizeBytes: Int? = nil) {
        let resolvedName = filename ?? (workspacePath.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? workspacePath)
        self.filename = resolvedName
        self.mimeType = nil
        self.source = .workspaceFile(path: workspacePath, sizeBytes: sizeBytes)
        self.thumbnailData = nil
    }

    init(uploadedPath: String, filename: String? = nil, mediaType: String? = nil, sizeBytes: Int? = nil) {
        let resolvedName = filename ?? (uploadedPath.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? uploadedPath)
        self.filename = resolvedName
        self.mimeType = mediaType
        self.source = .uploadedAttachment(path: uploadedPath, mediaType: mediaType, sizeBytes: sizeBytes)
        self.thumbnailData = nil
    }

    var isWorkspaceReference: Bool {
        if case .workspaceFile = source { return true }
        return false
    }

    var workspacePath: String? {
        if case .workspaceFile(let path, _) = source { return path }
        return nil
    }

    var localData: Data? {
        if case .localFile(let data) = source { return data }
        return nil
    }

    var sizeBytes: Int {
        switch source {
        case .localFile(let data): return data.count
        case .workspaceFile(_, let bytes): return bytes ?? 0
        case .uploadedAttachment(_, _, let bytes): return bytes ?? 0
        }
    }

    /// Unified v3 contract: > 10 MiB local files transfer via Cloud Drive; ≤ 10 MiB go inline over the device tunnel.
    var transfersViaCloudDrive: Bool {
        if case .localFile(let data) = source {
            return data.count > AttachmentTransferService.defaultInlineMaxBytes
        }
        return false
    }

    var isImage: Bool {
        if thumbnailData != nil { return true }
        if let mime = mimeType?.lowercased(), mime.hasPrefix("image/") { return true }
        let ext = filename.lowercased().split(separator: ".").last.map(String.init) ?? ""
        return ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "avif", "bmp", "tif", "tiff", "dng", "raw", "jp2", "jxl"].contains(ext)
    }

    var hasCompatibilityWarning: Bool {
        !compatibilityIssues.isEmpty
    }

    var textPreviewSnippet: String? {
        guard !isImage, let data = localData, data.count <= 256 * 1024 else { return nil }
        guard let decoded = String(data: data, encoding: .utf8), !decoded.contains("\0") else { return nil }
        return decoded
    }

    var formattedSize: String {
        switch source {
        case .workspaceFile(_, let bytes):
            if let bytes, bytes > 0 {
                let sz = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
                return "工作区 · \(sz)"
            }
            return "工作区引用"
        case .localFile(let data):
            let sz = ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)
            return transfersViaCloudDrive ? "\(sz) · 云盘" : sz
        case .uploadedAttachment(_, _, let bytes):
            if let bytes, bytes > 0 {
                return ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
            }
            return "已上传附件"
        }
    }
}

@MainActor
@Observable
final class ComposerDraft {
    var segments: [ComposerSegment] = []
    /// Plain text view of `segments` (used for slash-command matching when `!hasMentions` and legacy helpers).
    var text: String = ""
    var activeAtTrigger: AtTriggerMatch? = nil
    var attachments: [DraftAttachment] = []
    var isComposing: Bool = false
    var isFocused: Bool = false
    var isValid: Bool = true
    /// Incremented whenever draft segments are mutated externally (restore / clear / programmatic replace)
    /// so `NativeComposerEditor.updateUIView` skips redundant `NSAttributedString` scans during live typing.
    @ObservationIgnored var externalSyncRevision: UInt64 = 0

    var hasMentions: Bool {
        ComposerMentions.hasMentions(segments)
    }

    var hasVisualContent: Bool {
        !segments.isEmpty
    }

    var isExpandedForTextLayout: Bool {
        hasMentions || text.contains("\n") || text.count > 26
    }

    var isExpanded: Bool {
        isFocused || hasVisualContent || !attachments.isEmpty
    }

    var canAttemptSend: Bool {
        !isComposing && (ComposerMentions.hasComposerContent(segments) || !attachments.isEmpty)
    }

    var encodedDraft: String {
        ComposerMentions.encodeComposerDraft(segments)
    }

    func setSegments(_ next: [ComposerSegment]) {
        let normalized = ComposerMentions.normalizeSegments(next)
        if !ComposerMentions.segmentsEqual(segments, normalized) {
            segments = normalized
        }
        let plain = ComposerMentions.segmentsToPlainText(normalized)
        if text != plain {
            text = plain
        }
    }

    func setPlainText(_ raw: String) {
        let next: [ComposerSegment] = raw.isEmpty ? [] : [.text(raw)]
        setSegments(next)
        if activeAtTrigger != nil { activeAtTrigger = nil }
        externalSyncRevision &+= 1
    }

    func restore(fromEncoded raw: String) {
        let decoded = ComposerMentions.decodeComposerDraft(raw)
        setSegments(decoded)
        activeAtTrigger = nil
        externalSyncRevision &+= 1
    }

    func appendPlainText(_ raw: String) {
        guard !raw.isEmpty else { return }
        setSegments(ComposerMentions.appendTextToSegments(segments, raw))
        externalSyncRevision &+= 1
    }

    func appendPrompt(_ raw: String) {
        guard !raw.isEmpty else { return }
        setSegments(ComposerMentions.appendPromptToSegments(segments, raw))
        externalSyncRevision &+= 1
    }

    func clear() {
        segments.removeAll()
        text = ""
        activeAtTrigger = nil
        attachments.removeAll()
        externalSyncRevision &+= 1
    }
}

@MainActor
@Observable
final class ConversationModel {
    static let draftStore = ComposerDraftStore()

    let deviceID: String
    let sessionID: String
    private let appModel: AppModel
    private let webHost: NativeWebViewHost
    @ObservationIgnored private let conversationScope: Scope
    @ObservationIgnored private let watchSlot = ScopedTaskSlot()
    @ObservationIgnored private let todoWatchSlot = ScopedTaskSlot()
    private var watchedTodoSlotID: String?
    @ObservationIgnored private let draftSaveSlot = ScopedTaskSlot()
    private var lastRawSnapshot: JSONValue?
    private var lastSnapshotReceivedAt: Date?
    private var lastForegroundResumeAt: Date?
    private var syncStateMachine = ConversationSyncStateMachine()
    @ObservationIgnored private let syncClearSlot = ScopedTaskSlot()

    var session: AAPSession?
    var loadState: AAPLoadState = AAPLoadState(state: "loading")
    var epoch: String = ""
    var hasMore = false
    var interactions: [AAPInteraction] = []
    var queued: [AAPQueuedMessage] = []
    var slots: [AAPSlotSummary] = []
    private var todoSnapshot: AAPChecklistSnapshot?
    var todoEntries: [AAPChecklistEntry]? { todoSnapshot?.entries(for: primaryChecklistSlot) }
    var isLoadingTodo = false
    var todoError: String? = nil
    /// Live index of AAP v0.1 `tool` items keyed by `item.id`, so `ApprovalDock` renders the
    /// real `$ command`, `cwd`, and structured arguments for tool permission requests.
    /// Marked `@ObservationIgnored` because `ApprovalDock` is already driven by `interactions`;
    /// observing every streaming tool event would needlessly re-render `ChatComposer` 60+ times/sec.
    @ObservationIgnored private(set) var toolItemsByID: [String: JSONValue] = [:]

    var isStaleOffline = false
    var syncPhase: ConversationSyncPhase = .live
    var isReconnecting: Bool { syncPhase.isVisibleBanner }
    var isSending = false
    private var isStreamLive = false
    private var isWatchRunning = false
    private var isInRetryBackoff = false
    private var watchGeneration: UInt64 = 0
    var isWatchStreamLive: Bool { isStreamLive }
    var isUploadingAttachment = false
    var isReloading = false
    var isCompacting = false
    var isContinuingWithProvider = false
    var errorBanner: String?
    var isAtBottom = true
    var onSessionTitleChanged: ((String?) -> Void)?
    @ObservationIgnored private let commandsFetchSlot = ScopedTaskSlot()
    private var fetchedCommands: [AAPCommand]?
    var onNotice: ((String, String) -> Void)?
    var onOpenContinuedSession: ((String) -> Void)?
    var onLiveActivityRelevantChange: (() -> Void)?

    let draft = ComposerDraft()

    private var draftKey: String {
        ComposerDraftStore.sessionKey(deviceID: deviceID, sessionID: sessionID)
    }

    var latestRawSnapshot: JSONValue? { lastRawSnapshot }

    var isStreaming: Bool {
        session?.status == "running"
    }

    var isWaitingInteraction: Bool {
        hasBlockingInteraction || session?.status == "waiting_interaction"
    }

    var isSessionActive: Bool {
        isStreaming || isWaitingInteraction
    }

    var primaryChecklistSlot: AAPSlotSummary? {
        AAPChecklistLogic.selectPrimarySlot(from: slots)
    }

    var checklistProgress: AAPChecklistProgress? {
        guard let slot = primaryChecklistSlot else { return nil }
        return AAPChecklistLogic.readProgress(slot: slot, entries: todoEntries)
    }

    var showsTodoPill: Bool {
        AAPChecklistLogic.shouldDisplayPill(
            sessionRunning: isSessionActive,
            slot: primaryChecklistSlot,
            progress: checklistProgress,
            entries: todoEntries
        )
    }

    /// Blocking interaction (`blocking == true`) seamlessly replaces `ChatComposer`.
    var primaryBlockingInteraction: AAPInteraction? {
        interactions.first(where: \.blocking)
    }

    /// Non-blocking interaction (`blocking == false`) floats cleanly above `ChatComposer`.
    var primaryNonBlockingInteraction: AAPInteraction? {
        interactions.first(where: { !$0.blocking })
    }

    var hasBlockingInteraction: Bool {
        primaryBlockingInteraction != nil
    }

    func toolContext(for interaction: AAPInteraction) -> InteractionToolContext {
        let item = interaction.itemID.flatMap { toolItemsByID[$0] }
        return InteractionToolContext.extract(toolItem: item, interactionTitle: interaction.title)
    }

    var canSteer: Bool {
        session?.capabilityAvailable("steer") ?? false
    }

    var canQueue: Bool {
        session?.capabilityAvailable("queue") ?? true
    }

    var canInterrupt: Bool {
        session?.capabilityAvailable("interrupt") ?? true
    }

    /// Matches Web v3 `isSessionLockedByOtherWriter` (`lib/aap/session-lock.ts`).
    var isLockedByOtherWriter: Bool {
        guard let sendCap = session?.capabilities["send"] else { return false }
        return sendCap.supported && !sendCap.available && sendCap.reason == "locked_by_other_writer"
    }

    /// True when the session's recorded model provider is not configured in the agent (e.g. Codex).
    var isProviderUnavailable: Bool {
        session?.isProviderUnavailable ?? false
    }

    var providerLock: AAPProviderLock? {
        session?.providerLock
    }

    /// Running (`turn_running`) and pending approvals (`waiting_interaction`) are NOT read-only states.
    /// A session is read-only only when `send` is unsupported or another client holds the writer lock.
    var isSessionReadOnly: Bool {
        guard let session else { return false }
        if isLockedByOtherWriter { return true }
        guard let sendCap = session.capabilities["send"] else { return false }
        if !sendCap.supported { return true }
        if sendCap.isAvailable { return false }
        if sendCap.reason == "waiting_interaction" || isWaitingInteraction { return false }
        if sendCap.reason == "turn_running" || (isStreaming && (canQueue || canSteer)) { return false }
        return true
    }

    /// Answering an interaction uses `sessions.interact`, never `sessions.send` (which is unavailable
    /// while a blocking interaction is pending).
    var canInteract: Bool {
        guard !isStaleOffline, !isLockedByOtherWriter else { return false }
        if let interactCap = session?.capabilities["interact"] {
            if !interactCap.supported { return false }
            if !interactCap.available && interactCap.reason == "locked_by_other_writer" { return false }
        }
        return true
    }

    var canFork: Bool {
        guard !isSessionReadOnly else { return false }
        return session?.capabilityAvailable("fork") ?? false
    }

    var canRename: Bool {
        guard !isSessionReadOnly else { return false }
        if let cap = session?.capabilities["rename"] {
            return cap.isAvailable
        }
        return true
    }

    var canDelete: Bool {
        guard !isSessionReadOnly, !isStreaming, !isWaitingInteraction else { return false }
        if let cap = session?.capabilities["delete"] {
            return cap.isAvailable
        }
        return true
    }

    var canEditSelections: Bool {
        guard !isSessionReadOnly, !isStaleOffline else { return false }
        if let cap = session?.capabilities["set_selections"] {
            return cap.isAvailable
        }
        return true
    }

    var selectionErrorMessage: String?
    private var selectionUpdateSeq: UInt64 = 0

    var canCompact: Bool {
        guard !isSessionReadOnly, !isCompacting else { return false }
        if let compactCmd = session?.commands.first(where: { $0.id == "compact" || $0.name == "compact" }) {
            return compactCmd.disabled != true
        }
        return session?.capabilityAvailable("compact") ?? false
    }

    var canReload: Bool {
        !isStaleOffline && !isReloading && !isStreaming && !isWaitingInteraction
    }

    var availableCommands: [AAPCommand] {
        if let cmds = session?.commands, !cmds.isEmpty { return cmds }
        return fetchedCommands ?? []
    }

    init(deviceID: String, sessionID: String, appModel: AppModel, webHost: NativeWebViewHost) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.appModel = appModel
        self.webHost = webHost
        let scopeName = "conversation:\(deviceID)/\(sessionID)"
        self.conversationScope = (try? appModel.accountScope.fork(scopeName)) ?? Scope.root(scopeName)
        let restored = Self.draftStore.load(for: ComposerDraftStore.sessionKey(deviceID: deviceID, sessionID: sessionID))
        if !restored.isEmpty {
            self.draft.restore(fromEncoded: restored)
        }
    }

    deinit {
        conversationScope.disposeAsync()
    }

    func scheduleDraftPersist() {
        let key = draftKey
        let encoded = draft.encodedDraft
        draftSaveSlot.replace(under: conversationScope, name: "draft-save") { @MainActor [weak self] slotScope in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, !slotScope.isDisposed, self != nil else { return }
            Self.draftStore.save(encoded, for: key)
        }
    }

    func flushDraftPersist() {
        draftSaveSlot.clear()
        Self.draftStore.save(draft.encodedDraft, for: draftKey)
    }

    func start() {
        guard !conversationScope.isDisposed else { return }
        watchGeneration &+= 1
        let generation = watchGeneration
        syncClearSlot.clear()
        isStreamLive = false
        isWatchRunning = true
        isInRetryBackoff = false
        watchSlot.replace(under: conversationScope, name: "watch") { @MainActor [weak self] slotScope in
            await self?.runWatchLoop(generation: generation, slotScope: slotScope)
        }
    }

    /// Surfaces reconnect/sync feedback immediately on foreground wake before the 4s tunnel health check finishes.
    func prepareForForegroundResume(awayDuration: TimeInterval) {
        lastForegroundResumeAt = Date()
        guard lastRawSnapshot != nil else { return }
        let deviceOnline = appModel.devices.first(where: { $0.id == deviceID }).map { $0.presence == "online" } ?? true
        guard deviceOnline else { return }
        if !isStreamLive || awayDuration >= 5.0 {
            syncClearSlot.clear()
            syncStateMachine.beginForegroundResume(hasExistingSnapshot: true, streamAlive: isStreamLive)
            syncPhase = syncStateMachine.phase
        }
    }

    /// Coordinates recovery once `AppModel.recoverConnections` finishes probing live tunnels.
    func handleConnectivityRecovery(deviceTunnelPruned: Bool, awayDuration: TimeInterval) {
        let syncedSinceResume: Bool = {
            guard isStreamLive, let snapAt = lastSnapshotReceivedAt, let resumeAt = lastForegroundResumeAt else {
                return false
            }
            // Avoid `Date.>=` (weak-imported via `@backDeployed(before: iOS 27.2)` in Xcode 27.3 SDK; crashes on early iOS 27.2 betas).
            return snapAt.timeIntervalSinceReferenceDate >= resumeAt.timeIntervalSinceReferenceDate
        }()

        if deviceTunnelPruned {
            syncClearSlot.clear()
            syncStateMachine.beginForegroundResume(hasExistingSnapshot: lastRawSnapshot != nil, streamAlive: false)
            syncPhase = syncStateMachine.phase
            start()
        } else if !isStreamLive || (lastRawSnapshot != nil && awayDuration >= 5.0 && !syncedSinceResume) {
            if lastRawSnapshot != nil {
                syncClearSlot.clear()
                syncStateMachine.beginForegroundResume(hasExistingSnapshot: true, streamAlive: isStreamLive)
                syncPhase = syncStateMachine.phase
            }
            start()
        }
    }

    /// Immediately wakes and restarts the watch stream when connectivity recovers, app returns to foreground,
    /// user taps Retry, or the target device transitions back online.
    func reconnectIfNeeded(force: Bool = false) {
        if force {
            syncClearSlot.clear()
            syncStateMachine.beginManualReconnect(hasExistingSnapshot: lastRawSnapshot != nil)
            syncPhase = syncStateMachine.phase
            start()
        } else if !isWatchRunning || isInRetryBackoff {
            start()
        }
    }

    func stopWatching() {
        flushDraftPersist()
        watchGeneration &+= 1
        watchSlot.clear()
        syncClearSlot.clear()
        commandsFetchSlot.clear()
        stopWatchingTodo()
        conversationScope.disposeAsync()
        isStreamLive = false
        isWatchRunning = false
        isInRetryBackoff = false
        syncStateMachine.resetToLive()
        syncPhase = .live
    }

    private func scheduleSyncPhaseClear() {
        // Wait briefly (~50ms) so WKWebView paints the freshly dispatched `aap.snapshot` right as the
        // syncing pill lifts away, avoiding any gap between pill dismissal and updated messages appearing.
        syncClearSlot.replace(under: conversationScope, name: "sync-clear") { @MainActor [weak self] slotScope in
            try? await Task.sleep(for: .milliseconds(50))
            guard let self, !Task.isCancelled, !slotScope.isDisposed else { return }
            if self.syncStateMachine.phase == .live && self.syncPhase != .live {
                self.syncPhase = .live
            }
        }
    }

    /// Lazily subscribes to the active `checklist` slot while the floating Todo card is expanded
    /// (zero extra RPCs while collapsed, 1:1 with Web v3 `todo-pill.tsx`).
    func startWatchingTodo(slotID: String, forceRestart: Bool = false) {
        guard !conversationScope.isDisposed, let slot = primaryChecklistSlot, slot.id == slotID else { return }
        if !forceRestart, watchedTodoSlotID == slotID, todoWatchSlot.isActive {
            return
        }
        watchedTodoSlotID = slotID
        todoError = nil
        if todoEntries == nil {
            isLoadingTodo = true
        }

        todoWatchSlot.replace(under: conversationScope, name: "todo-watch:\(slotID)") { @MainActor [weak self] slotScope in
            defer {
                self?.todoWatchSlot.finish(slotScope)
            }
            guard let self else { return }
            var backoffSeconds = 1.0
            while !Task.isCancelled && !slotScope.isDisposed {
                do {
                    let sessions = try await self.appModel.tunnels.aapSessions(for: self.deviceID)
                    let stream = try await sessions.watchSlotRaw(sessionID: self.sessionID, slotID: slotID)
                    for try await event in stream {
                        if Task.isCancelled || slotScope.isDisposed { break }
                        backoffSeconds = 1.0
                        let eventType = event["type"]?.stringValue ?? ""
                        if eventType == "slot_deleted" {
                            self.todoSnapshot = nil
                            self.isLoadingTodo = false
                            self.todoError = nil
                            return
                        }
                        if let snapshot = AAPChecklistSnapshot(event, for: slot) {
                            self.todoSnapshot = snapshot
                            self.isLoadingTodo = false
                            self.todoError = nil
                        }
                    }
                    if Task.isCancelled || slotScope.isDisposed { break }
                    return
                } catch {
                    if Task.isCancelled || slotScope.isDisposed { break }
                    // Older Connector without `watch_slot`: fall back cleanly to one-shot `get_slot`.
                    if let mc = error as? MeshCallError, mc.code == .methodNotFound {
                        do {
                            let snap = try await self.withFreshTunnelRetry { sessions in
                                try await sessions.getSlotRaw(sessionID: self.sessionID, slotID: slotID)
                            }
                            guard !Task.isCancelled, !slotScope.isDisposed else { return }
                            self.todoSnapshot = AAPChecklistSnapshot(snap, for: slot)
                            self.isLoadingTodo = false
                            self.todoError = nil
                        } catch {
                            guard !Task.isCancelled, !slotScope.isDisposed else { return }
                            self.isLoadingTodo = false
                            self.todoError = error.localizedDescription
                        }
                        return
                    }
                    if !self.isRetryableTransportError(error) || error is PairingError {
                        self.isLoadingTodo = false
                        self.todoError = error.localizedDescription
                        return
                    }
                    await self.appModel.tunnels.invalidate(deviceID: self.deviceID)
                    let jitter = Double.random(in: 0...0.3)
                    try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                    backoffSeconds = min(10.0, backoffSeconds * 2.0)
                }
            }
        }
    }

    func stopWatchingTodo() {
        todoWatchSlot.clear()
        watchedTodoSlotID = nil
        isLoadingTodo = false
    }

    /// Re-sends the latest in-memory raw AAP v0.1 snapshot after a WKWebView Jetsam termination recovery.
    func replaySnapshotToWebView() {
        guard let snap = lastRawSnapshot else { return }
        webHost.send(.aapSnapshot(deviceID: deviceID, sessionID: sessionID, snapshot: snap))
    }

    private func isRetryableTransportError(_ error: Error) -> Bool {
        if let mc = error as? MeshCallError {
            switch mc.code {
            case .unauthenticated, .unavailable, .deadlineExceeded:
                return true
            default:
                return false
            }
        }
        return true
    }

    private func withFreshTunnelRetry<T: Sendable>(
        preDispatchOnly: Bool = false,
        _ operation: @Sendable (AAPSessionsClient) async throws -> T
    ) async throws -> T {
        try await appModel.tunnels.withAAPSessions(
            for: deviceID,
            preDispatchOnly: preDispatchOnly,
            operation: operation
        )
    }

    private func fetchCommandsLazilyIfNeeded() {
        guard fetchedCommands == nil, !commandsFetchSlot.isActive, !conversationScope.isDisposed else { return }
        if let cmds = session?.commands, !cmds.isEmpty {
            fetchedCommands = cmds
            return
        }
        commandsFetchSlot.replace(under: conversationScope, name: "commands-fetch") { @MainActor [weak self] slotScope in
            defer {
                self?.commandsFetchSlot.finish(slotScope)
            }
            guard let self else { return }
            do {
                let raw = try await self.withFreshTunnelRetry { sessions in
                    try await sessions.getSnapshotRaw(
                        sessionID: self.sessionID,
                        maxTurns: 0,
                        includeCommands: true,
                        slotKinds: []
                    )
                }
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
                if let data = try? raw.jsonData(),
                   let meta = try? JSONDecoder().decode(AAPSnapshotMetadata.self, from: data),
                   !meta.session.commands.isEmpty {
                    self.fetchedCommands = meta.session.commands
                }
            } catch {
                // Non-fatal: slash command catalog stays empty if unavailable.
            }
        }
    }

    private func runWatchLoop(generation: UInt64, slotScope: Scope) async {
        defer {
            if watchGeneration == generation {
                isStreamLive = false
                isWatchRunning = false
                isInRetryBackoff = false
            }
        }
        // Align 1:1 with Web v3 (`sessions/[deviceId]/[sessionId]/page.tsx`):
        // - Never persist or hydrate conversation content from disk cache; every session opens fresh
        //   directly from live `watchRaw` (and keeps in-memory turns visible if the tunnel blinks).
        let knownOffline = appModel.devices.first(where: { $0.id == deviceID }).map { $0.presence != "online" } ?? false
        if knownOffline {
            if !isStaleOffline { isStaleOffline = true }
            syncClearSlot.clear()
            syncStateMachine.resetToLive()
            if syncPhase != .live { syncPhase = .live }
            if session == nil {
                loadState = AAPLoadState(
                    state: "failed",
                    error: AAPDomainError(code: "device_offline", message: "设备当前离线", retryable: true)
                )
            }
            return
        }

        // Resilient auto-reconnecting AAP v0.1 watch loop (survives backgrounding, Wi-Fi/5G handoff, and token expiry).
        var backoffSeconds: Double = 1.0
        var consecutiveFailures = 0

        while !Task.isCancelled && !slotScope.isDisposed && watchGeneration == generation {
            var activeTunnel: DeviceTunnelPool.PooledTunnel?
            do {
                let (pooled, stream) = try await appModel.tunnels.openConversationWatchStream(
                    for: deviceID,
                    sessionID: sessionID,
                    maxTurns: 16,
                    includeCommands: false,
                    slotKinds: ["timeline", "checklist"]
                )
                activeTunnel = pooled
                if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                isStreamLive = true
                if errorBanner != nil { errorBanner = nil }
                // Transition from `.reconnecting` -> `.syncing` (or enter `.syncing` on warm resync)
                // and keep the status capsule visible until the fresh snapshot actually arrives & settles.
                syncClearSlot.clear()
                syncStateMachine.handleStreamOpened(hasExistingSnapshot: lastRawSnapshot != nil)
                if syncPhase != syncStateMachine.phase {
                    syncPhase = syncStateMachine.phase
                }

                for try await rawEvent in stream {
                    if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                    backoffSeconds = 1.0
                    consecutiveFailures = 0
                    if isStaleOffline { isStaleOffline = false }
                    let envelope = AAPRawWatchEnvelope(raw: rawEvent)
                    let liveActivityRelevant = applyEnvelope(envelope)

                    if envelope.type == "snapshot", let snapshotJSON = rawEvent["snapshot"] {
                        lastRawSnapshot = snapshotJSON
                        lastSnapshotReceivedAt = Date()
                        toolItemsByID = InteractionToolContext.indexToolItems(fromSnapshot: snapshotJSON)
                        webHost.send(.aapSnapshot(deviceID: deviceID, sessionID: sessionID, snapshot: snapshotJSON))
                        fetchCommandsLazilyIfNeeded()
                        if syncStateMachine.handleSnapshotReceived(loadState: envelope.snapshotMetadata?.load.state) {
                            scheduleSyncPhaseClear()
                        } else if syncPhase != syncStateMachine.phase {
                            syncPhase = syncStateMachine.phase
                        }
                    } else {
                        indexToolItemIfPresent(in: rawEvent)
                        webHost.send(.aapEvent(deviceID: deviceID, sessionID: sessionID, event: rawEvent))
                        if let load = envelope.load, syncStateMachine.handleLoadStateEvent(load.state) {
                            scheduleSyncPhaseClear()
                        }
                    }
                    if liveActivityRelevant {
                        onLiveActivityRelevantChange?()
                    }
                }
                if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                isStreamLive = false
                // Clean EOF (e.g. tunnel recycled / router restarted): invalidate & immediately reconnect.
                syncClearSlot.clear()
                syncStateMachine.handleTransportDropped(deviceOnline: true)
                syncPhase = syncStateMachine.phase
                await appModel.tunnels.invalidate(deviceID: deviceID)
            } catch {
                if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                isStreamLive = false
                consecutiveFailures += 1
                let classified = await appModel.tunnels.classifyStreamError(
                    deviceID: deviceID,
                    error: error,
                    tunnelID: activeTunnel?.id,
                    wasEncrypted: activeTunnel?.info.encrypted,
                    pinnedPub: activeTunnel?.pinnedPub
                )
                if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                if let pairing = classified as? PairingError {
                    syncClearSlot.clear()
                    syncStateMachine.resetToLive()
                    syncPhase = .live
                    if pairing.code != .e2eRequiredLocally && pairing.code != .e2eNotPaired && pairing.code != .tunnelRevoked {
                        errorBanner = pairing.localizedDescription
                    } else if lastRawSnapshot == nil {
                        loadState = AAPLoadState(
                            state: "failed",
                            error: AAPDomainError(code: pairing.code.rawValue, message: pairing.message, retryable: false)
                        )
                    }
                    break
                }
                if isRetryableTransportError(classified) {
                    await appModel.tunnels.invalidate(deviceID: deviceID)
                    if Task.isCancelled || slotScope.isDisposed || watchGeneration != generation { break }
                }
                let deviceOnline = appModel.devices.first(where: { $0.id == deviceID }).map { $0.presence == "online" } ?? true
                syncClearSlot.clear()
                syncStateMachine.handleTransportDropped(deviceOnline: deviceOnline)
                if lastRawSnapshot != nil {
                    if isStaleOffline != !deviceOnline { isStaleOffline = !deviceOnline }
                    if syncPhase != syncStateMachine.phase { syncPhase = syncStateMachine.phase }
                    if errorBanner != nil { errorBanner = nil }
                } else {
                    if syncPhase != syncStateMachine.phase { syncPhase = syncStateMachine.phase }
                    if !deviceOnline || consecutiveFailures >= 2 {
                        errorBanner = classified.localizedDescription
                        if session == nil {
                            loadState = AAPLoadState(
                                state: "failed",
                                error: AAPDomainError(code: "watch_failed", message: classified.localizedDescription, retryable: true)
                            )
                        }
                    }
                }
            }

            if watchGeneration == generation {
                isInRetryBackoff = true
            }
            let jitter = Double.random(in: 0...0.35)
            try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
            if watchGeneration == generation {
                isInRetryBackoff = false
            }
            backoffSeconds = min(15.0, backoffSeconds * 2.0)
        }
    }

    private func indexToolItemIfPresent(in rawEvent: JSONValue) {
        if let item = rawEvent["item"],
           item["type"]?.stringValue == "tool",
           let id = item["id"]?.stringValue, !id.isEmpty {
            toolItemsByID[id] = item
        }
    }

    private func applyMetadata(_ meta: AAPSnapshotMetadata) {
        let titleChanged = session?.title != meta.session.title
        if session != meta.session { session = meta.session }
        if titleChanged { onSessionTitleChanged?(meta.session.title) }
        if loadState != meta.load { loadState = meta.load }
        if epoch != meta.epoch { epoch = meta.epoch }
        if hasMore != meta.hasMore { hasMore = meta.hasMore }
        if queued != meta.queued { queued = meta.queued }
        if interactions != meta.interactions { interactions = meta.interactions }
        if slots != meta.slots { slots = meta.slots }
    }

    /// Applies envelope metadata and returns `true` only when fields relevant to Live Activities
    /// (snapshot arrival, session status/title, pending interactions, or checklist slots) changed.
    private func applyEnvelope(_ env: AAPRawWatchEnvelope) -> Bool {
        if let meta = env.snapshotMetadata {
            applyMetadata(meta)
            return true
        }
        var liveActivityRelevant = false
        if let s = env.session, session != s {
            let titleChanged = session?.title != s.title
            let statusChanged = session?.status != s.status
            session = s
            if titleChanged { onSessionTitleChanged?(s.title) }
            if titleChanged || statusChanged { liveActivityRelevant = true }
        }
        if let l = env.load, loadState != l { loadState = l }
        if let q = env.queued, queued != q { queued = q }
        if let i = env.interactions, interactions != i {
            interactions = i
            liveActivityRelevant = true
        }
        if let slot = env.slotSummary {
            if let idx = slots.firstIndex(where: { $0.id == slot.id }) {
                if slots[idx] != slot {
                    slots[idx] = slot
                    if slot.kind == "checklist" { liveActivityRelevant = true }
                }
            } else {
                slots.append(slot)
                if slot.kind == "checklist" { liveActivityRelevant = true }
            }
        }
        if let deletedID = env.deletedSlotID, let idx = slots.firstIndex(where: { $0.id == deletedID }) {
            let wasChecklist = slots[idx].kind == "checklist"
            slots.removeAll { $0.id == deletedID }
            if wasChecklist { liveActivityRelevant = true }
        }
        return liveActivityRelevant
    }

    // MARK: - User Actions

    @discardableResult
    func send(
        committedSegments: [ComposerSegment],
        preclearedAttachments: [DraftAttachment]? = nil,
        delivery: String = "auto"
    ) async -> Bool {
        let normalized = ComposerMentions.normalizeSegments(committedSegments)
        let containsMentions = ComposerMentions.hasMentions(normalized)
        let plainTrimmed = ComposerMentions.segmentsToPlainText(normalized).trimmingCharacters(in: .whitespacesAndNewlines)
        let wasPrecleared = (preclearedAttachments != nil)
        let pendingAttachments = preclearedAttachments ?? draft.attachments
        guard ComposerMentions.hasComposerContent(normalized) || !pendingAttachments.isEmpty else { return false }

        let restoreDraftIfStillEmpty = {
            if !self.draft.hasVisualContent && self.draft.attachments.isEmpty {
                self.draft.setSegments(normalized)
                self.draft.attachments = pendingAttachments
                self.draft.externalSyncRevision &+= 1
            }
        }

        // Handle action-style slash commands (e.g., `/compact`) directly via `run_command` (only when no mention pills).
        if !containsMentions,
           pendingAttachments.isEmpty,
           let slash = SlashCommandMatcher.parseSubmission(plainTrimmed, commands: availableCommands),
           slash.command.execution == "action" {
            let ok = await executeActionCommand(slash.command, args: slash.args)
            if ok {
                if !wasPrecleared {
                    draft.clear()
                }
                Self.draftStore.clear(for: draftKey)
            } else if wasPrecleared {
                restoreDraftIfStillEmpty()
            }
            return ok
        }

        let turnCommand: AAPCommandInvocation? = containsMentions
            ? nil
            : SlashCommandMatcher.parseSubmission(plainTrimmed, commands: availableCommands)
                .flatMap { parsed in
                    parsed.command.execution == "turn"
                        ? AAPCommandInvocation(id: parsed.command.id, name: parsed.command.name, args: parsed.args)
                        : nil
                }

        let compiledPrompt = ComposerMentions.compileComposerPrompt(
            normalized,
            context: CompilePromptContext(
                currentDeviceId: deviceID,
                isOrchesAssistant: false,
                locale: "zh-CN"
            )
        )

        isSending = true
        errorBanner = nil
        defer {
            isSending = false
            isUploadingAttachment = false
        }

        do {
            var attachmentParts: [AAPContentPart] = []
            if !pendingAttachments.isEmpty {
                let localFiles = pendingAttachments.filter { $0.localData != nil }
                if !localFiles.isEmpty {
                    isUploadingAttachment = true
                }
                let uploader = AttachmentTransferService(auth: appModel.auth, tunnels: appModel.tunnels)
                for att in pendingAttachments {
                    switch att.source {
                    case .workspaceFile(let path, _):
                        attachmentParts.append(.fileRef(path: path, label: att.filename))
                    case .uploadedAttachment(let path, let mediaType, let sizeBytes):
                        attachmentParts.append(.attachment(path: path, mediaType: mediaType, name: att.filename, sizeBytes: sizeBytes))
                    case .localFile(let data):
                        let uploaded = try await uploader.upload(
                            AttachmentUploadInput(filename: att.filename, mimeType: att.mimeType, data: data),
                            to: deviceID,
                            deviceName: appModel.resolveDeviceDisplayName(deviceID: deviceID),
                            sessionID: sessionID,
                            cwd: session?.cwd
                        )
                        attachmentParts.append(uploaded.toAAPContentPart())
                    }
                }
                isUploadingAttachment = false
            }
            let parts = ComposerMessageParts.build(text: compiledPrompt, attachments: attachmentParts)

            let effectiveDelivery: String
            if delivery == "auto" && isStreaming {
                switch appModel.sendWhileRunning {
                case .steer where canSteer:
                    effectiveDelivery = "steer"
                case .queue where canQueue:
                    effectiveDelivery = "queue"
                default:
                    effectiveDelivery = "auto"
                }
            } else {
                effectiveDelivery = delivery
            }

            let finalParts = parts
            let targetSessionID = sessionID
            let clientMsgID = UUID().uuidString
            appModel.clearSessionInterrupted(deviceID: deviceID, sessionID: targetSessionID)
            _ = try await appModel.tunnels.sendSessionMessage(
                deviceID: deviceID,
                sessionID: targetSessionID,
                clientMsgID: clientMsgID,
                parts: finalParts,
                command: turnCommand,
                delivery: effectiveDelivery
            )
            if !wasPrecleared {
                draft.clear()
            }
            Self.draftStore.clear(for: draftKey)
            appModel.bumpSessionToFrontOnSend(deviceID: deviceID, sessionID: sessionID)
            return true
        } catch {
            // Preserve / restore draft text & attachments on failure so nothing is ever lost.
            if wasPrecleared {
                restoreDraftIfStillEmpty()
            }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func executeActionCommand(_ command: AAPCommand, args: String? = nil) async -> Bool {
        isSending = true
        errorBanner = nil
        defer { isSending = false }
        do {
            let notice = try await appModel.tunnels.runSessionCommand(
                deviceID: deviceID,
                sessionID: sessionID,
                commandID: command.id,
                args: args
            )
            onNotice?(notice ?? "已执行 /\(command.name)", "success")
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    func compactContext(instructions: String? = nil) async {
        guard !isCompacting else { return }
        isCompacting = true
        errorBanner = nil
        defer { isCompacting = false }
        do {
            let notice = try await appModel.tunnels.runSessionCommand(
                deviceID: deviceID,
                sessionID: sessionID,
                commandID: "compact",
                args: instructions
            )
            onNotice?(notice ?? "正在压缩上下文…", "info")
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func continueWithProvider(providerID: String, providerName: String) async {
        guard !isContinuingWithProvider else { return }
        isContinuingWithProvider = true
        errorBanner = nil
        defer { isContinuingWithProvider = false }
        do {
            let res = try await appModel.tunnels.runSessionAction(
                deviceID: deviceID,
                sessionID: sessionID,
                actionID: "continue_with_provider",
                input: providerID
            )
            if let createdRaw = res.objectValue?["created_session"],
               let data = try? JSONEncoder().encode(createdRaw),
               let createdSession = try? JSONDecoder().decode(AAPSession.self, from: data),
               !createdSession.id.isEmpty {
                appModel.prependSession(createdSession, deviceID: deviceID)
                appModel.refreshSessionLists()
                onNotice?("已使用 \(providerName) 创建续聊", "success")
                onOpenContinuedSession?(createdSession.id)
            } else if let createdID = res.objectValue?["created_session"]?.objectValue?["id"]?.stringValue,
                      !createdID.isEmpty {
                appModel.refreshSessionLists()
                onNotice?("已使用 \(providerName) 创建续聊", "success")
                onOpenContinuedSession?(createdID)
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func reloadSession() async {
        guard canReload else { return }
        isReloading = true
        errorBanner = nil
        defer { isReloading = false }
        do {
            let res = try await appModel.tunnels.runSessionAction(
                deviceID: deviceID,
                sessionID: sessionID,
                actionID: "reload"
            )
            let notice = res["notice"]?.stringValue
            start()
            appModel.refreshSessionLists()
            onNotice?(notice ?? "已重新加载对话", "success")
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func interrupt() async {
        appModel.markSessionInterrupted(deviceID: deviceID, sessionID: sessionID)
        do {
            try await appModel.tunnels.interruptSession(deviceID: deviceID, sessionID: sessionID)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    @discardableResult
    func cancelQueued(queueID: String) async -> Bool {
        do {
            try await withFreshTunnelRetry { sessions in
                try await sessions.cancelQueued(sessionID: sessionID, queueID: queueID)
            }
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func promoteQueued(queueID: String, mode: String) async -> Bool {
        do {
            _ = try await appModel.tunnels.promoteQueuedMessage(
                deviceID: deviceID,
                sessionID: sessionID,
                queueID: queueID,
                mode: mode
            )
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    /// Cancels a queued item on the device and pulls its text & attachments back into the composer draft.
    @discardableResult
    func editQueued(_ item: AAPQueuedMessage) async -> Bool {
        guard await cancelQueued(queueID: item.id) else { return false }
        restoreQueuedItemIntoDraft(item)
        return true
    }

    func restoreQueuedItemIntoDraft(_ item: AAPQueuedMessage) {
        var textChunks: [String] = []
        var restoredAttachments: [DraftAttachment] = []
        for part in item.parts {
            switch part {
            case .text(let text) where !text.isEmpty:
                textChunks.append(text)
            case .fileRef(let path, let label, _, _):
                restoredAttachments.append(DraftAttachment(workspacePath: path, filename: label))
            case .attachment(let path, let mediaType, let name, let sizeBytes):
                restoredAttachments.append(DraftAttachment(
                    uploadedPath: path,
                    filename: name,
                    mediaType: mediaType,
                    sizeBytes: sizeBytes
                ))
            case .snippet(let text, _, _) where !text.isEmpty:
                textChunks.append(text)
            default:
                break
            }
        }
        let restoredText = textChunks.joined(separator: "\n")
        if !restoredText.isEmpty {
            draft.appendPrompt(restoredText)
        }
        if !restoredAttachments.isEmpty {
            draft.attachments.append(contentsOf: restoredAttachments)
        }
        scheduleDraftPersist()
    }

    func interact(interactionID: String, actionID: String, input: JSONValue? = nil) async {
        appModel.clearSessionInterrupted(deviceID: deviceID, sessionID: sessionID)
        do {
            _ = try await appModel.tunnels.interactSession(
                deviceID: deviceID,
                sessionID: sessionID,
                interactionID: interactionID,
                actionID: actionID,
                input: input
            )
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func updateSelection(id: String, value: JSONValue) async {
        guard canEditSelections else { return }
        selectionUpdateSeq &+= 1
        let seq = selectionUpdateSeq
        selectionErrorMessage = nil
        let previousSelections = session?.selections
        if var s = session {
            s.selections = ComposerSelectionDiff.withPicks(s.selections, picks: [id: value])
            session = s
        }
        do {
            let updated = try await withFreshTunnelRetry { sessions in
                try await sessions.setSelections(sessionID: sessionID, values: [id: value])
            }
            guard selectionUpdateSeq == seq else { return }
            if var s = session {
                s.selections = updated
                session = s
            }
        } catch {
            guard selectionUpdateSeq == seq else { return }
            if let previousSelections, var s = session {
                s.selections = previousSelections
                session = s
            }
            selectionErrorMessage = error.localizedDescription
            errorBanner = error.localizedDescription
        }
    }

    func loadOlder(beforeTurnSeq: Int?, requestedEpoch: String?) async {
        do {
            let targetSessionID = sessionID
            let resolvedEpoch = requestedEpoch ?? (epoch.isEmpty ? nil : epoch)
            let slice = try await withFreshTunnelRetry { sessions in
                try await sessions.getTimelineRaw(
                    sessionID: targetSessionID,
                    epoch: resolvedEpoch,
                    beforeTurnSeq: beforeTurnSeq,
                    maxTurns: 6
                )
            }
            webHost.send(.aapOlder(deviceID: deviceID, sessionID: sessionID, slice: slice))
        } catch {
            // Always release WebView's `loadingOlder` spinner on error / epoch_mismatch while keeping `has_more`.
            let fallback: JSONValue = .object([
                "epoch": .string(requestedEpoch ?? epoch),
                "turns": .array([]),
                "has_more": .bool(hasMore),
            ])
            webHost.send(.aapOlder(deviceID: deviceID, sessionID: sessionID, slice: fallback))
            errorBanner = error.localizedDescription
        }
    }

    func rename(title: String) async {
        do {
            try await appModel.renameSession(deviceID: deviceID, sessionID: sessionID, title: title)
            if var s = session {
                s.title = title
                session = s
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func deleteSession() async -> Bool {
        do {
            try await withFreshTunnelRetry { sessions in
                try await sessions.delete(sessionID: sessionID)
            }
            Self.draftStore.clear(for: draftKey)
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    func forkSession() async -> AAPSession? {
        do {
            return try await appModel.tunnels.forkSession(
                deviceID: deviceID,
                sessionID: sessionID
            )
        } catch {
            errorBanner = error.localizedDescription
            return nil
        }
    }
}
