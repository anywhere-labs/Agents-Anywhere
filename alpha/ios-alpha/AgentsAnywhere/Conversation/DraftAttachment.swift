import AAClientCore
import Foundation

struct DraftAttachment: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case localFile(data: Data)
        case workspaceFile(path: String, sizeBytes: Int?)
        case uploadedAttachment(path: String, mediaType: String?, sizeBytes: Int?)
    }

    let id = UUID()
    let filename: String
    let mimeType: String?
    let source: Source
    var thumbnailData: Data?
    /// Non-empty when the user explicitly chose「保留原图」on an image with compatibility warnings
    /// (e.g. HDR, >8-bit, HEIC, CMYK), enabling a one-tap convert option in `DraftAttachmentPreviewSheet`.
    var compatibilityIssues: [ImageCompatibilityIssue] = []

    init(
        filename: String,
        mimeType: String?,
        data: Data,
        thumbnailData: Data? = nil,
        compatibilityIssues: [ImageCompatibilityIssue] = []
    ) {
        self.filename = filename
        self.mimeType = mimeType
        self.source = .localFile(data: data)
        self.thumbnailData = thumbnailData
        self.compatibilityIssues = compatibilityIssues
    }

    init(workspacePath: String, filename: String? = nil, sizeBytes: Int? = nil) {
        let resolvedName = filename ?? (workspacePath.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? workspacePath)
        self.filename = resolvedName
        self.mimeType = nil
        self.source = .workspaceFile(path: workspacePath, sizeBytes: sizeBytes)
        self.thumbnailData = nil
    }

    init(uploadedPath: String, filename: String? = nil, mediaType: String? = nil, sizeBytes: Int? = nil) {
        let resolvedName = filename ?? (uploadedPath.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? uploadedPath)
        self.filename = resolvedName
        self.mimeType = mediaType
        self.source = .uploadedAttachment(path: uploadedPath, mediaType: mediaType, sizeBytes: sizeBytes)
        self.thumbnailData = nil
    }

    var isWorkspaceReference: Bool {
        if case .workspaceFile = source { return true }
        return false
    }

    var workspacePath: String? {
        if case .workspaceFile(let path, _) = source { return path }
        return nil
    }

    var localData: Data? {
        if case .localFile(let data) = source { return data }
        return nil
    }

    var sizeBytes: Int {
        switch source {
        case .localFile(let data): return data.count
        case .workspaceFile(_, let bytes): return bytes ?? 0
        case .uploadedAttachment(_, _, let bytes): return bytes ?? 0
        }
    }

    /// Unified v3 contract: > 10 MiB local files transfer via Cloud Drive; ≤ 10 MiB go inline over the device tunnel.
    var transfersViaCloudDrive: Bool {
        if case .localFile(let data) = source {
            return data.count > AttachmentTransferService.defaultInlineMaxBytes
        }
        return false
    }

    var isImage: Bool {
        if thumbnailData != nil { return true }
        if let mime = mimeType?.lowercased(), mime.hasPrefix("image/") { return true }
        let ext = filename.lowercased().split(separator: ".").last.map(String.init) ?? ""
        return ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "avif", "bmp", "tif", "tiff", "dng", "raw", "jp2", "jxl"].contains(ext)
    }

    var hasCompatibilityWarning: Bool {
        !compatibilityIssues.isEmpty
    }

    var textPreviewSnippet: String? {
        guard !isImage, let data = localData, data.count <= 256 * 1024 else { return nil }
        guard let decoded = String(data: data, encoding: .utf8), !decoded.contains("\0") else { return nil }
        return decoded
    }

    var formattedSize: String {
        switch source {
        case .workspaceFile(_, let bytes):
            if let bytes, bytes > 0 {
                let sz = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
                return "工作区 · \(sz)"
            }
            return "工作区引用"
        case .localFile(let data):
            let sz = ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)
            return transfersViaCloudDrive ? "\(sz) · 云盘" : sz
        case .uploadedAttachment(_, _, let bytes):
            if let bytes, bytes > 0 {
                return ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
            }
            return "已上传附件"
        }
    }
}
