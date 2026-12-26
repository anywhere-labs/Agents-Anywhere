// Unified Settings-style picker sheets for `NewSessionView` (`设备` · `Agent` · `工作目录`),
// matching `AccountSettingsSheet` (`WebAlignedList` compact vertical rhythm, crisp single-line rows,
// trailing values, pure icons with zero rectangular boxes, and trailing `SheetCloseToolbar`).

import AAClientCore
import SwiftUI
import UIKit

// MARK: - Device Picker Sheet

struct NewSessionDeviceSheet: View {
    let devices: [ListDevicesResponseDeviceRecord]
    let selectedDeviceID: String
    let workspace: WorkspaceStore
    let onSelect: (_ deviceID: String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var onlineDevices: [ListDevicesResponseDeviceRecord] {
        devices.filter { $0.presence == "online" }
    }

    private var offlineDevices: [ListDevicesResponseDeviceRecord] {
        devices.filter { $0.presence != "online" }
    }

    var body: some View {
        NavigationStack {
            WebAlignedList {
                if !onlineDevices.isEmpty {
                    Section {
                        ForEach(onlineDevices, id: \.id) { device in
                            deviceRow(device)
                        }
                    } header: {
                        if !offlineDevices.isEmpty {
                            Text("在线设备")
                        }
                    }
                }

                if !offlineDevices.isEmpty {
                    Section(onlineDevices.isEmpty ? "设备" : "离线设备") {
                        ForEach(offlineDevices, id: \.id) { device in
                            deviceRow(device)
                        }
                    }
                }
            }
            .navigationTitle("选择设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func deviceRow(_ device: ListDevicesResponseDeviceRecord) -> some View {
        let isOnline = device.presence == "online"
        let isPaired = workspace.isDevicePaired(device.id)
        let isDowngraded = workspace.isDeviceDowngraded(device)
        let isSelected = device.id == selectedDeviceID
        let presentation = statusPresentation(device: device, isPaired: isPaired, isDowngraded: isDowngraded)

        return Button {
            guard isOnline else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelect(device.id)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                DeviceStatusIconView(
                    device: device,
                    isPaired: isPaired,
                    isDowngradeProblem: isDowngraded,
                    isLan: workspace.isLanDevice(device.id),
                    isCloudRelayed: workspace.isCloudRelayedLanDevice(device.id)
                )
                .frame(width: 22, alignment: .center)

                VStack(alignment: .leading, spacing: 2) {
                    Text(device.name)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(
                            isOnline
                                ? AppTheme.primaryText(colorScheme)
                                : AppTheme.secondaryText(colorScheme)
                        )
                        .lineLimit(1)

                    if let subtitle = presentation.subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                .layoutPriority(1)

                Spacer(minLength: 8)

                if let trailing = presentation.trailing {
                    Text(trailing.text)
                        .font(.subheadline)
                        .foregroundStyle(trailing.isWarning ? Color.orange : .secondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                if isSelected {
                    AppSymbol("checkmark", size: 16)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isOnline)
        .opacity(isOnline ? 1 : 0.65)
    }

    private func statusPresentation(
        device: ListDevicesResponseDeviceRecord,
        isPaired: Bool,
        isDowngraded: Bool
    ) -> (subtitle: String?, trailing: (text: String, isWarning: Bool)?) {
        guard device.presence == "online" else { return (nil, ("离线", false)) }
        switch workspace.deviceConnectionKind(device.id) {
        case .lanDirect:
            return (nil, ("本地直连", false))
        case .lanRelayed(let meta, _):
            return ("经由 \(meta.relayHostName)", nil)
        case .cloud:
            if isDowngraded { return (nil, ("安全异常", true)) }
            if device.modeHint == "encrypted" {
                return (nil, isPaired ? ("已加密", false) : ("待配对", true))
            }
            return (nil, ("在线", false))
        }
    }
}

// MARK: - Agent Picker Sheet

struct NewSessionAgentSheet: View {
    let agents: [AAPAgentDescriptor]
    let selectedAgentID: String
    let deviceName: String?
    let onSelect: (_ agentID: String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section {
                    ForEach(agents) { agent in
                        agentRow(agent)
                    }
                } header: {
                    if let deviceName, !deviceName.isEmpty {
                        Text(deviceName)
                    }
                }
            }
            .navigationTitle("选择 Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func agentRow(_ agent: AAPAgentDescriptor) -> some View {
        let isSelected = agent.id == selectedAgentID
        let label = SessionAgentIcon.displayName(for: agent.id, fallback: agent.title)
        let trailing = agentTrailingMeta(agent)

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelect(agent.id)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                SessionAgentIcon(agent: agent.id, name: agent.title, size: 20)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .frame(width: 22, alignment: .center)

                Text(label)
                    .font(.body.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                Spacer(minLength: 8)

                if let trailing {
                    Text(trailing.text)
                        .font(.subheadline)
                        .foregroundStyle(trailing.isWarning ? Color.orange : .secondary)
                        .lineLimit(1)
                }

                if isSelected {
                    AppSymbol("checkmark", size: 16)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func agentTrailingMeta(_ agent: AAPAgentDescriptor) -> (text: String, isWarning: Bool)? {
        if let err = agent.errorMessage, !err.isEmpty {
            return (err, true)
        }
        switch agent.status {
        case "ready":
            if let version = agent.version, !version.isEmpty {
                return ("v\(version.trimmingCharacters(in: CharacterSet(charactersIn: "vV")))", false)
            }
            return nil
        case "auth_required":
            return ("需要登录", true)
        case "disabled":
            return ("已停用", false)
        case "unavailable", "not_installed":
            return ("未安装", true)
        default:
            return agent.status.isEmpty ? nil : (agent.status, false)
        }
    }
}

// MARK: - Directory Picker Sheet

struct NewSessionDirectorySheet: View {
    let currentChoice: NewSessionDirectoryChoice
    let recentProjects: [ProjectsListResponseProjectRecord]
    let canBrowse: Bool
    let onSelect: (_ choice: NewSessionDirectoryChoice) -> Void
    let onBrowse: () -> Void
    let onCustomPath: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            WebAlignedList {
                Section {
                    singleLineChoiceRow(
                        symbol: "bubble.left",
                        title: "不选择项目",
                        trailingHint: "临时对话",
                        monospacedHint: false,
                        selected: currentChoice == .noProject
                    ) {
                        onSelect(.noProject)
                    }

                    singleLineChoiceRow(
                        symbol: "house",
                        title: "主目录",
                        trailingHint: "~",
                        monospacedHint: true,
                        selected: currentChoice == .home
                    ) {
                        onSelect(.home)
                    }
                }

                if !recentProjects.isEmpty {
                    Section("最近项目") {
                        ForEach(recentProjects, id: \.id) { project in
                            projectRow(
                                title: project.name,
                                path: tildePath(project.cwd),
                                selected: currentChoice == .path(project.cwd)
                            ) {
                                onSelect(.path(project.cwd))
                            }
                        }
                    }
                }

                Section {
                    actionRow(symbol: "folder", title: "浏览文件夹…", disabled: !canBrowse) {
                        dismiss()
                        onBrowse()
                    }
                    actionRow(symbol: "terminal", title: "输入路径…", disabled: false) {
                        dismiss()
                        onCustomPath()
                    }
                }
            }
            .navigationTitle("选择工作目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func singleLineChoiceRow(
        symbol: String,
        title: String,
        trailingHint: String,
        monospacedHint: Bool,
        selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
            dismiss()
        } label: {
            HStack(spacing: 12) {
                AppSymbol(symbol, size: 18)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)

                Text(title)
                    .font(.body.weight(selected ? .semibold : .regular))
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                Spacer(minLength: 8)

                Text(trailingHint)
                    .font(monospacedHint ? .system(.subheadline, design: .monospaced) : .subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if selected {
                    AppSymbol("checkmark", size: 16)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func projectRow(
        title: String,
        path: String,
        selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
            dismiss()
        } label: {
            HStack(spacing: 12) {
                AppSymbol("folder", size: 18)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(selected ? .semibold : .regular))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)

                    Text(path)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.middle)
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
    }

    private func actionRow(
        symbol: String,
        title: String,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            HStack(spacing: 12) {
                AppSymbol(symbol, size: 18)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)

                Text(title)
                    .font(.body)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                Spacer(minLength: 8)

                AppSymbol("chevron.right", size: 14)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }

    private func tildePath(_ path: String) -> String {
        let posix = path.replacingOccurrences(
            of: #"^/(Users|home)/[^/]+"#,
            with: "~",
            options: .regularExpression
        )
        if posix != path { return posix }
        return path.replacingOccurrences(
            of: #"^[A-Za-z]:\\Users\\[^\\]+"#,
            with: "~",
            options: .regularExpression
        )
    }
}
