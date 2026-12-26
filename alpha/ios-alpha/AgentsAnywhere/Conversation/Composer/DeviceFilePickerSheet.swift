// Native workspace file picker (`引用设备文件`) backed by `DeviceClient.fsList` & `DeviceClient.fsSearch`.
// Appends a path-only AAP `.fileRef` attachment (zero upload overhead).

import AAClientCore
import SwiftUI
import UIKit

struct DeviceFilePickerSheet: View {
    let tunnels: DeviceTunnelPool
    let deviceID: String
    let initialPath: String
    let onPickFile: (_ path: String, _ filename: String, _ sizeBytes: Int?) -> Void

    @State private var currentPath: String
    @State private var parentPath: String?
    @State private var entries: [FsEntry] = []
    @State private var searchText = ""
    @State private var searchResults: [FsEntry] = []
    @State private var isLoading = true
    @State private var isSearching = false
    @State private var errorMessage: String?
    @State private var searchTask: Task<Void, Never>?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    init(
        tunnels: DeviceTunnelPool,
        deviceID: String,
        initialPath: String,
        onPickFile: @escaping (_ path: String, _ filename: String, _ sizeBytes: Int?) -> Void
    ) {
        self.tunnels = tunnels
        self.deviceID = deviceID
        let seed = initialPath.trimmingCharacters(in: .whitespacesAndNewlines)
        self.initialPath = seed.isEmpty ? "~" : seed
        self._currentPath = State(initialValue: seed.isEmpty ? "~" : seed)
        self.onPickFile = onPickFile
    }

    private var isSearchActive: Bool {
        !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var displayedEntries: [FsEntry] {
        let source = isSearchActive ? searchResults : entries
        return source.sorted { lhs, rhs in
            if lhs.isDir != rhs.isDir { return lhs.isDir && !rhs.isDir }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    AppSymbol("folder", size: 14)
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                    Text(currentPath)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        .lineLimit(1)
                        .truncationMode(.head)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(AppTheme.appBackground(colorScheme))

                if isLoading && displayedEntries.isEmpty {
                    VStack {
                        Spacer()
                        HStack(spacing: 8) {
                            WebSpinner(size: 16)
                            Text("正在读取设备文件…")
                                .font(.footnote)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                        }
                        Spacer()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage, displayedEntries.isEmpty {
                    ContentUnavailableView {
                        Label("无法读取目录", appSymbol: "exclamationmark.triangle")
                    } description: {
                        Text(errorMessage)
                    } actions: {
                        Button("重试") {
                            Task { await loadDirectory(currentPath) }
                        }
                    }
                } else {
                    List {
                        if !isSearchActive, let parentPath, parentPath != currentPath {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                Task { await loadDirectory(parentPath) }
                            } label: {
                                HStack(spacing: 10) {
                                    AppSymbol("arrow.uturn.backward", size: 15)
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    Text("返回上一级")
                                        .font(.subheadline)
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                }
                            }
                            .listRowBackground(AppTheme.cardFill(colorScheme))
                        }

                        if displayedEntries.isEmpty {
                            Text(isSearching ? "正在搜索…" : (isSearchActive ? "未找到匹配的文件" : "此目录下没有文件"))
                                .font(.footnote)
                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                .listRowBackground(AppTheme.cardFill(colorScheme))
                        } else {
                            ForEach(displayedEntries, id: \.path) { entry in
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    if entry.isDir {
                                        searchText = ""
                                        Task { await loadDirectory(entry.path) }
                                    } else {
                                        onPickFile(entry.path, entry.name, entry.sizeBytes)
                                        dismiss()
                                    }
                                } label: {
                                    HStack(spacing: 11) {
                                        AppSymbol(
                                            entry.isDir ? "folder" : AppFileSymbol.name(for: entry.name),
                                            size: 17
                                        )
                                        .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        .frame(width: 20)

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(entry.name)
                                                .font(.subheadline)
                                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                                .lineLimit(1)
                                            if isSearchActive {
                                                Text(entry.path)
                                                    .font(.system(.caption2, design: .monospaced))
                                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                                    .lineLimit(1)
                                                    .truncationMode(.middle)
                                            }
                                        }

                                        Spacer(minLength: 8)

                                        if entry.isDir {
                                            AppSymbol("chevron.right", size: 13)
                                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        } else if entry.sizeBytes > 0 {
                                            Text(ByteCountFormatter.string(fromByteCount: Int64(entry.sizeBytes), countStyle: .file))
                                                .font(.caption2.monospacedDigit())
                                                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                        }
                                    }
                                }
                                .listRowBackground(AppTheme.cardFill(colorScheme))
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                }
            }
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle("引用设备文件")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchText, prompt: "在当前目录内筛选文件名")
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
            .onChange(of: searchText) { _, next in
                scheduleSearch(query: next)
            }
            .task {
                await loadDirectory(currentPath)
            }
        }
        .appSheetPresentation(.compact)
    }

    private func loadDirectory(_ path: String) async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let res = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.fsList(dirPath: path, showHidden: false)
            }
            currentPath = res.path
            parentPath = res.parent
            entries = res.entries
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func scheduleSearch(query: String) {
        searchTask?.cancel()
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            searchResults = []
            isSearching = false
            return
        }
        searchTask = Task {
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            isSearching = true
            defer { isSearching = false }
            do {
                let cwd = currentPath
                let res = try await tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.fsSearch(cwd: cwd, query: trimmed, maxResults: 50)
                }
                if !Task.isCancelled {
                    searchResults = res.entries.filter { !$0.isDir }
                }
            } catch {
                // Keep existing entries on transient search error.
            }
        }
    }
}
