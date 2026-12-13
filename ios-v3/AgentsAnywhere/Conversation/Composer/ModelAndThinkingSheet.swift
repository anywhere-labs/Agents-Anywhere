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
    let appModel: AppModel
    var canCompact: Bool = false
    let onSelectOption: (_ id: String, _ value: JSONValue) -> Void
    var onCompactContext: (() -> Void)? = nil

    @State private var subscriptionUsage: SubscriptionUsageResponse?
    @State private var usageError: String?
    @State private var loadingQuota = false
    @State private var usageExpanded = false
    @State private var rpcUsageSupportedOverride: Bool?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var partition: ComposerSelectionPartition {
        ComposerSelectionPartition.partition(selections)
    }

    private var deviceOnlineAndAccessible: Bool {
        guard let deviceID,
              let dev = appModel.devices.first(where: { $0.id == deviceID })
        else { return false }
        return dev.presence == "online" && appModel.isDeviceAccessible(dev)
    }

    private var usageStorageKey: String? {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return nil }
        return "aa.v3.pickerUsageExpanded.\(deviceID):\(agentID)"
    }

    private var knownUsageSupported: Bool? {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty else { return false }
        return appModel.subscriptionUsageSupported(deviceID: deviceID, agentID: agentID)
    }

    private var showsUsageSection: Bool {
        guard deviceOnlineAndAccessible,
              let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty
        else { return false }
        // Match Web v3 `PickerUsageSection`: strictly capability-driven (`usage_supported == true`
        // from `aa.v3.Agents/list` / `Agents/watch`), never defaulting to visible for agents without
        // subscription quota support.
        if let rpcOverride = rpcUsageSupportedOverride {
            return rpcOverride
        }
        return knownUsageSupported == true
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
                                .disabled(model.disabled == true)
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
        .appSheetPresentation(.compact)
        .onAppear {
            if let key = usageStorageKey {
                usageExpanded = UserDefaults.standard.bool(forKey: key)
            }
        }
        .task(id: "\(deviceID ?? ""):\(agentID ?? "")") {
            rpcUsageSupportedOverride = nil
            subscriptionUsage = nil
            usageError = nil
            guard let deviceID, !deviceID.isEmpty, deviceOnlineAndAccessible else { return }
            if knownUsageSupported == nil {
                await appModel.ensureAgentUsageCapabilities(deviceID: deviceID)
            }
        }
        .task(id: "\(deviceID ?? ""):\(agentID ?? ""):\(showsUsageSection):\(usageExpanded)") {
            guard showsUsageSection, usageExpanded else { return }
            await loadSubscriptionQuota(refresh: false)
        }
    }

    // MARK: - Permission Row (Inside Unified Sheet)

    private func permissionNavigationRow(_ mode: AAPSelection) -> some View {
        let current = ComposerSelectionPartition.currentStringValue(for: mode)
        let level = ComposerModeLevel.resolve(value: current)
        let currentLabel = ComposerSelectionPartition.displayLabel(for: mode)
        let rowTitle = mode.label.isEmpty ? "权限" : mode.label

        return NavigationLink {
            PermissionOptionListSubpage(
                selection: mode,
                agentLabel: agentLabel,
                onSelect: { val in onSelectOption(mode.id, val) },
                onCloseAll: { dismiss() }
            )
        } label: {
            HStack(spacing: 12) {
                AppSymbol(level.symbolName, size: 18)
                    .foregroundStyle(
                        level.isElevatedWarning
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
                    .foregroundStyle(level.isElevatedWarning ? Color.orange : .secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.vertical, 2)
        }
        .disabled(mode.disabled == true || (mode.options ?? []).isEmpty)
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
                    .disabled(model.disabled == true)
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

        return Section {
            ForEach(options, id: \.value) { opt in
                let selected = opt.value == current
                let level = ComposerModeLevel.resolve(value: opt.value)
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
                                level.isElevatedWarning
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
                .disabled(mode.disabled == true)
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
        let activeLabel = ComposerSelectionPartition.displayLabel(for: thought)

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
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(1)
            }

            if !options.isEmpty {
                WebAlignedEffortSlider(
                    options: options,
                    currentValue: current,
                    disabled: thought.disabled == true
                ) { nextValue in
                    onSelectOption(thought.id, .string(nextValue))
                }
            }
        }
        .padding(.vertical, 3)
    }

    // MARK: - Collapsible Subscription Usage Section (1:1 with Web v3 `PickerUsageSection`)

    private var subscriptionUsageSection: some View {
        Section {
            HStack(spacing: 10) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    withAnimation(.smooth(duration: 0.2)) {
                        usageExpanded.toggle()
                    }
                    if let key = usageStorageKey {
                        if usageExpanded {
                            UserDefaults.standard.set(true, forKey: key)
                        } else {
                            UserDefaults.standard.removeObject(forKey: key)
                        }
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

                        if usageExpanded, let plan = subscriptionUsage?.usage?.plan, !plan.isEmpty {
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
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await loadSubscriptionQuota(refresh: true) }
                    } label: {
                        if loadingQuota {
                            WebSpinner(size: 14)
                        } else {
                            AppSymbol("arrow.clockwise", size: 15)
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(loadingQuota)
                    .accessibilityLabel("刷新")
                }
            }

            if usageExpanded {
                subscriptionUsageBody
            }
        }
    }

    @ViewBuilder
    private var subscriptionUsageBody: some View {
        if let usageError {
            Text("无法获取用量：\(usageError)")
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else if subscriptionUsage == nil {
            HStack(spacing: 10) {
                WebSpinner(size: 15)
                Text("正在获取订阅用量…")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 4)
        } else if let usage = subscriptionUsage?.usage {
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
                if usage.windows.isEmpty {
                    Text("当前套餐无用量限制。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 11) {
                        ForEach(usage.windows, id: \.name) { win in
                            let clamped = min(max(win.usedPercent / 100.0, 0), 1)
                            let pct = Int(win.usedPercent.rounded())
                            VStack(alignment: .leading, spacing: 5) {
                                HStack(spacing: 6) {
                                    Text(Self.windowDisplayName(win.name))
                                        .font(.subheadline)
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    Spacer(minLength: 8)
                                    Text(
                                        Self.formatResetLabel(win.resetsAt).map { "已用 \(pct)% · \($0)" }
                                            ?? "已用 \(pct)%"
                                    )
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(pct >= 90 ? Color.red : AppTheme.secondaryText(colorScheme))
                                }
                                GeometryReader { bar in
                                    ZStack(alignment: .leading) {
                                        Capsule()
                                            .fill(AppTheme.secondaryFill(colorScheme))
                                        Capsule()
                                            .fill(pct >= 90 ? Color.red : AppTheme.primaryText(colorScheme).opacity(0.72))
                                            .frame(width: max(4, bar.size.width * clamped))
                                    }
                                }
                                .frame(height: 5)
                            }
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
            .disabled(sel.disabled == true)
        } else if let pair = ComposerSelectionPartition.switchPair(for: sel) {
            let isOn = ComposerSelectionPartition.currentStringValue(for: sel) == pair.on
            Toggle(sel.label, isOn: Binding(
                get: { isOn },
                set: { onSelectOption(sel.id, .string($0 ? pair.on : pair.off)) }
            ))
            .disabled(sel.disabled == true)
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
                    onSelect: { val in onSelectOption(sel.id, val) },
                    onCloseAll: { dismiss() }
                )
            } label: {
                SettingsRow(title: sel.label, symbol: "layers", value: summary)
            }
            .disabled(sel.disabled == true || options.isEmpty)
        } else {
            let options = sel.options ?? []
            let summary = ComposerSelectionPartition.cleanModelName(
                ComposerSelectionPartition.displayLabel(for: sel)
            )
            NavigationLink {
                ModelOptionListSubpage(
                    selection: sel,
                    title: sel.label,
                    onSelect: { val in onSelectOption(sel.id, val) },
                    onCloseAll: { dismiss() }
                )
            } label: {
                SettingsRow(title: sel.label, symbol: "layers", value: summary)
            }
            .disabled(sel.disabled == true || options.isEmpty)
        }
    }

    // MARK: - Quota RPC & Formatting

    private func loadSubscriptionQuota(refresh: Bool) async {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty, deviceOnlineAndAccessible else {
            return
        }
        loadingQuota = true
        usageError = nil
        defer { loadingQuota = false }
        do {
            let res = try await appModel.tunnels.withAgentsClient(for: deviceID) { client in
                try await client.subscriptionUsage(agentID: agentID, refresh: refresh ? true : nil)
            }
            rpcUsageSupportedOverride = res.supported
            appModel.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: res.supported)
            if res.supported {
                subscriptionUsage = res
            } else {
                usageExpanded = false
            }
        } catch {
            usageError = error.localizedDescription
        }
    }

    /// 1:1 with `USAGE_WINDOW_KEYS` in `web-v3/lib/workbench/subscription-usage.ts` + `zh-CN-workbench.ts`.
    private static func windowDisplayName(_ raw: String) -> String {
        switch raw {
        case "five_hour": return "5 小时"
        case "seven_day": return "每周"
        case "seven_day_opus": return "每周 · Opus"
        case "seven_day_sonnet": return "每周 · Sonnet"
        case "seven_day_fable": return "每周 · Fable"
        case "30_day": return "30 天"
        case "gemini-5h": return "Gemini · 5 小时"
        case "gemini-weekly": return "Gemini · 每周"
        case "3p-5h": return "Claude / GPT · 5 小时"
        case "3p-weekly": return "Claude / GPT · 每周"
        default: return raw
        }
    }

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoBasic = ISO8601DateFormatter()

    private static func formatResetLabel(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        guard let date = isoWithFractional.date(from: iso) ?? isoBasic.date(from: iso) else { return nil }
        let diff = date.timeIntervalSinceNow
        guard diff > 60 else { return nil }
        let minutes = Int((diff / 60).rounded())
        if minutes >= 48 * 60 {
            return "\(minutes / 1440) 天后重置"
        }
        if minutes >= 60 {
            return "\(minutes / 60) 小时后重置"
        }
        return "\(minutes) 分钟后重置"
    }
}

// MARK: - Permission Subpage (`{agent} 可以做什么`)

private struct PermissionOptionListSubpage: View {
    let selection: AAPSelection
    let agentLabel: String
    let onSelect: (_ value: JSONValue) -> Void
    let onCloseAll: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let options = selection.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: selection)

        WebAlignedList {
            Section {
                ForEach(options, id: \.value) { opt in
                    let selected = opt.value == current
                    let level = ComposerModeLevel.resolve(value: opt.value)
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
                                    level.isElevatedWarning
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
                    .disabled(selection.disabled == true)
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
                        .disabled(selection.disabled == true)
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
                    .disabled(selection.disabled == true)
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
    let onChange: (_ value: String) -> Void

    @State private var dragIndex: Int?
    @Environment(\.colorScheme) private var colorScheme

    private let trackHeight: CGFloat = 24
    private let thumbHeight: CGFloat = 20
    private let thumbWidth: CGFloat = 28
    private var inset: CGFloat { (trackHeight - thumbHeight) / 2 }
    private var edge: CGFloat { thumbWidth / 2 + inset }

    private var lastIndex: Int { max(0, options.count - 1) }

    private var committedIndex: Int {
        max(0, options.firstIndex(where: { $0.value == currentValue }) ?? 0)
    }

    private var activeIndex: Int {
        min(lastIndex, max(0, dragIndex ?? committedIndex))
    }

    var body: some View {
        VStack(spacing: 6) {
            GeometryReader { geo in
                let width = max(edge * 2 + 1, geo.size.width)
                let ratio: CGFloat = lastIndex == 0 ? 0 : CGFloat(activeIndex) / CGFloat(lastIndex)
                let fillWidth = edge * 2 + ratio * (width - edge * 2)
                let thumbCenterX = edge + ratio * (width - edge * 2)

                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(AppTheme.secondaryFill(colorScheme))
                        .frame(height: trackHeight)

                    Capsule()
                        .fill(AppTheme.primaryText(colorScheme))
                        .frame(width: fillWidth, height: trackHeight)

                    ForEach(0..<options.count, id: \.self) { idx in
                        let stopRatio: CGFloat = lastIndex == 0 ? 0 : CGFloat(idx) / CGFloat(lastIndex)
                        let stopX = edge + stopRatio * (width - edge * 2)
                        Circle()
                            .fill(
                                idx <= activeIndex
                                    ? AppTheme.appBackground(colorScheme).opacity(0.45)
                                    : AppTheme.primaryText(colorScheme).opacity(0.25)
                            )
                            .frame(width: 4, height: 4)
                            .position(x: stopX, y: trackHeight / 2)
                    }

                    Capsule()
                        .fill(colorScheme == .dark ? AppTheme.secondaryFill(colorScheme) : AppTheme.appBackground(colorScheme))
                        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.14), radius: 2, y: 1)
                        .frame(width: thumbWidth, height: thumbHeight)
                        .position(x: thumbCenterX, y: trackHeight / 2)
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
                        }
                        .onEnded { value in
                            guard !disabled else {
                                dragIndex = nil
                                return
                            }
                            let next = nearestIndex(for: value.location.x, width: width)
                            dragIndex = nil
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
