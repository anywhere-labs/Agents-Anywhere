// Unified native picker sheets for `NewSessionView` (`设备` · `Agent` · `工作目录`).
// Uses the app's shared Web-v3 monochrome sheet system (`WebAlignedList`, `.webAlignedListStyle()`,
// `.appSheetPresentation(.compact)`, `SheetCloseToolbar`), 8-color semantic `DeviceStatusIconView`,
// and monochrome vector `SessionAgentIcon` marks.

import AAClientCore
import SwiftUI
import UIKit

// MARK: - Device Picker Sheet

struct NewSessionDeviceSheet: View {
    let devices: [ListDevicesResponseDeviceRecord]
    let selectedDeviceID: String
    let appModel: AppModel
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
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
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
        let isPaired = appModel.isDevicePaired(device.id)
        let isDowngraded = appModel.isDeviceDowngraded(device)
        let isSelected = device.id == selectedDeviceID
        let swatch = DevicePalette.resolve(deviceID: device.id, customColorID: device.color)

        return Button {
            guard isOnline else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelect(device.id)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(
                            isOnline && !isDowngraded
                                ? swatch.color(for: colorScheme).opacity(colorScheme == .dark ? 0.16 : 0.12)
                                : AppTheme.secondaryFill(colorScheme)
                        )
                    DeviceStatusIconView(
                        device: device,
                        isPaired: isPaired,
                        isDowngradeProblem: isDowngraded
                    )
                }
                .frame(width: 36, height: 36)

                VStack(alignment: .leading, spacing: 2) {
                    Text(device.name)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(
                            isOnline
                                ? AppTheme.primaryText(colorScheme)
                                : AppTheme.secondaryText(colorScheme)
                        )
                        .lineLimit(1)

                    Text(statusSubtitle(device: device, isPaired: isPaired, isDowngraded: isDowngraded))
                        .font(.caption)
                        .foregroundStyle(
                            isDowngraded
                                ? Color.orange
                                : AppTheme.secondaryText(colorScheme)
                        )
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                if isSelected {
                    AppSymbol("checkmark", size: 16)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isOnline)
        .opacity(isOnline ? 1 : 0.65)
    }

    private func statusSubtitle(
        device: ListDevicesResponseDeviceRecord,
        isPaired: Bool,
        isDowngraded: Bool
    ) -> String {
        guard device.presence == "online" else { return "离线" }
        if isDowngraded { return "在线 · 安全状态异常" }
        if device.modeHint == "encrypted" {
            return isPaired ? "在线 · 已加密" : "在线 · 待配对"
        }
        return "在线"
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
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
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
        let subtitle = agentSubtitle(agent)

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelect(agent.id)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(AppTheme.secondaryFill(colorScheme))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme).opacity(0.65), lineWidth: 0.5)
                        )
                    SessionAgentIcon(agent: agent.id, name: agent.title, size: 20)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
                .frame(width: 36, height: 36)

                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)

                    if let subtitle {
                        Text(subtitle.text)
                            .font(.caption)
                            .foregroundStyle(subtitle.isWarning ? Color.orange : AppTheme.secondaryText(colorScheme))
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if isSelected {
                    AppSymbol("checkmark", size: 16)
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func agentSubtitle(_ agent: AAPAgentDescriptor) -> (text: String, isWarning: Bool)? {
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
                    choiceRow(
                        symbol: "bubble.left",
                        title: "不选择项目",
                        subtitle: "不绑定本地目录，直接对话",
                        monospacedSubtitle: false,
                        selected: currentChoice == .noProject
                    ) {
                        onSelect(.noProject)
                    }

                    choiceRow(
                        symbol: "house",
                        title: "主目录",
                        subtitle: "~",
                        monospacedSubtitle: true,
                        selected: currentChoice == .home
                    ) {
                        onSelect(.home)
                    }
                }

                if !recentProjects.isEmpty {
                    Section("最近项目") {
                        ForEach(recentProjects, id: \.id) { project in
                            choiceRow(
                                symbol: "folder",
                                title: project.name,
                                subtitle: tildePath(project.cwd),
                                monospacedSubtitle: true,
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
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle("选择工作目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
        }
        .appSheetPresentation(.compact)
    }

    private func choiceRow(
        symbol: String,
        title: String,
        subtitle: String,
        monospacedSubtitle: Bool,
        selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
            dismiss()
        } label: {
            HStack(spacing: 12) {
                iconBadge(symbol)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(selected ? .semibold : .regular))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .lineLimit(1)

                    Text(subtitle)
                        .font(monospacedSubtitle ? .system(.caption, design: .monospaced) : .caption)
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
            .padding(.vertical, 3)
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
                iconBadge(symbol)

                Text(title)
                    .font(.body)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                    .lineLimit(1)

                Spacer(minLength: 8)

                AppSymbol("chevron.right", size: 14)
                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }

    private func iconBadge(_ symbol: String) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(AppTheme.secondaryFill(colorScheme))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(AppTheme.border(colorScheme).opacity(0.65), lineWidth: 0.5)
                )
            AppSymbol(symbol, size: 17)
                .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.85))
        }
        .frame(width: 36, height: 36)
    }

    private func tildePath(_ path: String) -> String {
        path.replacingOccurrences(
            of: #"^/(Users|home)/[^/]+"#,
            with: "~",
            options: .regularExpression
        )
    }
}
