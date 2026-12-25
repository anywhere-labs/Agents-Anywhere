import AAClientCore
import SwiftUI
import UIKit

/// Backend-driven native `导出上下文` sheet styled 1:1 with `AccountSettingsSheet` (`WebAlignedList` + `.insetGrouped`).
///
/// Calls `aa.v3.Device/export_session_context` on the device host so full history is loaded and filtered
/// server-side with smart adaptive stops defaulting to the ~50% midpoint. Older Connectors show a clear
/// update notice instead of running a divergent local fallback.
struct ExportContextSheet: View {
    let deviceID: String
    let sessionID: String
    let tunnels: DeviceTunnelPool
    let onCopyMarkdown: (_ artifact: SessionExportArtifact) -> Void
    let onShareFile: (_ artifact: SessionExportArtifact) -> Void
    let onHandoffNewSession: (_ artifact: SessionExportArtifact) -> Void

    private enum LoadState {
        case loading
        case ready(ExportSessionContextResponse)
        case unsupported
        case failed(String)
    }

    private static let largeTokenThreshold = 40_000

    @State private var loadState: LoadState = .loading
    @State private var filters: ExportContextFilters = .defaultFilters
    @State private var displayStopIndex: Int?
    @State private var requestedMaxTurns: Int?
    @State private var refreshing = false
    @State private var refreshError: String?
    @State private var previewExpanded = false
    @State private var requestNonce = 0
    @State private var fetchTask: Task<Void, Never>?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            contentView
                .navigationTitle("导出对话上下文")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetCloseToolbar { dismiss() }
                }
        }
        .appSheetPresentation(.compact, preferLarge: previewExpanded)
        .onAppear {
            triggerFetch(maxTurns: nil, filters: filters, debounceMs: 0)
        }
        .onDisappear {
            fetchTask?.cancel()
            fetchTask = nil
        }
    }

    @ViewBuilder
    private var contentView: some View {
        switch loadState {
        case .loading:
            WebAlignedList {
                Section {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("正在整理对话上下文…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 24)
                }
            }

        case .unsupported:
            WebAlignedList {
                Section {
                    VStack(spacing: 10) {
                        Image(systemName: "arrow.up.circle")
                            .font(.system(size: 28, weight: .regular))
                            .foregroundStyle(.secondary)
                        Text("需要更新设备上的 Agents Anywhere")
                            .font(.headline)
                            .multilineTextAlignment(.center)
                        Text("这台设备上的版本较旧，暂不支持导出对话上下文。请先更新该设备上的应用后再试。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                }
            }

        case .failed(let message):
            WebAlignedList {
                Section {
                    VStack(spacing: 10) {
                        Image(systemName: "exclamationmark.circle")
                            .font(.system(size: 26, weight: .regular))
                            .foregroundStyle(.red)
                        Text("无法导出对话上下文")
                            .font(.headline)
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button("重试") {
                            triggerFetch(maxTurns: requestedMaxTurns, filters: filters, debounceMs: 0)
                        }
                        .buttonStyle(.bordered)
                        .padding(.top, 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 18)
                }
            }

        case .ready(let response):
            if response.totalTurns == 0 {
                WebAlignedList {
                    Section {
                        Text("这个对话里还没有可导出的内容。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 22)
                    }
                }
            } else {
                readyList(response: response)
            }
        }
    }

    private func readyList(response: ExportSessionContextResponse) -> some View {
        let stops = response.turnStops
        let lastIndex = max(0, stops.count - 1)
        let activeIndex = stops.isEmpty
            ? 0
            : min(lastIndex, max(0, displayStopIndex ?? response.selectedStopIndex))
        let selectedTurns = activeIndex < stops.count ? stops[activeIndex] : response.includedTurns
        let isAllTurns = stops.isEmpty || activeIndex >= lastIndex
        let largeTokens = response.estimatedTokens >= Self.largeTokenThreshold
        let actionsDisabled = refreshing || response.charCount == 0

        return WebAlignedList {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("导出轮数")
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        if !isAllTurns {
                            Button("选全部") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                displayStopIndex = lastIndex
                                requestedMaxTurns = 0
                                triggerFetch(maxTurns: 0, filters: filters, debounceMs: 0)
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                        }
                        Text(formatStopLabel(turns: selectedTurns, total: response.totalTurns, isAll: isAllTurns))
                            .font(.subheadline.weight(.medium).monospacedDigit())
                    }

                    PillStopSlider(
                        stopCount: stops.count,
                        selectedIndex: activeIndex,
                        disabled: stops.count < 2,
                        leadingLabel: "最近 1 轮",
                        trailingLabel: "全部 \(response.totalTurns) 轮",
                        accessibilityLabel: "导出轮数",
                        accessibilityValue: formatStopLabel(turns: selectedTurns, total: response.totalTurns, isAll: isAllTurns),
                        onScrubIndex: { nextIdx in
                            displayStopIndex = nextIdx
                        },
                        onCommitIndex: { nextIdx in
                            displayStopIndex = nextIdx
                            let nextMaxTurns = nextIdx >= lastIndex ? 0 : stops[nextIdx]
                            requestedMaxTurns = nextMaxTurns
                            triggerFetch(maxTurns: nextMaxTurns, filters: filters, debounceMs: 0)
                        }
                    )
                }
                .padding(.vertical, 4)
            }

            Section {
                HStack(spacing: 8) {
                    if refreshing {
                        ProgressView()
                            .controlSize(.small)
                    }
                    Text("\(response.includedTurns) 轮 · \(formatCount(response.charCount)) 字 · 约 \(formatCount(response.estimatedTokens)) tokens")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(largeTokens ? Color.orange : .secondary)
                    Spacer(minLength: 4)
                    if !response.modifiedFiles.isEmpty && filters.includeTools && filters.enabledCategories.contains(.edit) {
                        Text("\(response.modifiedFiles.count) 个修改文件")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }

                NavigationLink {
                    ExportContextFiltersView(
                        filters: $filters,
                        response: response,
                        onFiltersChanged: { nextFilters in
                            let currentMax = resolvedMaxTurns(stops: stops, index: displayStopIndex)
                            requestedMaxTurns = currentMax
                            triggerFetch(maxTurns: currentMax, filters: nextFilters, debounceMs: 0)
                        }
                    )
                } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text("包含内容")
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                if !filters.isDefault {
                                    Text("已自定义")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                                }
                            }
                            Text(filterSummaryText(filters))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        Text("高级筛选")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                if let refreshError {
                    HStack(spacing: 8) {
                        Text(refreshError)
                            .font(.caption)
                            .foregroundStyle(.red)
                        Spacer()
                        Button("重试") {
                            triggerFetch(maxTurns: requestedMaxTurns, filters: filters, debounceMs: 0)
                        }
                        .font(.caption.weight(.medium))
                    }
                }

                if largeTokens {
                    Label(
                        "预估 Token 较大，建议缩小导出轮数范围或在高级筛选中精简工具详情。",
                        systemImage: "exclamationmark.triangle"
                    )
                    .font(.caption)
                    .foregroundStyle(.orange)
                }
            }

            Section {
                DisclosureGroup(isExpanded: $previewExpanded) {
                    ScrollView {
                        Text(response.markdown)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 200)
                    .padding(.vertical, 4)
                } label: {
                    Text("预览导出内容（\(response.fileName)）")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Section("操作") {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let artifact = response.toArtifact()
                    dismiss()
                    onHandoffNewSession(artifact)
                } label: {
                    SettingsRow(title: "交接给新对话", symbol: "square.and.pencil")
                }
                .buttonStyle(.plain)
                .disabled(actionsDisabled)
                .opacity(actionsDisabled ? 0.45 : 1)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let artifact = response.toArtifact()
                    onCopyMarkdown(artifact)
                    dismiss()
                } label: {
                    SettingsRow(title: "复制 Markdown", symbol: "doc.on.doc")
                }
                .buttonStyle(.plain)
                .disabled(actionsDisabled)
                .opacity(actionsDisabled ? 0.45 : 1)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let artifact = response.toArtifact()
                    dismiss()
                    onShareFile(artifact)
                } label: {
                    SettingsRow(title: "导出文件…", symbol: "square.and.arrow.up")
                }
                .buttonStyle(.plain)
                .disabled(actionsDisabled)
                .opacity(actionsDisabled ? 0.45 : 1)
            }
        }
    }

    private func resolvedMaxTurns(stops: [Int], index: Int?) -> Int? {
        guard let index, !stops.isEmpty else { return nil }
        let lastIndex = stops.count - 1
        let bounded = min(lastIndex, max(0, index))
        return bounded >= lastIndex ? 0 : stops[bounded]
    }

    private func triggerFetch(maxTurns: Int?, filters: ExportContextFilters, debounceMs: UInt64) {
        fetchTask?.cancel()
        requestNonce += 1
        let myNonce = requestNonce

        fetchTask = Task {
            if debounceMs > 0 {
                try? await Task.sleep(for: .milliseconds(debounceMs))
                if Task.isCancelled { return }
            }

            await MainActor.run {
                guard myNonce == requestNonce else { return }
                if case .ready = loadState {
                    refreshing = true
                } else {
                    loadState = .loading
                }
                refreshError = nil
            }

            do {
                let result = try await tunnels.exportSessionContext(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    maxTurns: maxTurns,
                    filters: filters
                )
                if Task.isCancelled { return }
                await MainActor.run {
                    guard myNonce == requestNonce else { return }
                    refreshing = false
                    switch result {
                    case .unsupported:
                        loadState = .unsupported
                    case .supported(let resp):
                        loadState = .ready(resp)
                        if displayStopIndex == nil {
                            displayStopIndex = resp.selectedStopIndex
                        }
                        refreshError = nil
                    }
                }
            } catch {
                if Task.isCancelled { return }
                await MainActor.run {
                    guard myNonce == requestNonce else { return }
                    refreshing = false
                    let msg = error.localizedDescription.isEmpty ? "请稍后重试" : error.localizedDescription
                    if case .ready = loadState {
                        refreshError = msg
                    } else {
                        loadState = .failed(msg)
                    }
                }
            }
        }
    }

    private func formatStopLabel(turns: Int, total: Int, isAll: Bool) -> String {
        if total == 0 { return "全部 0 轮" }
        if isAll { return "全部 \(total) 轮" }
        return turns == 1 ? "最近 1 轮" : "最近 \(turns) 轮"
    }

    private func formatCount(_ n: Int) -> String {
        n.formatted(.number.grouping(.automatic))
    }

    private func filterSummaryText(_ current: ExportContextFilters) -> String {
        if current.isDefault {
            return "对话内容、修改文件记录、工具次数摘要"
        }
        var parts: [String] = []
        if current.includeTools {
            switch current.toolDetail {
            case .compact:
                if current.enabledCategories.contains(.edit) { parts.append("修改文件记录") }
                parts.append("工具次数摘要")
            case .summary:
                parts.append("逐条工具标题")
            case .full:
                parts.append("完整工具与 Diff")
            }
        }
        if current.includeThinking { parts.append("思考过程") }
        if current.includePlans || current.includeCompactions { parts.append("任务计划") }
        return parts.isEmpty ? "仅对话内容" : parts.joined(separator: "、")
    }
}

/// Secondary native settings screen pushed from `ExportContextSheet` for granular export filters.
private struct ExportContextFiltersView: View {
    @Binding var filters: ExportContextFilters
    let response: ExportSessionContextResponse
    let onFiltersChanged: (_ next: ExportContextFilters) -> Void

    private static let charLimits: [Int] = [500, 1500, 4000, 0]

    private var plansBinding: Binding<Bool> {
        Binding(
            get: { filters.includePlans && filters.includeCompactions },
            set: { next in
                filters.includePlans = next
                filters.includeCompactions = next
                onFiltersChanged(filters)
            }
        )
    }

    var body: some View {
        WebAlignedList {
            Section("内容选项") {
                Toggle(isOn: binding(\.includeMetadata)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("对话基本信息")
                        Text("标题、源 Agent、设备与工作目录")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .appToggleTint()

                Toggle("附件与文件引用清单", isOn: binding(\.includeUserAttachments))
                    .appToggleTint()

                Toggle(isOn: binding(\.includeThinking)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("思考过程")
                        Text(
                            response.availableThinkingCount > 0
                                ? "可能显著增加 Token 数 · \(response.availableThinkingCount)"
                                : "可能显著增加 Token 数"
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                }
                .appToggleTint()

                Toggle("任务计划与压缩摘要", isOn: plansBinding)
                    .appToggleTint()

                Toggle(isOn: binding(\.includeTools)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("工具与文件改动")
                        Text("记录修改的文件与工具运行情况")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .appToggleTint()
            }

            if filters.includeTools {
                Section {
                    detailOptionRow(.compact, title: "仅文件与次数", subtitle: "仅列修改的文件路径与各工具运行次数，不含 Diff 或输出内容")
                    detailOptionRow(.summary, title: "逐条标题", subtitle: nil)
                    detailOptionRow(.full, title: "含输入输出与 Diff", subtitle: nil)
                } header: {
                    Text("工具详细程度")
                }

                if filters.toolDetail == .full {
                    Section("单条工具内容截断上限") {
                        ForEach(Self.charLimits, id: \.self) { limit in
                            Button {
                                guard filters.maxToolChars != limit else { return }
                                filters.maxToolChars = limit
                                onFiltersChanged(filters)
                            } label: {
                                HStack {
                                    Text(limit == 0 ? "不截断" : "\(limit.formatted(.number)) 字")
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if filters.maxToolChars == limit {
                                        Image(systemName: "checkmark")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(.primary)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Section("工具类型") {
                    categoryRow(.readSearch, label: "读取与搜索", count: response.availableToolCounts.readSearch)
                    categoryRow(.edit, label: "文件改动", count: response.availableToolCounts.edit)
                    categoryRow(.execute, label: "终端命令", count: response.availableToolCounts.execute)
                    categoryRow(.webOther, label: "网页与其他", count: response.availableToolCounts.webOther)
                    categoryRow(.subagent, label: "子代理", count: response.availableToolCounts.subagent)
                }
            }

            if !filters.isDefault {
                Section {
                    Button("恢复默认筛选") {
                        filters = .defaultFilters
                        onFiltersChanged(filters)
                    }
                    .foregroundStyle(.primary)
                }
            }
        }
        .navigationTitle("高级筛选")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func binding(_ keyPath: WritableKeyPath<ExportContextFilters, Bool>) -> Binding<Bool> {
        Binding(
            get: { filters[keyPath: keyPath] },
            set: { next in
                filters[keyPath: keyPath] = next
                onFiltersChanged(filters)
            }
        )
    }

    private func detailOptionRow(
        _ mode: ExportContextToolDetail,
        title: String,
        subtitle: String?
    ) -> some View {
        Button {
            guard filters.toolDetail != mode else { return }
            filters.toolDetail = mode
            onFiltersChanged(filters)
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .foregroundStyle(.primary)
                    if let subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if filters.toolDetail == mode {
                    Image(systemName: "checkmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private func categoryRow(_ category: ExportContextToolCategory, label: String, count: Int) -> some View {
        let enabled = filters.enabledCategories.contains(category)
        return Button {
            if enabled {
                filters.enabledCategories.remove(category)
            } else {
                filters.enabledCategories.insert(category)
            }
            onFiltersChanged(filters)
        } label: {
            HStack {
                Text(label)
                    .foregroundStyle(.primary)
                Spacer()
                Text("\(count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Image(systemName: enabled ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(enabled ? Color.primary : Color.secondary.opacity(0.45))
            }
        }
        .buttonStyle(.plain)
    }
}
