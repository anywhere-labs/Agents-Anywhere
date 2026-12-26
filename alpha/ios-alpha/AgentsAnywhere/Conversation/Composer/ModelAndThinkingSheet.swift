// Unified Settings-style Conversation Options Sheet (Model + Thinking + Permission + Usage + Extra Options),
// 1:1 aligned with `AccountSettingsSheet` (`WebAlignedList` + `.insetGrouped` + trailing `SheetCloseToolbar`)
// and Web v3 `ConfigPickers` (`web-v3/components/conversation/config-pickers.tsx`).
//
// Tapping ANYWHERE on the composer's combined `[ (Permission) Model ⌄ ]` pill opens this single sheet
// for generous, motor-accessible touch targets.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

struct ModelAndThinkingSheet: View {
    let selections: [AAPSelection]
    var usage: AAPUsageSummary? = nil
    let deviceID: String?
    let agentID: String?
    var agentLabel: String = "Agent"
    let workspace: WorkspaceStore
    let settings: SettingsStore
    var canCompact: Bool = false
    var canEditSelections: Bool = true
    var selectionError: String? = nil
    let onSelectOption: (_ id: String, _ value: JSONValue) -> Void
    var onCompactContext: (() -> Void)? = nil

    @State private var usageExpanded: Bool
    @State private var draggingThoughtLabel: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    init(
        selections: [AAPSelection],
        usage: AAPUsageSummary? = nil,
        deviceID: String?,
        agentID: String?,
        agentLabel: String = "Agent",
        workspace: WorkspaceStore,
        settings: SettingsStore,
        canCompact: Bool = false,
        canEditSelections: Bool = true,
        selectionError: String? = nil,
        onSelectOption: @escaping (_ id: String, _ value: JSONValue) -> Void,
        onCompactContext: (() -> Void)? = nil
    ) {
        self.selections = selections
        self.usage = usage
        self.deviceID = deviceID
        self.agentID = agentID
        self.agentLabel = agentLabel
        self.workspace = workspace
        self.settings = settings
        self.canCompact = canCompact
        self.canEditSelections = canEditSelections
        self.selectionError = selectionError
        self.onSelectOption = onSelectOption
        self.onCompactContext = onCompactContext
        let initialExpanded: Bool = {
            #if DEBUG
            if Self.debugPreviewUsageEntry() != nil {
                return true
            }
            #endif
            if let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty {
                return settings.isPickerUsageExpanded(deviceID: deviceID, agentID: agentID)
            }
            return false
        }()
        self._usageExpanded = State(initialValue: initialExpanded)
    }

    private var partition: ComposerSelectionPartition {
        ComposerSelectionPartition.partition(selections)
    }

    private var usageEntry: SubscriptionUsageEntry {
        #if DEBUG
        if let debugEntry = Self.debugPreviewUsageEntry() {
            return debugEntry
        }
        #endif
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return .empty }
        return workspace.subscriptionUsageStore.entry(deviceID: deviceID, agentID: agentID)
    }

    private var deviceOnlineAndAccessible: Bool {
        guard let deviceID,
              let dev = workspace.devices.first(where: { $0.id == deviceID })
        else { return false }
        return dev.presence == "online" && workspace.isDeviceAccessible(dev)
    }

    private var hasUsageTarget: Bool {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return false }
        return true
    }

    private var knownUsageSupported: Bool? {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return false }
        return workspace.subscriptionUsageSupported(deviceID: deviceID, agentID: agentID)
    }

    private var isSharedDevice: Bool {
        workspace.isSharedDevice(deviceID)
    }

    private var showsUsageSection: Bool {
        #if DEBUG
        if Self.debugPreviewUsageEntry() != nil {
            return true
        }
        #endif
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return false }
        // Collaborators on shared devices cannot read the owner's subscription usage.
        if isSharedDevice { return false }
        // Show persisted/cached usage immediately when available, or whenever device is online & agent supports usage.
        if let explicitSupported = usageEntry.supported {
            return explicitSupported && (deviceOnlineAndAccessible || usageEntry.hasValidUsage)
        }
        guard deviceOnlineAndAccessible || usageEntry.hasValidUsage else { return false }
        return knownUsageSupported == true || usageEntry.hasValidUsage
    }

    private var showsDirectModelList: Bool {
        partition.model != nil
            && partition.thought == nil
            && partition.mode == nil
            && partition.rest.isEmpty
            && !showsUsageSection
    }

    private var showsDirectPermissionList: Bool {
        partition.mode != nil
            && partition.model == nil
            && partition.thought == nil
            && partition.rest.isEmpty
            && !showsUsageSection
    }

    private var sheetTitle: String {
        if showsDirectModelList, let model = partition.model, !model.label.isEmpty {
            return model.label
        }
        if showsDirectPermissionList {
            return "\(agentLabel) 可以做什么"
        }
        if partition.model != nil && partition.mode != nil {
            return "对话选项"
        }
        if partition.model != nil { return "模型" }
        if let thought = partition.thought, !thought.label.isEmpty { return thought.label }
        return "选项"
    }

    var body: some View {
        NavigationStack {
            WebAlignedList {
                if let selectionError, !selectionError.isEmpty {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            AppSymbol("exclamationmark.triangle", size: 16)
                                .foregroundStyle(Color.orange)
                            Text(selectionError)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 2)
                    }
                }

                if showsDirectModelList, let model = partition.model {
                    modelListSections(for: model, dismissOnPick: true)
                } else if showsDirectPermissionList, let mode = partition.mode {
                    permissionListSection(for: mode, dismissOnPick: true)
                } else {
                    if partition.model != nil || partition.thought != nil || partition.mode != nil {
                        Section {
                            if let model = partition.model {
                                NavigationLink {
                                    ModelOptionListSubpage(
                                        selection: model,
                                        title: model.label.isEmpty ? "模型" : model.label,
                                        cleanLabels: true,
                                        canEditSelections: canEditSelections,
                                        onSelect: { val in onSelectOption(model.id, val) },
                                        onCloseAll: { dismiss() }
                                    )
                                } label: {
                                    SettingsRow(
                                        title: model.label.isEmpty ? "模型" : model.label,
                                        symbol: "sparkles",
                                        value: ComposerSelectionPartition.cleanModelName(
                                            ComposerSelectionPartition.displayLabel(for: model)
                                        )
                                    )
                                }
                                .disabled(!canEditSelections || model.disabled == true || (model.options ?? []).isEmpty)
                            }

                            if let thought = partition.thought {
                                thoughtSliderRow(thought)
                            }

                            if let mode = partition.mode {
                                permissionNavigationRow(mode)
                            }
                        }
                    }

                    if showsUsageSection {
                        subscriptionUsageSection
                    }

                    if !partition.rest.isEmpty {
                        Section("选项") {
                            ForEach(partition.rest, id: \.id) { sel in
                                extraOptionRow(sel)
                            }
                        }
                    }

                    if partition.model == nil && partition.thought == nil && partition.mode == nil && partition.rest.isEmpty && !showsUsageSection {
                        Section {
                            Text("当前 Agent 暂无可调整的选项")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .navigationTitle(sheetTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact, preferLarge: usageExpanded)
        .onAppear {
            #if DEBUG
            if Self.debugPreviewUsageEntry() != nil {
                usageExpanded = true
            } else if let deviceID, let agentID, hasUsageTarget {
                usageExpanded = settings.isPickerUsageExpanded(deviceID: deviceID, agentID: agentID)
            }
            #else
            if let deviceID, let agentID, hasUsageTarget {
                usageExpanded = settings.isPickerUsageExpanded(deviceID: deviceID, agentID: agentID)
            }
            #endif
            triggerDetachedUsageLoadIfNeeded(force: false)
        }
        .onChange(of: usageExpanded) { _, expanded in
            if expanded {
                triggerDetachedUsageLoadIfNeeded(force: false)
            }
        }
        .onChange(of: showsUsageSection) { _, visible in
            if visible && usageExpanded {
                triggerDetachedUsageLoadIfNeeded(force: false)
            }
        }
        .task(id: "\(deviceID ?? ""):\(agentID ?? "")") {
            guard !isSharedDevice, let deviceID, !deviceID.isEmpty, deviceOnlineAndAccessible else { return }
            if knownUsageSupported == nil {
                await workspace.ensureAgentUsageCapabilities(deviceID: deviceID)
                triggerDetachedUsageLoadIfNeeded(force: false)
            }
        }
    }

    // MARK: - Permission Row (Inside Unified Sheet)

    private func permissionNavigationRow(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let curOpt = ComposerSelectionPartition.currentOption(for: mode)
        let level = ComposerModeLevel.resolve(value: current, tone: curOpt?.tone ?? mode.tone)
        let isWarning = ComposerSelectionPartition.isModeWarning(mode)
        let currentLabel = ComposerSelectionPartition.displayLabel(for: mode)
        let rowTitle = mode.label.isEmpty ? "权限" : mode.label

        return NavigationLink {
            PermissionOptionListSubpage(
                selection: mode,
                agentLabel: agentLabel,
                canEditSelections: canEditSelections,
                onSelect: { val in onSelectOption(mode.id, val) },
                onCloseAll: { dismiss() }
            )
        } label: {
            HStack(spacing: 12) {
                AppSymbol(level.symbolName, size: 18)
                    .foregroundStyle(
                        isWarning
                            ? Color.orange
                            : AppTheme.mutedForeground(colorScheme)
                    )
                    .frame(width: 22, alignment: .center)
                Text(rowTitle)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Text(currentLabel)
                    .font(.subheadline)
                    .foregroundStyle(isWarning ? Color.orange : .secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.vertical, 2)
        }
        .disabled(!canEditSelections || mode.disabled == true || (mode.options ?? []).isEmpty)
    }

    // MARK: - Direct Inline Sections (Single-Tap Mode)

    @ViewBuilder
    private func modelListSections(for model: AAPSelection, dismissOnPick: Bool) -> some View {
        let groups = ComposerSelectionPartition.groupedOptions(for: model)
        let current = ComposerSelectionPartition.currentStringValue(for: model)
        let showGroupHeaders = groups.count > 1

        ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
            Section {
                ForEach(group.items, id: \.value) { opt in
                    let selected = opt.value == current
                    Button {
                        if !selected {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onSelectOption(model.id, .string(opt.value))
                        }
                        if dismissOnPick { dismiss() }
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(ComposerSelectionPartition.cleanModelName(opt.label))
                                    .font(.body.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    .lineLimit(2)
                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        .lineLimit(2)
                                }
                            }
                            Spacer(minLength: 8)
                            if selected {
                                AppSymbol("checkmark", size: 16)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEditSelections || model.disabled == true)
                }
            } header: {
                if showGroupHeaders, let name = group.name, !name.isEmpty {
                    Text(name)
                }
            }
        }
    }

    private func permissionListSection(for mode: AAPSelection, dismissOnPick: Bool) -> some View {
        let options = mode.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let anyOptionHasTone = options.contains { $0.tone != nil }

        return Section {
            ForEach(options, id: \.value) { opt in
                let selected = opt.value == current
                let level = ComposerModeLevel.resolve(value: opt.value, tone: opt.tone ?? mode.tone)
                let isWarning = ComposerModeLevel.isElevatedWarning(
                    value: opt.value,
                    choiceTone: opt.tone,
                    optionTone: mode.tone,
                    anyOptionHasTone: anyOptionHasTone
                )
                Button {
                    if !selected {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectOption(mode.id, .string(opt.value))
                    }
                    if dismissOnPick { dismiss() }
                } label: {
                    HStack(alignment: .center, spacing: 12) {
                        AppSymbol(level.symbolName, size: 18)
                            .foregroundStyle(
                                isWarning
                                    ? Color.orange
                                    : AppTheme.mutedForeground(colorScheme)
                            )
                            .frame(width: 22, alignment: .center)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(opt.label)
                                .font(.body.weight(selected ? .semibold : .regular))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .lineLimit(2)
                            if let desc = opt.description, !desc.isEmpty {
                                Text(desc)
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        Spacer(minLength: 8)

                        if selected {
                            AppSymbol("checkmark", size: 16)
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                        }
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canEditSelections || mode.disabled == true)
            }
        } footer: {
            if let reason = mode.disabledReason, !reason.isEmpty, mode.disabled == true {
                Text(reason)
            }
        }
    }

    // MARK: - Effort Slider Row (1:1 with Web v3 `EffortSlider`)

    private func thoughtSliderRow(_ thought: AAPSelection) -> some View {
        let options = thought.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: thought)
        let activeLabel = draggingThoughtLabel ?? ComposerSelectionPartition.displayLabel(for: thought)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                AppSymbol("bolt", size: 18)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)
                Text(thought.label.isEmpty ? "思考" : thought.label)
                    .font(.body)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                Spacer(minLength: 8)
                Text(activeLabel)
                    .font(.subheadline)
                    .foregroundStyle(draggingThoughtLabel != nil ? AppTheme.primaryText(colorScheme) : AppTheme.secondaryText(colorScheme))
                    .lineLimit(1)
            }

            if !options.isEmpty {
                WebAlignedEffortSlider(
                    options: options,
                    currentValue: current,
                    disabled: !canEditSelections || thought.disabled == true,
                    onDragLabelChange: { label in
                        draggingThoughtLabel = label
                    }
                ) { nextValue in
                    onSelectOption(thought.id, .string(nextValue))
                }
            }
        }
        .padding(.vertical, 3)
    }

    // MARK: - Collapsible Subscription Usage Section (1:1 with Web v3 `PickerUsageSection`)

    private static var activeLocaleCode: String {
        Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
    }

    private var subscriptionUsageSection: some View {
        let entry = usageEntry
        return Section {
            HStack(spacing: 10) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    withAnimation(.smooth(duration: 0.2)) {
                        usageExpanded.toggle()
                    }
                    if let deviceID, let agentID, hasUsageTarget {
                        settings.setPickerUsageExpanded(deviceID: deviceID, agentID: agentID, expanded: usageExpanded)
                    }
                } label: {
                    HStack(spacing: 12) {
                        AppSymbol("chevron.down", size: 15)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                            .rotationEffect(.degrees(usageExpanded ? 0 : -90))
                            .frame(width: 22, alignment: .center)

                        Text("订阅用量")
                            .font(.body)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))

                        if usageExpanded, let plan = entry.usage?.plan, !plan.isEmpty {
                            Text("· \(plan)")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 8)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if usageExpanded {
                    HStack(spacing: 8) {
                        if entry.hasValidUsage, let queriedAt = entry.usage?.queriedAt {
                            TimelineView(.periodic(from: .now, by: 30)) { timeline in
                                let referenceNow = max(
                                    timeline.date.timeIntervalSince1970,
                                    queriedAt / 1000.0,
                                    entry.fetchedAt,
                                    entry.liveAt
                                )
                                Text(
                                    SubscriptionUsageLogic.formatAge(
                                        queriedAtMs: queriedAt,
                                        nowSeconds: referenceNow,
                                        locale: Self.activeLocaleCode
                                    )
                                )
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                            }
                        }

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            triggerDetachedUsageLoadIfNeeded(force: true)
                        } label: {
                            RotatingRefreshIcon(
                                isSpinning: entry.loading,
                                size: 15,
                                color: AppTheme.mutedForeground(colorScheme)
                            )
                            .frame(width: 20, height: 20)
                        }
                        .buttonStyle(.plain)
                        .disabled(entry.loading || !deviceOnlineAndAccessible)
                        .accessibilityLabel("刷新")
                    }
                }
            }

            if usageExpanded {
                subscriptionUsageBody(entry: entry)
            }
        }
    }

    @ViewBuilder
    private func subscriptionUsageBody(entry: SubscriptionUsageEntry) -> some View {
        if let usageError = entry.error, !entry.hasValidUsage {
            Text("无法获取用量：\(usageError)")
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else if entry.usage == nil {
            // Skeleton placeholders (only shown on first-ever cold load when zero disk cache exists).
            VStack(alignment: .leading, spacing: 10) {
                ForEach(0..<2, id: \.self) { _ in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Capsule().fill(AppTheme.secondaryFill(colorScheme)).frame(width: 56, height: 10)
                            Spacer()
                            Capsule().fill(AppTheme.secondaryFill(colorScheme)).frame(width: 72, height: 10)
                        }
                        Capsule().fill(AppTheme.secondaryFill(colorScheme)).frame(height: 5)
                    }
                }
            }
            .padding(.vertical, 4)
            .accessibilityLabel("正在获取订阅用量")
        } else if let usage = entry.usage {
            switch usage.status {
            case "signed_out":
                Text("未登录订阅账号。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            case "expired":
                Text("登录已过期。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            case "refresh_pending":
                Text("凭据已过期，下次使用后自动刷新。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            case "error":
                Text("无法获取用量：\(usage.error ?? "")")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            default:
                TimelineView(.periodic(from: .now, by: 30)) { timeline in
                    let referenceNow = max(
                        timeline.date.timeIntervalSince1970,
                        usage.queriedAt / 1000.0,
                        entry.fetchedAt,
                        entry.liveAt
                    )

                    VStack(alignment: .leading, spacing: 11) {
                        if usage.windows.isEmpty {
                            Text("当前套餐无用量限制。")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(usage.windows, id: \.name) { win in
                                let clamped = min(max(win.usedPercent / 100.0, 0), 1)
                                let pct = Int(win.usedPercent.rounded())
                                let resetText = SubscriptionUsageLogic.formatResetLabel(
                                    win.resetsAt,
                                    now: Date(timeIntervalSince1970: referenceNow)
                                )
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack(spacing: 6) {
                                        Text(SubscriptionUsageLogic.windowDisplayName(win.name))
                                            .font(.subheadline)
                                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                                        Spacer(minLength: 8)
                                        Text(
                                            resetText.map { "已用 \(pct)% · \($0)" }
                                                ?? "已用 \(pct)%"
                                        )
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(
                                            pct >= 90
                                                ? Color.red
                                                : AppTheme.secondaryText(colorScheme)
                                        )
                                    }
                                    GeometryReader { bar in
                                        ZStack(alignment: .leading) {
                                            Capsule()
                                                .fill(AppTheme.secondaryFill(colorScheme))
                                            Capsule()
                                                .fill(
                                                    pct >= 90
                                                        ? Color.red
                                                        : AppTheme.primaryText(colorScheme).opacity(0.72)
                                                )
                                                .frame(width: max(4, bar.size.width * clamped))
                                                .animation(.easeOut(duration: 0.2), value: clamped)
                                        }
                                    }
                                    .frame(height: 5)
                                }
                            }
                        }

                        if let credits = usage.credits {
                            HStack {
                                Text("余额")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Text(String(format: "%.2f", credits))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if let extra = usage.extra, extra.enabled == true {
                            HStack {
                                Text("额外额度")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Spacer()
                                let usedStr = String(format: "%g", extra.used ?? 0)
                                let limitStr = extra.monthlyLimit.map { " / " + String(format: "%g", $0) } ?? ""
                                let curStr = extra.currency.map { " \($0)" } ?? ""
                                Text("\(usedStr)\(limitStr)\(curStr)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if let err = entry.error, !err.isEmpty {
                            Text("刷新失败：\(err)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 3)
                }
            }
        }
    }

    // MARK: - Extra Options (`partition.rest`)

    @ViewBuilder
    private func extraOptionRow(_ sel: AAPSelection) -> some View {
        if sel.kind == "toggle" {
            Toggle(sel.label, isOn: Binding(
                get: { sel.boolValue ?? false },
                set: { onSelectOption(sel.id, .bool($0)) }
            ))
            .appToggleTint()
            .disabled(!canEditSelections || sel.disabled == true)
        } else if let pair = ComposerSelectionPartition.switchPair(for: sel) {
            let isOn = ComposerSelectionPartition.currentStringValue(for: sel) == pair.on
            Toggle(sel.label, isOn: Binding(
                get: { isOn },
                set: { onSelectOption(sel.id, .string($0 ? pair.on : pair.off)) }
            ))
            .appToggleTint()
            .disabled(!canEditSelections || sel.disabled == true)
        } else if sel.kind == "multi" {
            let options = sel.options ?? []
            let selected = Set(sel.values ?? (sel.stringValue.map { [$0] } ?? []))
            let summary: String = {
                if selected.isEmpty { return "—" }
                if selected.count == 1, let first = selected.first {
                    return options.first(where: { $0.value == first })?.label ?? first
                }
                return "\(selected.count)"
            }()
            NavigationLink {
                MultiOptionListSubpage(
                    selection: sel,
                    canEditSelections: canEditSelections,
                    onSelect: { val in onSelectOption(sel.id, val) },
                    onCloseAll: { dismiss() }
                )
            } label: {
                SettingsRow(title: sel.label, symbol: "layers", value: summary)
            }
            .disabled(!canEditSelections || sel.disabled == true || options.isEmpty)
        } else {
            let options = sel.options ?? []
            let summary = ComposerSelectionPartition.displayLabel(for: sel)
            NavigationLink {
                ModelOptionListSubpage(
                    selection: sel,
                    title: sel.label,
                    cleanLabels: false,
                    canEditSelections: canEditSelections,
                    onSelect: { val in onSelectOption(sel.id, val) },
                    onCloseAll: { dismiss() }
                )
            } label: {
                SettingsRow(title: sel.label, symbol: "layers", value: summary)
            }
            .disabled(!canEditSelections || sel.disabled == true || options.isEmpty)
        }
    }

    // MARK: - Detached Store Load Trigger (Never Cancelled on Sheet Dismiss)

    private func triggerDetachedUsageLoadIfNeeded(force: Bool) {
        #if DEBUG
        if Self.debugPreviewUsageEntry() != nil { return }
        #endif
        guard showsUsageSection,
              usageExpanded || force,
              let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty,
              deviceOnlineAndAccessible
        else { return }
        workspace.loadSubscriptionUsage(deviceID: deviceID, agentID: agentID, force: force)
    }

    #if DEBUG
    private static func debugPreviewUsageEntry() -> SubscriptionUsageEntry? {
        guard let mode = ProcessInfo.processInfo.environment["AA_DEBUG_PREVIEW_USAGE"], !mode.isEmpty else {
            return nil
        }
        let now = Date().timeIntervalSince1970
        let iso = ISO8601DateFormatter()
        let reset5h = iso.string(from: Date(timeIntervalSince1970: now + 3 * 3600 + 20 * 60))
        let reset7d = iso.string(from: Date(timeIntervalSince1970: now + 4 * 86400))
        let windows = [
            SubscriptionUsageResponse.Usage.Window(name: "five_hour", usedPercent: 28, resetsAt: reset5h),
            SubscriptionUsageResponse.Usage.Window(name: "seven_day", usedPercent: 63, resetsAt: reset7d),
        ]
        switch mode {
        case "cached":
            return SubscriptionUsageEntry(
                usage: .init(status: "ok", plan: "Max 20x", windows: windows, queriedAt: (now - 8 * 60) * 1000),
                supported: true,
                cached: true,
                loading: false,
                error: nil,
                fetchedAt: now,
                liveAt: 0
            )
        case "updating":
            return SubscriptionUsageEntry(
                usage: .init(status: "ok", plan: "Max 20x", windows: windows, queriedAt: (now - 8 * 60) * 1000),
                supported: true,
                cached: true,
                loading: true,
                error: nil,
                fetchedAt: now,
                liveAt: 0
            )
        case "live":
            return SubscriptionUsageEntry(
                usage: .init(status: "ok", plan: "Max 20x", windows: windows, queriedAt: now * 1000),
                supported: true,
                cached: false,
                loading: false,
                error: nil,
                fetchedAt: now,
                liveAt: now
            )
        default:
            return nil
        }
    }
    #endif
}

// MARK: - Permission Subpage (`{agent} 可以做什么`)

private struct PermissionOptionListSubpage: View {
    let selection: AAPSelection
    let agentLabel: String
    var canEditSelections: Bool = true
    let onSelect: (_ value: JSONValue) -> Void
    let onCloseAll: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let options = selection.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: selection)
        let anyOptionHasTone = options.contains { $0.tone != nil }

        WebAlignedList {
            Section {
                ForEach(options, id: \.value) { opt in
                    let selected = opt.value == current
                    let level = ComposerModeLevel.resolve(value: opt.value, tone: opt.tone ?? selection.tone)
                    let isWarning = ComposerModeLevel.isElevatedWarning(
                        value: opt.value,
                        choiceTone: opt.tone,
                        optionTone: selection.tone,
                        anyOptionHasTone: anyOptionHasTone
                    )
                    Button {
                        if !selected {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onSelect(.string(opt.value))
                        }
                        dismiss()
                    } label: {
                        HStack(alignment: .center, spacing: 12) {
                            AppSymbol(level.symbolName, size: 18)
                                .foregroundStyle(
                                    isWarning
                                        ? Color.orange
                                        : AppTheme.mutedForeground(colorScheme)
                                )
                                .frame(width: 22, alignment: .center)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(opt.label)
                                    .font(.body.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    .lineLimit(2)
                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }

                            Spacer(minLength: 8)

                            if selected {
                                AppSymbol("checkmark", size: 16)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEditSelections || selection.disabled == true)
                }
            } footer: {
                if let reason = selection.disabledReason, !reason.isEmpty, selection.disabled == true {
                    Text(reason)
                }
            }
        }
        .navigationTitle("\(agentLabel) 可以做什么")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SheetCloseToolbar(action: onCloseAll)
        }
    }
}

// MARK: - Single-Select Option Subpage (Grouped Model / Extra Option Picker)

private struct ModelOptionListSubpage: View {
    let selection: AAPSelection
    let title: String
    var cleanLabels: Bool = true
    var canEditSelections: Bool = true
    let onSelect: (_ value: JSONValue) -> Void
    let onCloseAll: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let groups = ComposerSelectionPartition.groupedOptions(for: selection)
        let current = ComposerSelectionPartition.currentStringValue(for: selection)
        let showGroupHeaders = groups.count > 1

        WebAlignedList {
            ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                Section {
                    ForEach(group.items, id: \.value) { opt in
                        let selected = opt.value == current
                        Button {
                            if !selected {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onSelect(.string(opt.value))
                            }
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(cleanLabels ? ComposerSelectionPartition.cleanModelName(opt.label) : opt.label)
                                        .font(.body.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                        .lineLimit(2)
                                    if let desc = opt.description, !desc.isEmpty {
                                        Text(desc)
                                            .font(.caption)
                                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                            .lineLimit(2)
                                    }
                                }
                                Spacer(minLength: 8)
                                if selected {
                                    AppSymbol("checkmark", size: 16)
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                }
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canEditSelections || selection.disabled == true)
                    }
                } header: {
                    if showGroupHeaders, let name = group.name, !name.isEmpty {
                        Text(name)
                    }
                }
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SheetCloseToolbar(action: onCloseAll)
        }
    }
}

// MARK: - Multi-Select Option Subpage

private struct MultiOptionListSubpage: View {
    let selection: AAPSelection
    var canEditSelections: Bool = true
    let onSelect: (_ value: JSONValue) -> Void
    let onCloseAll: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let options = selection.options ?? []
        let selected = Set(selection.values ?? (selection.stringValue.map { [$0] } ?? []))

        WebAlignedList {
            Section {
                ForEach(options, id: \.value) { opt in
                    let isChecked = selected.contains(opt.value)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        var next = selected
                        if isChecked { next.remove(opt.value) } else { next.insert(opt.value) }
                        onSelect(.array(Array(next).sorted().map { .string($0) }))
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(opt.label)
                                    .font(.body.weight(isChecked ? .semibold : .regular))
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    .lineLimit(2)
                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        .lineLimit(2)
                                }
                            }
                            Spacer(minLength: 8)
                            if isChecked {
                                AppSymbol("checkmark", size: 16)
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEditSelections || selection.disabled == true)
                }
            }
        }
        .navigationTitle(selection.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SheetCloseToolbar(action: onCloseAll)
        }
    }
}

// MARK: - Tactile Concentric Pill Effort Slider (1:1 Geometry with Web v3 `EffortSlider`)

private struct WebAlignedEffortSlider: View {
    let options: [AAPSelectionOption]
    let currentValue: String
    let disabled: Bool
    var onDragLabelChange: ((_ label: String?) -> Void)? = nil
    let onChange: (_ value: String) -> Void

    @State private var dragIndex: Int?
    @Environment(\.colorScheme) private var colorScheme

    private let trackHeight: CGFloat = 24
    private let thumbHeight: CGFloat = 20
    private let thumbWidth: CGFloat = 28
    private var inset: CGFloat { (trackHeight - thumbHeight) / 2 }
    private var edge: CGFloat { thumbWidth / 2 + inset }

    private var lastIndex: Int { max(0, options.count - 1) }

    private var rawCommittedIndex: Int? {
        options.firstIndex(where: { $0.value == currentValue })
    }

    private var committedIndex: Int {
        max(0, rawCommittedIndex ?? 0)
    }

    private var hasMatchedValue: Bool {
        dragIndex != nil || rawCommittedIndex != nil
    }

    private var activeIndex: Int {
        min(lastIndex, max(0, dragIndex ?? committedIndex))
    }

    var body: some View {
        VStack(spacing: 6) {
            GeometryReader { geo in
                let width = max(edge * 2 + 1, geo.size.width)
                let ratio: CGFloat = (lastIndex == 0 || !hasMatchedValue) ? 0 : CGFloat(activeIndex) / CGFloat(lastIndex)
                let fillWidth = edge * 2 + ratio * (width - edge * 2)
                let thumbCenterX = edge + ratio * (width - edge * 2)

                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(AppTheme.secondaryFill(colorScheme))
                        .frame(height: trackHeight)

                    if hasMatchedValue {
                        Capsule()
                            .fill(AppTheme.primaryText(colorScheme))
                            .frame(width: fillWidth, height: trackHeight)
                    }

                    ForEach(0..<options.count, id: \.self) { idx in
                        let stopRatio: CGFloat = lastIndex == 0 ? 0 : CGFloat(idx) / CGFloat(lastIndex)
                        let stopX = edge + stopRatio * (width - edge * 2)
                        Circle()
                            .fill(
                                (hasMatchedValue && idx <= activeIndex)
                                    ? AppTheme.appBackground(colorScheme).opacity(0.45)
                                    : AppTheme.primaryText(colorScheme).opacity(0.25)
                            )
                            .frame(width: 4, height: 4)
                            .position(x: stopX, y: trackHeight / 2)
                    }

                    if hasMatchedValue {
                        Capsule()
                            .fill(colorScheme == .dark ? AppTheme.secondaryFill(colorScheme) : AppTheme.appBackground(colorScheme))
                            .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.14), radius: 2, y: 1)
                            .frame(width: thumbWidth, height: thumbHeight)
                            .position(x: thumbCenterX, y: trackHeight / 2)
                    }
                }
                .frame(height: trackHeight)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard !disabled, lastIndex > 0 else { return }
                            let next = nearestIndex(for: value.location.x, width: width)
                            if next != activeIndex {
                                UISelectionFeedbackGenerator().selectionChanged()
                            }
                            dragIndex = next
                            onDragLabelChange?(options[next].label)
                        }
                        .onEnded { value in
                            guard !disabled else {
                                dragIndex = nil
                                onDragLabelChange?(nil)
                                return
                            }
                            let next = nearestIndex(for: value.location.x, width: width)
                            dragIndex = nil
                            onDragLabelChange?(nil)
                            let target = options[next]
                            if target.value != currentValue {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onChange(target.value)
                            }
                        }
                )
            }
            .frame(height: trackHeight)
            .opacity(disabled ? 0.45 : 1)
            .animation(.smooth(duration: 0.16), value: activeIndex)

            if options.count >= 2 {
                HStack {
                    Text(options.first?.label ?? "")
                    Spacer()
                    Text(options.last?.label ?? "")
                }
                .font(.caption2)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
            }
        }
    }

    private func nearestIndex(for x: CGFloat, width: CGFloat) -> Int {
        let usable = max(1, width - edge * 2)
        let normalized = (x - edge) / usable
        let clamped = min(1, max(0, normalized))
        return min(lastIndex, max(0, Int((clamped * CGFloat(lastIndex)).rounded())))
    }
}

/// CoreAnimation-driven rotating Lucide `RefreshCw` glyph matching Web v3's
/// `<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />`, capped at 30Hz.
private struct RotatingRefreshIcon: View {
    @Environment(\.aaAnimationsPaused) private var isPaused
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .body) private var scaledSize: CGFloat = 15

    let isSpinning: Bool
    let color: Color

    init(isSpinning: Bool, size: CGFloat = 15, color: Color) {
        self.isSpinning = isSpinning
        self._scaledSize = ScaledMetric(wrappedValue: size, relativeTo: .body)
        self.color = color
    }

    var body: some View {
        RotatingRefreshIconRepresentable(
            isSpinning: isSpinning && !isPaused && !reduceMotion,
            size: scaledSize,
            tintColor: UIColor(color)
        )
        .frame(width: scaledSize, height: scaledSize)
        .opacity(isSpinning && reduceMotion ? 0.5 : 1.0)
        .accessibilityHidden(true)
    }
}

private struct RotatingRefreshIconRepresentable: UIViewRepresentable {
    let isSpinning: Bool
    let size: CGFloat
    let tintColor: UIColor

    private static let rotationKey = "aa.refresh.spin"

    func makeUIView(context: Context) -> UIImageView {
        let imageView = UIImageView(image: AppSymbolImage.named("arrow.clockwise", pointSize: size))
        imageView.contentMode = .scaleAspectFit
        imageView.tintColor = tintColor
        updateRotation(on: imageView, spinning: isSpinning)
        return imageView
    }

    func updateUIView(_ uiView: UIImageView, context: Context) {
        uiView.image = AppSymbolImage.named("arrow.clockwise", pointSize: size)
        uiView.tintColor = tintColor
        updateRotation(on: uiView, spinning: isSpinning)
    }

    private func updateRotation(on view: UIImageView, spinning: Bool) {
        if spinning {
            guard view.layer.animation(forKey: Self.rotationKey) == nil else { return }
            let anim = CABasicAnimation(keyPath: "transform.rotation.z")
            anim.fromValue = 0.0
            anim.toValue = Double.pi * 2.0
            anim.duration = 0.9
            anim.repeatCount = .infinity
            anim.timingFunction = CAMediaTimingFunction(name: .linear)
            anim.isRemovedOnCompletion = false
            anim.preferredFrameRateRange = CAFrameRateRange(minimum: 20, maximum: 60, preferred: 30)
            view.layer.add(anim, forKey: Self.rotationKey)
        } else {
            view.layer.removeAnimation(forKey: Self.rotationKey)
        }
    }
}
