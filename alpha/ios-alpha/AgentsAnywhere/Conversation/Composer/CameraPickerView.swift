import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Native camera capture wrapper for attaching a photo directly from the `+` insert menu.
struct CameraPickerView: UIViewControllerRepresentable {
    let onCapture: (_ imageData: Data, _ filename: String) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        if UIImagePickerController.isSourceTypeAvailable(.camera) {
            picker.sourceType = .camera
        } else {
            picker.sourceType = .photoLibrary
        }
        picker.mediaTypes = ["public.image"]
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPickerView

        init(parent: CameraPickerView) {
            self.parent = parent
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage,
               let data = image.jpegData(compressionQuality: 0.88) {
                let name = "photo-\(Int(Date().timeIntervalSince1970)).jpg"
                parent.onCapture(data, name)
            }
            parent.dismiss()
        }
    }
}

struct PickedDocumentLoadResult: Sendable {
    let inputs: [RawAttachmentInput]
    let failedFilenames: [String]

    var errorMessage: String? {
        guard !failedFilenames.isEmpty else { return nil }
        if failedFilenames.count == 1, let first = failedFilenames.first {
            return "无法读取文件「\(first)」，请确认文件可用后重试。"
        }
        let preview = failedFilenames.prefix(3).joined(separator: "、")
        let suffix = failedFilenames.count > 3 ? " 等" : ""
        return "无法读取 \(failedFilenames.count) 个文件（\(preview)\(suffix)），请确认文件可用后重试。"
    }
}

/// 原生 UIDocumentPickerViewController 包装，使用 asCopy: true 替代 SwiftUI .fileImporter，
/// 避免在 iOS 26/27 及自定义 HostingController 中点「打开」无响应或安全作用域读取失败。
struct DocumentPickerView: UIViewControllerRepresentable {
    let onPick: ([URL]) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item, .data], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    /// Reads picked `asCopy: true` URLs off the main actor, cleans up temporary inbox copies once
    /// read, and reports any unreadable files instead of silently dropping them.
    static func loadAttachments(from urls: [URL]) async -> PickedDocumentLoadResult {
        await Task.detached(priority: .userInitiated) {
            let tempRootPath = FileManager.default.temporaryDirectory.standardizedFileURL.path
            let tempPrefix = tempRootPath.hasSuffix("/") ? tempRootPath : tempRootPath + "/"

            var rawInputs: [RawAttachmentInput] = []
            var failedFilenames: [String] = []

            for url in urls {
                let accessed = url.startAccessingSecurityScopedResource()
                let standardizedPath = url.standardizedFileURL.path
                let shouldCleanupTempCopy = standardizedPath.hasPrefix(tempPrefix)
                defer {
                    if accessed { url.stopAccessingSecurityScopedResource() }
                    if shouldCleanupTempCopy {
                        try? FileManager.default.removeItem(at: url)
                    }
                }

                let filename = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
                do {
                    let data = try Data(contentsOf: url)
                    let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                    rawInputs.append(
                        RawAttachmentInput(
                            data: data,
                            filename: filename,
                            mimeType: mime,
                            normalizeExtensionFromContent: false
                        )
                    )
                } catch {
                    failedFilenames.append(filename)
                }
            }

            return PickedDocumentLoadResult(inputs: rawInputs, failedFilenames: failedFilenames)
        }.value
    }

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let parent: DocumentPickerView

        init(parent: DocumentPickerView) {
            self.parent = parent
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            parent.dismiss()
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            parent.onPick(urls)
            parent.dismiss()
        }
    }
}
