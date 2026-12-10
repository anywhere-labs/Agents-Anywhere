// Native New Conversation sheet:
// Device -> Enabled AAP Agent -> Persistent Project Directory -> live `inspect_context` selections -> `aap.v1.Sessions/create`.

import AAClientCore
import MeshCall
import SwiftUI

struct NewConversationSheet: View {
    @Bindable var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var selectedDeviceID: String = ""
    @State private var agents: [AAPAgentDescriptor] = []
    @State private var selectedAgentID: String = ""
    @State private var projects: [ProjectsListResponseProjectRecord] = []
    @State private var cwdText: String = ""
    @State private var contextSelections: [AAPSelection] = []
    @State private var draftSelectionValues: [String: JSONValue] = [:]
    @State private var initialPrompt: String = ""

    @State private var isLoadingDevice = false
    @State private var isCreating = false
    @State private var errorMessage: String?

    private var availableDevices: [ListDevicesResponseDeviceRecord] {
        model.devices.filter { device in
            device.presence == "online" && (device.modeHint != "encrypted" || model.isDevicePaired(device.id))
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标设备") {
                    if availableDevices.isEmpty {
                        Text("当前没有在线且可用的设备。加密设备需先完成配对。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        Picker("设备", selection: $selectedDeviceID) {
                            ForEach(availableDevices, id: \.id) { dev in
                                Text(dev.name).tag(dev.id)
                            }
                        }
                    }
                }

                if !selectedDeviceID.isEmpty {
                    Section("Agent 与项目目录") {
                        if isLoadingDevice {
                            HStack {
                                ProgressView()
                                Text("正在获取设备上的 Agent 与项目…")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            if agents.isEmpty {
                                Text("该设备暂无已启用的 Agent，请先在设备页启用。")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            } else {
                                Picker("Agent", selection: $selectedAgentID) {
                                    ForEach(agents) { agent in
                                        Text(agent.title).tag(agent.id)
                                    }
                                }
                            }

                            if !projects.isEmpty {
                                Picker("已有项目", selection: $cwdText) {
                                    Text("自定义路径…").tag("")
                                    ForEach(projects, id: \.id) { proj in
                                        Text(proj.name).tag(proj.cwd)
                                    }
                                }
                            }

                            TextField("工作目录（可选，例如 /Users/name/repo）", text: $cwdText)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(.callout.monospaced())
                        }
                    }

                    if !contextSelections.isEmpty {
                        Section("对话配置") {
                            ForEach(contextSelections) { sel in
                                selectionControl(sel)
                            }
                        }
                    }

                    Section("首条消息（可选）") {
                        TextField("输入你想让 Agent 开始做的任务…", text: $initialPrompt, axis: .vertical)
                            .lineLimit(3...6)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("新建对话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isCreating ? "创建中…" : "开始") {
                        Task { await createSession() }
                    }
                    .disabled(selectedDeviceID.isEmpty || selectedAgentID.isEmpty || isCreating)
                }
            }
            .onAppear {
                if selectedDeviceID.isEmpty, let first = availableDevices.first {
                    selectedDeviceID = first.id
                }
            }
            .onChange(of: selectedDeviceID) { _, newID in
                guard !newID.isEmpty else { return }
                Task { await loadDeviceContext(deviceID: newID) }
            }
            .onChange(of: selectedAgentID) { _, _ in
                Task { await inspectContext() }
            }
            .onChange(of: cwdText) { _, _ in
                Task { await inspectContext() }
            }
        }
    }

    @ViewBuilder
    private func selectionControl(_ sel: AAPSelection) -> some View {
        if sel.kind == "toggle" {
            Toggle(sel.label, isOn: Binding(
                get: { draftSelectionValues[sel.id]?.boolValue ?? sel.boolValue ?? false },
                set: { draftSelectionValues[sel.id] = .bool($0) }
            ))
        } else if let options = sel.options, !options.isEmpty {
            Picker(sel.label, selection: Binding(
                get: { draftSelectionValues[sel.id]?.stringValue ?? sel.stringValue ?? options.first?.value ?? "" },
                set: { draftSelectionValues[sel.id] = .string($0) }
            )) {
                ForEach(options, id: \.value) { opt in
                    Text(opt.shortLabel ?? opt.label).tag(opt.value)
                }
            }
        }
    }

    private func loadDeviceContext(deviceID: String) async {
        isLoadingDevice = true
        errorMessage = nil
        defer { isLoadingDevice = false }
        do {
            let aapAgents = try await model.tunnels.aapAgents(for: deviceID)
            let deviceClient = try await model.tunnels.deviceClient(for: deviceID)
            async let agentsList = aapAgents.getAgents()
            async let projectsResp = deviceClient.listProjects()
            let (fetchedAgents, fetchedProjects) = try await (agentsList, projectsResp)
            agents = fetchedAgents
            projects = fetchedProjects.projects
            if selectedAgentID.isEmpty || !agents.contains(where: { $0.id == selectedAgentID }) {
                selectedAgentID = agents.first(where: { $0.status == "ready" })?.id ?? agents.first?.id ?? ""
            }
            if cwdText.isEmpty, let firstProj = projects.first {
                cwdText = firstProj.cwd
            }
            await inspectContext()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func inspectContext() async {
        guard !selectedDeviceID.isEmpty, !selectedAgentID.isEmpty else { return }
        do {
            let aapAgents = try await model.tunnels.aapAgents(for: selectedDeviceID)
            let trimmedCwd = cwdText.trimmingCharacters(in: .whitespacesAndNewlines)
            let ctx = try await aapAgents.inspectContext(
                agent: selectedAgentID,
                cwd: trimmedCwd.isEmpty ? nil : trimmedCwd,
                draftSelections: draftSelectionValues.isEmpty ? nil : draftSelectionValues
            )
            contextSelections = ctx.selections
        } catch {
            // Optional prefill failure does not block creation.
        }
    }

    private func createSession() async {
        isCreating = true
        errorMessage = nil
        defer { isCreating = false }
        do {
            let sessions = try await model.tunnels.aapSessions(for: selectedDeviceID)
            let trimmedCwd = cwdText.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedPrompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
            let resp = try await sessions.create(
                agent: selectedAgentID,
                cwd: trimmedCwd.isEmpty ? nil : trimmedCwd,
                selections: draftSelectionValues.isEmpty ? nil : draftSelectionValues,
                initialSendParts: trimmedPrompt.isEmpty ? nil : [.text(trimmedPrompt)]
            )
            model.destination = .conversation(deviceID: selectedDeviceID, sessionID: resp.session.id)
            model.refreshSessionLists()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
