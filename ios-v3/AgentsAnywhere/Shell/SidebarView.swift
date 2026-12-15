// `web-v3`-aligned `SidebarView` (`workbench-sidebar.tsx` + `ui/sidebar.tsx` + `device-status.tsx`),
// retaining V2's iconic bottom Liquid Glass `[新对话] + [Avatar]` bar while matching Web's full
// hierarchy:
// - Top `+ 新对话` outlined capsule + `云盘` capsule row (no search button in sidebar header)
// - Capsule pill selection (`Capsule()`, `sidebar-accent` fill, medium weight when active)
// - 8-color semantic `DeviceStatusIconView` + 2-pane horizontal slide drill-down for encrypted devices
// - Collapsible `工作设备`, `置顶` (`showAge = false`), `项目` (with `ListFilter` device/agent filter + `+`),
//   and `最近` (day-bucketed `今天 / 昨天 / 过去 7 天 / 更早` + mark-all-read, `showAge = true`).

import AAClientCore
import SwiftUI
import UIKit

enum SidebarPreferences {
    static let sessionListKey = "aa.v3.sidebar.sessionList"
    static let compactSessionListKey = "aa.v3.sidebar.compactSessionList"
    static let devicesExpandedKey = "aa.v3.sidebar.devicesExpanded"
    static let pinnedExpandedKey = "aa.v3.sidebar.pinnedExpanded"
    static let projectsExpandedKey = "aa.v3.sidebar.projectsExpanded"
    static let recentExpandedKey = "aa.v3.sidebar.recentExpanded"
}

struct ChatSidebarHeaderView: View {
    var extraLeadingInset: CGFloat = 0
    var extraTopInset: CGFloat = 0

    var body: some View {
        AAWordmark(fontSize: 24)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 16 + extraLeadingInset)
            .padding(.trailing, 16)
            .padding(.top, extraTopInset)
            .containerCornerOffset(.horizontal, sizeToFit: true)
    }
}

struct SidebarView: View {
    @Bindable var model: AppModel
    let safeAreaInsets: EdgeInsets
    let onSelectDestination: (MainDestination) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sidebarDrawerPresentation) private var drawerPresentation

    @AppStorage(SidebarPreferences.devicesExpandedKey) private var devicesExpanded = true
    @AppStorage(SidebarPreferences.pinnedExpandedKey) private var pinnedExpanded = true
    @AppStorage(SidebarPreferences.projectsExpandedKey) private var projectsExpanded = true
    @AppStorage(SidebarPreferences.recentExpandedKey) private var recentExpanded = true

    @State private var drill = SidebarDrillState()
    #if DEBUG
    @State private var debugScrollPosition = ScrollPosition(edge: .top)
    #endif

    @State private var collapsedProjects: Set<String> = []
    @State private var expandedSessionProjects: Set<String> = []
    @State private var showsAllRecent = false

    @State private var filterDeviceID: String = "all"
    @State private var filterAgentID: String = "all"

    @State private var createsProjectTargetDeviceID: String?
    @State private var showsCreateProject = false

    @State private var renamingItem: MergedSessionItem?
    @State private var renameText = ""

    @State private var renamingProject: ResolvedSidebarProject?
    @State private var projectRenameText = ""
    @State private var dropTargetProjectID: String?
    @State private var unpairingDeviceTarget: ListDevicesResponseDeviceRecord?
    @State private var removingLanDeviceTarget: ListDevicesResponseDeviceRecord?
    @State private var leavingSharedDeviceTarget: ListDevicesResponseDeviceRecord?

    private var expandAnimation: Animation? {
        reduceMotion ? nil : .spring(duration: 0.24, bounce: 0)
    }

    private static let horizontalPadding: CGFloat = 10
    private static let projectSessionPreviewLimit = 8
    private static let recentSessionPreviewLimit = 20

    private var isNewSessionSelected: Bool {
        if case .newSession = model.destination { return true }
        return false
    }

    private var isDriveSelected: Bool {
        if case .drive = model.destination { return true }
        return false
    }

    private var hasActiveFilter: Bool {
        filterDeviceID != "all" || filterAgentID != "all"
    }

    /// Remote cloud encrypted devices (`modeHint == "encrypted"`), downgraded pinned E2EE devices, and
    /// shared devices (`ownership == "shared"`) stay isolated in Pane 2 so they never mix into the
    /// personal workbench lists on Pane 1. LAN-connected devices (direct & 1-hop relayed) stay directly
    /// in Pane 1 so LAN-only workspaces surface projects & conversations cleanly.
    private var isolatedDrillDeviceIDs: Set<String> {
        Set(
            model.devices
                .filter { !model.isLanDevice($0.id) && ($0.modeHint == "encrypted" || model.isDeviceDowngraded($0) || $0.isShared) }
                .map(\.id)
        )
    }

    private var homeNonEncryptedDevices: [ListDevicesResponseDeviceRecord] {
        model.devices.filter { !isolatedDrillDeviceIDs.contains($0.id) }
    }

    private func availableAgentsForFilter(from visibleSessions: [MergedSessionItem]) -> [String] {
        let agents = Set(visibleSessions.map(\.agent).filter { !$0.isEmpty })
        return agents.sorted {
            SessionAgentIcon.displayName(for: $0)
                .localizedCaseInsensitiveCompare(SessionAgentIcon.displayName(for: $1)) == .orderedAscending
        }
    }

    var body: some View {
        // Isolate drill progress observation inside `SidebarDrillTrack` so toggling between
        // Pane 1 and Pane 2 NEVER re-evaluates `SidebarView.body` or `homePane`.
        SidebarDrillTrack(
            drill: drill,
            reduceMotion: reduceMotion,
            home: homePane,
            detail: { deviceID in
                encryptedDevicePane(deviceID: deviceID)
            }
        )
        .modifier(
            SidebarEdgeFadeModifier(
                presentation: drawerPresentation,
                fallbackTopInset: safeAreaInsets.top + 44,
                fallbackBottomInset: max(safeAreaInsets.bottom, 12) + 54
            )
        )
        .scrollEdgeEffectHidden(true, for: [.top, .bottom])
        .safeAreaBar(edge: .bottom, spacing: 0) {
            bottomFloatingBar
        }
        .onDisappear {
            drill.cancelTasks()
        }
        .onAppear {
            #if DEBUG
            if let debugDrill = ProcessInfo.processInfo.environment["AA_DEBUG_SIDEBAR_DRILL"],
               !debugDrill.isEmpty,
               model.devices.contains(where: { $0.id == debugDrill }) {
                openEncryptedDrill(deviceID: debugDrill)
            }
            #endif
        }
        .onChange(of: model.devices) { _, devices in
            #if DEBUG
            if drill.activeDeviceID == nil,
               let debugDrill = ProcessInfo.processInfo.environment["AA_DEBUG_SIDEBAR_DRILL"],
               !debugDrill.isEmpty,
               devices.contains(where: { $0.id == debugDrill }) {
                openEncryptedDrill(deviceID: debugDrill)
            }
            #endif
            if let activeDrill = drill.activeDeviceID, !devices.contains(where: { $0.id == activeDrill }) {
                closeEncryptedDrill()
            }
        }
        .sheet(isPresented: $showsCreateProject) {
            SidebarCreateProjectSheet(model: model, preferredDeviceID: createsProjectTargetDeviceID)
        }
        .alert("重命名对话", isPresented: Binding(
            get: { renamingItem != nil },
            set: { if !$0 { renamingItem = nil } }
        )) {
            TextField("输入新标题", text: $renameText)
            Button("取消", role: .cancel) { renamingItem = nil }
            Button("保存标题") {
                if let item = renamingItem {
                    let next = renameText
                    renamingItem = nil
                    Task { try? await model.renameSession(deviceID: item.deviceID, sessionID: item.sessionID, title: next) }
                }
            }
        }
        .alert("重命名项目", isPresented: Binding(
            get: { renamingProject != nil },
            set: { if !$0 { renamingProject = nil } }
        )) {
            TextField("项目显示名称", text: $projectRenameText)
            Button("取消", role: .cancel) { renamingProject = nil }
            Button("保存名称") {
                if let proj = renamingProject {
                    let trimmed = projectRenameText.trimmingCharacters(in: .whitespacesAndNewlines)
                    renamingProject = nil
                    if !trimmed.isEmpty {
                        Task {
                            let pid: String?
                            if let existing = proj.projectID {
                                pid = existing
                            } else {
                                pid = try? await model.ensureProjectID(deviceID: proj.deviceID, cwd: proj.cwd, name: proj.name)
                            }
                            if let pid {
                                try? await model.updateProject(deviceID: proj.deviceID, projectID: pid, name: trimmed)
                            }
                        }
                    }
                }
            }
        }
        .alert(
            "取消配对「\(unpairingDeviceTarget?.name ?? "该设备")」？",
            isPresented: Binding(
                get: { unpairingDeviceTarget != nil },
                set: { if !$0 { unpairingDeviceTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { unpairingDeviceTarget = nil }
            Button("取消配对", role: .destructive) {
                if let target = unpairingDeviceTarget {
                    unpairingDeviceTarget = nil
                    Task { await model.removeLocalDeviceTrust(target.id) }
                }
            }
        } message: {
            Text("将立即断开与该设备的加密连接并清除本地信任与缓存。以后重新核对 8 位安全码即可再次连接。")
        }
        .alert(
            "断开与「\(removingLanDeviceTarget?.name ?? "该设备")」的连接？",
            isPresented: Binding(
                get: { removingLanDeviceTarget != nil },
                set: { if !$0 { removingLanDeviceTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { removingLanDeviceTarget = nil }
            Button("断开连接", role: .destructive) {
                if removingLanDeviceTarget != nil {
                    removingLanDeviceTarget = nil
                    Task { await model.disconnectLanPrimaryHost() }
                }
            }
        } message: {
            Text("将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。")
        }
        .alert(
            "退出「\(leavingSharedDeviceTarget?.name ?? "该设备")」的共享？",
            isPresented: Binding(
                get: { leavingSharedDeviceTarget != nil },
                set: { if !$0 { leavingSharedDeviceTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { leavingSharedDeviceTarget = nil }
            Button("退出共享", role: .destructive) {
                if let target = leavingSharedDeviceTarget {
                    leavingSharedDeviceTarget = nil
                    Task { try? await model.leaveSharedDevice(deviceID: target.id) }
                }
            }
        } message: {
            Text("退出后你将无法再访问这台电脑，本端保存的加密配对记录也会一并清除。")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .tint(.primary)
    }

    // MARK: - Pane 1: Home Workbench Pane

    private var homePane: some View {
        let excluded = isolatedDrillDeviceIDs
        let homeDeviceIDs = model.devices.map(\.id).filter { !excluded.contains($0) }
        let sections = model.sidebarSections(
            deviceIDs: homeDeviceIDs,
            filterDeviceID: filterDeviceID,
            filterAgentID: filterAgentID
        )
        let pinnedProjects = sections.pinned
        let regularProjects = sections.regular
        let allHomeProjects = pinnedProjects + regularProjects
        let recentUnassigned = sections.recentTemporary

        let homeVisibleSessions = model.visibleSessions(forDeviceIDs: homeDeviceIDs)
        let pinnedSessions = homeVisibleSessions.filter { session in
            guard session.pinned else { return false }
            if filterDeviceID != "all" && session.deviceID != filterDeviceID { return false }
            if filterAgentID != "all" && session.agent != filterAgentID { return false }
            return true
        }
        let hasPinned = !pinnedProjects.isEmpty || !pinnedSessions.isEmpty

        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                // 1. Top Primary Group (`+ 新对话` outlined capsule + `云盘`)
                SidebarNewConversationCapsule(isSelected: isNewSessionSelected) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onSelectDestination(.newSession())
                }
                .padding(.top, 4)

                if !model.isLanOnlyMode {
                    SidebarCapsuleMenuRow(
                        title: "云盘",
                        symbol: "cloud",
                        isSelected: isDriveSelected
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectDestination(.drive(path: "/"))
                    }
                }

                // 2. `工作设备` Section (always visible, even with a single LAN host; no `+` button in LAN mode)
                SidebarCollapsibleSectionHeader(
                    title: "工作设备",
                    isExpanded: $devicesExpanded,
                    reduceMotion: reduceMotion
                ) {
                    if !model.isLanOnlyMode {
                        SidebarHeaderIconButton(symbol: "plus", accessibilityLabel: "添加工作设备") {
                            model.showingAddDevice = true
                        }
                    }
                }
                .padding(.top, 12)

                if devicesExpanded {
                    VStack(alignment: .leading, spacing: 2) {
                        if let err = model.devicesError, model.devices.isEmpty {
                            Text(err)
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 4)
                        } else if model.devices.isEmpty && !model.devicesLoaded {
                            HStack(spacing: 8) {
                                WebSpinner(size: 14)
                                Text("正在连接设备…")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                        } else if model.devices.isEmpty {
                            Text("还没有已连接的工作设备")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                        } else {
                            ForEach(model.devices, id: \.id) { device in
                                let isIsolated = isolatedDrillDeviceIDs.contains(device.id)
                                let isSelected: Bool = {
                                    if case .device(let id) = model.destination { return id == device.id }
                                    return false
                                }()
                                SidebarDeviceCapsuleRow(
                                    device: device,
                                    isPaired: model.isDevicePaired(device.id),
                                    isDowngradeProblem: model.isDeviceDowngraded(device),
                                    isLan: model.isLanDevice(device.id),
                                    isCloudRelayed: model.isCloudRelayedLanDevice(device.id),
                                    isLanDirect: model.isLanDirectDevice(device.id),
                                    showsDrillChevron: isIsolated,
                                    isSelected: isSelected,
                                    onTap: {
                                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                        if isIsolated {
                                            openEncryptedDrill(deviceID: device.id)
                                        } else {
                                            onSelectDestination(.device(deviceID: device.id))
                                        }
                                    },
                                    onOpenDevicePage: {
                                        onSelectDestination(.device(deviceID: device.id))
                                    },
                                    onNewConversation: {
                                        onSelectDestination(.newSession(deviceID: device.id))
                                    },
                                    onOpenSettings: {
                                        model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: device.id, initialSection: nil)
                                    },
                                    onPair: {
                                        model.pairingDeviceTarget = device
                                    },
                                    onConfirmNormalFallback: {
                                        model.requestNormalModeFallbackPrompt(deviceID: device.id)
                                    },
                                    onUnpair: {
                                        unpairingDeviceTarget = device
                                    },
                                    onRemoveLanDevice: {
                                        removingLanDeviceTarget = device
                                    },
                                    onLeaveShare: {
                                        leavingSharedDeviceTarget = device
                                    }
                                )
                            }
                        }
                    }
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }

                // 3. `置顶` Section (`showAge = false`, shows device color dot on pinned items)
                if hasPinned {
                    SidebarCollapsibleSectionHeader(
                        title: "置顶",
                        isExpanded: $pinnedExpanded,
                        reduceMotion: reduceMotion
                    ) {}
                    .padding(.top, 12)

                    if pinnedExpanded {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(pinnedProjects) { project in
                                projectBlock(
                                    project: project,
                                    partitionProjects: pinnedProjects,
                                    allProjectsInScope: allHomeProjects,
                                    hideDeviceDisambiguation: false,
                                    forceDeviceDot: true
                                )
                            }
                            ForEach(pinnedSessions, id: \.compositeKey) { session in
                                sessionRow(
                                    session,
                                    siblingSessions: pinnedSessions,
                                    showAge: false,
                                    indented: false,
                                    showsDeviceDot: true
                                )
                            }
                        }
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }

                // 4. `项目` Section (3-dot filter button + `+` create project + collapse chevron)
                SidebarCollapsibleSectionHeader(
                    title: "项目",
                    isExpanded: $projectsExpanded,
                    reduceMotion: reduceMotion,
                    leadingAccessory: {
                        projectFilterMenu(visibleSessions: homeVisibleSessions)
                    },
                    trailingActions: {
                        SidebarHeaderIconButton(symbol: "plus", accessibilityLabel: "创建项目") {
                            createsProjectTargetDeviceID = (filterDeviceID != "all") ? filterDeviceID : nil
                            showsCreateProject = true
                        }
                        .disabled(!model.devices.contains(where: { model.isDeviceAccessible($0) }))
                    }
                )
                .padding(.top, 12)

                if projectsExpanded {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if regularProjects.isEmpty && recentUnassigned.isEmpty && !hasPinned {
                            if hasActiveFilter {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text("没有符合当前筛选条件的项目或对话")
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                    Button("清除筛选条件") {
                                        withAnimation(expandAnimation) {
                                            filterDeviceID = "all"
                                            filterAgentID = "all"
                                        }
                                    }
                                    .font(.footnote.weight(.medium))
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                            } else {
                                Text("暂无项目，点按上方「新对话」即可开始")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                            }
                        } else {
                            ForEach(regularProjects) { project in
                                projectBlock(
                                    project: project,
                                    partitionProjects: regularProjects,
                                    allProjectsInScope: allHomeProjects,
                                    hideDeviceDisambiguation: false,
                                    forceDeviceDot: false
                                )
                            }
                        }
                    }
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }

                // 5. `最近` Section (temporary conversations grouped by calendar day + mark-all-read)
                if !recentUnassigned.isEmpty {
                    let hasUnread = recentUnassigned.contains(where: \.unread)
                    SidebarCollapsibleSectionHeader(
                        title: "最近",
                        isExpanded: $recentExpanded,
                        reduceMotion: reduceMotion
                    ) {
                        if hasUnread {
                            SidebarHeaderIconButton(symbol: "checkmark.done", accessibilityLabel: "全部标为已读") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                Task { await model.markAllSessionsRead() }
                            }
                        }
                    }
                    .padding(.top, 12)

                    if recentExpanded {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            recentDayBucketedList(recentUnassigned, showsDeviceDot: true)
                        }
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
            }
            .padding(.leading, safeAreaInsets.leading + Self.horizontalPadding)
            .padding(.trailing, safeAreaInsets.trailing + Self.horizontalPadding)
            .padding(.top, 6)
            .padding(.bottom, 16)
        }
        .scrollIndicators(.hidden)
        .scrollEdgeEffectHidden(true, for: [.top, .bottom])
        #if DEBUG
        .scrollPosition($debugScrollPosition)
        .task(id: model.mergedSessions.count) {
            if model.mergedSessions.count > 0,
               let raw = ProcessInfo.processInfo.environment["AA_DEBUG_SIDEBAR_SCROLL_Y"],
               let y = Double(raw), y > 0 {
                try? await Task.sleep(for: .milliseconds(350))
                debugScrollPosition.scrollTo(y: y)
            }
        }
        #endif
        .refreshable {
            model.refreshSessionLists()
            for dev in model.devices where model.isDeviceAccessible(dev) {
                await model.refreshDeviceMetadata(deviceID: dev.id)
            }
        }
    }

    // MARK: - Pane 2: Encrypted Device Drill-Down Pane (`renderDeviceDetail` in `web-v3`)

    @ViewBuilder
    private func encryptedDevicePane(deviceID: String) -> some View {
        let device = model.devices.first(where: { $0.id == deviceID })

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                SidebarCapsuleMenuRow(
                    title: "返回工作台",
                    symbol: "arrow.left",
                    isSelected: false,
                    muted: true
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    closeEncryptedDrill()
                }
                .padding(.top, 4)

                if let device {
                    let isPaired = model.isDevicePaired(device.id)
                    let isDowngraded = model.isDeviceDowngraded(device)
                    let isOnline = (device.presence == "online")
                    let isDevicePageActive: Bool = {
                        if case .device(let id) = model.destination { return id == device.id }
                        return false
                    }()

                    // Device detail header row
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectDestination(.device(deviceID: device.id))
                    } label: {
                        HStack(spacing: 10) {
                            DeviceStatusIconView(
                                device: device,
                                isPaired: isPaired,
                                isDowngradeProblem: isDowngraded,
                                isLan: model.isLanDevice(device.id),
                                isCloudRelayed: model.isCloudRelayedLanDevice(device.id)
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(device.name)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Text(encryptedDeviceSubtitle(device: device, isPaired: isPaired, isDowngraded: isDowngraded))
                                    .font(.footnote)
                                    .foregroundStyle(isDowngraded ? Color.orange : .secondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            Menu {
                                if isDowngraded {
                                    Button {
                                        model.requestNormalModeFallbackPrompt(deviceID: device.id)
                                    } label: {
                                        Label("以标准保护重新连接", systemImage: "exclamationmark.shield")
                                    }
                                    Divider()
                                }
                                Button {
                                    onSelectDestination(.device(deviceID: device.id))
                                } label: {
                                    Label("打开设备页", systemImage: "desktopcomputer")
                                }
                                Button {
                                    model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: device.id, initialSection: nil)
                                } label: {
                                    Label("设备设置", systemImage: "gearshape")
                                }
                                Divider()
                                Button {
                                    UIPasteboard.general.string = device.id
                                } label: {
                                    Label("复制设备 ID", systemImage: "doc.on.doc")
                                }
                                if isPaired && !isDowngraded {
                                    Divider()
                                    Button(role: .destructive) {
                                        unpairingDeviceTarget = device
                                    } label: {
                                        Label("取消配对", systemImage: "lock.slash")
                                    }
                                }
                                if device.isShared {
                                    Divider()
                                    Button(role: .destructive) {
                                        leavingSharedDeviceTarget = device
                                    } label: {
                                        Label("退出共享", systemImage: "rectangle.portrait.and.arrow.right")
                                    }
                                }
                            } label: {
                                AppSymbol("ellipsis", size: 15)
                                    .foregroundStyle(.secondary)
                                    .frame(width: 28, height: 28)
                                    .contentShape(Rectangle())
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background {
                            if isDevicePageActive {
                                Capsule().fill(AppTheme.sidebarSelectionFill(colorScheme))
                            }
                        }
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)

                    if isDowngraded {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(alignment: .top, spacing: 8) {
                                AppSymbol("exclamationmark.shield", size: 16)
                                    .foregroundStyle(.orange)
                                    .padding(.top, 1)
                                Text("「\(device.name)」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在电脑上的操作，更新信任后即可重新连接。")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                model.requestNormalModeFallbackPrompt(deviceID: device.id)
                            } label: {
                                HStack(spacing: 6) {
                                    AppSymbol("exclamationmark.shield", size: 15)
                                    Text("以标准保护重新连接")
                                        .font(.subheadline.weight(.medium))
                                }
                                .frame(maxWidth: .infinity)
                                .frame(height: 40)
                                .overlay(
                                    Capsule().stroke(Color.orange.opacity(0.65), lineWidth: 1)
                                )
                                .foregroundStyle(.primary)
                                .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                    } else if device.modeHint == "encrypted" && !isPaired {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("这台设备已开启端到端加密。核对两台屏幕上的 8 位安全码后，即可浏览项目与对话。")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            if isOnline {
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    model.pairingDeviceTarget = device
                                } label: {
                                    HStack(spacing: 6) {
                                        AppSymbol("checkmark.shield", size: 16)
                                        Text("核对安全码并连接")
                                            .font(.subheadline.weight(.medium))
                                    }
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 40)
                                    .overlay(
                                        Capsule().stroke(AppTheme.sidebarBorder(colorScheme), lineWidth: 1)
                                    )
                                    .contentShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                    } else {
                        let isNewOnDevice: Bool = {
                            if case .newSession(let d, _, _) = model.destination { return d == device.id }
                            return false
                        }()
                        SidebarNewConversationCapsule(isSelected: isNewOnDevice) {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onSelectDestination(.newSession(deviceID: device.id))
                        }
                        .padding(.top, 2)

                        let devSections = model.sidebarSections(deviceIDs: [device.id])
                        let devPinnedProjects = devSections.pinned
                        let devRegularProjects = devSections.regular
                        let devAllProjects = devPinnedProjects + devRegularProjects
                        let devPinnedSessions = model.visibleSessions(forDeviceIDs: [device.id]).filter(\.pinned)
                        let devRecent = devSections.recentTemporary

                        if !devPinnedProjects.isEmpty || !devPinnedSessions.isEmpty {
                            SidebarCollapsibleSectionHeader(title: "置顶", isExpanded: $pinnedExpanded, reduceMotion: reduceMotion) {}
                                .padding(.top, 10)
                            if pinnedExpanded {
                                LazyVStack(alignment: .leading, spacing: 2) {
                                    ForEach(devPinnedProjects) { proj in
                                        projectBlock(
                                            project: proj,
                                            partitionProjects: devPinnedProjects,
                                            allProjectsInScope: devAllProjects,
                                            hideDeviceDisambiguation: true,
                                            forceDeviceDot: false
                                        )
                                    }
                                    ForEach(devPinnedSessions, id: \.compositeKey) { session in
                                        sessionRow(
                                            session,
                                            siblingSessions: devPinnedSessions,
                                            showAge: false,
                                            indented: false,
                                            showsDeviceDot: false
                                        )
                                    }
                                }
                                .transition(.opacity.combined(with: .move(edge: .top)))
                            }
                        }

                        SidebarCollapsibleSectionHeader(title: "项目", isExpanded: $projectsExpanded, reduceMotion: reduceMotion) {
                            if isOnline {
                                SidebarHeaderIconButton(symbol: "plus", accessibilityLabel: "在此设备创建项目") {
                                    createsProjectTargetDeviceID = device.id
                                    showsCreateProject = true
                                }
                            }
                        }
                        .padding(.top, 10)

                        if projectsExpanded {
                            LazyVStack(alignment: .leading, spacing: 2) {
                                if devRegularProjects.isEmpty && devRecent.isEmpty && devPinnedSessions.isEmpty {
                                    Text(isOnline ? "这台设备上还没有项目或对话" : "设备离线，上线后将同步加密对话列表")
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                } else {
                                    ForEach(devRegularProjects) { proj in
                                        projectBlock(
                                            project: proj,
                                            partitionProjects: devRegularProjects,
                                            allProjectsInScope: devAllProjects,
                                            hideDeviceDisambiguation: true,
                                            forceDeviceDot: false
                                        )
                                    }
                                }
                            }
                            .transition(.opacity.combined(with: .move(edge: .top)))
                        }

                        if !devRecent.isEmpty {
                            SidebarCollapsibleSectionHeader(title: "最近", isExpanded: $recentExpanded, reduceMotion: reduceMotion) {}
                                .padding(.top, 10)
                            if recentExpanded {
                                LazyVStack(alignment: .leading, spacing: 2) {
                                    recentDayBucketedList(devRecent, showsDeviceDot: false)
                                }
                                .transition(.opacity.combined(with: .move(edge: .top)))
                            }
                        }
                    }
                }
            }
            .padding(.leading, safeAreaInsets.leading + Self.horizontalPadding)
            .padding(.trailing, safeAreaInsets.trailing + Self.horizontalPadding)
            .padding(.top, 6)
            .padding(.bottom, 16)
        }
        .scrollIndicators(.hidden)
        .scrollEdgeEffectHidden(true, for: [.top, .bottom])
    }

    // MARK: - Shared Project & Session Subtrees

    @ViewBuilder
    private func projectBlock(
        project: ResolvedSidebarProject,
        partitionProjects: [ResolvedSidebarProject],
        allProjectsInScope: [ResolvedSidebarProject],
        hideDeviceDisambiguation: Bool,
        forceDeviceDot: Bool
    ) -> some View {
        let isExpanded = !collapsedProjects.contains(project.id)
        let hasDuplicateName = !hideDeviceDisambiguation && allProjectsInScope.contains {
            $0.id != project.id && $0.name.caseInsensitiveCompare(project.name) == .orderedSame
        }
        let showDeviceDot = !hideDeviceDisambiguation && (forceDeviceDot || hasDuplicateName || project.pinned)
        let device = model.devices.first(where: { $0.id == project.deviceID })
        let deviceOnline = device?.presence == "online"
        let isShared = device?.isShared == true
        let sessions = project.sessions
        let containsActiveSession: Bool = {
            if case .conversation(let d, let s) = model.destination {
                return sessions.contains(where: { $0.deviceID == d && $0.sessionID == s })
            }
            return false
        }()

        let sameDevicePartition = partitionProjects.filter { $0.deviceID == project.deviceID && $0.pinned == project.pinned }
        let partIndex = sameDevicePartition.firstIndex(where: { $0.id == project.id })

        let showAll = expandedSessionProjects.contains(project.id)
        let partitioned = partitionProjectSessions(sessions, showAll: showAll)

        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Button {
                    withAnimation(expandAnimation) {
                        if isExpanded { collapsedProjects.insert(project.id) }
                        else { collapsedProjects.remove(project.id) }
                    }
                } label: {
                    HStack(spacing: 10) {
                        ZStack(alignment: .bottomTrailing) {
                            AppSymbol(isExpanded ? "folder.fill" : "folder", size: 17)
                                .foregroundStyle(containsActiveSession ? .primary : .secondary)
                            if showDeviceDot, let device {
                                Circle()
                                    .fill(DevicePalette.resolve(deviceID: device.id, customColorID: device.color).color(for: colorScheme))
                                    .frame(width: 6, height: 6)
                                    .overlay(
                                        Circle()
                                            .stroke(AppTheme.appBackground(colorScheme), lineWidth: 1.5)
                                    )
                                    .offset(x: 2.5, y: 2)
                            }
                        }
                        .frame(width: 18, height: 18)

                        Text(project.name)
                            .font(.body)
                            .foregroundStyle(containsActiveSession ? .primary : .secondary)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        if !isExpanded && project.hasRunning {
                            WebSpinner(size: 14)
                                .padding(.trailing, 2)
                        }
                    }
                    .padding(.leading, 12)
                    .padding(.trailing, 4)
                    .frame(minHeight: 38)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onSelectDestination(.newSession(deviceID: project.deviceID, agentID: nil, cwd: project.cwd))
                } label: {
                    AppSymbol("square.and.pencil", size: 15)
                        .foregroundStyle(.secondary)
                        .frame(width: 32, height: 32)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!deviceOnline)
                .opacity(deviceOnline ? 1 : 0.4)
                .accessibilityLabel("在 \(project.name) 中新建对话")
            }
            .overlay(alignment: .top) {
                if dropTargetProjectID == project.id {
                    Capsule()
                        .fill(Color.primary)
                        .frame(height: 2)
                        .padding(.horizontal, 12)
                }
            }
            .draggable(project.id) {
                HStack(spacing: 8) {
                    AppSymbol("folder", size: 16)
                    Text(project.name).font(.body.weight(.medium))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(AppTheme.cardFill(colorScheme), in: Capsule())
            }
            .dropDestination(for: String.self) { items, _ in
                dropTargetProjectID = nil
                guard deviceOnline,
                      !isShared,
                      let draggedID = items.first,
                      draggedID != project.id,
                      let source = sameDevicePartition.first(where: { $0.id == draggedID }),
                      let targetIdx = partIndex
                else { return false }
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                Task {
                    try? await model.reorderProject(source, within: sameDevicePartition, toIndex: targetIdx)
                }
                return true
            } isTargeted: { targeted in
                if targeted {
                    dropTargetProjectID = project.id
                } else if dropTargetProjectID == project.id {
                    dropTargetProjectID = nil
                }
            }
            .contextMenu {
                Button {
                    onSelectDestination(.newSession(deviceID: project.deviceID, agentID: nil, cwd: project.cwd))
                } label: {
                    Label("在此项目新建对话", systemImage: "plus")
                }
                if deviceOnline {
                    Button {
                        Task {
                            let pid: String?
                            if let existing = project.projectID {
                                pid = existing
                            } else {
                                pid = try? await model.ensureProjectID(deviceID: project.deviceID, cwd: project.cwd, name: project.name)
                            }
                            if let pid {
                                try? await model.updateProject(
                                    deviceID: project.deviceID,
                                    projectID: pid,
                                    pinned: !project.pinned
                                )
                            }
                        }
                    } label: {
                        Label(project.pinned ? "取消置顶项目" : "置顶项目", systemImage: project.pinned ? "pin.slash" : "pin")
                    }
                    Button {
                        projectRenameText = project.name
                        renamingProject = project
                    } label: {
                        Label("重命名项目", systemImage: "pencil")
                    }
                    if !isShared, let idx = partIndex, sameDevicePartition.count > 1 {
                        Divider()
                        if idx > 0 {
                            Button {
                                Task { try? await model.reorderProject(project, within: sameDevicePartition, toIndex: idx - 1) }
                            } label: {
                                Label("上移", systemImage: "arrow.up")
                            }
                            if idx > 1 {
                                Button {
                                    Task { try? await model.reorderProject(project, within: sameDevicePartition, toIndex: 0) }
                                } label: {
                                    Label("移至顶部", systemImage: "arrow.up.to.line")
                                }
                            }
                        }
                        if idx < sameDevicePartition.count - 1 {
                            Button {
                                Task { try? await model.reorderProject(project, within: sameDevicePartition, toIndex: idx + 1) }
                            } label: {
                                Label("下移", systemImage: "arrow.down")
                            }
                            if idx < sameDevicePartition.count - 2 {
                                Button {
                                    Task { try? await model.reorderProject(project, within: sameDevicePartition, toIndex: sameDevicePartition.count - 1) }
                                } label: {
                                    Label("移至底部", systemImage: "arrow.down.to.line")
                                }
                            }
                        }
                    }
                    Divider()
                    Button {
                        UIPasteboard.general.string = project.cwd
                    } label: {
                        Label("复制路径", systemImage: "doc.on.doc")
                    }
                    Button {
                        hideProject(project)
                    } label: {
                        Label("隐藏项目", systemImage: "eye.slash")
                    }
                }
            }

            if isExpanded {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(partitioned.visible, id: \.compositeKey) { session in
                        sessionRow(
                            session,
                            siblingSessions: sessions,
                            showAge: true,
                            indented: true,
                            showsDeviceDot: !hideDeviceDisambiguation
                        )
                    }

                    if partitioned.overflowCount > 0 || (showAll && sessions.count > Self.projectSessionPreviewLimit) {
                        Button {
                            withAnimation(expandAnimation) {
                                if showAll { expandedSessionProjects.remove(project.id) }
                                else { expandedSessionProjects.insert(project.id) }
                            }
                        } label: {
                            Text(showAll ? "收起对话" : "展开其余 \(partitioned.overflowCount) 条对话")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(.leading, 24)
                                .padding(.trailing, 12)
                                .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private func partitionProjectSessions(
        _ sessions: [MergedSessionItem],
        showAll: Bool
    ) -> (visible: [MergedSessionItem], overflowCount: Int) {
        if showAll || sessions.count <= Self.projectSessionPreviewLimit {
            return (sessions, 0)
        }
        var visible = Array(sessions.prefix(Self.projectSessionPreviewLimit))
        if case .conversation(let activeDev, let activeSid) = model.destination,
           !visible.contains(where: { $0.deviceID == activeDev && $0.sessionID == activeSid }),
           let activeMatch = sessions.first(where: { $0.deviceID == activeDev && $0.sessionID == activeSid }) {
            visible.append(activeMatch)
        }
        return (visible, max(0, sessions.count - visible.count))
    }

    @ViewBuilder
    private func recentDayBucketedList(_ sessions: [MergedSessionItem], showsDeviceDot: Bool) -> some View {
        let capped: [MergedSessionItem] = showsAllRecent
            ? sessions
            : Array(sessions.prefix(Self.recentSessionPreviewLimit))
        let buckets = SidebarTimeFormatter.bucketByDay(capped)

        ForEach(buckets, id: \.label) { bucket in
            Text(bucket.label)
                .font(.footnote.weight(.medium))
                .foregroundStyle(.tertiary)
                .padding(.horizontal, 12)
                .padding(.top, 6)
                .padding(.bottom, 2)

            ForEach(bucket.items, id: \.compositeKey) { session in
                sessionRow(
                    session,
                    siblingSessions: sessions,
                    showAge: true,
                    indented: false,
                    showsDeviceDot: showsDeviceDot
                )
            }
        }

        if !showsAllRecent && sessions.count > Self.recentSessionPreviewLimit {
            Button {
                withAnimation(expandAnimation) {
                    showsAllRecent = true
                }
            } label: {
                Text("展开其余 \(sessions.count - Self.recentSessionPreviewLimit) 条对话")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
            }
            .buttonStyle(.plain)
        }
    }

    private func sessionRow(
        _ session: MergedSessionItem,
        siblingSessions: [MergedSessionItem],
        showAge: Bool,
        indented: Bool,
        showsDeviceDot: Bool
    ) -> some View {
        let isSelected: Bool = {
            if case .conversation(let d, let s) = model.destination {
                return d == session.deviceID && s == session.sessionID
            }
            return false
        }()
        let dev = model.devices.first { $0.id == session.deviceID }
        let deviceOnline = dev?.presence == "online"
        let isShared = dev?.isShared == true
        let samePartition = siblingSessions.filter { $0.deviceID == session.deviceID && $0.pinned == session.pinned }
        let partIndex = samePartition.firstIndex(where: { $0.id == session.id })

        return SidebarSessionCapsuleRow(
            session: session,
            device: dev,
            showAge: showAge,
            indented: indented,
            showsDeviceDot: showsDeviceDot,
            isSelected: isSelected,
            canMoveUp: !isShared && deviceOnline && (partIndex ?? 0) > 0,
            canMoveDown: !isShared && deviceOnline && partIndex != nil && partIndex! < samePartition.count - 1,
            onOpen: {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                Task { await model.markSessionRead(deviceID: session.deviceID, sessionID: session.sessionID) }
                onSelectDestination(.conversation(deviceID: session.deviceID, sessionID: session.sessionID))
            },
            onTogglePinned: {
                Task { await model.toggleSessionPinned(session) }
            },
            onMoveUp: {
                guard let idx = partIndex, idx > 0 else { return }
                Task { try? await model.reorderSession(session, within: samePartition, toIndex: idx - 1) }
            },
            onMoveDown: {
                guard let idx = partIndex, idx < samePartition.count - 1 else { return }
                Task { try? await model.reorderSession(session, within: samePartition, toIndex: idx + 1) }
            },
            onMoveToTop: {
                guard let idx = partIndex, idx > 0 else { return }
                Task { try? await model.reorderSession(session, within: samePartition, toIndex: 0) }
            },
            onMoveToBottom: {
                guard let idx = partIndex, idx < samePartition.count - 1 else { return }
                Task { try? await model.reorderSession(session, within: samePartition, toIndex: samePartition.count - 1) }
            },
            onRename: {
                renameText = session.title
                renamingItem = session
            },
            onHide: {
                hideSession(session)
            }
        )
    }

    private func hideProject(_ project: ResolvedSidebarProject) {
        let wasPinned = project.pinned
        Task {
            do {
                let pid = try await model.hideProject(
                    deviceID: project.deviceID,
                    projectID: project.projectID,
                    cwd: project.cwd,
                    name: project.name
                )
                model.showToast("已隐藏项目，可在设备设置中找回。", tone: "success", actionTitle: "撤销") {
                    Task {
                        do {
                            try await model.updateProject(
                                deviceID: project.deviceID,
                                projectID: pid,
                                pinned: wasPinned ? true : nil,
                                archived: false
                            )
                            model.showToast("已恢复显示。", tone: "success")
                        } catch {
                            model.showToast(error.localizedDescription, tone: "error")
                        }
                    }
                }
            } catch {
                model.showToast(error.localizedDescription, tone: "error")
            }
        }
    }

    private func hideSession(_ session: MergedSessionItem) {
        let wasPinned = session.pinned
        Task {
            do {
                _ = try await model.setSessionHidden(
                    deviceID: session.deviceID,
                    sessionID: session.sessionID,
                    hidden: true,
                    unpin: wasPinned
                )
                model.showToast("已隐藏对话，可在设备设置中找回。", tone: "success", actionTitle: "撤销") {
                    Task {
                        do {
                            _ = try await model.setSessionHidden(
                                deviceID: session.deviceID,
                                sessionID: session.sessionID,
                                hidden: false
                            )
                            if wasPinned {
                                let client = try await model.tunnels.deviceClient(for: session.deviceID)
                                _ = try? await client.setSessionPinned(sessionID: session.sessionID, pinned: true)
                                await model.refreshDeviceSessionsDirect(deviceID: session.deviceID)
                            }
                            model.showToast("对话已恢复显示。", tone: "success")
                        } catch {
                            model.showToast(error.localizedDescription, tone: "error")
                        }
                    }
                }
            } catch {
                model.showToast(error.localizedDescription, tone: "error")
            }
        }
    }

    // MARK: - Project Filter Menu (3-dot `ellipsis` icon right next to `项目` label)

    private func projectFilterMenu(visibleSessions: [MergedSessionItem]) -> some View {
        let agents = availableAgentsForFilter(from: visibleSessions)
        return Menu {
            Section("按工作设备筛选") {
                Picker("工作设备", selection: $filterDeviceID) {
                    Text("全部设备").tag("all")
                    ForEach(homeNonEncryptedDevices, id: \.id) { dev in
                        Text(dev.name).tag(dev.id)
                    }
                }
            }
            if !agents.isEmpty {
                Section("按 Agent 筛选") {
                    Picker("Agent", selection: $filterAgentID) {
                        Text("全部 Agent").tag("all")
                        ForEach(agents, id: \.self) { agentID in
                            Text(SessionAgentIcon.displayName(for: agentID)).tag(agentID)
                        }
                    }
                }
            }
            if filterDeviceID != "all" || homeNonEncryptedDevices.count == 1 {
                let targetID = filterDeviceID != "all" ? filterDeviceID : (homeNonEncryptedDevices.first?.id ?? "")
                if !targetID.isEmpty {
                    Section("排序方式") {
                        Picker("排序方式", selection: Binding(
                            get: { model.deviceSortModes[targetID] ?? .recent },
                            set: { next in Task { await model.setDeviceSortMode(deviceID: targetID, mode: next) } }
                        )) {
                            Text("最近活动").tag(SessionSortMode.recent)
                            Text("手动排序").tag(SessionSortMode.manual)
                        }
                    }
                }
            }
            if hasActiveFilter {
                Divider()
                Button("清除筛选") {
                    withAnimation(expandAnimation) {
                        filterDeviceID = "all"
                        filterAgentID = "all"
                    }
                }
            }
        } label: {
            ZStack(alignment: .topTrailing) {
                AppSymbol("ellipsis", size: 15)
                    .foregroundStyle(hasActiveFilter ? .primary : .secondary)
                    .frame(width: 28, height: 28)
                if hasActiveFilter {
                    Circle()
                        .fill(Color.primary)
                        .frame(width: 5, height: 5)
                        .offset(x: -2, y: 4)
                }
            }
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(.plain)
        .accessibilityLabel("筛选项目与对话")
    }

    // MARK: - Bottom Liquid Glass Bar (`[新对话]` + `[Avatar]`)

    private var bottomFloatingBar: some View {
        HStack(spacing: 0) {
            AppGlassButton("新对话", systemImage: "square.and.pencil", style: .prominent, maxWidth: nil) {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onSelectDestination(.newSession(deviceID: drill.activeDeviceID))
            }
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(1)

            Spacer(minLength: 6)

            GlassEffectContainer(spacing: 6) {
                HStack(spacing: 6) {
                    Button {
                        model.showingSettings = true
                    } label: {
                        if model.isLanOnlyMode {
                            AppSymbol("gearshape", size: 19)
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .frame(width: 38, height: 38)
                        } else {
                            AccountAvatarView(
                                displayName: model.currentUser?.label ?? "?",
                                avatarURL: model.currentUserAvatarURL,
                                size: 38
                            )
                        }
                    }
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel(model.isLanOnlyMode ? "设置" : "账号与设置")

                    if model.updateState.hasUnignoredUpdate {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            model.showingUpdateSheet = true
                        } label: {
                            ZStack(alignment: .topTrailing) {
                                AppSymbol("arrow.down.to.line", size: 17)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    .frame(width: 30, height: 30)
                                Circle()
                                    .fill(AppUpdateCopy.indicatorColor)
                                    .frame(width: 7, height: 7)
                                    .offset(x: -2, y: 2)
                            }
                            .frame(width: 32, height: 32)
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(.circle)
                        .accessibilityLabel(model.updateSidebarAccessibilityLabel)
                        .accessibilityIdentifier("sidebar.updateButton")
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                    }
                }
            }
            .animation(.snappy(duration: 0.24), value: model.updateState.hasUnignoredUpdate)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 10)
        .padding(.leading, safeAreaInsets.leading + 14)
        .padding(.trailing, safeAreaInsets.trailing + 14)
        .padding(.bottom, max(safeAreaInsets.bottom, 12))
    }

    // MARK: - Drill Helpers

    private func openEncryptedDrill(deviceID: String) {
        let needsMountFirst = (drill.retainedDeviceID != deviceID)
        drill.cancelTasks()
        drill.retainedDeviceID = deviceID

        if needsMountFirst {
            // Commit Pane 2 offscreen at `+slideDistance` before starting the spring slide
            // so view construction & initial layout never stall Frame 0, and Enter slides in
            // smoothly from the right edge in exact symmetry with Exit.
            drill.openTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(24))
                guard !Task.isCancelled, drill.retainedDeviceID == deviceID else { return }
                drill.activeDeviceID = deviceID
                drill.openTask = nil
            }
        } else {
            drill.activeDeviceID = deviceID
        }

        if let dev = model.devices.first(where: { $0.id == deviceID }),
           dev.presence == "online",
           model.isDevicePaired(deviceID) {
            // Defer remote refresh until after the 260ms horizontal slide settles so incoming
            // session/project mutations never trigger a mid-animation layout stall.
            drill.refreshTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(320))
                guard !Task.isCancelled, drill.activeDeviceID == deviceID else { return }
                await model.refreshEncryptedDeviceSessions(deviceID: deviceID)
                await model.refreshDeviceMetadata(deviceID: deviceID)
                drill.refreshTask = nil
            }
        }
    }

    private func closeEncryptedDrill() {
        drill.cancelTasks()
        drill.activeDeviceID = nil
        drill.cleanupTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled, drill.activeDeviceID == nil else { return }
            drill.retainedDeviceID = nil
            drill.cleanupTask = nil
        }
    }

    private func encryptedDeviceSubtitle(device: ListDevicesResponseDeviceRecord, isPaired: Bool, isDowngraded: Bool = false) -> String {
        if device.isShared {
            let owner = device.trimmedOwnerDisplayName ?? "共享设备"
            if isDowngraded { return "由 \(owner) 共享 · 已切回标准保护" }
            if device.modeHint == "encrypted" {
                if device.presence != "online" { return "由 \(owner) 共享 · 离线" }
                return isPaired ? "由 \(owner) 共享 · 端到端加密" : "由 \(owner) 共享 · 未配对 · 端到端加密"
            }
            return device.presence == "online" ? "由 \(owner) 共享 · 在线" : "由 \(owner) 共享 · 离线"
        }
        if isDowngraded { return "已切回标准保护 · 已拦截" }
        if device.presence != "online" { return "端到端加密 · 离线" }
        return isPaired ? "端到端加密 · 已连接" : "端到端加密 · 未配对"
    }
}

@MainActor
@Observable
private final class SidebarDrillState {
    var activeDeviceID: String?
    var retainedDeviceID: String?
    var paneWidth: CGFloat = 0

    @ObservationIgnored var openTask: Task<Void, Never>?
    @ObservationIgnored var cleanupTask: Task<Void, Never>?
    @ObservationIgnored var refreshTask: Task<Void, Never>?

    func cancelTasks() {
        openTask?.cancel()
        openTask = nil
        cleanupTask?.cancel()
        cleanupTask = nil
        refreshTask?.cancel()
        refreshTask = nil
    }
}

/// Observes ONLY `drill.retainedDeviceID` (never `drill.activeDeviceID`), so toggling
/// `activeDeviceID` during Enter/Exit never re-evaluates the detail pane's `ScrollView` or
/// `sidebarSections(...)` on the animation start frame.
private struct SidebarDrillDetailHost<Detail: View>: View {
    let drill: SidebarDrillState
    @ViewBuilder let detail: (String) -> Detail

    var body: some View {
        ZStack {
            if let deviceID = drill.retainedDeviceID {
                detail(deviceID)
                    .id(deviceID)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Symmetric top & bottom sidebar edge fade without `.soft` blur:
/// - Both top and bottom edges share the exact same `fadeSpan` (56pt), overhang (10pt), and
///   smooth cosine-eased alpha ramp so scrolling rows enter the top wordmark area and bottom
///   floating Liquid Glass bar with identical visual softness and full-bleed screen-edge extent.
/// - On the compact slide-over drawer (`.drawer`), the sidebar rests on an opaque solid
///   `systemBackground` canvas; using two lightweight `.overlay` gradient strips instead of
///   `.mask` produces mathematically identical pixels (`S·α + B·(1-α)`) with ZERO CoreAnimation
///   offscreen render passes or FBO re-rasterization during 120Hz `scaleEffect` open/close motion.
/// - On translucent native Liquid Glass split sidebars (`.nativeSidebar`), uses a `GeometryReader`-free
///   `VStack` `.mask` with the exact same symmetric fade spec.
private enum SidebarEdgeFadeSpec {
    static let fadeSpan: CGFloat = 56
    static let overhang: CGFloat = 10
    /// Monotonic cosine-eased veil opacity (`1` at screen edge -> `0` at inner fade boundary).
    static let ramp: [(fraction: Double, veilOpacity: Double)] = [
        (0.00, 1.00),
        (0.20, 0.94),
        (0.40, 0.76),
        (0.60, 0.44),
        (0.80, 0.14),
        (1.00, 0.00),
    ]

    static func topOverlayStops(height: CGFloat, background: Color) -> [Gradient.Stop] {
        let total = max(1, height)
        let span = min(fadeSpan, total)
        let solidEnd = Double(max(0, total - span) / total)
        let spanFrac = 1.0 - solidEnd
        var stops: [Gradient.Stop] = [.init(color: background, location: 0)]
        for step in ramp {
            let loc = min(1, max(0, solidEnd + spanFrac * step.fraction))
            stops.append(.init(color: background.opacity(step.veilOpacity), location: loc))
        }
        return stops
    }

    static func bottomOverlayStops(height: CGFloat, background: Color) -> [Gradient.Stop] {
        let total = max(1, height)
        let span = min(fadeSpan, total)
        let fadeEnd = Double(span / total)
        var stops: [Gradient.Stop] = []
        for step in ramp.reversed() {
            let loc = min(1, max(0, fadeEnd * (1.0 - step.fraction)))
            stops.append(.init(color: background.opacity(step.veilOpacity), location: loc))
        }
        if fadeEnd < 0.999 {
            stops.append(.init(color: background, location: 1))
        }
        return stops
    }

    static func topMaskStops(height: CGFloat) -> [Gradient.Stop] {
        let total = max(1, height)
        let span = min(fadeSpan, total)
        let clearEnd = Double(max(0, total - span) / total)
        let spanFrac = 1.0 - clearEnd
        var stops: [Gradient.Stop] = [.init(color: .clear, location: 0)]
        for step in ramp {
            let loc = min(1, max(0, clearEnd + spanFrac * step.fraction))
            stops.append(.init(color: .black.opacity(1.0 - step.veilOpacity), location: loc))
        }
        return stops
    }

    static func bottomMaskStops(height: CGFloat) -> [Gradient.Stop] {
        let total = max(1, height)
        let span = min(fadeSpan, total)
        let fadeEnd = Double(span / total)
        var stops: [Gradient.Stop] = []
        for step in ramp.reversed() {
            let loc = min(1, max(0, fadeEnd * (1.0 - step.fraction)))
            stops.append(.init(color: .black.opacity(1.0 - step.veilOpacity), location: loc))
        }
        if fadeEnd < 0.999 {
            stops.append(.init(color: .clear, location: 1))
        }
        return stops
    }
}

private struct SidebarEdgeFadeModifier: ViewModifier {
    let presentation: SidebarDrawerPresentation
    let fallbackTopInset: CGFloat
    let fallbackBottomInset: CGFloat

    @State private var measuredSafeAreaInsets = EdgeInsets()

    func body(content: Content) -> some View {
        if presentation == .nativeSidebar {
            let topHeight = max(measuredSafeAreaInsets.top, fallbackTopInset) + SidebarEdgeFadeSpec.overhang
            let bottomHeight = max(measuredSafeAreaInsets.bottom, fallbackBottomInset) + SidebarEdgeFadeSpec.overhang
            content
                .onGeometryChange(for: EdgeInsets.self) { $0.safeAreaInsets } action: { newInsets in
                    if abs(measuredSafeAreaInsets.top - newInsets.top) > 0.5
                        || abs(measuredSafeAreaInsets.bottom - newInsets.bottom) > 0.5 {
                        measuredSafeAreaInsets = newInsets
                    }
                }
                .mask {
                    VStack(spacing: 0) {
                        LinearGradient(
                            stops: SidebarEdgeFadeSpec.topMaskStops(height: topHeight),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: topHeight)

                        Color.black
                            .frame(maxHeight: .infinity)

                        LinearGradient(
                            stops: SidebarEdgeFadeSpec.bottomMaskStops(height: bottomHeight),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: bottomHeight)
                    }
                    .ignoresSafeArea()
                }
        } else {
            let topHeight = fallbackTopInset + SidebarEdgeFadeSpec.overhang
            let bottomHeight = fallbackBottomInset + SidebarEdgeFadeSpec.overhang
            let bg = Color(uiColor: .systemBackground)
            content
                .overlay {
                    VStack(spacing: 0) {
                        LinearGradient(
                            stops: SidebarEdgeFadeSpec.topOverlayStops(height: topHeight, background: bg),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: topHeight)

                        Spacer(minLength: 0)

                        LinearGradient(
                            stops: SidebarEdgeFadeSpec.bottomOverlayStops(height: bottomHeight, background: bg),
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: bottomHeight)
                    }
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                }
        }
    }
}

private struct SidebarDrillTrack<Home: View, Detail: View>: View {
    let drill: SidebarDrillState
    let reduceMotion: Bool
    let home: Home
    @ViewBuilder let detail: (String) -> Detail

    private var drillAnimation: Animation? {
        reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.0)
    }

    var body: some View {
        let isDrilled = (drill.activeDeviceID != nil)
        let slideDistance = drill.paneWidth > 0 ? drill.paneWidth : 320

        ZStack {
            home
                .allowsHitTesting(!isDrilled)
                .accessibilityHidden(isDrilled)
                .opacity(isDrilled ? 0 : 1)
                .offset(x: isDrilled ? -slideDistance : 0)

            SidebarDrillDetailHost(drill: drill, detail: detail)
                .opacity(isDrilled ? 1 : 0)
                .allowsHitTesting(isDrilled)
                .accessibilityHidden(!isDrilled)
                .offset(x: isDrilled ? 0 : slideDistance)
        }
        .animation(drillAnimation, value: isDrilled)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { newWidth in
            if newWidth > 0, abs(drill.paneWidth - newWidth) > 0.5 {
                drill.paneWidth = newWidth
            }
        }
    }
}

// MARK: - Web-Aligned Capsule Row Components

private struct SidebarNewConversationCapsule: View {
    @Environment(\.colorScheme) private var colorScheme
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                AppSymbol("plus", size: 18)
                    .foregroundStyle(.primary)
                Text("新对话")
                    .font(.body.weight(.medium))
                    .foregroundStyle(.primary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 42)
            .background {
                Capsule()
                    .fill(isSelected ? AppTheme.sidebarSelectionFill(colorScheme) : Color.clear)
            }
            .overlay {
                Capsule()
                    .stroke(AppTheme.sidebarBorder(colorScheme), lineWidth: 1)
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

private struct SidebarCapsuleMenuRow: View {
    @Environment(\.colorScheme) private var colorScheme
    let title: String
    let symbol: String
    let isSelected: Bool
    var muted: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                AppSymbol(symbol, size: 18)
                    .foregroundStyle(muted ? .secondary : .primary)
                Text(title)
                    .font(isSelected ? .body.weight(.medium) : .body)
                    .foregroundStyle(muted ? .secondary : .primary)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background {
                if isSelected {
                    Capsule()
                        .fill(AppTheme.sidebarSelectionFill(colorScheme))
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

private struct SidebarCollapsibleSectionHeader<LeadingAccessory: View, TrailingActions: View>: View {
    let title: String
    @Binding var isExpanded: Bool
    var reduceMotion: Bool = false
    @ViewBuilder var leadingAccessory: () -> LeadingAccessory
    @ViewBuilder var trailingActions: () -> TrailingActions

    init(
        title: String,
        isExpanded: Binding<Bool>,
        reduceMotion: Bool = false,
        @ViewBuilder leadingAccessory: @escaping () -> LeadingAccessory = { EmptyView() },
        @ViewBuilder trailingActions: @escaping () -> TrailingActions
    ) {
        self.title = title
        self._isExpanded = isExpanded
        self.reduceMotion = reduceMotion
        self.leadingAccessory = leadingAccessory
        self.trailingActions = trailingActions
    }

    private func toggleExpanded() {
        withAnimation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0)) {
            isExpanded.toggle()
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            Button(action: toggleExpanded) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)

            leadingAccessory()

            Spacer(minLength: 4)

            trailingActions()

            Button(action: toggleExpanded) {
                AppSymbol("chevron.right", size: 15)
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isExpanded ? "收起\(title)" : "展开\(title)")
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 32)
    }
}

private struct SidebarHeaderIconButton: View {
    let symbol: String
    let accessibilityLabel: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            AppSymbol(symbol, size: 15)
                .foregroundStyle(.secondary)
                .frame(width: 28, height: 28)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
    }
}

private struct SidebarDeviceCapsuleRow: View {
    @Environment(\.colorScheme) private var colorScheme

    let device: ListDevicesResponseDeviceRecord
    let isPaired: Bool
    let isDowngradeProblem: Bool
    let isLan: Bool
    let isCloudRelayed: Bool
    let isLanDirect: Bool
    let showsDrillChevron: Bool
    let isSelected: Bool
    let onTap: () -> Void
    let onOpenDevicePage: () -> Void
    let onNewConversation: () -> Void
    let onOpenSettings: () -> Void
    let onPair: () -> Void
    let onConfirmNormalFallback: () -> Void
    let onUnpair: () -> Void
    let onRemoveLanDevice: () -> Void
    let onLeaveShare: () -> Void

    private var isOnline: Bool { device.presence == "online" }
    private var needsPairing: Bool { !isLan && device.modeHint == "encrypted" && !isPaired }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                DeviceStatusIconView(
                    device: device,
                    isPaired: isPaired,
                    isDowngradeProblem: isDowngradeProblem,
                    isLan: isLan,
                    isCloudRelayed: isCloudRelayed
                )
                Text(device.name)
                    .font(isSelected ? .body.weight(.medium) : .body)
                    .foregroundStyle(isOnline ? .primary : .secondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if isDowngradeProblem {
                    AppSymbol("exclamationmark.circle", size: 15)
                        .foregroundStyle(.red)
                }
                if showsDrillChevron {
                    AppSymbol("chevron.right", size: 15)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background {
                if isSelected {
                    Capsule()
                        .fill(AppTheme.sidebarSelectionFill(colorScheme))
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .contextMenu {
            if isDowngradeProblem {
                Button(action: onConfirmNormalFallback) {
                    Label("以标准保护重新连接", systemImage: "exclamationmark.shield")
                }
            }
            if needsPairing && isOnline {
                Button(action: onPair) {
                    Label("核对安全码并连接", systemImage: "checkmark.shield")
                }
            }
            Button(action: onOpenDevicePage) {
                Label("打开设备页", systemImage: "desktopcomputer")
            }
            if isOnline && !needsPairing && !isDowngradeProblem {
                Button(action: onNewConversation) {
                    Label("在此设备新建对话", systemImage: "square.and.pencil")
                }
            }
            Button(action: onOpenSettings) {
                Label("设备设置", systemImage: "gearshape")
            }
            Divider()
            Button {
                UIPasteboard.general.string = device.id
            } label: {
                Label("复制设备 ID", systemImage: "doc.on.doc")
            }
            if isLanDirect {
                Divider()
                Button(role: .destructive, action: onRemoveLanDevice) {
                    Label("断开连接", systemImage: "wifi.slash")
                }
            } else if !isLan && isPaired && !isDowngradeProblem {
                Divider()
                Button(role: .destructive, action: onUnpair) {
                    Label("取消配对", systemImage: "lock.slash")
                }
            }
            if device.isShared {
                Divider()
                Button(role: .destructive, action: onLeaveShare) {
                    Label("退出共享", systemImage: "rectangle.portrait.and.arrow.right")
                }
            }
        }
    }
}

private struct SidebarSessionCapsuleRow: View {
    @Environment(\.colorScheme) private var colorScheme

    let session: MergedSessionItem
    let device: ListDevicesResponseDeviceRecord?
    let showAge: Bool
    let indented: Bool
    let showsDeviceDot: Bool
    let isSelected: Bool
    let canMoveUp: Bool
    let canMoveDown: Bool
    let onOpen: () -> Void
    let onTogglePinned: () -> Void
    let onMoveUp: () -> Void
    let onMoveDown: () -> Void
    let onMoveToTop: () -> Void
    let onMoveToBottom: () -> Void
    let onRename: () -> Void
    let onHide: () -> Void

    private var isActiveState: Bool {
        switch session.state {
        case "running", "waiting", "waiting_interaction", "error", "disconnected":
            return true
        default:
            return session.unread
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onOpen) {
                HStack(spacing: 10) {
                    SessionAgentBadgedIcon(
                        agent: session.agent,
                        device: device,
                        showsDeviceDot: showsDeviceDot,
                        size: 18
                    )

                    Text(session.title.isEmpty ? "未命名对话" : session.title)
                        .font((isSelected || session.unread) ? .body.weight(.medium) : .body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if isActiveState {
                        SessionIndicator(state: session.state, unread: session.unread)
                    } else if !isSelected, showAge {
                        let rel = SidebarTimeFormatter.shortAgo(iso: session.updatedAt)
                        if !rel.isEmpty {
                            Text(rel)
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .fixedSize()
                        }
                    }
                }
                .padding(.leading, indented ? 22 : 12)
                .padding(.trailing, isSelected ? 4 : 12)
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isSelected {
                Menu {
                    sessionMenuItems
                } label: {
                    AppSymbol("ellipsis", size: 16)
                        .foregroundStyle(.secondary)
                        .frame(width: 32, height: 38)
                        .contentShape(Rectangle())
                }
                .padding(.trailing, 6)
            }
        }
        .background {
            if isSelected {
                Capsule()
                    .fill(AppTheme.sidebarSelectionFill(colorScheme))
            }
        }
        .contextMenu {
            sessionMenuItems
        }
    }

    @ViewBuilder
    private var sessionMenuItems: some View {
        Button(action: onOpen) {
            Label("打开对话", systemImage: "text.bubble")
        }
        Button(action: onTogglePinned) {
            Label(session.pinned ? "取消置顶" : "置顶", systemImage: session.pinned ? "pin.slash" : "pin")
        }
        Button(action: onRename) {
            Label("重命名", systemImage: "pencil")
        }
        if canMoveUp || canMoveDown {
            Divider()
            if canMoveUp {
                Button(action: onMoveUp) {
                    Label("上移", systemImage: "arrow.up")
                }
                Button(action: onMoveToTop) {
                    Label("移至顶部", systemImage: "arrow.up.to.line")
                }
            }
            if canMoveDown {
                Button(action: onMoveDown) {
                    Label("下移", systemImage: "arrow.down")
                }
                Button(action: onMoveToBottom) {
                    Label("移至底部", systemImage: "arrow.down.to.line")
                }
            }
        }
        Divider()
        Button {
            UIPasteboard.general.string = session.sessionID
        } label: {
            Label("复制对话 ID", systemImage: "doc.on.doc")
        }
        Button(action: onHide) {
            Label("隐藏对话", systemImage: "eye.slash")
        }
    }
}

struct SessionIndicator: View {
    let state: String
    let unread: Bool

    var body: some View {
        switch state {
        case "waiting", "waiting_interaction":
            // Matches Web v3 `SessionStatus`: 8pt amber warning dot (`size-2 rounded-full bg-warning`).
            Circle()
                .fill(Color.orange)
                .frame(width: 8, height: 8)
                .accessibilityLabel("等待回应")
        case "running":
            WebSpinner(size: 14)
                .accessibilityLabel("运行中")
        case "error", "disconnected":
            AppSymbol("exclamationmark.circle", size: 14)
                .foregroundStyle(.red)
                .accessibilityLabel("出错")
        default:
            if unread {
                // Matches Web v3 `SessionStatus`: 8pt foreground dot (`size-2 rounded-full bg-foreground`).
                Circle()
                    .fill(Color.primary)
                    .frame(width: 8, height: 8)
                    .accessibilityLabel("未读")
            }
        }
    }
}

// MARK: - Relative Time & Calendar Day Bucketing (`web-v3/lib/workbench/time.ts`)

enum SidebarTimeFormatter {
    struct DayBucket {
        let label: String
        let items: [MergedSessionItem]
    }

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private static let monthDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "M月d日"
        return f
    }()

    static func parseDate(_ iso: String) -> Date? {
        guard !iso.isEmpty else { return nil }
        return isoWithFractional.date(from: iso) ?? isoPlain.date(from: iso)
    }

    static func shortAgo(iso: String, now: Date = Date()) -> String {
        guard let date = parseDate(iso) else { return "" }
        let seconds = max(0, Int(now.timeIntervalSince(date).rounded()))
        if seconds < 60 { return "刚刚" }
        let minutes = Int((Double(seconds) / 60.0).rounded())
        if minutes < 60 { return "\(minutes) 分钟" }
        let hours = Int((Double(minutes) / 60.0).rounded())
        if hours < 24 { return "\(hours) 小时" }
        let days = Int((Double(hours) / 24.0).rounded())
        if days < 7 { return "\(days) 天" }
        let weeks = Int((Double(days) / 7.0).rounded())
        if days < 35 { return "\(weeks) 周" }
        return monthDayFormatter.string(from: date)
    }

    static func bucketByDay(_ sessions: [MergedSessionItem], now: Date = Date()) -> [DayBucket] {
        let cal = Calendar.current
        let startOfToday = cal.startOfDay(for: now)
        let startOfYesterday = cal.date(byAdding: .day, value: -1, to: startOfToday) ?? startOfToday
        let startOfLast7Days = cal.date(byAdding: .day, value: -7, to: startOfToday) ?? startOfToday

        var today: [MergedSessionItem] = []
        var yesterday: [MergedSessionItem] = []
        var week: [MergedSessionItem] = []
        var older: [MergedSessionItem] = []

        for item in sessions {
            guard let d = parseDate(item.updatedAt) else {
                older.append(item)
                continue
            }
            if d >= startOfToday {
                today.append(item)
            } else if d >= startOfYesterday {
                yesterday.append(item)
            } else if d >= startOfLast7Days {
                week.append(item)
            } else {
                older.append(item)
            }
        }

        var result: [DayBucket] = []
        if !today.isEmpty { result.append(DayBucket(label: "今天", items: today)) }
        if !yesterday.isEmpty { result.append(DayBucket(label: "昨天", items: yesterday)) }
        if !week.isEmpty { result.append(DayBucket(label: "过去 7 天", items: week)) }
        if !older.isEmpty { result.append(DayBucket(label: "更早", items: older)) }
        return result
    }
}

// MARK: - Create Project Sheet

private struct SidebarCreateProjectSheet: View {
    @Bindable var model: AppModel
    var preferredDeviceID: String?

    @Environment(\.dismiss) private var dismiss
    @State private var selectedDeviceID = ""
    @State private var cwdText = ""
    @State private var nameText = ""
    @State private var showsFolderPicker = false
    @State private var isSaving = false
    @State private var errorMessage: String?

    private var accessibleDevices: [ListDevicesResponseDeviceRecord] {
        model.devices.filter { model.isDeviceAccessible($0) }
    }

    private var selectedDevice: ListDevicesResponseDeviceRecord? {
        accessibleDevices.first { $0.id == selectedDeviceID }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("目标工作设备") {
                    ForEach(accessibleDevices, id: \.id) { dev in
                        InlineSelectionButton(
                            title: dev.name,
                            detail: dev.presence == "online" ? "在线" : "离线",
                            isSelected: selectedDeviceID == dev.id
                        ) {
                            selectedDeviceID = dev.id
                        }
                    }
                }
                Section("项目文件夹") {
                    HStack {
                        TextField("/Users/name/code/project", text: $cwdText)
                            .font(.system(.body, design: .monospaced))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if selectedDevice != nil {
                            Button("浏览…") {
                                showsFolderPicker = true
                            }
                            .font(.subheadline)
                        }
                    }
                    TextField("显示名称（留空则使用文件夹名）", text: $nameText)
                        .autocorrectionDisabled()
                }
                if let errorMessage {
                    Section {
                        Text(errorMessage).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle("添加项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetEditorToolbar(
                    saveTitle: "添加项目",
                    isWorking: isSaving,
                    saveDisabled: selectedDeviceID.isEmpty || cwdText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    onCancel: { dismiss() },
                    onSave: { Task { await save() } }
                )
            }
            .sheet(isPresented: $showsFolderPicker) {
                if let selectedDevice {
                    DeviceDirectoryBrowserSheet(
                        model: model,
                        device: selectedDevice,
                        initialPath: cwdText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "." : cwdText
                    ) { picked in
                        cwdText = picked
                    }
                }
            }
            .onAppear {
                if let pref = preferredDeviceID, accessibleDevices.contains(where: { $0.id == pref }) {
                    selectedDeviceID = pref
                } else if selectedDeviceID.isEmpty, let first = accessibleDevices.first {
                    selectedDeviceID = first.id
                }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func save() async {
        let cwd = cwdText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !selectedDeviceID.isEmpty, !cwd.isEmpty else { return }
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }
        do {
            let trimmedName = nameText.trimmingCharacters(in: .whitespacesAndNewlines)
            _ = try await model.createProject(
                deviceID: selectedDeviceID,
                cwd: cwd,
                name: trimmedName.isEmpty ? nil : trimmedName
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
