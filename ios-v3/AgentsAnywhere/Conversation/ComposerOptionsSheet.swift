// Native options & attachment sheet triggered from the Composer's `+` button:
// 1. PhotosPicker (images -> DraftAttachment) & Document FileImporter (any file up to Drive quota).
// 2. Live AAP `session.selections` (Model, Reasoning Effort, Permission Mode, Toggles).

import AAClientCore
import MeshCall
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ComposerOptionsSheet: View {
    @Bindable var conversation: ConversationModel
    @Environment(\.dismiss) private var dismiss

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingFileImporter = false

    var body: some View {
        NavigationStack {
            List {
                Section("添加附件") {
                    PhotosPicker(selection: $selectedPhotoItems, maxSelectionCount: 6, matching: .images) {
                        Label("从相册选择图片", systemImage: "photo.on.rectangle")
                    }
                    Button {
                        showingFileImporter = true
                    } label: {
                        Label("从文件选择", systemImage: "doc.badge.plus")
                    }
                }

                if let selections = conversation.session?.selections, !selections.isEmpty {
                    Section("对话选项") {
                        ForEach(selections) { sel in
                            selectionRow(sel)
                        }
                    }
                }
            }
            .navigationTitle("附件与选项")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .onChange(of: selectedPhotoItems) { _, items in
                guard !items.isEmpty else { return }
                Task {
                    await importPhotos(items)
                    selectedPhotoItems = []
                    dismiss()
                }
            }
            .fileImporter(
                isPresented: $showingFileImporter,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true
            ) { result in
                if case .success(let urls) = result {
                    importFiles(urls)
                    dismiss()
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func selectionRow(_ sel: AAPSelection) -> some View {
        if sel.kind == "toggle" {
            Toggle(sel.label, isOn: Binding(
                get: { sel.boolValue ?? false },
                set: { newVal in
                    Task { await conversation.updateSelection(id: sel.id, value: .bool(newVal)) }
                }
            ))
            .disabled(sel.disabled ?? false)
        } else if let options = sel.options, !options.isEmpty {
            Picker(sel.label, selection: Binding(
                get: { sel.stringValue ?? options.first?.value ?? "" },
                set: { newVal in
                    Task { await conversation.updateSelection(id: sel.id, value: .string(newVal)) }
                }
            )) {
                ForEach(options, id: \.value) { opt in
                    Text(opt.shortLabel ?? opt.label).tag(opt.value)
                }
            }
            .disabled(sel.disabled ?? false)
        }
    }

    private func importPhotos(_ items: [PhotosPickerItem]) async {
        for (idx, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
            let mime = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            conversation.draft.attachments.append(
                DraftAttachment(
                    filename: "photo_\(idx + 1).\(ext)",
                    mimeType: mime,
                    data: data,
                    thumbnailData: data
                )
            )
        }
    }

    private func importFiles(_ urls: [URL]) {
        for url in urls {
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { continue }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
            conversation.draft.attachments.append(
                DraftAttachment(
                    filename: url.lastPathComponent,
                    mimeType: mime,
                    data: data,
                    thumbnailData: nil
                )
            )
        }
    }
}
