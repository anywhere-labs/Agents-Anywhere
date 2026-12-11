// Single-page native Model & Thinking Sheet replacing V2's 2-level `ComposerOptionsSheet`.
// Renders:
// 1. Model list (with smooth ScrollViewReader pre-alignment to the active model)
// 2. Inline monochrome Thinking / Effort segmented selector
// 3. Compact Agent Subscription Usage quota bars (when supported by the device agent)
// 4. Additional non-toggle & toggle Agent options (`partition.rest`)
// 5. Optional Context Window usage & one-tap `压缩上下文` action

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

struct ModelAndThinkingSheet: View {
    let selections: [AAPSelection]
    let usage: AAPUsageSummary?
    let deviceID: String?
    let agentID: String?
    let appModel: AppModel
    var canCompact: Bool = false
    let onSelectOption: (_ id: String, _ value: JSONValue) -> Void
    var onCompactContext: (() -> Void)? = nil

    @State private var subscriptionUsage: SubscriptionUsageResponse?
    @State private var loadingQuota = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var partition: ComposerSelectionPartition {
        ComposerSelectionPartition.partition(selections)
    }

    private var deviceOnlineAndAccessible: Bool {
        guard let deviceID,
              let dev = appModel.devices.first(where: { $0.id == deviceID })
        else { return false }
        return dev.presence == "online" && appModel.isDeviceAccessible(dev)
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 14) {
                        if let model = partition.model {
                            modelSection(model)
                        }

                        if let thought = partition.thought {
                            thoughtSection(thought)
                        }

                        if let quota = subscriptionUsage, quota.supported, let u = quota.usage, !u.windows.isEmpty {
                            subscriptionQuotaSection(u)
                        }

                        if !partition.rest.isEmpty {
                            extraOptionsSection(partition.rest)
                        }

                        if let usage,
                           let used = usage.contextUsedTokens,
                           let limit = usage.contextLimitTokens,
                           limit > 0 {
                            contextWindowSection(used: used, limit: limit)
                        }

                        if partition.model == nil && partition.thought == nil && partition.rest.isEmpty && usage?.contextLimitTokens == nil {
                            Text("当前 Agent 暂无可调整的模型或选项")
                                .font(.footnote)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .padding(.vertical, 24)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .padding(.bottom, 24)
                    .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: selections)
                }
                .background(AppTheme.appBackground(colorScheme))
                .onAppear {
                    if let model = partition.model {
                        let current = ComposerSelectionPartition.currentStringValue(for: model)
                        if !current.isEmpty {
                            DispatchQueue.main.async {
                                proxy.scrollTo("model:\(current)", anchor: .center)
                            }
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
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(AppTheme.appBackground(colorScheme))
        .task(id: "\(deviceID ?? ""):\(agentID ?? "")") {
            await loadSubscriptionQuota(refresh: false)
        }
    }

    private var sheetTitle: String {
        if let model = partition.model, !model.label.isEmpty {
            return model.label
        }
        if let thought = partition.thought, !thought.label.isEmpty {
            return thought.label
        }
        return "选项"
    }

    // MARK: - Model List Card (1:1 grouped & cleaned labels with Web v3)

    private func modelSection(_ model: AAPSelection) -> some View {
        let groups = ComposerSelectionPartition.groupedOptions(for: model)
        let current = ComposerSelectionPartition.currentStringValue(for: model)
        let showGroupHeaders = groups.count > 1

        return VStack(spacing: 0) {
            ForEach(Array(groups.enumerated()), id: \.offset) { gIdx, group in
                if showGroupHeaders, let groupName = group.name, !groupName.isEmpty {
                    if gIdx > 0 {
                        Divider()
                            .overlay(AppTheme.border(colorScheme))
                    }
                    HStack {
                        Text(groupName)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, 4)
                }

                ForEach(Array(group.items.enumerated()), id: \.element.value) { index, opt in
                    if index > 0 || (gIdx > 0 && !showGroupHeaders) {
                        Divider()
                            .overlay(AppTheme.border(colorScheme))
                            .padding(.leading, 16)
                    }
                    let selected = opt.value == current
                    Button {
                        guard !selected else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSelectOption(model.id, .string(opt.value))
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(ComposerSelectionPartition.cleanModelName(opt.label))
                                    .font(.subheadline.weight(selected ? .semibold : .regular))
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
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(model.disabled == true)
                    .id("model:\(opt.value)")
                }
            }
        }
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    // MARK: - Thinking / Effort Segmented Card

    private func thoughtSection(_ thought: AAPSelection) -> some View {
        let options = thought.options ?? []
        let current = ComposerSelectionPartition.currentStringValue(for: thought)
        let activeLabel = ComposerSelectionPartition.displayLabel(for: thought)

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(thought.label.isEmpty ? "思考" : thought.label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                Spacer()
                Text(activeLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
            }

            if options.count <= 5 {
                HStack(spacing: 3) {
                    ForEach(options, id: \.value) { opt in
                        thoughtSegmentButton(
                            option: opt,
                            selected: opt.value == current,
                            disabled: thought.disabled == true,
                            selectionID: thought.id
                        )
                        .frame(maxWidth: .infinity)
                    }
                }
                .padding(3)
                .background(AppTheme.appBackground(colorScheme), in: Capsule())
                .overlay(Capsule().strokeBorder(AppTheme.border(colorScheme).opacity(0.6), lineWidth: 0.5))
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(options, id: \.value) { opt in
                            thoughtSegmentButton(
                                option: opt,
                                selected: opt.value == current,
                                disabled: thought.disabled == true,
                                selectionID: thought.id
                            )
                        }
                    }
                    .padding(3)
                }
                .background(AppTheme.appBackground(colorScheme), in: Capsule())
                .overlay(Capsule().strokeBorder(AppTheme.border(colorScheme).opacity(0.6), lineWidth: 0.5))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    private func thoughtSegmentButton(
        option: AAPSelectionOption,
        selected: Bool,
        disabled: Bool,
        selectionID: String
    ) -> some View {
        Button {
            guard !selected else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelectOption(selectionID, .string(option.value))
        } label: {
            Text(option.label)
                .font(.footnote.weight(selected ? .semibold : .regular))
                .foregroundStyle(
                    selected
                        ? AppTheme.primaryControlForeground(colorScheme)
                        : AppTheme.secondaryText(colorScheme)
                )
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .frame(maxWidth: .infinity)
                .background(
                    selected ? AppTheme.primaryControlBackground(colorScheme) : Color.clear,
                    in: Capsule()
                )
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }

    // MARK: - Subscription Usage Quota

    private func subscriptionQuotaSection(_ usage: SubscriptionUsageResponse.Usage) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(usage.plan.map { "订阅用量 · \($0)" } ?? "订阅用量")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                Spacer()
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await loadSubscriptionQuota(refresh: true) }
                } label: {
                    if loadingQuota {
                        ProgressView().controlSize(.mini)
                    } else {
                        AppSymbol("arrow.clockwise", size: 13)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                }
                .buttonStyle(.plain)
                .disabled(loadingQuota)
                .accessibilityLabel("刷新")
            }

            ForEach(usage.windows, id: \.name) { win in
                let clamped = min(max(win.usedPercent / 100.0, 0), 1)
                let pct = Int(win.usedPercent.rounded())
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(Self.windowDisplayName(win.name))
                            .font(.caption)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                        if let reset = Self.formatResetLabel(win.resetsAt) {
                            Text("· \(reset)")
                                .font(.caption2)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        Spacer()
                        Text("\(pct)%")
                            .font(.caption.monospacedDigit().weight(.medium))
                            .foregroundStyle(pct >= 90 ? .orange : AppTheme.secondaryText(colorScheme))
                    }
                    GeometryReader { bar in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(AppTheme.secondaryFill(colorScheme))
                            Capsule()
                                .fill(pct >= 90 ? Color.orange : AppTheme.primaryText(colorScheme).opacity(0.8))
                                .frame(width: max(4, bar.size.width * clamped))
                        }
                    }
                    .frame(height: 5)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    // MARK: - Extra Options (`partition.rest`)

    private func extraOptionsSection(_ items: [AAPSelection]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, sel in
                if index > 0 {
                    Divider()
                        .overlay(AppTheme.border(colorScheme))
                        .padding(.leading, 16)
                }
                if sel.kind == "toggle" {
                    HStack(spacing: 12) {
                        Text(sel.label)
                            .font(.subheadline)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { sel.boolValue ?? false },
                            set: { onSelectOption(sel.id, .bool($0)) }
                        ))
                        .labelsHidden()
                        .disabled(sel.disabled == true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                } else if let pair = ComposerSelectionPartition.switchPair(for: sel) {
                    let isOn = ComposerSelectionPartition.currentStringValue(for: sel) == pair.on
                    HStack(spacing: 12) {
                        Text(sel.label)
                            .font(.subheadline)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { isOn },
                            set: { onSelectOption(sel.id, .string($0 ? pair.on : pair.off)) }
                        ))
                        .labelsHidden()
                        .disabled(sel.disabled == true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                } else if sel.kind == "multi" {
                    let options = sel.options ?? []
                    let selected = Set(sel.values ?? (sel.stringValue.map { [$0] } ?? []))
                    let summaryText: String = {
                        if selected.isEmpty { return "—" }
                        if selected.count == 1, let first = selected.first {
                            return options.first(where: { $0.value == first })?.label ?? first
                        }
                        return "\(selected.count)"
                    }()
                    Menu {
                        Section(sel.label) {
                            ForEach(options, id: \.value) { opt in
                                let isChecked = selected.contains(opt.value)
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    var next = selected
                                    if isChecked { next.remove(opt.value) } else { next.insert(opt.value) }
                                    onSelectOption(sel.id, .array(Array(next).sorted().map { .string($0) }))
                                } label: {
                                    HStack {
                                        Text(opt.label)
                                        if isChecked {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Text(sel.label)
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                            Spacer()
                            Text(summaryText)
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .lineLimit(1)
                            AppSymbol("chevron.up.chevron.down", size: 13)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(sel.disabled == true || options.isEmpty)
                } else {
                    let options = sel.options ?? []
                    let current = ComposerSelectionPartition.currentStringValue(for: sel)
                    Menu {
                        Section(sel.label) {
                            ForEach(options, id: \.value) { opt in
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    onSelectOption(sel.id, .string(opt.value))
                                } label: {
                                    HStack {
                                        Text(ComposerSelectionPartition.cleanModelName(opt.label))
                                        if opt.value == current {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Text(sel.label)
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                            Spacer()
                            Text(ComposerSelectionPartition.cleanModelName(ComposerSelectionPartition.displayLabel(for: sel)))
                                .font(.subheadline)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .lineLimit(1)
                            AppSymbol("chevron.up.chevron.down", size: 13)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(sel.disabled == true || options.isEmpty)
                }
            }
        }
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    // MARK: - Context Window Summary

    private func contextWindowSection(used: Int, limit: Int) -> some View {
        let fraction = Double(used) / Double(limit)
        let pct = Int((min(max(fraction, 0), 1) * 100).rounded())
        return HStack(spacing: 12) {
            ContextRing(fraction: fraction)
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text("上下文窗口")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                Text("\(pct)% · \(used / 1000)k / \(limit / 1000)k tokens")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
            }
            Spacer(minLength: 8)
            if canCompact, let onCompactContext {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    dismiss()
                    onCompactContext()
                } label: {
                    Text("压缩")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .padding(.horizontal, 12)
                        .frame(height: 30)
                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }

    // MARK: - Quota RPC & Formatting

    private func loadSubscriptionQuota(refresh: Bool) async {
        guard let deviceID, let agentID, !deviceID.isEmpty, !agentID.isEmpty, deviceOnlineAndAccessible else {
            return
        }
        loadingQuota = true
        defer { loadingQuota = false }
        do {
            let client = try await appModel.tunnels.agentsClient(for: deviceID)
            let res = try await client.subscriptionUsage(agentID: agentID, refresh: refresh ? true : nil)
            if res.supported {
                subscriptionUsage = res
            }
        } catch {
            // Optional subscription usage read never blocks model selection.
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

    private static func formatResetLabel(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = formatter.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        guard let date else { return nil }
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
