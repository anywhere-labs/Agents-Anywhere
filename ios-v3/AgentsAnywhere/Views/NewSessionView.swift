// V2's main-card `NewSessionView` + `NewSessionWelcomeView` + `SessionTargetSheet` + `ProjectSelectionSheet`,
// wired directly to v3 `aap.v1.Agents` (`get_agents`, `inspect_context`), `aa.v3.Device` (`list_projects`,
// `ensure_project`, `fs_list`), `AttachmentTransferService`, and `aap.v1.Sessions/create`.

import AAClientCore
import MeshCall
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
@Observable
final class NewSessionController {
    let appModel: AppModel

    var selectedDeviceID: String = ""
    var selectedAgentID: String = ""
    var workspaceCwd: String = ""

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

    // Triggers driven by native `UINavigationBar` trailing buttons on `EmbeddedWebPageViewController`
    var showsTargetSheet = false
    var showsWorkspaceSheet = false
    var showsDirectoryBrowser = false
    var showsOptionsSheet = false

    init(appModel: AppModel) {
        self.appModel = appModel
    }

    var selectedDevice: ListDevicesResponseDeviceRecord? {
        appModel.devices.first { $0.id == selectedDeviceID }
    }

    var selectedAgent: AAPAgentDescriptor? {
        inventories[selectedDeviceID]?.first { $0.id == selectedAgentID }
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
        if let deviceID, !deviceID.isEmpty {
            selectedDeviceID = deviceID
        } else if selectedDeviceID.isEmpty || !appModel.devices.contains(where: { $0.id == selectedDeviceID }) {
            selectedDeviceID = appModel.devices.first(where: { appModel.isDeviceAccessible($0) })?.id
                ?? appModel.devices.first?.id
                ?? ""
        }

        if let cwd {
            workspaceCwd = cwd
        }
        if let agentID, !agentID.isEmpty {
            selectedAgentID = agentID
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
                if selectedAgentID.isEmpty || !agents.contains(where: { $0.id == selectedAgentID }) {
                    selectedAgentID = agents.first(where: { $0.status == "ready" })?.id
                        ?? agents.first?.id
                        ?? ""
                }
                if workspaceCwd.isEmpty, let firstProj = availableProjects.first {
                    workspaceCwd = firstProj.cwd
                }
                await refreshInspectContext()
            }
        } catch {
            inventoryErrors[deviceID] = error.localizedDescription
        }
    }

    func selectTarget(deviceID: String, agentID: String) async {
        let deviceChanged = (selectedDeviceID != deviceID)
        selectedDeviceID = deviceID
        selectedAgentID = agentID
        draftSelectionValues.removeAll()
        if deviceChanged {
            workspaceCwd = (appModel.deviceProjects[deviceID]?.first(where: { !$0.archived })?.cwd) ?? ""
            await appModel.refreshDeviceProjects(deviceID: deviceID)
            if workspaceCwd.isEmpty {
                workspaceCwd = appModel.deviceProjects[deviceID]?.first(where: { !$0.archived })?.cwd ?? ""
            }
        }
        await refreshInspectContext()
    }

    func selectWorkspace(_ cwd: String) async {
        workspaceCwd = cwd
        await refreshInspectContext()
    }

    func setDraftSelection(id: String, value: JSONValue) {
        draftSelectionValues[id] = value
        Task { await refreshInspectContext() }
    }

    func refreshInspectContext() async {
        guard !selectedDeviceID.isEmpty, !selectedAgentID.isEmpty else {
            contextSelections = []
            return
        }
        isInspecting = true
        defer { isInspecting = false }
        do {
            let client = try await appModel.tunnels.aapAgents(for: selectedDeviceID)
            let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            let resp = try await client.inspectContext(
                agent: selectedAgentID,
                cwd: trimmedCwd.isEmpty ? nil : trimmedCwd,
                draftSelections: draftSelectionValues.isEmpty ? nil : draftSelectionValues
            )
            contextSelections = resp.selections
        } catch {
            // Optional prefill failure never blocks session creation.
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
            let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            var parts: [AAPContentPart] = []

            if !pendingAttachments.isEmpty {
                let uploader = AttachmentTransferService(auth: appModel.auth, tunnels: appModel.tunnels)
                for att in pendingAttachments {
                    let uploaded = try await uploader.upload(
                        AttachmentUploadInput(filename: att.filename, mimeType: att.mimeType, data: att.data),
                        to: selectedDeviceID,
                        sessionID: nil,
                        cwd: trimmedCwd.isEmpty ? nil : trimmedCwd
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
                cwd: trimmedCwd.isEmpty ? nil : trimmedCwd,
                selections: draftSelectionValues.isEmpty ? nil : draftSelectionValues,
                initialSendParts: parts.isEmpty ? nil : parts
            )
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

    @State private var pickerKind: PickerKind?
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @ScaledMetric(relativeTo: .body) private var bodyLineHeight: CGFloat = 22

    private enum PickerKind { case photos, files }
    private var controls: ChatControlMetrics { ChatControlMetrics(bodyLineHeight: bodyLineHeight) }

    var body: some View {
        GeometryReader { geometry in
            GeometryReader { viewport in
                ScrollView {
                    NewSessionContentLayout(viewportHeight: max(0, viewport.size.height - 48)) {
                        NewSessionWelcomeHeader(
                            deviceName: controller.selectedDevice?.name,
                            agentName: controller.selectedAgent.map { SessionAgentIcon.displayName(for: $0.id, fallback: $0.title) }
                                ?? (controller.selectedAgentID.isEmpty ? nil : SessionAgentIcon.displayName(for: controller.selectedAgentID)),
                            onChooseTarget: {
                                controller.draft.isFocused = false
                                controller.showsTargetSheet = true
                            }
                        )
                        statusNotice
                    }
                    .padding(.horizontal, 24)
                    .padding(.bottom, 24)
                    .padding(.top, 68)
                    .frame(maxWidth: 760)
                    .frame(maxWidth: .infinity)
                }
                .ignoresSafeArea(.container, edges: .top)
                .scrollDismissesKeyboard(.interactively)
                .scrollEdgeEffectStyle(.soft, for: .top)
                .refreshable {
                    if !controller.selectedDeviceID.isEmpty {
                        await controller.loadInventory(deviceID: controller.selectedDeviceID)
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(alignment: .leading, spacing: 0) {
                    workspaceButton
                        .padding(
                            .horizontal,
                            controller.draft.isExpanded
                                ? ChatControlMetrics.expandedHorizontalInset
                                : ChatControlMetrics.collapsedHorizontalInset
                        )
                        .padding(.leading, 6)
                        .padding(.bottom, 4)

                    ChatComposer(
                        draft: controller.draft,
                        editor: controller.editor,
                        isStreaming: false,
                        isSending: controller.isCreating,
                        isUploading: false,
                        canSend: controller.canCreate,
                        canSteer: false,
                        placeholder: composerPlaceholder,
                        maximumEditorHeight: min(160, max(72, geometry.size.height * 0.30)),
                        controls: controls,
                        onSend: { _ in Task { await controller.submitCreate() } },
                        onStop: {},
                        onOpenOptions: { controller.showsOptionsSheet = true }
                    )
                }
                .frame(maxWidth: ChatControlMetrics.maximumContentWidth)
                .frame(maxWidth: .infinity)
            }
        }
        .task(id: controller.appModel.devices.count) {
            if controller.selectedDeviceID.isEmpty, !controller.appModel.devices.isEmpty {
                await controller.applyPreset(deviceID: nil, agentID: nil, cwd: nil)
            }
        }
        .sheet(isPresented: $controller.showsTargetSheet) {
            NewSessionTargetSheet(controller: controller)
        }
        .sheet(isPresented: $controller.showsWorkspaceSheet) {
            NewSessionProjectSheet(controller: controller)
        }
        .sheet(isPresented: $controller.showsDirectoryBrowser) {
            if let device = controller.selectedDevice {
                DeviceDirectoryBrowserSheet(
                    model: controller.appModel,
                    device: device,
                    initialPath: controller.workspaceCwd
                ) { chosenPath in
                    Task { await controller.selectWorkspace(chosenPath) }
                }
            }
        }
        .sheet(isPresented: $controller.showsOptionsSheet) {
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
                        controller.draft.attachments.append(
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
    }

    private var composerPlaceholder: String {
        guard let device = controller.selectedDevice else { return "先选择一台可用设备…" }
        if device.modeHint == "encrypted" && !controller.appModel.isDevicePaired(device.id) {
            return "该设备开启了端到端加密，请先配对"
        }
        if device.presence != "online" {
            return "目标设备离线，暂时不能发送"
        }
        return "询问 Agents"
    }

    private var workspaceDisplayName: String {
        let cwd = controller.workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if let project = controller.availableProjects.first(where: { $0.cwd == cwd }) {
            return project.name
        }
        if cwd.isEmpty || cwd == "~" {
            return "默认目录"
        }
        return cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? cwd
    }

    private var workspaceButton: some View {
        Button {
            controller.showsWorkspaceSheet = true
        } label: {
            HStack(spacing: 6) {
                AppSymbol("folder", size: 14)
                    .foregroundStyle(.secondary)
                Text(workspaceDisplayName)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .layoutPriority(1)
                if !controller.workspaceCwd.isEmpty {
                    Text(controller.workspaceCwd)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                if controller.loadingDevices.contains(controller.selectedDeviceID) {
                    ProgressView().controlSize(.mini)
                } else {
                    AppSymbol("chevron.down", size: 12)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.top, 8)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(controller.selectedDevice == nil || controller.isCreating)
    }

    @ViewBuilder
    private var statusNotice: some View {
        VStack(alignment: .leading, spacing: 16) {
            if !controller.appModel.devicesLoaded && controller.appModel.devices.isEmpty {
                ProgressView("正在查找设备…")
            } else if controller.appModel.devices.isEmpty {
                noticeBlock(
                    title: "还没有可用设备",
                    detail: controller.appModel.devicesError ?? "从侧栏配对或添加电脑上的 Connector，连接后即可开始。",
                    icon: "desktopcomputer"
                )
                Button("打开侧栏", action: onOpenSidebar)
                    .font(.subheadline.weight(.medium))
            } else if let device = controller.selectedDevice {
                if device.modeHint == "encrypted" && !controller.appModel.isDevicePaired(device.id) {
                    noticeBlock(
                        title: "需要完成端到端加密配对",
                        detail: "这台设备要求 Noise_IK 端到端加密。核对 8 位配对校验码后即可建立安全直连。",
                        icon: "exclamationmark.shield"
                    )
                    AppGlassButton("开始配对 \(device.name)", systemImage: "checkmark.shield", style: .prominent, maxWidth: nil) {
                        controller.appModel.pairingDeviceTarget = device
                    }
                } else if device.presence != "online" {
                    noticeBlock(
                        title: "目标设备离线",
                        detail: "等待它重新连接，或点按上方标题选择其他在线设备。草稿会继续保留。",
                        icon: "bolt.horizontal.circle"
                    )
                } else if let invError = controller.inventoryErrors[device.id] {
                    noticeBlock(
                        title: "无法读取设备上的 Agent",
                        detail: invError,
                        icon: "exclamationmark.circle"
                    )
                    Button("重新加载") {
                        Task { await controller.loadInventory(deviceID: device.id) }
                    }
                    .font(.subheadline.weight(.medium))
                } else if !controller.loadingDevices.contains(device.id),
                          let agents = controller.inventories[device.id],
                          agents.isEmpty {
                    noticeBlock(
                        title: "这台设备尚未启用 Agent",
                        detail: "前往设备管理页启用 Claude Code、Codex 或自定义 Agent。",
                        icon: "sparkles"
                    )
                    Button("打开设备页") {
                        controller.appModel.destination = .device(deviceID: device.id)
                    }
                    .font(.subheadline.weight(.medium))
                }
            }

            if controller.isCreating {
                Label("正在创建会话…", appSymbol: "arrow.up.circle")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            if let err = controller.errorMessage {
                Text(err)
                    .font(.subheadline)
                    .foregroundStyle(.red)
            }
        }
        .multilineTextAlignment(.leading)
    }

    private func noticeBlock(title: String, detail: String, icon: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, appSymbol: icon)
                .font(.subheadline.weight(.medium))
            Text(detail)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }
}

// MARK: - V2 Centered Welcome Header (`sparkles` + 40pt Underlined Device + Underlined Agent)

private struct NewSessionWelcomeHeader: View {
    let deviceName: String?
    let agentName: String?
    let onChooseTarget: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize: CGFloat = 40
    @State private var promptVariant = WelcomeCopyVariant.allCases.randomElement() ?? .build

    private var resolvedDevice: String { deviceName ?? "选择设备" }
    private var resolvedAgent: String { agentName ?? "Agent" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            AppSymbol("sparkles", size: 28)
                .foregroundStyle(.primary)

            Button(action: onChooseTarget) {
                Text(resolvedDevice)
                    .underline()
                    .font(.system(size: titleSize, weight: .bold))
                    .foregroundStyle(.primary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .minimumScaleFactor(dynamicTypeSize.isAccessibilitySize ? 1 : 0.45)
            }
            .buttonStyle(.plain)
            .padding(.trailing, 24)
            .padding(.bottom, 4)
            .accessibilityAddTraits(.isHeader)
            .accessibilityHint("选择设备和 Agent")

            Button(action: onChooseTarget) {
                promptVariant.attributedText(agent: resolvedAgent)
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .lineLimit(2...)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .buttonStyle(.plain)
            .accessibilityHint("选择设备和 Agent")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private enum WelcomeCopyVariant: CaseIterable {
    case build, debug, nextStep, feature, review

    func attributedText(agent: String) -> Text {
        let underlinedAgent = Text(agent).underline().foregroundStyle(.primary)
        switch self {
        case .build: return Text("使用 \(underlinedAgent) 构建接下来的内容。")
        case .debug: return Text("使用 \(underlinedAgent) 排查一个问题。")
        case .nextStep: return Text("使用 \(underlinedAgent) 推进下一步。")
        case .feature: return Text("使用 \(underlinedAgent) 实现一个新功能。")
        case .review: return Text("使用 \(underlinedAgent) 审查最近的改动。")
        }
    }
}

private nonisolated struct NewSessionContentLayout: Layout {
    let viewportHeight: CGFloat
    private let spacing: CGFloat = 28

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        let childProposal = ProposedViewSize(width: width, height: nil)
        let welcome = subviews[0].sizeThatFits(childProposal)
        let status = subviews[1].sizeThatFits(childProposal)
        let top = max(0, (viewportHeight - welcome.height) / 2)
        let statusHeight = status.height > 0 ? spacing + status.height : 0
        return CGSize(width: width, height: max(viewportHeight, top + welcome.height + statusHeight))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let childProposal = ProposedViewSize(width: bounds.width, height: nil)
        let welcome = subviews[0].sizeThatFits(childProposal)
        let top = max(0, (viewportHeight - welcome.height) / 2)
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top), anchor: .topLeading, proposal: childProposal)
        subviews[1].place(
            at: CGPoint(x: bounds.minX, y: bounds.minY + top + welcome.height + spacing),
            anchor: .topLeading,
            proposal: childProposal
        )
    }
}

// MARK: - V2 `SessionTargetSheet` (Devices -> Agents)

private struct NewSessionTargetSheet: View {
    @Bindable var controller: NewSessionController
    @State private var expandedDeviceID: String?
    @Environment(\.dismiss) private var dismiss

    private var sortedDevices: [ListDevicesResponseDeviceRecord] {
        controller.appModel.devices.sorted { lhs, rhs in
            let lo = lhs.presence == "online" ? 0 : 1
            let ro = rhs.presence == "online" ? 0 : 1
            if lo != ro { return lo < ro }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if sortedDevices.isEmpty {
                    ContentUnavailableView("暂无设备", appSymbol: "desktopcomputer")
                }
                Section {
                    ForEach(sortedDevices, id: \.id) { device in
                        InlineSelectionGroup(
                            title: device.name,
                            detail: deviceDetail(device),
                            isSelected: controller.selectedDeviceID == device.id,
                            isExpanded: Binding(
                                get: { expandedDeviceID == device.id },
                                set: { expandedDeviceID = $0 ? device.id : nil }
                            )
                        ) {
                            agentsSection(for: device)
                        }
                        .task(id: "\(device.id):\(expandedDeviceID == device.id)") {
                            guard expandedDeviceID == device.id else { return }
                            await controller.loadInventory(deviceID: device.id)
                        }
                    }
                }
            }
            .navigationTitle("运行目标")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { SheetCloseToolbar { dismiss() } }
            .onAppear {
                if expandedDeviceID == nil {
                    expandedDeviceID = controller.selectedDeviceID.isEmpty ? sortedDevices.first?.id : controller.selectedDeviceID
                }
            }
        }
        .appSheetPresentation(.compact)
    }

    @ViewBuilder
    private func agentsSection(for device: ListDevicesResponseDeviceRecord) -> some View {
        if device.modeHint == "encrypted" && !controller.appModel.isDevicePaired(device.id) {
            Button("配对这台加密设备…", appSymbol: "checkmark.shield") {
                dismiss()
                controller.appModel.pairingDeviceTarget = device
            }
        } else if device.presence != "online" {
            Text("目标设备当前离线")
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else if controller.loadingDevices.contains(device.id) && controller.inventories[device.id] == nil {
            ProgressView("正在检查 Agent…")
        } else if let agents = controller.inventories[device.id] {
            if agents.isEmpty {
                Text("这台设备尚无已启用的 Agent。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            ForEach(agents) { agent in
                InlineSelectionButton(
                    title: SessionAgentIcon.displayName(for: agent.id, fallback: agent.title),
                    detail: agent.status == "ready" ? (agent.version ?? "已就绪") : (agent.errorMessage ?? agent.status),
                    leadingAgent: agent.id,
                    isSelected: controller.selectedDeviceID == device.id && controller.selectedAgentID == agent.id
                ) {
                    Task {
                        await controller.selectTarget(deviceID: device.id, agentID: agent.id)
                        dismiss()
                    }
                }
            }
        } else if let err = controller.inventoryErrors[device.id] {
            Text(err).font(.footnote).foregroundStyle(.secondary)
            Button("重新加载") {
                Task { await controller.loadInventory(deviceID: device.id) }
            }
        }
    }

    private func deviceDetail(_ device: ListDevicesResponseDeviceRecord) -> String {
        var parts: [String] = []
        parts.append(device.presence == "online" ? "在线" : "离线")
        if device.modeHint == "encrypted" {
            parts.append(controller.appModel.isDevicePaired(device.id) ? "端到端加密" : "待配对")
        }
        return parts.joined(separator: " · ")
    }
}

// MARK: - V2 `ProjectSelectionSheet`

private struct NewSessionProjectSheet: View {
    @Bindable var controller: NewSessionController
    @Environment(\.dismiss) private var dismiss
    @State private var customPathText = ""
    @State private var showsCustomInput = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Label(controller.selectedDevice?.name ?? "未选择设备", appSymbol: "desktopcomputer")
                }

                Section("这台设备上的项目") {
                    Button {
                        Task {
                            await controller.selectWorkspace("")
                            dismiss()
                        }
                    } label: {
                        HStack(spacing: 12) {
                            AppSymbol("house")
                            VStack(alignment: .leading, spacing: 4) {
                                Text("默认目录").foregroundStyle(.primary)
                                Text("由设备端 Connector 默认工作目录决定")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            if controller.workspaceCwd.isEmpty {
                                AppSymbol("checkmark")
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)

                    ForEach(controller.availableProjects, id: \.id) { project in
                        Button {
                            Task {
                                await controller.selectWorkspace(project.cwd)
                                dismiss()
                            }
                        } label: {
                            HStack(spacing: 12) {
                                AppSymbol("folder")
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(project.name)
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(.primary)
                                    Text(project.cwd)
                                        .font(.system(.footnote, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                                Spacer(minLength: 8)
                                if controller.workspaceCwd == project.cwd {
                                    AppSymbol("checkmark")
                                }
                            }
                            .padding(.vertical, 4)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }

                    Button("浏览设备文件系统…", appSymbol: "folder.fill") {
                        dismiss()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                            controller.showsDirectoryBrowser = true
                        }
                    }
                    .disabled(controller.selectedDevice.map { !controller.appModel.isDeviceAccessible($0) } ?? true)

                    Button("输入自定义目录…", appSymbol: "folder.badge.plus") {
                        customPathText = controller.workspaceCwd
                        showsCustomInput = true
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle("选择项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { SheetCloseToolbar { dismiss() } }
            .alert("输入工作目录", isPresented: $showsCustomInput) {
                TextField("/Users/name/code/repo", text: $customPathText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("取消", role: .cancel) {}
                Button("确定") {
                    let trimmed = customPathText.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        await controller.selectWorkspace(trimmed)
                        dismiss()
                    }
                }
            }
        }
        .appSheetPresentation(.compact)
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
