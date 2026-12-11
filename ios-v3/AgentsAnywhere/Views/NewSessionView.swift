// Web-v3-aligned native `NewSessionView` (`web-v3/components/workbench/new-conversation.tsx`):
// - Centered `新对话` title + subtitle + three Web-v3 capsule chips (`设备` · `Agent` · `工作目录`)
//   using native iOS anchored `Menu`s, 8-color semantic `DeviceStatusIconView`, and `SessionAgentIcon`.
// - Persists `lastStart` (last used device, per-device agent, per-device directory choice, and per-agent selections).
// - Supports both composer placements (`AppModel.newSessionComposerPlacement`):
//     1. `.centered` ("跟随内容居中" — Web-v3 2-row Liquid Glass card composer right below the 3 capsules,
//        with inline quick selection pills for model / reasoning and automatic keyboard-aware upward shift)
//     2. `.bottom`   ("固定在底部" — capsules centered in the upper canvas, `ChatComposer` docked in the
//        bottom thumb zone matching active `Conversation` coordinates).

import AAClientCore
import MeshCall
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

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
}

private enum NewSessionLastStartStore {
    private static let defaultsKey = "aa.v3.newSession.lastStart"

    static func load() -> NewSessionLastStartRecord {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let decoded = try? JSONDecoder().decode(NewSessionLastStartRecord.self, from: data)
        else {
            return NewSessionLastStartRecord()
        }
        return decoded
    }

    static func save(_ record: NewSessionLastStartRecord) {
        guard let data = try? JSONEncoder().encode(record) else { return }
        UserDefaults.standard.set(data, forKey: defaultsKey)
    }
}

@MainActor
@Observable
final class NewSessionController {
    let appModel: AppModel

    var selectedDeviceID: String = ""
    var selectedAgentID: String = ""
    var directoryChoice: NewSessionDirectoryChoice = .noProject

    var inventories: [String: [AAPAgentDescriptor]] = [:]
    var loadingDevices: Set<String> = []
    var inventoryErrors: [String: String] = [:]

    var contextSelections: [AAPSelection] = []
    var draftSelectionValues: [String: JSONValue] = [:]
    var isInspecting = false
    var isCreating = false
    var errorMessage: String?

    let draft = ComposerDraft()
    let editor = ComposerEditorController()

    var showsDirectoryBrowser = false
    var showsOptionsSheet = false

    private var lastStart = NewSessionLastStartStore.load()

    init(appModel: AppModel) {
        self.appModel = appModel
    }

    var workspaceCwd: String {
        directoryChoice.rpcCwd ?? ""
    }

    var selectedDevice: ListDevicesResponseDeviceRecord? {
        appModel.devices.first { $0.id == selectedDeviceID }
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
        (appModel.deviceProjects[selectedDeviceID] ?? []).filter { !$0.archived }
    }

    var canCreate: Bool {
        guard let device = selectedDevice,
              appModel.isDeviceAccessible(device),
              !selectedAgentID.isEmpty,
              !isCreating
        else { return false }
        return true
    }

    var resolvedSelections: [AAPSelection] {
        contextSelections.map { sel in
            var copy = sel
            if let override = draftSelectionValues[sel.id] {
                copy.value = override
            }
            return copy
        }
    }

    func applyPreset(deviceID: String?, agentID: String?, cwd: String?) async {
        let devices = appModel.devices
        if let deviceID, !deviceID.isEmpty, devices.contains(where: { $0.id == deviceID }) {
            selectedDeviceID = deviceID
        } else if selectedDeviceID.isEmpty || !devices.contains(where: { $0.id == selectedDeviceID }) {
            let rememberedOnline = lastStart.deviceID.flatMap { remID in
                devices.first(where: { $0.id == remID && $0.presence == "online" })?.id
            }
            let firstAccessibleOnline = devices.first(where: { appModel.isDeviceAccessible($0) })?.id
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
        }

        if !selectedDeviceID.isEmpty {
            await loadInventory(deviceID: selectedDeviceID)
        }
    }

    func loadInventory(deviceID: String) async {
        guard !deviceID.isEmpty, !loadingDevices.contains(deviceID) else { return }
        guard let device = appModel.devices.first(where: { $0.id == deviceID }),
              appModel.isDeviceAccessible(device)
        else { return }

        loadingDevices.insert(deviceID)
        inventoryErrors.removeValue(forKey: deviceID)
        defer { loadingDevices.remove(deviceID) }

        do {
            async let agentsCall = appModel.tunnels.aapAgents(for: deviceID).getAgents()
            async let projectsRefresh: Void = appModel.refreshDeviceProjects(deviceID: deviceID)
            let (agents, _) = try await (agentsCall, projectsRefresh)
            inventories[deviceID] = agents

            if deviceID == selectedDeviceID {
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
                await refreshInspectContext()
            }
        } catch {
            inventoryErrors[deviceID] = error.localizedDescription
        }
    }

    func selectDevice(_ deviceID: String) async {
        guard selectedDeviceID != deviceID else { return }
        selectedDeviceID = deviceID
        errorMessage = nil
        draftSelectionValues.removeAll()
        contextSelections = []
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
        draftSelectionValues.removeAll()
        rememberCurrentSelection()
        await refreshInspectContext()
    }

    func selectDirectory(_ choice: NewSessionDirectoryChoice) async {
        directoryChoice = choice
        errorMessage = nil
        rememberCurrentSelection()
        await refreshInspectContext()
    }

    func setDraftSelection(id: String, value: JSONValue) {
        draftSelectionValues[id] = value
        Task { await refreshInspectContext() }
    }

    private func rememberCurrentSelection() {
        guard !selectedDeviceID.isEmpty else { return }
        lastStart.deviceID = selectedDeviceID
        if !selectedAgentID.isEmpty {
            lastStart.agentByDevice[selectedDeviceID] = selectedAgentID
        }
        lastStart.directoryByDevice[selectedDeviceID] = directoryChoice.serializedValue
        NewSessionLastStartStore.save(lastStart)
    }

    func refreshInspectContext() async {
        guard !selectedDeviceID.isEmpty,
              !selectedAgentID.isEmpty,
              let device = selectedDevice,
              appModel.isDeviceAccessible(device)
        else {
            contextSelections = []
            return
        }
        isInspecting = true
        defer { isInspecting = false }
        do {
            let client = try await appModel.tunnels.aapAgents(for: selectedDeviceID)
            let resp = try await client.inspectContext(
                agent: selectedAgentID,
                cwd: directoryChoice.rpcCwd,
                draftSelections: draftSelectionValues.isEmpty ? nil : draftSelectionValues
            )
            contextSelections = resp.selections
        } catch {
            // Optional context prefill failure never blocks session creation.
        }
    }

    func submitCreate() async {
        guard canCreate else { return }
        guard let committed = await editor.committedTextForSend() else { return }
        let trimmed = committed.trimmingCharacters(in: .whitespacesAndNewlines)
        let pendingAttachments = draft.attachments
        guard !trimmed.isEmpty || !pendingAttachments.isEmpty else { return }

        isCreating = true
        errorMessage = nil
        defer { isCreating = false }

        do {
            let targetCwd = directoryChoice.rpcCwd
            var parts: [AAPContentPart] = []

            if !pendingAttachments.isEmpty {
                let uploader = AttachmentTransferService(auth: appModel.auth, tunnels: appModel.tunnels)
                for att in pendingAttachments {
                    let uploaded = try await uploader.upload(
                        AttachmentUploadInput(filename: att.filename, mimeType: att.mimeType, data: att.data),
                        to: selectedDeviceID,
                        sessionID: nil,
                        cwd: targetCwd
                    )
                    parts.append(uploaded.toAAPContentPart())
                }
            }
            if !trimmed.isEmpty {
                parts.append(.text(trimmed))
            }

            let sessions = try await appModel.tunnels.aapSessions(for: selectedDeviceID)
            let created = try await sessions.create(
                agent: selectedAgentID,
                cwd: targetCwd,
                selections: draftSelectionValues.isEmpty ? nil : draftSelectionValues,
                initialSendParts: parts.isEmpty ? nil : parts
            )
            rememberCurrentSelection()
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            draft.clear()
            appModel.destination = .conversation(deviceID: selectedDeviceID, sessionID: created.session.id)
            appModel.refreshSessionLists()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct NewSessionView: View {
    @Bindable var controller: NewSessionController
    let onOpenSidebar: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var showsCustomPathAlert = false
    @State private var customPathText = ""
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22

    private enum PickerKind { case photos, files }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    private var placement: NewSessionComposerPlacement {
        controller.appModel.newSessionComposerPlacement
    }

    var body: some View {
        mainCanvas
            .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
            .onAppear {
                #if DEBUG
                if ProcessInfo.processInfo.environment["AA_DEBUG_FOCUS_NEW_COMPOSER"] == "1" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
                        controller.draft.isFocused = true
                    }
                }
                #endif
            }
            .task(id: controller.appModel.devices.map(\.id)) {
                await bootstrapSelectionIfNeeded()
            }
            .sheet(isPresented: $controller.showsDirectoryBrowser) {
                directoryBrowserSheet
            }
            .sheet(isPresented: $controller.showsOptionsSheet) {
                optionsSheet
            }
            .alert("输入路径", isPresented: $showsCustomPathAlert) {
                TextField("~/code/project", text: $customPathText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("取消", role: .cancel) {}
                Button("确定") {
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
            .fileImporter(
                isPresented: Binding(get: { pickerKind == .files }, set: { if !$0 { pickerKind = nil } }),
                allowedContentTypes: [.item],
                allowsMultipleSelection: true,
                onCompletion: handleImportedFiles
            )
            .onChange(of: pickedPhotos) { _, items in
                handlePickedPhotos(items)
            }
    }

    private var mainCanvas: some View {
        GeometryReader { geometry in
            let topReserved: CGFloat = 56
            let availableHeight = max(240, geometry.size.height - topReserved - (placement == .bottom ? 16 : 24))

            ScrollView {
                NewSessionVerticalCenterLayout(
                    viewportHeight: availableHeight,
                    verticalBias: placement == .centered ? 0.44 : 0.46
                ) {
                    centeredLauncherStack(viewportHeight: geometry.size.height)
                }
                .padding(.top, topReserved)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await controller.appModel.refreshDevicesOnce()
                if !controller.selectedDeviceID.isEmpty {
                    await controller.loadInventory(deviceID: controller.selectedDeviceID)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bottomComposerInset(viewportHeight: geometry.size.height)
            }
        }
    }

    private func centeredLauncherStack(viewportHeight: CGFloat) -> some View {
        VStack(spacing: 22) {
            headerSection

            capsuleBar

            if placement == .bottom, !controller.resolvedSelections.isEmpty {
                inlineSelectionPills
            }

            statusNoticeSection

            if placement == .centered {
                CenteredNewSessionComposerCard(
                    controller: controller,
                    placeholder: composerPlaceholder,
                    maximumEditorHeight: min(148, max(76, viewportHeight * 0.24)),
                    onSend: { Task { await controller.submitCreate() } },
                    onOpenOptions: {
                        controller.editor.finishEditing()
                        controller.showsOptionsSheet = true
                    }
                )
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 20)
        .frame(maxWidth: 680)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func bottomComposerInset(viewportHeight: CGFloat) -> some View {
        if placement == .bottom {
            ChatComposer(
                draft: controller.draft,
                editor: controller.editor,
                isStreaming: false,
                isSending: controller.isCreating,
                isUploading: false,
                canSend: controller.canCreate,
                canSteer: false,
                placeholder: composerPlaceholder,
                maximumEditorHeight: min(160, max(72, viewportHeight * 0.30)),
                controls: controls,
                onSend: { _ in Task { await controller.submitCreate() } },
                onStop: {},
                onOpenOptions: {
                    controller.editor.finishEditing()
                    controller.showsOptionsSheet = true
                }
            )
            .frame(maxWidth: ChatControlMetrics.maximumContentWidth)
            .frame(maxWidth: .infinity)
        }
    }

    private func bootstrapSelectionIfNeeded() async {
        if controller.selectedDeviceID.isEmpty || !controller.appModel.devices.contains(where: { $0.id == controller.selectedDeviceID }) {
            if !controller.appModel.devices.isEmpty {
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
                model: controller.appModel,
                device: device,
                initialPath: controller.directoryChoice.browseSeedPath
            ) { chosenPath in
                Task { await controller.selectDirectory(.fromPresetCwd(chosenPath)) }
            }
        }
    }

    private var optionsSheet: some View {
        ComposerOptionsSheet(
            selections: controller.resolvedSelections,
            usage: nil,
            onPhotos: {
                controller.showsOptionsSheet = false
                pickerKind = .photos
            },
            onFiles: {
                controller.showsOptionsSheet = false
                pickerKind = .files
            },
            onSelectOption: { id, val in
                controller.setDraftSelection(id: id, value: val)
            }
        )
    }

    private func handleImportedFiles(_ result: Result<[URL], any Error>) {
        if case .success(let urls) = result {
            for url in urls {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                if let data = try? Data(contentsOf: url) {
                    controller.draft.attachments.append(
                        DraftAttachment(filename: url.lastPathComponent, mimeType: nil, data: data)
                    )
                }
            }
        }
    }

    private func handlePickedPhotos(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        let captured = items
        pickedPhotos = []
        Task {
            for (index, item) in captured.enumerated() {
                if let data = try? await item.loadTransferable(type: Data.self) {
                    controller.draft.attachments.append(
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

    // MARK: - Web-v3 Header & Three Capsule Chips

    private var headerSection: some View {
        VStack(spacing: 8) {
            Text("新对话")
                .font(.system(size: 26, weight: .semibold))
                .tracking(-0.3)
                .foregroundStyle(AppTheme.primaryText(colorScheme))

            Text("选好设备、Agent 和工作目录，然后写下第一条消息。")
                .font(.subheadline)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 8)
    }

    private var sortedDevices: [ListDevicesResponseDeviceRecord] {
        controller.appModel.devices.sorted { lhs, rhs in
            let lo = lhs.presence == "online" ? 0 : 1
            let ro = rhs.presence == "online" ? 0 : 1
            if lo != ro { return lo < ro }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    private var isDevicesBootstrapping: Bool {
        !controller.appModel.devicesLoaded && controller.appModel.devices.isEmpty && controller.appModel.devicesError == nil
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
        Menu {
            Section("设备") {
                ForEach(sortedDevices, id: \.id) { device in
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await controller.selectDevice(device.id) }
                    } label: {
                        HStack {
                            Text("\(device.name)（\(deviceMenuStatusLabel(device))）")
                            if device.id == controller.selectedDeviceID {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
        } label: {
            WebCapsuleChip(disabled: sortedDevices.isEmpty) {
                if isDevicesBootstrapping {
                    ProgressView().controlSize(.mini)
                } else if let device = controller.selectedDevice {
                    DeviceStatusIconView(
                        device: device,
                        isPaired: controller.appModel.isDevicePaired(device.id),
                        isDowngradeProblem: controller.appModel.isDeviceDowngraded(device)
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
        return Menu {
            Section("Agent") {
                ForEach(agents) { agent in
                    let label = SessionAgentIcon.displayName(for: agent.id, fallback: agent.title)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await controller.selectAgent(agent.id) }
                    } label: {
                        HStack {
                            Text(label)
                            if agent.id == controller.selectedAgentID {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
        } label: {
            WebCapsuleChip(disabled: disabled) {
                if isLoadingAgents {
                    ProgressView().controlSize(.mini)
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
        let noDevices = controller.appModel.devicesLoaded && controller.appModel.devices.isEmpty
        let deviceOnline = controller.selectedDevice?.presence == "online"
        let disabled = noDevices || !deviceOnline
        let accessible = controller.selectedDevice.map { controller.appModel.isDeviceAccessible($0) } ?? false

        return Menu {
            Section {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await controller.selectDirectory(.noProject) }
                } label: {
                    HStack {
                        Text("不选择项目（临时对话）")
                        if controller.directoryChoice == .noProject {
                            Image(systemName: "checkmark")
                        }
                    }
                }

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await controller.selectDirectory(.home) }
                } label: {
                    HStack {
                        Text("主目录 (~)")
                        if controller.directoryChoice == .home {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }

            if !controller.availableProjects.isEmpty {
                Section("最近的项目") {
                    ForEach(controller.availableProjects, id: \.id) { project in
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task { await controller.selectDirectory(.path(project.cwd)) }
                        } label: {
                            HStack {
                                Text(project.name)
                                if controller.directoryChoice == .path(project.cwd) {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                }
            }

            Section {
                Button {
                    controller.editor.finishEditing()
                    controller.showsDirectoryBrowser = true
                } label: {
                    Label("浏览文件夹…", systemImage: "folder")
                }
                .disabled(!accessible)

                Button {
                    customPathText = controller.directoryChoice.rpcCwd ?? ""
                    showsCustomPathAlert = true
                } label: {
                    Label("输入路径…", systemImage: "terminal")
                }
            }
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
        .accessibilityLabel("目录")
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

    private func deviceMenuStatusLabel(_ device: ListDevicesResponseDeviceRecord) -> String {
        if device.presence != "online" { return "离线" }
        if device.modeHint == "encrypted" {
            return controller.appModel.isDevicePaired(device.id) ? "在线 · 已加密" : "在线 · 待配对"
        }
        return "在线"
    }

    // MARK: - Inline Quick Selection Pills (for `.bottom` mode)

    private var inlineSelectionPills: some View {
        CenteredFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
            ForEach(controller.resolvedSelections, id: \.id) { sel in
                QuickSelectionChip(selection: sel) { value in
                    controller.setDraftSelection(id: sel.id, value: value)
                }
            }
        }
    }

    // MARK: - Placeholder & Centered Status Notices (1:1 with Web `new-conversation.tsx`)

    private var composerPlaceholder: String {
        if controller.isCreating {
            return "正在开始对话…"
        }
        guard let device = controller.selectedDevice else {
            return "告诉 Agent 该做什么…"
        }
        if device.modeHint == "encrypted" && !controller.appModel.isDevicePaired(device.id) {
            return "配对这台加密设备后即可开始对话…"
        }
        if device.presence != "online" {
            return "设备离线，上线后即可开始对话…"
        }
        let agentLabel = controller.selectedAgentDisplayName ?? "Agent"
        return "告诉 \(agentLabel) 该做什么…"
    }

    @ViewBuilder
    private var statusNoticeSection: some View {
        let noDevices = controller.appModel.devicesLoaded && controller.appModel.devices.isEmpty
        if noDevices {
            VStack(spacing: 6) {
                Text("没有已连接的设备")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.88))
                Text(controller.appModel.devicesError ?? "在电脑上打开桌面客户端或使用 CLI 登录后，即可在此发起对话。")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
                HStack(spacing: 14) {
                    Button("刷新设备") {
                        Task { await controller.appModel.refreshDevicesOnce() }
                    }
                    Button("打开侧边栏", action: onOpenSidebar)
                }
                .font(.footnote.weight(.medium))
                .padding(.top, 2)
            }
            .padding(.horizontal, 12)
        } else if let device = controller.selectedDevice {
            if device.modeHint == "encrypted" && !controller.appModel.isDevicePaired(device.id) {
                VStack(spacing: 10) {
                    Text("这台设备开启了端到端加密，核对 8 位安全码后即可建立安全直连。")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                    Button {
                        controller.appModel.pairingDeviceTarget = device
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
                        controller.appModel.destination = .device(deviceID: device.id)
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

// MARK: - Web-v3 Outlined Capsule Chip (`CHIP` in `new-conversation.tsx`: `h-9 rounded-full border-border-strong bg-transparent px-3.5 text-sm font-normal`)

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

// MARK: - Quick Inline Selection Chip (Model / Mode / Reasoning Toggle)

private struct QuickSelectionChip: View {
    let selection: AAPSelection
    let onSelect: (JSONValue) -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var currentStringValue: String {
        selection.stringValue ?? selection.values?.first ?? ""
    }

    private var shortDisplayValue: String {
        if let matched = selection.options?.first(where: { $0.value == currentStringValue }) {
            return matched.shortLabel ?? matched.label
        }
        return currentStringValue.isEmpty ? selection.label : currentStringValue
    }

    var body: some View {
        if selection.kind == "toggle" {
            let active = selection.boolValue ?? false
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onSelect(.bool(!active))
            } label: {
                HStack(spacing: 5) {
                    AppSymbol(ComposerOptionsSheet.icon(for: selection.role), size: 12)
                    Text(selection.label)
                        .font(.footnote.weight(active ? .medium : .regular))
                        .lineLimit(1)
                }
                .foregroundStyle(active ? AppTheme.primaryText(colorScheme) : AppTheme.mutedForeground(colorScheme))
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(
                    active ? AppTheme.secondaryFill(colorScheme) : Color.clear,
                    in: Capsule()
                )
            }
            .buttonStyle(.plain)
            .disabled(selection.disabled == true)
        } else {
            let options = selection.options ?? []
            Menu {
                Section(selection.label) {
                    ForEach(options, id: \.value) { opt in
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onSelect(.string(opt.value))
                        } label: {
                            HStack {
                                Text(opt.label)
                                if opt.value == currentStringValue {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(shortDisplayValue)
                        .font(.footnote)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                    AppSymbol("chevron.down", size: 11)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme).opacity(0.75))
                }
                .padding(.horizontal, 9)
                .frame(height: 28)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .tint(AppTheme.primaryText(colorScheme))
            .disabled(selection.disabled == true || options.isEmpty)
        }
    }
}

// MARK: - Web-v3 Centered 2-Row Card Composer (`.centered` placement)

private struct CenteredNewSessionComposerCard: View {
    @Bindable var controller: NewSessionController
    let placeholder: String
    let maximumEditorHeight: CGFloat
    let onSend: () -> Void
    let onOpenOptions: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var sendEnabled: Bool {
        !controller.isCreating && controller.canCreate && controller.draft.canAttemptSend
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !controller.draft.attachments.isEmpty {
                attachmentStrip
            }

            VStack(alignment: .leading, spacing: 6) {
                ZStack(alignment: .topLeading) {
                    if controller.draft.text.isEmpty {
                        Text(placeholder)
                            .font(.body)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .lineLimit(2)
                            .allowsHitTesting(false)
                    }
                    NativeComposerEditor(
                        draft: controller.draft,
                        controller: controller.editor,
                        maximumHeight: maximumEditorHeight,
                        onCommandSend: onSend
                    )
                }
                .frame(minHeight: 42, alignment: .topLeading)
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .contentShape(Rectangle())
                .onTapGesture {
                    controller.draft.isFocused = true
                }

                HStack(spacing: 6) {
                    Button(action: onOpenOptions) {
                        AppSymbol("plus", size: 19)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .frame(width: 36, height: 36)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(controller.isCreating)
                    .accessibilityLabel("附件与对话选项")

                    if !controller.resolvedSelections.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 4) {
                                ForEach(controller.resolvedSelections, id: \.id) { sel in
                                    QuickSelectionChip(selection: sel) { value in
                                        controller.setDraftSelection(id: sel.id, value: value)
                                    }
                                }
                            }
                        }
                    } else if controller.isInspecting {
                        ProgressView()
                            .controlSize(.mini)
                            .padding(.leading, 4)
                    } else {
                        Text(controller.selectedAgentDisplayName ?? "Agent")
                            .font(.footnote)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .lineLimit(1)
                            .padding(.leading, 2)
                    }

                    Spacer(minLength: 4)

                    Button(action: onSend) {
                        Group {
                            if controller.isCreating {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(AppTheme.primaryControlForeground(colorScheme))
                            } else {
                                AppSymbol("arrow.up", size: 17)
                                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            }
                        }
                        .frame(width: 34, height: 34)
                        .background(
                            AppTheme.primaryControlBackground(colorScheme).opacity(sendEnabled ? 1 : 0.38),
                            in: Circle()
                        )
                        .frame(width: 40, height: 40)
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!sendEnabled)
                    .accessibilityLabel("发送消息")
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
            }
            .background(
                colorScheme == .dark
                    ? Color(red: 0x0A / 255.0, green: 0x0A / 255.0, blue: 0x0A / 255.0)
                    : Color(red: 0xF7 / 255.0, green: 0xF7 / 255.0, blue: 0xF7 / 255.0),
                in: RoundedRectangle(cornerRadius: 24, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .strokeBorder(AppTheme.inputBorder(colorScheme), lineWidth: 1)
            )
        }
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(controller.draft.attachments) { att in
                    HStack(spacing: 6) {
                        if let thumbData = att.thumbnailData, let uiImg = UIImage(data: thumbData) {
                            Image(uiImage: uiImg)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 22, height: 22)
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        } else {
                            AppSymbol(AppFileSymbol.name(for: att.filename), size: 15)
                                .foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(att.filename)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                            Text(att.formattedSize)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Button {
                            controller.draft.attachments.removeAll { $0.id == att.id }
                        } label: {
                            AppSymbol("xmark", size: 13)
                                .foregroundStyle(.secondary)
                                .frame(width: 22, height: 22)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.leading, 10)
                    .padding(.trailing, 6)
                    .padding(.vertical, 5)
                    .glassEffect(.regular, in: .capsule)
                }
            }
            .padding(.horizontal, 2)
        }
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
    let model: AppModel
    let device: ListDevicesResponseDeviceRecord
    let initialPath: String
    let onSelectDirectory: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var currentPath: String = "."
    @State private var parentPath: String?
    @State private var entries: [FsEntry] = []
    @State private var isLoading = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            List {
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
                }

                Section("子目录") {
                    if isLoading {
                        ProgressView("正在读取目录…")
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
                                let next = joinPath(base: currentPath, child: dir.name)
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
                    isWorking: isLoading,
                    saveDisabled: isLoading || currentPath.isEmpty,
                    onCancel: { dismiss() },
                    onSave: {
                        onSelectDirectory(currentPath)
                        dismiss()
                    }
                )
            }
            .task {
                let seed = initialPath.trimmingCharacters(in: .whitespacesAndNewlines)
                await load(path: seed.isEmpty ? "." : seed)
            }
        }
        .appSheetPresentation(.expanded)
    }

    private func joinPath(base: String, child: String) -> String {
        if base == "/" { return "/\(child)" }
        if base.hasSuffix("/") { return "\(base)\(child)" }
        return "\(base)/\(child)"
    }

    private func load(path: String) async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let client = try await model.tunnels.deviceClient(for: device.id)
            let res = try await client.fsList(dirPath: path, showHidden: false)
            currentPath = res.path
            parentPath = res.parent
            entries = res.entries
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
