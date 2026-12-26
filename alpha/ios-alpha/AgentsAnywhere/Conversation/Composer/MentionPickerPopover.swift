// Docked Liquid Glass `@` resource mention picker rendered directly above `ChatComposer`.
// Aggregates Sessions, Projects, Agents, Devices, and live-searched Files across reachable devices,
// matching `web-v3/components/conversation/mention-picker.tsx` 1:1.

import AAClientCore
import SwiftUI
import UIKit

@MainActor
private final class MentionDirListCache {
    static let shared = MentionDirListCache()
    private static let ttl: TimeInterval = 30
    private var entries: [String: (at: Date, items: [MentionFileEntry])] = [:]

    func get(key: String) -> [MentionFileEntry]? {
        guard let cached = entries[key] else { return nil }
        if Date().timeIntervalSince(cached.at) < Self.ttl {
            return cached.items
        }
        entries.removeValue(forKey: key)
        return nil
    }

    func set(key: String, items: [MentionFileEntry]) {
        entries[key] = (Date(), items)
        if entries.count > 24 {
            let oldest = entries.min(by: { $0.value.at < $1.value.at })?.key
            if let oldest { entries.removeValue(forKey: oldest) }
        }
    }
}

/// Memoizes rendered mention sections & device/cwd scope per `(query, category, revisions)` so
/// SwiftUI layout/highlight/scroll passes never re-scan sessions or rebuild candidate sections.
@MainActor
private final class MentionPickerSectionsCache {
    struct CacheKey: Equatable {
        let query: String
        let category: MentionCategory
        let context: MentionContextInfo
        let selectedFileDeviceID: String?
        let fileSearchKeyLoaded: String?
        let fileEntriesRevision: UInt64
        let devicesRevision: UInt64
        let sessionsRevision: UInt64
        let projectsRevision: UInt64
        let scratchRootsRevision: UInt64
        let deviceInfosRevision: UInt64
        let deviceAgentsRevision: UInt64
        let trustRevision: UInt64
    }

    struct Snapshot {
        let reachableDevices: [ListDevicesResponseDeviceRecord]
        let activeFileDevice: ListDevicesResponseDeviceRecord?
        let effectiveFileCwd: String
        let fileSearchKey: String?
        let sections: [MentionCandidateSection]
        let totalItemCount: Int
    }

    private var lastKey: CacheKey?
    private var lastSnapshot: Snapshot?

    func resolve(
        workspace: WorkspaceStore,
        context: MentionContextInfo,
        trimmedQuery: String,
        category: MentionCategory,
        selectedFileDeviceID: String?,
        fileSearchKeyLoaded: String?,
        fileEntries: [MentionFileEntry],
        fileEntriesRevision: UInt64
    ) -> Snapshot {
        // Touch observed WorkspaceStore properties once so SwiftUI stays reactive to real data changes.
        let devices = workspace.devices
        let deviceProjects = workspace.deviceProjects
        let deviceInfos = workspace.deviceInfos
        let deviceAgents = workspace.deviceAgents
        let visibleSessions = workspace.visibleMergedSessions
        let trustRev = workspace.trustRevision

        let key = CacheKey(
            query: trimmedQuery,
            category: category,
            context: context,
            selectedFileDeviceID: selectedFileDeviceID,
            fileSearchKeyLoaded: fileSearchKeyLoaded,
            fileEntriesRevision: fileEntriesRevision,
            devicesRevision: workspace.devicesRevision,
            sessionsRevision: workspace.sessionsRevision,
            projectsRevision: workspace.projectsRevision,
            scratchRootsRevision: workspace.scratchRootsRevision,
            deviceInfosRevision: workspace.deviceInfosRevision,
            deviceAgentsRevision: workspace.deviceAgentsRevision,
            trustRevision: trustRev
        )
        if let lastKey, lastKey == key, let lastSnapshot {
            return lastSnapshot
        }

        let reachableDevices = devices
            .filter { $0.presence == "online" && workspace.isDeviceAccessible($0) }
            .sorted { lhs, rhs in
                if lhs.id == context.deviceID { return true }
                if rhs.id == context.deviceID { return false }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }

        let activeFileDevice: ListDevicesResponseDeviceRecord? = {
            if let explicit = selectedFileDeviceID,
               let matched = reachableDevices.first(where: { $0.id == explicit }) {
                return matched
            }
            if let ctxDev = context.deviceID,
               let current = reachableDevices.first(where: { $0.id == ctxDev }) {
                return current
            }
            return reachableDevices.first
        }()

        // O(1) cwd lookup without running `SidebarTree.buildProjects` across every session.
        let effectiveFileCwd: String = {
            guard let dev = activeFileDevice else { return "~" }
            if dev.id == context.deviceID,
               let cwd = context.cwd?.trimmingCharacters(in: .whitespacesAndNewlines),
               !cwd.isEmpty {
                return cwd
            }
            if let projects = deviceProjects[dev.id] {
                if let pinned = projects.first(where: { !$0.archived && $0.pinned && !$0.cwd.isEmpty }) {
                    return pinned.cwd
                }
                if let regular = projects.first(where: { !$0.archived && !$0.cwd.isEmpty }) {
                    return regular.cwd
                }
            }
            if let sessionCwd = visibleSessions.first(where: { $0.deviceID == dev.id && !$0.cwd.isEmpty })?.cwd {
                return sessionCwd
            }
            if let defaultCwd = deviceInfos[dev.id]?.settings.defaultCwd, !defaultCwd.isEmpty {
                return defaultCwd
            }
            return "~"
        }()

        let wantsFiles = (category == .all || category == .file)
        let fileSearchKey: String? = (wantsFiles && activeFileDevice != nil)
            ? "\(activeFileDevice!.id)\0\(effectiveFileCwd)\0\(trimmedQuery)"
            : nil
        let activeFileEntries: [MentionFileEntry] = (fileSearchKey != nil && fileSearchKeyLoaded == fileSearchKey)
            ? fileEntries
            : []

        var deviceColors: [String: String?] = [:]
        deviceColors.reserveCapacity(devices.count)
        var encryptedIDs: Set<String> = []
        var agentsByDevice: [String: [MentionAgentDescriptor]] = [:]
        agentsByDevice.reserveCapacity(devices.count)

        for dev in devices {
            deviceColors[dev.id] = dev.color ?? deviceInfos[dev.id]?.settings.deviceColor
            if dev.modeHint == "encrypted" || workspace.isDevicePaired(dev.id) {
                encryptedIDs.insert(dev.id)
            }
            if let agents = deviceAgents[dev.id] {
                agentsByDevice[dev.id] = agents
                    .filter { $0.installed && $0.enabled }
                    .map { MentionAgentDescriptor(id: $0.agentID, name: $0.name) }
            }
        }

        let sections = MentionCandidateBuilder.buildSections(
            query: trimmedQuery,
            category: category,
            context: context,
            devices: devices,
            deviceColors: deviceColors,
            encryptedDeviceIDs: encryptedIDs,
            sessions: visibleSessions,
            projectsByDevice: deviceProjects,
            agentsByDevice: agentsByDevice,
            fileEntries: activeFileEntries,
            activeFileDevice: activeFileDevice,
            effectiveFileCwd: effectiveFileCwd,
            agentDisplayName: { id, fallback in
                SessionAgentIcon.displayName(for: id, fallback: fallback)
            },
            now: Date()
        )
        let totalItemCount = sections.reduce(0) { $0 + $1.items.count }

        let snapshot = Snapshot(
            reachableDevices: reachableDevices,
            activeFileDevice: activeFileDevice,
            effectiveFileCwd: effectiveFileCwd,
            fileSearchKey: fileSearchKey,
            sections: sections,
            totalItemCount: totalItemCount
        )
        lastKey = key
        lastSnapshot = snapshot
        return snapshot
    }
}

struct MentionPickerPopover: View {
    let workspace: WorkspaceStore
    let context: MentionContextInfo
    let query: String
    let onPick: (ComposerMention) -> Void
    let onDismiss: () -> Void
    let onBrowseFiles: (_ device: ListDevicesResponseDeviceRecord, _ cwd: String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var category: MentionCategory = .all
    @State private var selectedFileDeviceID: String? = nil
    @State private var fileEntries: [MentionFileEntry] = []
    @State private var fileEntriesRevision: UInt64 = 0
    @State private var fileSearchKeyLoaded: String? = nil
    @State private var fileSearchError: String? = nil
    @State private var sectionsCache = MentionPickerSectionsCache()

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        let trimmed = trimmedQuery
        let render = sectionsCache.resolve(
            workspace: workspace,
            context: context,
            trimmedQuery: trimmed,
            category: category,
            selectedFileDeviceID: selectedFileDeviceID,
            fileSearchKeyLoaded: fileSearchKeyLoaded,
            fileEntries: fileEntries,
            fileEntriesRevision: fileEntriesRevision
        )
        let isFileSearchLoading = render.fileSearchKey.map { fileSearchKeyLoaded != $0 } ?? false
        let activeFileError: String? = (render.fileSearchKey != nil && fileSearchKeyLoaded == render.fileSearchKey)
            ? fileSearchError
            : nil
        let showFileSubbar = category == .file && render.activeFileDevice != nil

        VStack(spacing: 0) {
            categoryTabBar

            Divider()
                .overlay(AppTheme.border(colorScheme))

            if showFileSubbar, let fileDev = render.activeFileDevice {
                fileScopeSubbar(
                    activeDevice: fileDev,
                    reachableDevices: render.reachableDevices,
                    effectiveFileCwd: render.effectiveFileCwd
                )
                Divider()
                    .overlay(AppTheme.border(colorScheme).opacity(0.75))
            }

            resultList(
                sections: render.sections,
                totalItemCount: render.totalItemCount,
                activeFileDevice: render.activeFileDevice,
                effectiveFileCwd: render.effectiveFileCwd,
                isFileSearchLoading: isFileSearchLoading,
                activeFileError: activeFileError,
                trimmedQuery: trimmed
            )
        }
        .background(
            AppTheme.cardFill(colorScheme).opacity(colorScheme == .dark ? 0.55 : 0.78),
            in: RoundedRectangle(cornerRadius: 20, style: .continuous)
        )
        .glassEffect(.regular, in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("引用资源选择器")
        .accessibilityIdentifier("chat.composer.mentionPicker")
        .task(id: render.reachableDevices.map(\.id)) {
            for dev in render.reachableDevices where !workspace.deviceAgentMetadataLoaded.contains(dev.id) {
                await workspace.ensureAgentUsageCapabilities(deviceID: dev.id)
            }
        }
        .task(id: render.fileSearchKey) {
            await runFileSearch(
                key: render.fileSearchKey,
                device: render.activeFileDevice,
                cwd: render.effectiveFileCwd,
                query: trimmed
            )
        }
    }

    // MARK: - Top Category Bar

    private var categoryTabBar: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 3) {
                    ForEach(MentionCategory.allCases, id: \.self) { cat in
                        let selected = category == cat
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            category = cat
                        } label: {
                            Text(cat.displayTitle)
                                .font(.caption.weight(selected ? .semibold : .medium))
                                .foregroundStyle(
                                    selected
                                        ? AppTheme.primaryText(colorScheme)
                                        : AppTheme.secondaryText(colorScheme)
                                )
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    selected ? AppTheme.secondaryFill(colorScheme) : Color.clear,
                                    in: Capsule()
                                )
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("mention.tab.\(cat.rawValue)")
                    }
                }
                .padding(.vertical, 1)
            }

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onDismiss()
            } label: {
                AppSymbol("xmark", size: 13)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .frame(width: 26, height: 26)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭引用选择器")
        }
        .padding(.leading, 10)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
    }

    // MARK: - File Device Scope Sub-bar

    private func fileScopeSubbar(
        activeDevice: ListDevicesResponseDeviceRecord,
        reachableDevices: [ListDevicesResponseDeviceRecord],
        effectiveFileCwd: String
    ) -> some View {
        HStack(spacing: 8) {
            if reachableDevices.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 5) {
                        ForEach(reachableDevices, id: \.id) { dev in
                            let selected = dev.id == activeDevice.id
                            let dotColor = DevicePalette
                                .resolve(deviceID: dev.id, customColorID: dev.color)
                                .color(for: colorScheme)
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                selectedFileDeviceID = dev.id
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(dotColor)
                                        .frame(width: 6, height: 6)
                                    Text(dev.name)
                                        .font(.caption.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(
                                            selected
                                                ? AppTheme.primaryText(colorScheme)
                                                : AppTheme.secondaryText(colorScheme)
                                        )
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    selected ? AppTheme.secondaryFill(colorScheme) : Color.clear,
                                    in: Capsule()
                                )
                                .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } else {
                Text(MentionCandidateBuilder.tildePath(effectiveFileCwd))
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
            }

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onBrowseFiles(activeDevice, effectiveFileCwd)
            } label: {
                HStack(spacing: 4) {
                    AppSymbol("folder", size: 12)
                    Text("浏览文件")
                        .font(.caption.weight(.medium))
                }
                .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.88))
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(AppTheme.secondaryFill(colorScheme).opacity(0.75), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    // MARK: - Result List

    private func resultList(
        sections: [MentionCandidateSection],
        totalItemCount: Int,
        activeFileDevice: ListDevicesResponseDeviceRecord?,
        effectiveFileCwd: String,
        isFileSearchLoading: Bool,
        activeFileError: String?,
        trimmedQuery: String
    ) -> some View {
        let firstSectionKind = sections.first?.kind
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                ForEach(sections) { section in
                    if category == .all {
                        HStack {
                            Text(MentionCategory(rawValue: section.kind.rawValue)?.displayTitle ?? section.kind.rawValue)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            Spacer()
                            if section.kind == .file, let dev = activeFileDevice {
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    onBrowseFiles(dev, effectiveFileCwd)
                                } label: {
                                    HStack(spacing: 3) {
                                        AppSymbol("folder", size: 11)
                                        Text("浏览文件")
                                            .font(.caption2.weight(.medium))
                                    }
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.top, section.kind == firstSectionKind ? 4 : 8)
                        .padding(.bottom, 2)
                    }

                    ForEach(section.items) { option in
                        mentionRow(option)
                    }
                }

                // Explicit loading state when searching files
                if isFileSearchLoading && (category == .file || totalItemCount == 0) {
                    HStack(spacing: 8) {
                        WebSpinner(size: 13)
                        Text("正在搜索文件…")
                            .font(.caption)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }

                // Explicit error state when on Files tab and search failed
                if category == .file && !isFileSearchLoading && activeFileError != nil && totalItemCount == 0 {
                    HStack(spacing: 6) {
                        AppSymbol("exclamationmark.triangle", size: 13)
                            .foregroundStyle(.orange)
                        Text("无法读取设备文件")
                            .font(.caption)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }

                // Explicit empty state (strictly separated from loading & error)
                if totalItemCount == 0 && !isFileSearchLoading && !(category == .file && activeFileError != nil) {
                    HStack(spacing: 8) {
                        Text(emptyStateText(trimmedQuery: trimmedQuery, activeFileDevice: activeFileDevice))
                            .font(.caption)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        Spacer(minLength: 8)
                        if let dev = activeFileDevice, category == .file || category == .all {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onBrowseFiles(dev, effectiveFileCwd)
                            } label: {
                                HStack(spacing: 4) {
                                    AppSymbol("folder", size: 12)
                                    Text("浏览文件")
                                        .font(.caption.weight(.medium))
                                }
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 12)
                }
            }
            .padding(6)
        }
        .scrollIndicators(.automatic)
        .frame(maxHeight: 248)
        .fixedSize(horizontal: false, vertical: totalItemCount <= 3 && !isFileSearchLoading)
    }

    private func emptyStateText(
        trimmedQuery: String,
        activeFileDevice: ListDevicesResponseDeviceRecord?
    ) -> String {
        if !trimmedQuery.isEmpty {
            return "未找到与「\(trimmedQuery)」匹配的资源"
        }
        if category == .file && activeFileDevice == nil {
            return "暂无在线可用设备"
        }
        return "暂无可引用的资源"
    }

    private func mentionRow(_ option: MentionOption) -> some View {
        let m = option.mention
        let title = m.kind == .agent ? (m.agentName ?? m.label) : m.label
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onPick(m)
        } label: {
            HStack(spacing: 10) {
                leadingIcon(for: m)
                    .frame(width: 20, height: 20)

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if let meta = option.meta, !meta.isEmpty {
                        Text(meta)
                            .font(.caption)
                            .foregroundStyle(AppTheme.secondaryText(colorScheme))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let hint = option.hint, !hint.isEmpty {
                    Text(hint)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(MentionPickerRowButtonStyle(colorScheme: colorScheme))
        .accessibilityIdentifier("mention.opt.\(m.kind.rawValue)")
    }

    @ViewBuilder
    private func leadingIcon(for mention: ComposerMention) -> some View {
        let dotColor = DevicePalette
            .resolve(deviceID: mention.deviceId, customColorID: mention.deviceColor)
            .color(for: colorScheme)
        let ringColor = AppTheme.cardFill(colorScheme)

        switch mention.kind {
        case .session:
            ZStack(alignment: .bottomTrailing) {
                SessionAgentIcon(agent: mention.agent ?? "", name: mention.agentName, size: 17)
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.86))
                deviceBadgeDot(color: dotColor, ringColor: ringColor)
            }
        case .agent:
            ZStack(alignment: .bottomTrailing) {
                SessionAgentIcon(agent: mention.agentId ?? "", name: mention.agentName, size: 17)
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.86))
                deviceBadgeDot(color: dotColor, ringColor: ringColor)
            }
        case .project:
            ZStack(alignment: .bottomTrailing) {
                AppSymbol("folder", size: 16)
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.82))
                deviceBadgeDot(color: dotColor, ringColor: ringColor)
            }
        case .device:
            if mention.deviceEncrypted == true {
                AppSymbol("lock", size: 15)
                    .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.82))
            } else {
                Circle()
                    .fill(mention.presence == "offline" ? Color.secondary.opacity(0.45) : dotColor)
                    .frame(width: 8, height: 8)
            }
        case .file:
            AppSymbol(
                mention.isDir == true ? "folder" : AppFileSymbol.name(for: mention.label),
                size: 16
            )
            .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.82))
        }
    }

    private func deviceBadgeDot(color: Color, ringColor: Color) -> some View {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
            .overlay(Circle().stroke(ringColor, lineWidth: 1.4))
            .offset(x: 2, y: 2)
    }

    // MARK: - Live File Listing & Debounced Search

    private func runFileSearch(
        key: String?,
        device: ListDevicesResponseDeviceRecord?,
        cwd: String,
        query: String
    ) async {
        guard let key, let dev = device else { return }

        if query.isEmpty {
            let cacheKey = "\(dev.id):\(cwd)"
            if let cached = MentionDirListCache.shared.get(key: cacheKey) {
                fileEntries = cached
                fileEntriesRevision &+= 1
                fileSearchError = nil
                fileSearchKeyLoaded = key
                return
            }
            do {
                let res = try await workspace.kernel.tunnels.withDeviceClient(for: dev.id) { client in
                    try await client.fsList(dirPath: cwd, showHidden: false)
                }
                guard !Task.isCancelled else { return }
                let sorted = res.entries
                    .sorted { lhs, rhs in
                        if lhs.isDir != rhs.isDir { return !lhs.isDir && rhs.isDir }
                        return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
                    }
                    .prefix(30)
                    .map { MentionFileEntry(name: $0.name, path: $0.path, isDir: $0.isDir, size: $0.sizeBytes) }
                MentionDirListCache.shared.set(key: cacheKey, items: sorted)
                fileEntries = sorted
                fileEntriesRevision &+= 1
                fileSearchError = nil
                fileSearchKeyLoaded = key
            } catch {
                guard !Task.isCancelled else { return }
                fileEntries = []
                fileEntriesRevision &+= 1
                fileSearchError = error.localizedDescription
                fileSearchKeyLoaded = key
            }
            return
        }

        // Non-empty query: 160ms debounce matching web-v3 `mention-picker.tsx`.
        try? await Task.sleep(for: .milliseconds(160))
        guard !Task.isCancelled else { return }
        do {
            let res = try await workspace.kernel.tunnels.withDeviceClient(for: dev.id) { client in
                try await client.fsSearch(cwd: cwd, query: query, maxResults: 30)
            }
            guard !Task.isCancelled else { return }
            fileEntries = res.entries.prefix(30).map {
                MentionFileEntry(name: $0.name, path: $0.path, isDir: $0.isDir, size: $0.sizeBytes)
            }
            fileEntriesRevision &+= 1
            fileSearchError = nil
            fileSearchKeyLoaded = key
        } catch {
            guard !Task.isCancelled else { return }
            fileEntries = []
            fileEntriesRevision &+= 1
            fileSearchError = error.localizedDescription
            fileSearchKeyLoaded = key
        }
    }
}

private struct MentionPickerRowButtonStyle: ButtonStyle {
    let colorScheme: ColorScheme

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed
                    ? AppTheme.secondaryFill(colorScheme)
                    : Color.clear,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
    }
}
