// Real AAP v0.1 conversation controller driving both the native UI (Composer, ApprovalDock, Queue,
// Selections, Top Bar) and the embedded WebView (raw AAP snapshot / live watch events / older slices).

import AAClientCore
import Foundation
import MeshCall
import Observation

struct DraftAttachment: Identifiable, Hashable {
    let id = UUID()
    let filename: String
    let mimeType: String?
    let data: Data
    var thumbnailData: Data?

    var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)
    }
}

@MainActor
@Observable
final class ComposerDraft {
    var text: String = ""
    var attachments: [DraftAttachment] = []
    var isComposing: Bool = false
    var isFocused: Bool = false
    var isValid: Bool = true

    var isExpandedForTextLayout: Bool {
        text.contains("\n") || text.count > 26
    }

    var isExpanded: Bool {
        isFocused || !text.isEmpty || !attachments.isEmpty
    }

    var canAttemptSend: Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !isComposing && (!trimmed.isEmpty || !attachments.isEmpty)
    }

    func clear() {
        text = ""
        attachments.removeAll()
    }
}

@MainActor
@Observable
final class ConversationModel {
    let deviceID: String
    let sessionID: String
    private let appModel: AppModel
    private let webHost: NativeWebViewHost
    private var watchTask: Task<Void, Never>?
    private var lastRawSnapshot: JSONValue?

    var session: AAPSession?
    var loadState: AAPLoadState = AAPLoadState(state: "loading")
    var epoch: String = ""
    var hasMore = false
    var interactions: [AAPInteraction] = []
    var queued: [AAPQueuedMessage] = []
    var slots: [AAPSlotSummary] = []

    var isStaleOffline = false
    var isSending = false
    var isUploadingAttachment = false
    var errorBanner: String?
    var isAtBottom = true
    var onSessionTitleChanged: ((String?) -> Void)?

    let draft = ComposerDraft()

    var isStreaming: Bool {
        session?.status == "running"
    }

    var primaryBlockingInteraction: AAPInteraction? {
        interactions.first(where: \.blocking) ?? interactions.first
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

    init(deviceID: String, sessionID: String, appModel: AppModel, webHost: NativeWebViewHost) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.appModel = appModel
        self.webHost = webHost
    }

    func start() {
        watchTask?.cancel()
        watchTask = Task { [weak self] in
            await self?.runWatchLoop()
        }
    }

    func stopWatching() {
        watchTask?.cancel()
        watchTask = nil
    }

    /// Re-sends the latest raw AAP v0.1 snapshot after a WKWebView Jetsam termination recovery.
    func replaySnapshotToWebView() {
        guard let snap = lastRawSnapshot else { return }
        if isStaleOffline {
            webHost.send(.aapCached(deviceID: deviceID, sessionID: sessionID, snapshot: snap))
        } else {
            webHost.send(.aapSnapshot(deviceID: deviceID, sessionID: sessionID, snapshot: snap))
        }
    }

    private func runWatchLoop() async {
        // 1. Immediately hydrate offline cache so returning to a conversation paints in <16ms.
        // Only mark `isStaleOffline` immediately if the device is already known offline; otherwise avoid
        // flashing an offline notice while the live watch stream opens.
        if let cached = await appModel.loadCachedSnapshot(deviceID: deviceID, sessionID: sessionID) {
            if let meta = cached.metadata {
                applyMetadata(meta)
            }
            let knownOffline = appModel.devices.first(where: { $0.id == deviceID }).map { $0.presence != "online" } ?? false
            isStaleOffline = knownOffline
            lastRawSnapshot = cached.snapshot
            webHost.send(.aapCached(deviceID: deviceID, sessionID: sessionID, snapshot: cached.snapshot))
        }

        // 2. Open real AAP v0.1 watch stream over device tunnel (plain or Noise_IK).
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            let stream = try await sessions.watchRaw(sessionID: sessionID, maxTurns: 30, includeCommands: true)
            errorBanner = nil

            for try await rawEvent in stream {
                if Task.isCancelled { break }
                isStaleOffline = false
                let envelope = AAPRawWatchEnvelope(raw: rawEvent)
                applyEnvelope(envelope)

                if envelope.type == "snapshot", let snapshotJSON = rawEvent["snapshot"] {
                    lastRawSnapshot = snapshotJSON
                    webHost.send(.aapSnapshot(deviceID: deviceID, sessionID: sessionID, snapshot: snapshotJSON))
                    await appModel.saveCachedSnapshot(CachedAAPSnapshot(
                        deviceID: deviceID,
                        sessionID: sessionID,
                        snapshot: snapshotJSON
                    ))
                } else {
                    webHost.send(.aapEvent(deviceID: deviceID, sessionID: sessionID, event: rawEvent))
                }
            }
        } catch {
            if !Task.isCancelled {
                if lastRawSnapshot != nil {
                    isStaleOffline = true
                    errorBanner = nil
                } else {
                    errorBanner = error.localizedDescription
                    if session == nil {
                        loadState = AAPLoadState(
                            state: "failed",
                            error: AAPDomainError(code: "watch_failed", message: error.localizedDescription, retryable: true)
                        )
                    }
                }
            }
        }
    }

    private func applyMetadata(_ meta: AAPSnapshotMetadata) {
        session = meta.session
        onSessionTitleChanged?(meta.session.title)
        loadState = meta.load
        epoch = meta.epoch
        hasMore = meta.hasMore
        queued = meta.queued
        interactions = meta.interactions
        slots = meta.slots
    }

    private func applyEnvelope(_ env: AAPRawWatchEnvelope) {
        if let meta = env.snapshotMetadata {
            applyMetadata(meta)
            return
        }
        if let s = env.session {
            session = s
            onSessionTitleChanged?(s.title)
        }
        if let l = env.load { loadState = l }
        if let q = env.queued { queued = q }
        if let i = env.interactions { interactions = i }
        if let slot = env.slotSummary {
            if let idx = slots.firstIndex(where: { $0.id == slot.id }) {
                slots[idx] = slot
            } else {
                slots.append(slot)
            }
        }
        if let deletedID = env.deletedSlotID {
            slots.removeAll { $0.id == deletedID }
        }
    }

    // MARK: - User Actions

    func send(committedText: String, delivery: String = "auto") async {
        let trimmed = committedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let pendingAttachments = draft.attachments
        guard !trimmed.isEmpty || !pendingAttachments.isEmpty else { return }

        isSending = true
        errorBanner = nil
        defer {
            isSending = false
            isUploadingAttachment = false
        }

        do {
            var parts: [AAPContentPart] = []
            if !pendingAttachments.isEmpty {
                isUploadingAttachment = true
                let uploader = AttachmentTransferService(auth: appModel.auth, tunnels: appModel.tunnels)
                for att in pendingAttachments {
                    let uploaded = try await uploader.upload(
                        AttachmentUploadInput(filename: att.filename, mimeType: att.mimeType, data: att.data),
                        to: deviceID,
                        sessionID: sessionID,
                        cwd: session?.cwd
                    )
                    parts.append(uploaded.toAAPContentPart())
                }
                isUploadingAttachment = false
            }
            if !trimmed.isEmpty {
                parts.append(.text(trimmed))
            }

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

            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            _ = try await sessions.send(
                sessionID: sessionID,
                parts: parts,
                delivery: effectiveDelivery
            )
            draft.clear()
            appModel.bumpSessionToFrontOnSend(deviceID: deviceID, sessionID: sessionID)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func interrupt() async {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            try await sessions.interrupt(sessionID: sessionID)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func cancelQueued(queueID: String) async {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            try await sessions.cancelQueued(sessionID: sessionID, queueID: queueID)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func promoteQueued(queueID: String, mode: String) async {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            _ = try await sessions.promoteQueued(sessionID: sessionID, queueID: queueID, mode: mode)
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func interact(interactionID: String, actionID: String, input: JSONValue? = nil) async {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            _ = try await sessions.interact(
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
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            let updated = try await sessions.setSelections(sessionID: sessionID, values: [id: value])
            if var s = session {
                s.selections = updated
                session = s
            }
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func loadOlder(beforeTurnSeq: Int?, requestedEpoch: String?) async {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            let slice = try await sessions.getTimelineRaw(
                sessionID: sessionID,
                epoch: requestedEpoch ?? (epoch.isEmpty ? nil : epoch),
                beforeTurnSeq: beforeTurnSeq,
                maxTurns: 20
            )
            webHost.send(.aapOlder(deviceID: deviceID, sessionID: sessionID, slice: slice))
        } catch {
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
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            try await sessions.delete(sessionID: sessionID)
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    func forkSession() async -> AAPSession? {
        do {
            let sessions = try await appModel.tunnels.aapSessions(for: deviceID)
            return try await sessions.fork(sessionID: sessionID)
        } catch {
            errorBanner = error.localizedDescription
            return nil
        }
    }
}
