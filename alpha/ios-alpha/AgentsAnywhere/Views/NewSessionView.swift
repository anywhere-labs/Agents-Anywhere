// Web-v3-aligned × iOS-26-Liquid-Glass native `NewSessionView` (`web-v3/components/workbench/new-conversation.tsx`):
// - Top bar (`EmbeddedWebPageViewController.floatingNavBar`) displays `[☰]` Liquid Glass trigger + `Agents Anywhere` Caveat wordmark.
// - Centered `新对话` title + subtitle + 1–2 row Web-v3 outlined wireframe capsules (`设备` · `Agent` · `工作目录`,
//   `border-border-strong bg-transparent`) using Web v3's strict monochrome color system, 8-color semantic
//   `DeviceStatusIconView`, and `SessionAgentIcon`.
// - Reuses the signature animated morphing Liquid Glass `ChatComposer` (collapsed Liquid Glass pill -> focused/active
//   2-row Liquid Glass card with inline quick-selection pills) in BOTH placements (`SettingsStore.newSessionComposerPlacement`):
//     1. `.centered` ("跟随内容居中" — Liquid Glass composer poised right beneath the capsules, morphing into the
//        2-row Liquid Glass card and shifting smoothly above the keyboard on focus)
//     2. `.bottom`   ("固定在底部" — capsules centered in the upper canvas, Liquid Glass composer docked in the
//        bottom thumb zone matching active `Conversation` coordinates).

import AAClientCore
import MeshCall
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

enum NewSessionSheetKind: Identifiable {
    case device
    case agent
    case directory
    case directoryBrowser
    case model
    case deviceFilePicker
    case documentPicker
    case mentionFilePicker(device: ListDevicesResponseDeviceRecord, cwd: String)
    case previewAttachment(DraftAttachment)

    var id: String {
        switch self {
        case .device: "device"
        case .agent: "agent"
        case .directory: "directory"
        case .directoryBrowser: "directoryBrowser"
        case .model: "model"
        case .deviceFilePicker: "deviceFilePicker"
        case .documentPicker: "documentPicker"
        case .mentionFilePicker(let dev, let cwd): "mentionFilePicker:\(dev.id):\(cwd)"
        case .previewAttachment(let att): "preview:\(att.id)"
        }
    }
}

enum NewSessionDirectoryChoice: Equatable {
    case noProject
    case home
    case path(String)

    private static let noProjectSentinel = "__no_project__"

    var rpcCwd: String? {
        switch self {
        case .noProject:
            return nil
        case .home:
            return "~"
        case .path(let raw):
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
    }

    var browseSeedPath: String {
        switch self {
        case .noProject:
            return "."
        case .home:
            return "~"
        case .path(let raw):
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "." : trimmed
        }
    }

    var serializedValue: String {
        switch self {
        case .noProject:
            return Self.noProjectSentinel
        case .home:
            return "~"
        case .path(let raw):
            return raw
        }
    }

    static func deserialize(_ raw: String?) -> NewSessionDirectoryChoice {
        guard let raw else { return .noProject }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == noProjectSentinel {
            return .noProject
        }
        if trimmed == "~" {
            return .home
        }
        return .path(trimmed)
    }

    static func fromPresetCwd(_ cwd: String) -> NewSessionDirectoryChoice {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return .noProject
        }
        if trimmed == "~" {
            return .home
        }
        return .path(trimmed)
    }
}

private struct NewSessionLastStartRecord: Codable {
    var deviceID: String?
    var agentByDevice: [String: String] = [:]
    var directoryByDevice: [String: String] = [:]

    init() {}

    private enum CodingKeys: String, CodingKey {
        case deviceID, agentByDevice, directoryByDevice
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        deviceID = try c.decodeIfPresent(String.self, forKey: .deviceID)
        agentByDevice = try c.decodeIfPresent([String: String].self, forKey: .agentByDevice) ?? [:]
        directoryByDevice = try c.decodeIfPresent([String: String].self, forKey: .directoryByDevice) ?? [:]
    }
}

private enum NewSessionLastStartStore {
    @MainActor
    static func load(from settings: SettingsStore) -> NewSessionLastStartRecord {
        guard let raw = settings.loadNewSessionLastStartJSON(),
              let data = raw.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(NewSessionLastStartRecord.self, from: data)
        else {
            return NewSessionLastStartRecord()
        }
        return decoded
    }

    @MainActor
    static func save(_ record: NewSessionLastStartRecord, to settings: SettingsStore) {
        guard let data = try? JSONEncoder().encode(record),
              let json = String(data: data, encoding: .utf8)
        else { return }
        settings.saveNewSessionLastStartJSON(json)
    }
}

@MainActor
@Observable
final class NewSessionController {
    let workspace: WorkspaceStore
    let navigation: NavigationStore
    let settings: SettingsStore
    let conversation: ConversationStore

    var selectedDeviceID: String = ""
    var selectedAgentID: String = ""
    var directoryChoice: NewSessionDirectoryChoice = .noProject

    var inventories: [String: [AAPAgentDescriptor]] = [:]
    var loadingDevices: Set<String> = []
    var inventoryErrors: [String: String] = [:]

    var contextSelections: [AAPSelection] = []
    var baselineSelections: [AAPSelection] = []
    var contextCommands: [AAPCommand] = []
    var draftSelectionValues: [String: JSONValue] = [:]
    var isInspecting = false
    var isCreating = false
    var errorMessage: String?

    let draft = ComposerDraft()
    let editor = ComposerEditorController()

    var activeSheet: NewSessionSheetKind?

    private var lastStart: NewSessionLastStartRecord
    private var draftSaveTask: Task<Void, Never>?
    private var inspectTask: Task<Void, Never>?
    private var inspectGeneration: UInt64 = 0
    private var baselineKey: String = ""

    init(
        workspace: WorkspaceStore,
        navigation: NavigationStore,
        settings: SettingsStore,
        conversation: ConversationStore
    ) {
        self.workspace = workspace
        self.navigation = navigation
        self.settings = settings
        self.conversation = conversation
        self.lastStart = NewSessionLastStartStore.load(from: settings)
        let savedDraft = workspace.kernel.draftStore.load(for: ComposerDraftStore.newSessionKey)
        if !savedDraft.isEmpty {
            self.draft.restore(
                fromEncoded: savedDraft, deviceID: lastStart.deviceID,
                deviceName: lastStart.deviceID.map { workspace.resolveDeviceDisplayName(deviceID: $0) }
            )
        }
    }

    func scheduleDraftPersist() {
        let encoded = draft.encodedDraft
        draftSaveTask?.cancel()
        draftSaveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, let self else { return }
            self.workspace.kernel.draftStore.save(encoded, for: ComposerDraftStore.newSessionKey)
        }
    }

    var workspaceCwd: String {
        directoryChoice.rpcCwd ?? ""
    }

    var selectedDevice: ListDevicesResponseDeviceRecord? {
        workspace.devices.first { $0.id == selectedDeviceID }
    }

    var selectedAgent: AAPAgentDescriptor? {
        inventories[selectedDeviceID]?.first { $0.id == selectedAgentID }
    }

    var selectedAgentDisplayName: String? {
        if let agent = selectedAgent {
            return SessionAgentIcon.displayName(for: agent.id, fallback: agent.title)
        }
        if !selectedAgentID.isEmpty {
            return SessionAgentIcon.displayName(for: selectedAgentID)
        }
        return nil
    }

    var availableProjects: [ProjectsListResponseProjectRecord] {
        (workspace.deviceProjects[selectedDeviceID] ?? []).filter { !$0.archived }
    }

    var canCreate: Bool {
        guard let device = selectedDevice,
              workspace.isDeviceAccessible(device),
              !selectedAgentID.isEmpty,
              !isCreating
        else { return false }
        return true
    }

    private func resetEphemeralContextState(clearDraftPicks: Bool) {
        inspectTask?.cancel()
        inspectTask = nil
        inspectGeneration &+= 1
        isInspecting = false
        contextSelections = []
        contextCommands = []
        baselineSelections = []
        baselineKey = ""
        if clearDraftPicks {
            draftSelectionValues = [:]
        }
    }

    var resolvedSelections: [AAPSelection] {
        ComposerSelectionDiff.withPicks(contextSelections, picks: draftSelectionValues)
    }

    func applyPreset(deviceID: String?, agentID: String?, cwd: String?) async {
        let previousDeviceID = selectedDeviceID
        let previousAgentID = selectedAgentID
        let previousCwd = directoryChoice.rpcCwd

        let devices = workspace.devices
        if let deviceID, !deviceID.isEmpty, devices.contains(where: { $0.id == deviceID }) {
            selectedDeviceID = deviceID
        } else if selectedDeviceID.isEmpty || !devices.contains(where: { $0.id == selectedDeviceID }) {
            let rememberedOnline = lastStart.deviceID.flatMap { remID in
                devices.first(where: { $0.id == remID && $0.presence == "online" })?.id
            }
            let firstAccessibleOnline = devices.first(where: { workspace.isDeviceAccessible($0) })?.id
            let firstOnline = devices.first(where: { $0.presence == "online" })?.id
            let rememberedAny = lastStart.deviceID.flatMap { remID in
                devices.first(where: { $0.id == remID })?.id
            }
            selectedDeviceID = rememberedOnline
                ?? firstAccessibleOnline
                ?? firstOnline
                ?? rememberedAny
                ?? devices.first?.id
                ?? ""
        }

        if let cwd {
            directoryChoice = .fromPresetCwd(cwd)
        } else if !selectedDeviceID.isEmpty {
            directoryChoice = .deserialize(lastStart.directoryByDevice[selectedDeviceID])
        }

        if let agentID, !agentID.isEmpty {
            selectedAgentID = agentID
        } else if !selectedDeviceID.isEmpty, let rememberedAgent = lastStart.agentByDevice[selectedDeviceID] {
            selectedAgentID = rememberedAgent
        } else if selectedDeviceID != previousDeviceID {
            selectedAgentID = ""
        }

        let targetChanged =
            selectedDeviceID != previousDeviceID ||
            selectedAgentID != previousAgentID ||
            directoryChoice.rpcCwd != previousCwd
        if targetChanged {
            resetEphemeralContextState(
                clearDraftPicks: selectedDeviceID != previousDeviceID || selectedAgentID != previousAgentID
            )
        }

        if !selectedDeviceID.isEmpty {
            if loadingDevices.contains(selectedDeviceID) {
                await refreshInspectContext()
            } else {
                await loadInventory(deviceID: selectedDeviceID)
            }
        }
    }

    func loadInventory(deviceID: String) async {
        guard !deviceID.isEmpty, !loadingDevices.contains(deviceID) else { return }
        guard let device = workspace.devices.first(where: { $0.id == deviceID }),
              workspace.isDeviceAccessible(device)
        else { return }

        loadingDevices.insert(deviceID)
        inventoryErrors.removeValue(forKey: deviceID)
        defer { loadingDevices.remove(deviceID) }

        do {
            async let agentsCall = workspace.kernel.tunnels.withAAPAgents(for: deviceID) { client in
                try await client.getAgents()
            }
            async let projectsRefresh: Void = workspace.refreshDeviceProjects(deviceID: deviceID)
            let (agents, _) = try await (agentsCall, projectsRefresh)
            inventories[deviceID] = agents

            if deviceID == selectedDeviceID {
                let prevAgent = selectedAgentID
                let remembered = lastStart.agentByDevice[deviceID]
                if selectedAgentID.isEmpty || !agents.contains(where: { $0.id == selectedAgentID }) {
                    if let remembered, agents.contains(where: { $0.id == remembered }) {
                        selectedAgentID = remembered
                    } else {
                        selectedAgentID = agents.first(where: { $0.status == "ready" })?.id
                            ?? agents.first?.id
                            ?? ""
                    }
                }
                if selectedAgentID != prevAgent {
                    resetEphemeralContextState(clearDraftPicks: true)
                }
                await refreshInspectContext()
            }
        } catch {
            inventoryErrors[deviceID] = Self.friendlyTransportError(error)
        }
    }

    /// Streams `aa.v3.Agents/watch` while the selected device is online and accessible so enabling or
    /// disabling an Agent from Web/Desktop immediately updates the New Session Agent picker &
    /// `usage_supported` capability cache. Gracefully exits on older Connectors (`method_not_found`).
    func watchSelectedDeviceAgents() async {
        let deviceID = selectedDeviceID
        guard !deviceID.isEmpty,
              let device = workspace.devices.first(where: { $0.id == deviceID }),
              workspace.isDeviceAccessible(device)
        else { return }

        var byID: [String: AgentsListResponseAgentInfo] = [:]
        var orderedIDs: [String] = []
        var activeTunnel: DeviceTunnelPool.PooledTunnel?
        do {
            let (pooled, stream) = try await workspace.kernel.tunnels.openAgentsWatchStream(for: deviceID)
            activeTunnel = pooled
            for try await event in stream {
                if Task.isCancelled || selectedDeviceID != deviceID { return }
                if event.type == "snapshot" {
                    byID.removeAll()
                    orderedIDs.removeAll()
                    for info in event.agents ?? [] {
                        byID[info.agentID] = info
                        orderedIDs.append(info.agentID)
                    }
                } else if let info = event.agent {
                    if byID[info.agentID] == nil {
                        orderedIDs.append(info.agentID)
                    }
                    byID[info.agentID] = info
                } else {
                    continue
                }
                let allAgents = orderedIDs.compactMap { byID[$0] }
                await applyLiveAgentInfos(deviceID: deviceID, agents: allAgents)
            }
        } catch {
            if !Task.isCancelled {
                _ = await workspace.kernel.tunnels.classifyStreamError(
                    deviceID: deviceID,
                    error: error,
                    tunnelID: activeTunnel?.id,
                    wasEncrypted: activeTunnel?.info.encrypted,
                    pinnedPub: activeTunnel?.pinnedPub
                )
            }
            // Older Connector without `aa.v3.Agents/watch` (`method_not_found`) or transient drop:
            // preserve the inventory fetched via `aap.v1.Agents/get_agents`.
        }
    }

    private func applyLiveAgentInfos(deviceID: String, agents: [AgentsListResponseAgentInfo]) async {
        workspace.updateAgentUsageCapabilities(deviceID: deviceID, agents: agents)

        let activeInfos = agents.filter { $0.installed && $0.enabled }
        let existingByID = Dictionary(
            uniqueKeysWithValues: (inventories[deviceID] ?? []).map { ($0.id, $0) }
        )
        var addedNewAgent = false
        let nextDescriptors: [AAPAgentDescriptor] = activeInfos.map { info in
            if var existing = existingByID[info.agentID] {
                if !info.name.isEmpty { existing.title = info.name }
                if let version = info.version { existing.version = version }
                existing.status = info.status
                return existing
            }
            addedNewAgent = true
            return AAPAgentDescriptor(
                id: info.agentID,
                title: info.name.isEmpty ? SessionAgentIcon.displayName(for: info.agentID) : info.name,
                version: info.version,
                status: info.status
            )
        }

        if inventories[deviceID] != nextDescriptors {
            inventories[deviceID] = nextDescriptors
        }
        inventoryErrors.removeValue(forKey: deviceID)

        if deviceID == selectedDeviceID {
            let prevSelected = selectedAgentID
            if selectedAgentID.isEmpty || !nextDescriptors.contains(where: { $0.id == selectedAgentID }) {
                let remembered = lastStart.agentByDevice[deviceID]
                if let remembered, nextDescriptors.contains(where: { $0.id == remembered }) {
                    selectedAgentID = remembered
                } else {
                    selectedAgentID = nextDescriptors.first(where: { $0.status == "ready" })?.id
                        ?? nextDescriptors.first?.id
                        ?? ""
                }
            }
            if selectedAgentID != prevSelected {
                resetEphemeralContextState(clearDraftPicks: true)
                await refreshInspectContext()
            } else if addedNewAgent {
                Task { await self.loadInventory(deviceID: deviceID) }
            }
        }
    }

    private static func friendlyTransportError(_ error: Error) -> String {
        if let mc = error as? MeshCallError, mc.code == .unavailable {
            return "与设备的连接暂时中断，请重试。"
        }
        return error.localizedDescription
    }

    func selectDevice(_ deviceID: String) async {
        guard selectedDeviceID != deviceID else { return }
        selectedDeviceID = deviceID
        errorMessage = nil
        resetEphemeralContextState(clearDraftPicks: true)
        directoryChoice = .deserialize(lastStart.directoryByDevice[deviceID])
        selectedAgentID = lastStart.agentByDevice[deviceID] ?? ""
        rememberCurrentSelection()

        if let cachedAgents = inventories[deviceID], !cachedAgents.isEmpty {
            if selectedAgentID.isEmpty || !cachedAgents.contains(where: { $0.id == selectedAgentID }) {
                selectedAgentID = cachedAgents.first(where: { $0.status == "ready" })?.id
                    ?? cachedAgents.first?.id
                    ?? ""
            }
            await refreshInspectContext()
        } else {
            await loadInventory(deviceID: deviceID)
        }
    }

    func selectAgent(_ agentID: String) async {
        guard selectedAgentID != agentID else { return }
        selectedAgentID = agentID
        errorMessage = nil
        resetEphemeralContextState(clearDraftPicks: true)
        rememberCurrentSelection()
        await refreshInspectContext()
    }

    func selectDirectory(_ choice: NewSessionDirectoryChoice) async {
        directoryChoice = choice
        errorMessage = nil
        resetEphemeralContextState(clearDraftPicks: false)
        rememberCurrentSelection()
        await refreshInspectContext()
    }

    func setDraftSelection(id: String, value: JSONValue) {
        draftSelectionValues = ComposerSelectionDiff.applyDraftPick(
            draftSelectionValues,
            id: id,
            value: value,
            selections: contextSelections
        )
        scheduleRefreshInspectContext()
    }

    private func scheduleRefreshInspectContext() {
        inspectTask?.cancel()
        inspectTask = Task { [weak self] in
            guard let self else { return }
            await self.refreshInspectContext()
        }
    }

    private func rememberCurrentSelection() {
        guard !selectedDeviceID.isEmpty else { return }
        lastStart.deviceID = selectedDeviceID
        if !selectedAgentID.isEmpty {
            lastStart.agentByDevice[selectedDeviceID] = selectedAgentID
        }
        lastStart.directoryByDevice[selectedDeviceID] = directoryChoice.serializedValue
        NewSessionLastStartStore.save(lastStart, to: settings)
    }

    func refreshInspectContext() async {
        inspectGeneration &+= 1
        let gen = inspectGeneration
        guard !selectedDeviceID.isEmpty,
              !selectedAgentID.isEmpty,
              let device = selectedDevice,
              workspace.isDeviceAccessible(device)
        else {
            contextSelections = []
            contextCommands = []
            baselineSelections = []
            baselineKey = ""
            isInspecting = false
            return
        }
        let targetDeviceID = selectedDeviceID
        let targetAgentID = selectedAgentID
        let targetCwd = directoryChoice.rpcCwd
        let draftValues = draftSelectionValues
        let inspectKey = "\(targetDeviceID):\(targetAgentID):\(targetCwd ?? "")"
        let isStillCurrent = { [weak self] () -> Bool in
            guard let self, !Task.isCancelled else { return false }
            return self.inspectGeneration == gen
                && self.selectedDeviceID == targetDeviceID
                && self.selectedAgentID == targetAgentID
                && self.directoryChoice.rpcCwd == targetCwd
        }

        isInspecting = true
        defer {
            if inspectGeneration == gen {
                isInspecting = false
            }
        }
        do {
            let needsBaseline = (baselineKey != inspectKey)
            if needsBaseline {
                if let baseResp = try? await workspace.kernel.tunnels.withAAPAgents(for: targetDeviceID, operation: { client in
                    try await client.inspectContext(
                        agent: targetAgentID,
                        cwd: targetCwd,
                        draftSelections: nil
                    )
                }) {
                    guard isStillCurrent() else { return }
                    baselineSelections = baseResp.selections
                    baselineKey = inspectKey
                    if draftValues.isEmpty {
                        contextSelections = baseResp.selections
                        contextCommands = baseResp.commands
                        return
                    }
                }
            }
            guard isStillCurrent() else { return }
            let resp = try await workspace.kernel.tunnels.withAAPAgents(for: targetDeviceID) { client in
                try await client.inspectContext(
                    agent: targetAgentID,
                    cwd: targetCwd,
                    draftSelections: draftValues.isEmpty ? nil : draftValues
                )
            }
            guard isStillCurrent() else { return }
            contextSelections = resp.selections
            contextCommands = resp.commands
            if !draftSelectionValues.isEmpty {
                draftSelectionValues = ComposerSelectionDiff.pruneDraftPicks(
                    draftSelectionValues,
                    against: resp.selections
                )
            }
        } catch {
            // Optional context prefill failure never blocks session creation.
        }
    }

    func submitCreate() async {
        guard canCreate else { return }
        guard let committed = await editor.committedSegmentsForSend() else { return }
        let normalized = ComposerMentions.normalizeSegments(committed)
        let pendingAttachments = draft.attachments
        guard ComposerMentions.hasComposerContent(normalized) || !pendingAttachments.isEmpty else { return }

        let compiledPrompt = ComposerMentions.compileComposerPrompt(
            normalized,
            context: CompilePromptContext(
                currentDeviceId: selectedDeviceID.isEmpty ? nil : selectedDeviceID,
                isOrchesAssistant: false,
                locale: "zh-CN"
            )
        )

        isCreating = true
        errorMessage = nil
        defer { isCreating = false }

        do {
            let targetCwd = directoryChoice.rpcCwd
            var attachmentParts: [AAPContentPart] = []

            if !pendingAttachments.isEmpty {
                let uploader = AttachmentTransferService(
                    ownerScope: workspace.kernel.accountScope,
                    auth: workspace.kernel.auth,
                    tunnels: workspace.kernel.tunnels,
                    httpService: workspace.kernel.peripherals.http,
                    clock: workspace.kernel.peripherals.clock
                )
                for att in pendingAttachments {
                    switch att.source {
                    case .workspaceFile(let path, _):
                        attachmentParts.append(.fileRef(path: path, label: att.filename))
                    case .uploadedAttachment(let path, let mediaType, let sizeBytes):
                        attachmentParts.append(.attachment(path: path, mediaType: mediaType, name: att.filename, sizeBytes: sizeBytes))
                    case .localFile(let data):
                        let uploaded = try await uploader.upload(
                            AttachmentUploadInput(filename: att.filename, mimeType: att.mimeType, data: data),
                            to: selectedDeviceID,
                            deviceName: workspace.resolveDeviceDisplayName(deviceID: selectedDeviceID),
                            sessionID: nil,
                            cwd: targetCwd
                        )
                        attachmentParts.append(uploaded.toAAPContentPart())
                    }
                }
            }
            let parts = ComposerMessageParts.build(text: compiledPrompt, attachments: attachmentParts)

            let effectiveConfig: [String: JSONValue] = contextSelections.isEmpty
                ? draftSelectionValues
                : ComposerSelectionDiff.changedPicks(
                    baseline: baselineSelections.isEmpty ? contextSelections : baselineSelections,
                    shown: resolvedSelections,
                    explicitPicks: draftSelectionValues
                )
            let agentID = selectedAgentID
            let finalParts = parts
            let clientRequestID = UUID().uuidString
            let initialClientMsgID = finalParts.isEmpty ? nil : UUID().uuidString
            let created = try await workspace.kernel.tunnels.createSession(
                deviceID: selectedDeviceID,
                clientRequestID: clientRequestID,
                agent: agentID,
                cwd: targetCwd,
                selections: effectiveConfig.isEmpty ? nil : effectiveConfig,
                initialSendParts: finalParts.isEmpty ? nil : finalParts,
                initialClientMsgID: initialClientMsgID
            )
            rememberCurrentSelection()
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            draft.clear()
            draftSaveTask?.cancel()
            workspace.kernel.draftStore.clear(for: ComposerDraftStore.newSessionKey)
            let previewTitle = SessionTitles.titleFromMessage(compiledPrompt)
            conversation.prependSession(created.session, deviceID: selectedDeviceID, previewTitle: previewTitle)
            navigation.destination = .conversation(deviceID: selectedDeviceID, sessionID: created.session.id)
            workspace.refreshSessionLists()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct NewSessionView: View {
    @Bindable var controller: NewSessionController
    let onOpenSidebar: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var imageIntake = AttachmentImageIntakeCoordinator()
    @State private var showsCustomPathAlert = false
    @State private var customPathText = ""
    @State private var stableViewportHeight: CGFloat = 0
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22

    private enum PickerKind { case camera, photos }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var placement: NewSessionComposerPlacement {
        controller.settings.newSessionComposerPlacement.resolved(for: horizontalSizeClass)
    }

    private var agentsWatchTaskKey: String {
        let devID = controller.selectedDeviceID
        let presence = controller.selectedDevice?.presence ?? ""
        let accessible = controller.selectedDevice.map { controller.workspace.isDeviceAccessible($0) } ?? false
        return "\(devID):\(presence):\(accessible):\(controller.workspace.connectivityEpoch)"
    }

    var body: some View {
        mainCanvas
            .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
            .task(id: agentsWatchTaskKey) {
                await controller.watchSelectedDeviceAgents()
            }
            .onAppear {
                #if DEBUG
                let env = ProcessInfo.processInfo.environment
                let debugRoute = env["AA_DEBUG_ROUTE"] ?? "new"
                if debugRoute == "new", env["AA_DEBUG_CLEAR_DRAFT"] == "1" {
                    controller.draft.clear()
                    controller.workspace.kernel.draftStore.clear(for: ComposerDraftStore.newSessionKey)
                }
                if debugRoute == "new", let sample = env["AA_DEBUG_DRAFT_TEXT"], !sample.isEmpty {
                    controller.draft.setPlainText(sample)
                }
                if debugRoute == "new", let mentionMode = env["AA_DEBUG_PREVIEW_MENTIONS"], !mentionMode.isEmpty {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                        if mentionMode == "pills" {
                            controller.editor.setSegments([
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
                            controller.editor.setText("请参考 @", focus: true)
                        }
                    }
                }
                if debugRoute == "new", env["AA_DEBUG_FOCUS_NEW_COMPOSER"] == "1" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
                        controller.editor.focus()
                    }
                }
                if debugRoute == "new",
                   let rawPicker = env["AA_DEBUG_OPEN_NEW_PICKER"] {
                    let target: NewSessionSheetKind? = {
                        switch rawPicker {
                        case "device": return .device
                        case "agent": return .agent
                        case "directory": return .directory
                        default: return nil
                        }
                    }()
                    if let target {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
                            controller.activeSheet = target
                        }
                    }
                }
                if debugRoute == "new", env["AA_DEBUG_OPEN_MODEL_SHEET"] == "1" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                        controller.activeSheet = .model
                    }
                }
                #endif
            }
            .task(id: controller.workspace.devices.map(\.id)) {
                await bootstrapSelectionIfNeeded()
            }
            .onChange(of: controller.workspace.connectivityEpoch) { _, _ in
                let devID = controller.selectedDeviceID
                guard !devID.isEmpty else { return }
                let needsReload = controller.inventoryErrors[devID] != nil
                    || (controller.inventories[devID]?.isEmpty ?? true)
                if needsReload {
                    Task { await controller.loadInventory(deviceID: devID) }
                }
            }
            .sheet(item: $controller.activeSheet) { sheet in
                activeSheetContent(for: sheet)
            }
            .fullScreenCover(
                isPresented: Binding(get: { pickerKind == .camera }, set: { if !$0 { pickerKind = nil } })
            ) {
                CameraPickerView { data, filename in
                    imageIntake.ingest(
                        [RawAttachmentInput(data: data, filename: filename, mimeType: "image/jpeg", normalizeExtensionFromContent: true)],
                        onAppend: { controller.draft.attachments.append(contentsOf: $0) },
                        onError: { controller.errorMessage = $0 }
                    )
                }
                .ignoresSafeArea()
            }
            .alert("输入路径", isPresented: $showsCustomPathAlert) {
                TextField("~/code/project", text: $customPathText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("取消", role: .cancel) {}
                Button("使用此目录") {
                    let trimmed = customPathText.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        await controller.selectDirectory(.fromPresetCwd(trimmed))
                    }
                }
            } message: {
                Text("输入工作设备上的目录路径（支持 ~ 主目录缩写）。")
            }
            .photosPicker(
                isPresented: Binding(get: { pickerKind == .photos }, set: { if !$0 { pickerKind = nil } }),
                selection: $pickedPhotos,
                maxSelectionCount: 6,
                matching: .images
            )
            .onChange(of: pickedPhotos) { _, items in
                handlePickedPhotos(items)
            }
            .imageCompatibilityAlert(coordinator: imageIntake)
            #if DEBUG
            .onAppear {
                let env = ProcessInfo.processInfo.environment
                if env["AA_DEBUG_IMAGE_COMPAT_ALERT"] == "1" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                        imageIntake.presentDebugPreviewPrompt()
                    }
                } else if env["AA_DEBUG_IMAGE_COMPAT_PREVIEW"] == "1" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 240, height: 160))
                        let imgData = renderer.pngData { ctx in
                            UIColor(red: 0.18, green: 0.44, blue: 0.88, alpha: 1).setFill()
                            ctx.fill(CGRect(x: 0, y: 0, width: 240, height: 160))
                            UIColor(red: 0.96, green: 0.62, blue: 0.22, alpha: 0.9).setFill()
                            ctx.fill(CGRect(x: 24, y: 24, width: 192, height: 112))
                        }
                        let att = DraftAttachment(
                            filename: "IMG_4821.HEIC",
                            mimeType: "image/heic",
                            data: imgData,
                            thumbnailData: imgData,
                            compatibilityIssues: [.hdrContent, .unsupportedFormat(formatName: "HEIC")]
                        )
                        controller.draft.attachments = [att]
                        controller.activeSheet = .previewAttachment(att)
                    }
                }
            }
            #endif
    }

    private var mainCanvas: some View {
        let isCompactHeight = verticalSizeClass == .compact
        return ScrollViewReader { scrollProxy in
            ScrollView {
                let topInset: CGFloat = isCompactHeight ? 8 : 14
                let baseHeight = stableViewportHeight > 0 ? stableViewportHeight : 660
                let availableHeight = max(180, baseHeight - topInset - (placement == .bottom ? 12 : 20))

                NewSessionVerticalCenterLayout(
                    viewportHeight: availableHeight,
                    verticalBias: isCompactHeight ? 0.36 : (placement == .centered ? 0.42 : 0.45)
                ) {
                    centeredLauncherStack
                }
                .padding(.top, topInset)
            }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await controller.workspace.refreshDevicesOnce()
                if !controller.selectedDeviceID.isEmpty {
                    await controller.loadInventory(deviceID: controller.selectedDeviceID)
                }
            }
            .onChange(of: controller.draft.isFocused) { _, focused in
                guard focused, placement == .centered else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                    withAnimation(reduceMotion ? nil : .smooth(duration: 0.24)) {
                        scrollProxy.scrollTo("newSessionCenteredComposer", anchor: .bottom)
                    }
                }
            }
            .background {
                // Capture screen height ignoring keyboard so keyboard rise/fall never invalidates hero layout.
                GeometryReader { geo in
                    Color.clear
                        .onAppear { stableViewportHeight = geo.size.height }
                        .onChange(of: geo.size.height) { _, newHeight in
                            if abs(newHeight - stableViewportHeight) > 20 {
                                stableViewportHeight = newHeight
                            }
                        }
                }
                .ignoresSafeArea(.keyboard)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bottomComposerInset
            }
        }
    }

    private var centeredLauncherStack: some View {
        let isCompactHeight = verticalSizeClass == .compact
        return VStack(spacing: isCompactHeight ? 14 : 20) {
            headerSection

            capsuleBar

            statusNoticeSection

            if placement == .centered {
                newSessionComposer(
                    maximumEditorHeight: isCompactHeight ? 72 : 132,
                    collapsedHorizontalInset: 0,
                    expandedHorizontalInset: 0,
                    topPadding: 4,
                    bottomPadding: 6
                )
                .id("newSessionCenteredComposer")
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
        .frame(maxWidth: 680)
        .frame(maxWidth: .infinity)
        .animation(
            reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 1.0),
            value: controller.draft.isExpanded
        )
    }

    @ViewBuilder
    private var bottomComposerInset: some View {
        if placement == .bottom {
            newSessionComposer(
                maximumEditorHeight: verticalSizeClass == .compact ? 72 : 140,
                collapsedHorizontalInset: ChatControlMetrics.collapsedHorizontalInset,
                expandedHorizontalInset: ChatControlMetrics.expandedHorizontalInset,
                topPadding: 8,
                bottomPadding: 10
            )
            .frame(maxWidth: ChatControlMetrics.maximumContentWidth)
            .frame(maxWidth: .infinity)
        }
    }

    private func newSessionComposer(
        maximumEditorHeight: CGFloat,
        collapsedHorizontalInset: CGFloat,
        expandedHorizontalInset: CGFloat,
        topPadding: CGFloat,
        bottomPadding: CGFloat
    ) -> some View {
        let canPickDeviceFile = controller.selectedDevice.map {
            $0.presence == "online" && controller.workspace.isDeviceAccessible($0)
        } ?? false
        return ChatComposer(
            draft: controller.draft,
            editor: controller.editor,
            isStreaming: false,
            isSending: controller.isCreating,
            isUploading: false,
            canSend: controller.canCreate,
            canQueue: false,
            canSteer: false,
            agentLabel: controller.selectedAgentDisplayName ?? "Agent",
            placeholder: composerPlaceholderCandidates.first ?? "Agent…",
            placeholderCandidates: composerPlaceholderCandidates,
            maximumEditorHeight: maximumEditorHeight,
            controls: controls,
            collapsedHorizontalInset: collapsedHorizontalInset,
            expandedHorizontalInset: expandedHorizontalInset,
            topPadding: topPadding,
            bottomPadding: bottomPadding,
            selections: controller.resolvedSelections,
            commands: controller.contextCommands,
            usage: nil,
            isLoadingSelections: controller.isInspecting,
            canReferenceDeviceFile: canPickDeviceFile,
            canCompact: false,
            mentionWorkspace: controller.workspace,
            mentionContext: MentionContextInfo(
                deviceID: controller.selectedDeviceID.isEmpty ? nil : controller.selectedDeviceID,
                cwd: controller.directoryChoice.rpcCwd,
                sessionID: nil,
                isOrchesAssistant: false
            ),
            onSend: { _ in Task { await controller.submitCreate() } },
            onStop: {},
            onTakePhoto: {
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    pickerKind = .camera
                } else {
                    controller.errorMessage = "当前设备暂不支持拍照"
                }
            },
            onPickPhotos: { pickerKind = .photos },
            onPickFiles: {
                controller.editor.finishEditing()
                controller.activeSheet = .documentPicker
            },
            onPickDeviceFile: {
                controller.editor.finishEditing()
                controller.activeSheet = .deviceFilePicker
            },
            onOpenModelSheet: {
                controller.editor.finishEditing()
                controller.activeSheet = .model
            },
            onExecuteSlashCommand: { cmd in
                controller.editor.setText("/\(cmd.name) ", focus: true)
                controller.scheduleDraftPersist()
            },
            onPreviewAttachment: { att in
                controller.editor.finishEditing()
                controller.activeSheet = .previewAttachment(att)
            },
            onBrowseMentionFiles: { device, cwd in
                controller.activeSheet = .mentionFilePicker(device: device, cwd: cwd)
            },
            onDraftChanged: {
                controller.scheduleDraftPersist()
            }
        )
    }

    private func bootstrapSelectionIfNeeded() async {
        if controller.selectedDeviceID.isEmpty || !controller.workspace.devices.contains(where: { $0.id == controller.selectedDeviceID }) {
            if !controller.workspace.devices.isEmpty {
                await controller.applyPreset(deviceID: nil, agentID: nil, cwd: nil)
            }
        } else if controller.inventories[controller.selectedDeviceID] == nil {
            await controller.loadInventory(deviceID: controller.selectedDeviceID)
        }
    }

    @ViewBuilder
    private var directoryBrowserSheet: some View {
        if let device = controller.selectedDevice {
            DeviceDirectoryBrowserSheet(
                tunnels: controller.workspace.kernel.tunnels,
                device: device,
                initialPath: controller.directoryChoice.browseSeedPath
            ) { chosenPath in
                Task { await controller.selectDirectory(.fromPresetCwd(chosenPath)) }
            }
        }
    }

    private var modelSheet: some View {
        ModelAndThinkingSheet(
            selections: controller.resolvedSelections,
            usage: nil,
            deviceID: controller.selectedDeviceID.isEmpty ? nil : controller.selectedDeviceID,
            agentID: controller.selectedAgentID.isEmpty ? nil : controller.selectedAgentID,
            agentLabel: controller.selectedAgentDisplayName ?? "Agent",
            workspace: controller.workspace,
            settings: controller.settings,
            canCompact: false,
            onSelectOption: { id, val in
                controller.setDraftSelection(id: id, value: val)
            }
        )
    }

    private func handleImportedFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        Task {
            let loaded = await DocumentPickerView.loadAttachments(from: urls)
            if let errorMessage = loaded.errorMessage {
                controller.errorMessage = errorMessage
            }
            if !loaded.inputs.isEmpty {
                imageIntake.ingest(
                    loaded.inputs,
                    onAppend: { controller.draft.attachments.append(contentsOf: $0) },
                    onError: { controller.errorMessage = $0 }
                )
            }
        }
    }

    private func handlePickedPhotos(_ items: [PhotosPickerItem]) {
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
                onAppend: { controller.draft.attachments.append(contentsOf: $0) },
                onError: { controller.errorMessage = $0 }
            )
        }
    }

    // MARK: - Web-v3 Header & Three Capsule Chips

    private var headerSection: some View {
        VStack(spacing: 8) {
            Text("新对话")
                .font(.system(size: 28, weight: .semibold))
                .tracking(-0.4)
                .foregroundStyle(AppTheme.primaryText(colorScheme))

            Text("选好设备、Agent 和工作目录，然后写下第一条消息。")
                .font(.subheadline)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 4)
    }

    private var sortedDevices: [ListDevicesResponseDeviceRecord] {
        controller.workspace.devices.sorted { lhs, rhs in
            let lo = lhs.presence == "online" ? 0 : 1
            let ro = rhs.presence == "online" ? 0 : 1
            if lo != ro { return lo < ro }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    private var isDevicesBootstrapping: Bool {
        !controller.workspace.devicesLoaded && controller.workspace.devices.isEmpty && controller.workspace.devicesError == nil
    }

    private var isLoadingAgents: Bool {
        guard let dev = controller.selectedDevice else { return false }
        return controller.loadingDevices.contains(dev.id) && controller.inventories[dev.id] == nil
    }

    private var capsuleBar: some View {
        CenteredFlowLayout(horizontalSpacing: 8, verticalSpacing: 8) {
            deviceCapsule
            agentCapsule
            directoryCapsule
        }
    }

    private var deviceCapsule: some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            controller.editor.finishEditing()
            controller.activeSheet = .device
        } label: {
            WebCapsuleChip(disabled: sortedDevices.isEmpty) {
                if isDevicesBootstrapping {
                    WebSpinner(size: 14)
                } else if let device = controller.selectedDevice {
                    DeviceStatusIconView(
                        device: device,
                        isPaired: controller.workspace.isDevicePaired(device.id),
                        isDowngradeProblem: controller.workspace.isDeviceDowngraded(device),
                        isLan: controller.workspace.isLanDevice(device.id),
                        isCloudRelayed: controller.workspace.isCloudRelayedLanDevice(device.id)
                    )
                } else {
                    AppSymbol("laptopcomputer", size: 15)
                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                }
            } title: {
                Text(controller.selectedDevice?.name ?? "选择设备")
            }
        }
        .buttonStyle(.plain)
        .tint(AppTheme.primaryText(colorScheme))
        .disabled(sortedDevices.isEmpty)
        .accessibilityLabel("设备")
    }

    private var agentCapsule: some View {
        let agents = controller.inventories[controller.selectedDeviceID] ?? []
        let disabled = sortedDevices.isEmpty || (agents.isEmpty && !isLoadingAgents)
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            controller.editor.finishEditing()
            controller.activeSheet = .agent
        } label: {
            WebCapsuleChip(disabled: disabled) {
                if isLoadingAgents {
                    WebSpinner(size: 14)
                } else if !controller.selectedAgentID.isEmpty {
                    SessionAgentIcon(
                        agent: controller.selectedAgentID,
                        name: controller.selectedAgent?.title,
                        size: 15
                    )
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                } else {
                    AppSymbol("person.2", size: 15)
                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                }
            } title: {
                Text(controller.selectedAgentDisplayName ?? "选择 Agent")
            }
        }
        .buttonStyle(.plain)
        .tint(AppTheme.primaryText(colorScheme))
        .disabled(disabled)
        .accessibilityLabel("Agent")
    }

    private var directoryCapsule: some View {
        let noDevices = controller.workspace.devicesLoaded && controller.workspace.devices.isEmpty
        let deviceOnline = controller.selectedDevice?.presence == "online"
        let disabled = noDevices || !deviceOnline

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            controller.editor.finishEditing()
            controller.activeSheet = .directory
        } label: {
            WebCapsuleChip(disabled: disabled) {
                if noDevices {
                    AppSymbol("folder", size: 14)
                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                } else {
                    switch controller.directoryChoice {
                    case .noProject:
                        AppSymbol("bubble.left", size: 14)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    case .home:
                        AppSymbol("house", size: 14)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    case .path:
                        AppSymbol("folder", size: 14)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    }
                }
            } title: {
                Text(noDevices ? "选择目录" : directoryDisplayName)
            }
        }
        .buttonStyle(.plain)
        .tint(AppTheme.primaryText(colorScheme))
        .disabled(disabled)
        .accessibilityLabel("工作目录")
    }

    @ViewBuilder
    private func activeSheetContent(for kind: NewSessionSheetKind) -> some View {
        switch kind {
        case .device:
            NewSessionDeviceSheet(
                devices: sortedDevices,
                selectedDeviceID: controller.selectedDeviceID,
                workspace: controller.workspace
            ) { deviceID in
                Task { await controller.selectDevice(deviceID) }
            }
        case .agent:
            NewSessionAgentSheet(
                agents: controller.inventories[controller.selectedDeviceID] ?? [],
                selectedAgentID: controller.selectedAgentID,
                deviceName: controller.selectedDevice?.name
            ) { agentID in
                Task { await controller.selectAgent(agentID) }
            }
        case .directory:
            let accessible = controller.selectedDevice.map { controller.workspace.isDeviceAccessible($0) } ?? false
            NewSessionDirectorySheet(
                currentChoice: controller.directoryChoice,
                recentProjects: controller.availableProjects,
                canBrowse: accessible,
                onSelect: { choice in
                    Task { await controller.selectDirectory(choice) }
                },
                onBrowse: {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
                        controller.activeSheet = .directoryBrowser
                    }
                },
                onCustomPath: {
                    customPathText = controller.directoryChoice.rpcCwd ?? ""
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
                        showsCustomPathAlert = true
                    }
                }
            )
        case .directoryBrowser:
            directoryBrowserSheet
        case .model:
            modelSheet
        case .deviceFilePicker:
            if !controller.selectedDeviceID.isEmpty {
                DeviceFilePickerSheet(
                    tunnels: controller.workspace.kernel.tunnels,
                    deviceID: controller.selectedDeviceID,
                    initialPath: controller.directoryChoice.browseSeedPath
                ) { path, filename, sizeBytes in
                    controller.draft.attachments.append(
                        DraftAttachment(workspacePath: path, filename: filename, sizeBytes: sizeBytes)
                    )
                }
            }
        case .documentPicker:
            DocumentPickerView { urls in
                handleImportedFiles(urls)
            }
            .ignoresSafeArea()
        case .mentionFilePicker(let device, let cwd):
            DeviceFilePickerSheet(
                tunnels: controller.workspace.kernel.tunnels,
                deviceID: device.id,
                initialPath: cwd
            ) { path, filename, _ in
                let mention = ComposerMention.file(
                    path: path,
                    label: filename,
                    isDir: false,
                    deviceId: device.id,
                    deviceName: device.name,
                    deviceColor: device.color ?? controller.workspace.deviceInfos[device.id]?.settings.deviceColor,
                    deviceEncrypted: device.modeHint == "encrypted" || controller.workspace.isDevicePaired(device.id)
                )
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                    controller.editor.replaceActiveTrigger(with: mention)
                    controller.scheduleDraftPersist()
                }
            }
        case .previewAttachment(let att):
            DraftAttachmentPreviewSheet(
                attachment: att,
                onRemove: {
                    controller.draft.attachments.removeAll { $0.id == att.id }
                },
                onReplace: { converted in
                    if let idx = controller.draft.attachments.firstIndex(where: { $0.id == att.id }) {
                        controller.draft.attachments[idx] = converted
                    }
                }
            )
        }
    }

    private var directoryDisplayName: String {
        switch controller.directoryChoice {
        case .noProject:
            return "不选择项目"
        case .home:
            return "主目录"
        case .path(let cwd):
            if let matched = controller.availableProjects.first(where: { $0.cwd == cwd }) {
                return matched.name
            }
            return cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? cwd
        }
    }

    // MARK: - Placeholder & Centered Status Notices (1:1 with Web `new-conversation.tsx`)

    private var composerPlaceholderCandidates: [String] {
        if controller.isCreating {
            return ["正在开始对话…"]
        }
        guard let device = controller.selectedDevice else {
            return ["Agent…"]
        }
        if controller.workspace.isDeviceDowngraded(device) {
            return ["请确认更新信任后再连接…"]
        }
        if device.modeHint == "encrypted" && !controller.workspace.isDevicePaired(device.id) {
            return ["配对加密设备后即可开始…"]
        }
        if device.presence != "online" {
            return ["设备离线"]
        }
        return ComposerPlaceholderPolicy.readyCandidates(
            agentLabel: controller.selectedAgentDisplayName ?? "Agent"
        )
    }

    @ViewBuilder
    private var statusNoticeSection: some View {
        let noDevices = controller.workspace.devicesLoaded && controller.workspace.devices.isEmpty
        if noDevices {
            VStack(spacing: 6) {
                Text("没有已连接的设备")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.88))
                Text(controller.workspace.devicesError ?? "在电脑上打开桌面客户端或使用 CLI 登录后，即可在此发起对话。")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
                HStack(spacing: 14) {
                    Button("刷新设备") {
                        Task { await controller.workspace.refreshDevicesOnce() }
                    }
                    Button("打开侧边栏", action: onOpenSidebar)
                }
                .font(.footnote.weight(.medium))
                .padding(.top, 2)
            }
            .padding(.horizontal, 12)
        } else if let device = controller.selectedDevice {
            if controller.workspace.isDeviceDowngraded(device) {
                VStack(spacing: 10) {
                    Text("「\(device.name)」目前使用标准保护，但此应用仍要求端到端加密连接。请确认是否以标准保护重新连接。")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        controller.navigation.requestNormalModeFallbackPrompt(deviceID: device.id)
                    } label: {
                        HStack(spacing: 6) {
                            AppSymbol("exclamationmark.shield", size: 14)
                            Text("以标准保护重新连接")
                                .font(.footnote.weight(.semibold))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                        .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            } else if device.modeHint == "encrypted" && !controller.workspace.isDevicePaired(device.id) {
                VStack(spacing: 10) {
                    Text("这台设备开启了端到端加密，核对 8 位安全码后即可建立安全直连。")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                    Button {
                        controller.navigation.pairingDeviceTarget = device
                    } label: {
                        HStack(spacing: 6) {
                            AppSymbol("checkmark.shield", size: 14)
                            Text("配对 \(device.name)")
                                .font(.footnote.weight(.semibold))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                        .background(AppTheme.primaryControlBackground(colorScheme), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            } else if device.presence != "online" {
                Text("这台设备离线，需要在线才能开始对话。")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
            } else if let invError = controller.inventoryErrors[device.id] {
                VStack(spacing: 6) {
                    Text(invError)
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                    Button("重试") {
                        Task { await controller.loadInventory(deviceID: device.id) }
                    }
                    .font(.footnote.weight(.medium))
                }
            } else if !controller.loadingDevices.contains(device.id),
                      let agents = controller.inventories[device.id],
                      agents.isEmpty
            {
                VStack(spacing: 10) {
                    Text("这台设备没有上报可用的 Agent — 前往设备页安装或开启 Agent 后即可开始。")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                    Button {
                        controller.navigation.destination = .device(deviceID: device.id)
                    } label: {
                        Text("前往 \(device.name) 管理 Agent")
                            .font(.footnote.weight(.medium))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .overlay(
                                Capsule().strokeBorder(AppTheme.secondaryControlStroke(colorScheme), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
        }

        if let err = controller.errorMessage {
            Text(err)
                .font(.footnote)
                .foregroundStyle(.red)
                .multilineTextAlignment(.center)
        }
    }
}

// MARK: - Web-v3 Outlined Wireframe Capsule Chip (`CHIP` in `new-conversation.tsx`: `h-9 rounded-full border-border-strong bg-transparent px-3.5 text-sm font-normal`)

private struct WebCapsuleChip<Icon: View, Title: View>: View {
    let disabled: Bool
    @ViewBuilder let icon: Icon
    @ViewBuilder let title: Title

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 7) {
            icon
            title
                .font(.system(size: 14, weight: .regular))
                .foregroundStyle(AppTheme.primaryText(colorScheme))
                .lineLimit(1)
                .truncationMode(.tail)
            AppSymbol("chevron.down", size: 12)
                .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.60))
        }
        .padding(.horizontal, 14)
        .frame(height: 36)
        .overlay(
            Capsule()
                .strokeBorder(AppTheme.borderStrong(colorScheme), lineWidth: 1)
        )
        .opacity(disabled ? 0.45 : 1)
        .contentShape(Capsule())
    }
}

// MARK: - Centered Flow Wrap Layout (`flex flex-wrap items-center justify-center gap-2`)

private nonisolated struct CenteredFlowLayout: Layout {
    let horizontalSpacing: CGFloat
    let verticalSpacing: CGFloat

    private struct Row {
        var indices: [Int] = []
        var sizes: [CGSize] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        guard !subviews.isEmpty else { return [] }
        let safeMax = max(1, maxWidth)

        // Specialize 3-capsule launcher bar (`设备` · `Agent` · `工作目录`):
        // - If all 3 intrinsic capsules fit on 1 row, keep 1 centered row.
        // - Otherwise arrange strictly into 2 centered rows (`[Device, Agent]` on row 1, `[Directory]` on row 2),
        //   clamping widths proportionally only when an extra-long device name would exceed `safeMax`, so they
        //   NEVER spill into 3 stacked rows.
        if subviews.count == 3 {
            let s0 = subviews[0].sizeThatFits(.unspecified)
            let s1 = subviews[1].sizeThatFits(.unspecified)
            let s2 = subviews[2].sizeThatFits(.unspecified)

            let singleRowWidth = s0.width + horizontalSpacing + s1.width + horizontalSpacing + s2.width
            if singleRowWidth <= safeMax {
                let h = max(s0.height, max(s1.height, s2.height))
                return [Row(indices: [0, 1, 2], sizes: [s0, s1, s2], width: singleRowWidth, height: h)]
            }

            let pairBudget = max(1, safeMax - horizontalSpacing)
            let finalS0: CGSize
            let finalS1: CGSize
            if s0.width + s1.width <= pairBudget {
                finalS0 = s0
                finalS1 = s1
            } else {
                let w1 = min(s1.width, floor(pairBudget * 0.45))
                let w0 = max(1, min(s0.width, pairBudget - w1))
                finalS0 = subviews[0].sizeThatFits(ProposedViewSize(width: w0, height: nil))
                finalS1 = subviews[1].sizeThatFits(ProposedViewSize(width: w1, height: nil))
            }
            let row1 = Row(
                indices: [0, 1],
                sizes: [finalS0, finalS1],
                width: finalS0.width + horizontalSpacing + finalS1.width,
                height: max(finalS0.height, finalS1.height)
            )

            let finalS2 = s2.width <= safeMax
                ? s2
                : subviews[2].sizeThatFits(ProposedViewSize(width: safeMax, height: nil))
            let row2 = Row(indices: [2], sizes: [finalS2], width: finalS2.width, height: finalS2.height)
            return [row1, row2]
        }

        var rows: [Row] = []
        var current = Row()

        for (index, subview) in subviews.enumerated() {
            let natural = subview.sizeThatFits(.unspecified)
            let size = natural.width <= safeMax
                ? natural
                : subview.sizeThatFits(ProposedViewSize(width: safeMax, height: nil))
            let addedWidth = current.indices.isEmpty ? size.width : (horizontalSpacing + size.width)
            if !current.indices.isEmpty && (current.width + addedWidth > safeMax) {
                rows.append(current)
                current = Row(indices: [index], sizes: [size], width: size.width, height: size.height)
            } else {
                current.indices.append(index)
                current.sizes.append(size)
                current.width += addedWidth
                current.height = max(current.height, size.height)
            }
        }
        if !current.indices.isEmpty {
            rows.append(current)
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.replacingUnspecifiedDimensions().width
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let totalHeight = rows.enumerated().reduce(CGFloat(0)) { acc, item in
            acc + item.element.height + (item.offset > 0 ? verticalSpacing : 0)
        }
        return CGSize(width: maxWidth, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            var x = bounds.minX + max(0, (bounds.width - row.width) / 2)
            for (idx, subIdx) in row.indices.enumerated() {
                let size = row.sizes[idx]
                let itemY = y + (row.height - size.height) / 2
                subviews[subIdx].place(
                    at: CGPoint(x: x, y: itemY),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: size.width, height: size.height)
                )
                x += size.width + horizontalSpacing
            }
            y += row.height + verticalSpacing
        }
    }
}

private nonisolated struct NewSessionVerticalCenterLayout: Layout {
    let viewportHeight: CGFloat
    let verticalBias: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        guard let first = subviews.first else { return CGSize(width: width, height: viewportHeight) }
        let contentSize = first.sizeThatFits(ProposedViewSize(width: width, height: nil))
        let top = max(12, (viewportHeight - contentSize.height) * verticalBias)
        return CGSize(width: width, height: max(viewportHeight, top + contentSize.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let first = subviews.first else { return }
        let childProposal = ProposedViewSize(width: bounds.width, height: nil)
        let contentSize = first.sizeThatFits(childProposal)
        let top = max(12, (viewportHeight - contentSize.height) * verticalBias)
        first.place(
            at: CGPoint(x: bounds.minX, y: bounds.minY + top),
            anchor: .topLeading,
            proposal: childProposal
        )
    }
}

// MARK: - Native Device Directory Browser (`aa.v3.Device/fs_list`)

struct DeviceDirectoryBrowserSheet: View {
    let tunnels: DeviceTunnelPool
    let device: ListDevicesResponseDeviceRecord
    let initialPath: String
    let onSelectDirectory: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var currentPath: String = "."
    @State private var parentPath: String?
    @State private var entries: [FsEntry] = []
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var showsNewFolderAlert = false
    @State private var newFolderName = ""
    @State private var isCreatingFolder = false
    @State private var createErrorMessage: String?

    private var isWindowsDrivesRoot: Bool {
        currentPath == "/" && entries.contains { entry in
            entry.name.hasSuffix(":\\") || entry.name.hasSuffix(":/")
        }
    }

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section {
                    HStack(spacing: 8) {
                        AppSymbol("folder.fill", size: 16)
                            .foregroundStyle(.secondary)
                        Text(currentPath)
                            .font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                    }
                    if let parentPath {
                        Button("返回上级目录", appSymbol: "arrow.uturn.backward") {
                            Task { await load(path: parentPath) }
                        }
                    }
                    Button("新建文件夹", appSymbol: "folder.badge.plus") {
                        newFolderName = ""
                        createErrorMessage = nil
                        showsNewFolderAlert = true
                    }
                    .disabled(isLoading || isCreatingFolder || currentPath.isEmpty || isWindowsDrivesRoot)
                    if let createErrorMessage {
                        Text(createErrorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section("子目录") {
                    if isLoading {
                        HStack(spacing: 8) {
                            WebSpinner(size: 15)
                            Text("正在读取目录…")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    } else if let errorMessage {
                        Text(errorMessage).font(.footnote).foregroundStyle(.red)
                        Button("重试") { Task { await load(path: currentPath) } }
                    } else {
                        let dirs = entries.filter { $0.kind == "dir" || $0.kind == "directory" }
                        if dirs.isEmpty {
                            Text("当前目录下没有子文件夹")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        ForEach(dirs, id: \.name) { dir in
                            Button {
                                let next = dir.path.isEmpty ? joinPath(base: currentPath, child: dir.name) : dir.path
                                Task { await load(path: next) }
                            } label: {
                                HStack(spacing: 10) {
                                    AppSymbol("folder", size: 18)
                                    Text(dir.name)
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    AppSymbol("chevron.right", size: 14)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .navigationTitle(device.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetEditorToolbar(
                    saveTitle: "选择此目录",
                    isWorking: isLoading || isCreatingFolder,
                    saveDisabled: isLoading || isCreatingFolder || currentPath.isEmpty || isWindowsDrivesRoot,
                    onCancel: { dismiss() },
                    onSave: {
                        onSelectDirectory(currentPath)
                        dismiss()
                    }
                )
            }
            .alert("新建文件夹", isPresented: $showsNewFolderAlert) {
                TextField("文件夹名称", text: $newFolderName)
                Button("取消", role: .cancel) {
                    newFolderName = ""
                }
                Button("创建") {
                    Task { await createFolder() }
                }
            } message: {
                Text("在 \(currentPath) 中创建子文件夹")
            }
            .task {
                let seed = initialPath.trimmingCharacters(in: .whitespacesAndNewlines)
                await load(path: seed.isEmpty ? "." : seed)
            }
        }
        .appSheetPresentation(.expanded)
    }

    private func isWindowsStylePath(_ path: String) -> Bool {
        if path.contains("\\") { return true }
        let chars = Array(path)
        return chars.count >= 2 && chars[0].isLetter && chars[1] == ":"
    }

    private func joinPath(base: String, child: String) -> String {
        if isWindowsStylePath(base) {
            var trimmed = base
            while trimmed.hasSuffix("\\") || trimmed.hasSuffix("/") {
                trimmed.removeLast()
            }
            return "\(trimmed)\\\(child)"
        }
        if base == "/" { return "/\(child)" }
        if base.hasSuffix("/") { return "\(base)\(child)" }
        return "\(base)/\(child)"
    }

    private func createFolder() async {
        let name = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        if name == "." || name == ".." || name.contains("/") || name.contains("\\") {
            createErrorMessage = "文件夹名称不能包含斜杠，也不能是 . 或 .."
            return
        }
        isCreatingFolder = true
        createErrorMessage = nil
        defer { isCreatingFolder = false }
        let targetPath = joinPath(base: currentPath, child: name)
        do {
            let created = try await tunnels.withDeviceClient(for: device.id, preDispatchOnly: true) { client in
                try await client.fsMkdir(dirPath: targetPath, recursive: false)
            }
            newFolderName = ""
            await load(path: created.path)
        } catch {
            let desc = error.localizedDescription
            let lower = desc.lowercased()
            if lower.contains("method_not_found") || lower.contains("unimplemented") {
                createErrorMessage = "这台电脑上的 Agents Anywhere 版本较旧，更新后即可新建文件夹"
            } else if lower.contains("already_exists") {
                createErrorMessage = "当前位置已存在同名文件或文件夹"
            } else {
                createErrorMessage = desc
            }
        }
    }

    private func load(path: String) async {
        isLoading = true
        errorMessage = nil
        createErrorMessage = nil
        defer { isLoading = false }
        do {
            let res = try await tunnels.withDeviceClient(for: device.id) { client in
                try await client.fsList(dirPath: path, showHidden: false)
            }
            currentPath = res.path
            parentPath = res.parent
            entries = res.entries
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
