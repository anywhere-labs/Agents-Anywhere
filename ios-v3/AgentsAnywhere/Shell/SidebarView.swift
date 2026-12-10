import AAClientCore
import SwiftUI

/// Native left sidebar drawer aligned with v2's iconic Liquid Glass aesthetics and v3's
/// `web-v3` information architecture (device color dots, green lock, pinned, project → sessions, Drive & Settings).
struct SidebarView: View {
    @Bindable var model: AppModel
    let onSelectDestination: (MainDestination) -> Void

    @State private var searchText = ""

    private var filteredSessions: [MergedSessionItem] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return model.mergedSessions }
        return model.mergedSessions.filter {
            $0.title.lowercased().contains(query) || $0.cwd.lowercased().contains(query) || $0.agent.lowercased().contains(query)
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
                headerRow

                searchField

                let pinned = filteredSessions.filter(\.pinned)
                if !pinned.isEmpty {
                    sectionHeader("已置顶")
                    ForEach(pinned) { session in
                        sessionRow(session)
                    }
                }

                let recent = Array(filteredSessions.filter { !$0.pinned }.prefix(12))
                if !recent.isEmpty {
                    sectionHeader("最近对话")
                    ForEach(recent) { session in
                        sessionRow(session)
                    }
                }

                sectionHeader("设备")
                if model.devices.isEmpty {
                    if model.devicesLoaded || model.devicesError != nil {
                        Text(model.devicesError ?? "在工作电脑运行 Agents Anywhere 并登录同一账号后，设备会出现在这里。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                    } else {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                    }
                } else {
                    ForEach(model.devices, id: \.id) { device in
                        deviceRow(device)
                    }
                }

                sectionHeader("云端空间")
                Button {
                    onSelectDestination(.drive(path: "/"))
                } label: {
                    Label("云盘", systemImage: "folder")
                        .font(.body)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 42)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.top, 58)
            .padding(.bottom, 100)
        }
        .scrollIndicators(.hidden)
        .overlay(alignment: .bottom) {
            bottomGlassBar
        }
        .tint(.primary)
    }

    private var headerRow: some View {
        HStack {
            Text("Agents Anywhere")
                .font(.title3.weight(.semibold))
            Spacer()
            Button {
                model.refreshSessionLists()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("刷新")
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 6)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .font(.footnote)
            TextField("搜索对话或目录", text: $searchText)
                .font(.subheadline)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color(uiColor: .secondarySystemBackground), in: Capsule())
        .padding(.bottom, 6)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 10)
            .padding(.top, 14)
            .padding(.bottom, 2)
    }

    private func deviceRow(_ device: ListDevicesResponseDeviceRecord) -> some View {
        let online = device.presence == "online"
        let badge = model.lockBadge(for: device)
        let isEncrypted = device.modeHint == "encrypted"
        let paired = model.isDevicePaired(device.id)

        return Button {
            if isEncrypted && !paired {
                model.pairingDeviceTarget = device
            } else {
                onSelectDestination(.device(deviceID: device.id))
            }
        } label: {
            HStack(spacing: 10) {
                Circle()
                    .fill(AppTheme.deviceDotColor(online: online, colorKey: device.color))
                    .frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 2) {
                    Text(device.name)
                        .font(.body)
                        .lineLimit(1)
                    if isEncrypted && !paired {
                        Text("需要配对（8 位核对码）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 6)
                if badge == .green {
                    Image(systemName: paired ? "lock.fill" : "lock.open")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(paired ? .green : .orange)
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func sessionRow(_ session: MergedSessionItem) -> some View {
        let device = model.devices.first(where: { $0.id == session.deviceID })
        return Button {
            onSelectDestination(.conversation(deviceID: session.deviceID, sessionID: session.id))
        } label: {
            HStack(spacing: 10) {
                Circle()
                    .fill(AppTheme.deviceDotColor(online: device?.presence == "online", colorKey: device?.color))
                    .frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title.isEmpty ? "未命名对话" : session.title)
                        .font(.subheadline.weight(session.unread ? .semibold : .regular))
                        .lineLimit(1)
                    Text("\(session.agent) · \(URL(fileURLWithPath: session.cwd).lastPathComponent)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if session.state == "waiting" {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                } else if session.state == "running" {
                    ProgressView()
                        .scaleEffect(0.65)
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var bottomGlassBar: some View {
        HStack(spacing: 10) {
            AppGlassButton("新对话", systemImage: "square.and.pencil", style: .prominent, maxWidth: nil) {
                if let onlineDevice = model.devices.first(where: { $0.presence == "online" }) {
                    onSelectDestination(.device(deviceID: onlineDevice.id))
                }
            }
            Spacer(minLength: 10)
            AppGlassButton(systemImage: "gearshape") {
                model.showingSettings = true
            }
            .accessibilityLabel("设置")
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 22)
    }
}
