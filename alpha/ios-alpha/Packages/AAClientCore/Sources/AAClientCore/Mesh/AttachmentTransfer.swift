// Symmetric attachment transfer matching unified v3 10 MiB boundary:
// - ≤ 10 MiB: inline over device tunnel via `aa.v3.Device/save_attachment`.
// - > 10 MiB: presigned Cloud Drive upload to `/Transfers/` + `aa.v3.Device/fetch_drive_file`.
//   For encrypted devices, encrypts locally with a random one-time 256-bit AES-GCM key before uploading;
//   the key and 12-byte IV travel ONLY over the Noise_IK device tunnel, and plaintext filename/mime/source_path
//   are omitted from `POST /drive/uploads` so the control plane records `encrypted: true, name: null`.
//
// Also integrates native uploads (both large chat attachments and direct Cloud Drive uploads) with the
// unified Cloud Drive Transfers ledger:
// - `POST /drive/uploads` tags `source_kind` (`attachment` or `mobile`) + optional target device metadata.
// - `POST /drive/uploads/{file_id}/progress` reports throttled 1-second byte progress & speed without piling up.
// - `DELETE /drive/files/{file_id}?reason=cancelled|failed&error=...` cleans up reservations on abort/error.

import CryptoKit
import Foundation

public struct AttachmentUploadInput: Sendable {
    public let filename: String
    public let mimeType: String?
    public let data: Data

    public init(filename: String, mimeType: String? = nil, data: Data) {
        self.filename = filename
        self.mimeType = mimeType
        self.data = data
    }
}

public struct UploadedAttachmentRef: Sendable, Hashable {
    public let path: String
    public let name: String
    public let mimeType: String?
    public let sizeBytes: Int

    public init(path: String, name: String, mimeType: String?, sizeBytes: Int) {
        self.path = path
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
    }

    public func toAAPContentPart() -> AAPContentPart {
        .attachment(path: path, mediaType: mimeType, name: name, sizeBytes: sizeBytes)
    }
}

public struct SealedAttachmentPayload: Sendable {
    public let ciphertextAndTag: Data
    public let keyBase64URL: String
    public let ivBase64URL: String
    public let sha256Hex: String
}

public enum DriveTransferSourceKind: String, Codable, Sendable, Hashable {
    case browser
    case device
    case attachment
    case mcp
    case mobile
}

public enum DriveTransferProgressPhase: String, Codable, Sendable, Hashable {
    case hashing
    case uploading
    case completing
}

public enum DriveUploadCleanupReason: String, Sendable, Hashable {
    case cancelled
    case failed
}

/// Request body for `POST /drive/uploads` aligned with `server-v3` `CreateDriveUploadRequest`.
/// Enforces the E2EE zero-plaintext-metadata invariant: whenever `encryptionMode != "none"`,
/// `filename`, `mimeType`, and `sourcePath` are stripped to `nil` and omitted from JSON.
public struct DriveCreateUploadPayload: Encodable, Sendable, Equatable {
    public let purpose: String
    public let sizeBytes: Int
    public let sha256: String
    public let filename: String?
    public let mimeType: String?
    public let folder: String?
    public let onConflict: String?
    public let encryptionMode: String
    public let encryptionNonce: String?
    public let sourceKind: DriveTransferSourceKind?
    public let sourceDeviceID: String?
    public let sourceDeviceName: String?
    public let sourcePath: String?

    public init(
        purpose: String = "transfer",
        sizeBytes: Int,
        sha256: String,
        filename: String? = nil,
        mimeType: String? = nil,
        folder: String? = nil,
        onConflict: String? = "rename",
        encryptionMode: String = "none",
        encryptionNonce: String? = nil,
        sourceKind: DriveTransferSourceKind? = nil,
        sourceDeviceID: String? = nil,
        sourceDeviceName: String? = nil,
        sourcePath: String? = nil
    ) {
        let isEncrypted = encryptionMode != "none"
        self.purpose = purpose
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.encryptionMode = encryptionMode
        self.encryptionNonce = isEncrypted ? Self.trimAndClamp(encryptionNonce, maxLength: 64) : nil
        self.folder = Self.trimAndClamp(folder, maxLength: 2048)
        self.onConflict = onConflict
        self.sourceKind = sourceKind
        self.sourceDeviceID = Self.trimAndClamp(sourceDeviceID, maxLength: 128)
        self.sourceDeviceName = Self.trimAndClamp(sourceDeviceName, maxLength: 128)
        if isEncrypted {
            // E2EE red line: never leak plaintext filename, mime type, or local path to the control plane.
            self.filename = nil
            self.mimeType = nil
            self.sourcePath = nil
        } else {
            self.filename = Self.trimAndClamp(filename, maxLength: 255)
            self.mimeType = Self.trimAndClamp(mimeType, maxLength: 128)
            self.sourcePath = Self.trimAndClamp(sourcePath, maxLength: 2048)
        }
    }

    private static func trimAndClamp(_ raw: String?, maxLength: Int) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return trimmed.count > maxLength ? String(trimmed.prefix(maxLength)) : trimmed
    }

    enum CodingKeys: String, CodingKey {
        case purpose
        case sizeBytes = "size_bytes"
        case sha256
        case filename
        case mimeType = "mime_type"
        case folder
        case onConflict = "on_conflict"
        case encryptionMode = "encryption_mode"
        case encryptionNonce = "encryption_nonce"
        case sourceKind = "source_kind"
        case sourceDeviceID = "source_device_id"
        case sourceDeviceName = "source_device_name"
        case sourcePath = "source_path"
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(purpose, forKey: .purpose)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encode(sha256, forKey: .sha256)
        if encryptionMode == "none" {
            try container.encodeIfPresent(filename, forKey: .filename)
            try container.encodeIfPresent(mimeType, forKey: .mimeType)
            try container.encodeIfPresent(sourcePath, forKey: .sourcePath)
        }
        try container.encodeIfPresent(folder, forKey: .folder)
        try container.encodeIfPresent(onConflict, forKey: .onConflict)
        try container.encode(encryptionMode, forKey: .encryptionMode)
        try container.encodeIfPresent(encryptionNonce, forKey: .encryptionNonce)
        try container.encodeIfPresent(sourceKind, forKey: .sourceKind)
        try container.encodeIfPresent(sourceDeviceID, forKey: .sourceDeviceID)
        try container.encodeIfPresent(sourceDeviceName, forKey: .sourceDeviceName)
    }
}

/// Request body for `POST /drive/uploads/{file_id}/progress` aligned with `ReportDriveTransferProgressRequest`.
public struct DriveUploadProgressPayload: Encodable, Sendable, Equatable {
    public let phase: DriveTransferProgressPhase
    public let transferredBytes: Int
    public let totalBytes: Int?
    public let bytesPerSecond: Int?

    public init(
        phase: DriveTransferProgressPhase = .uploading,
        transferredBytes: Int,
        totalBytes: Int? = nil,
        bytesPerSecond: Int? = nil
    ) {
        self.phase = phase
        self.transferredBytes = max(0, transferredBytes)
        self.totalBytes = totalBytes.map { max(0, $0) }
        self.bytesPerSecond = bytesPerSecond.map { max(0, $0) }
    }

    enum CodingKeys: String, CodingKey {
        case phase
        case transferredBytes = "transferred_bytes"
        case totalBytes = "total_bytes"
        case bytesPerSecond = "bytes_per_second"
    }
}

/// Builds cleanup `DELETE /drive/files/{file_id}` paths with `reason` and truncated, safely encoded `error`.
public enum DriveUploadCleanupPath {
    public static let maxErrorCharacters = 500

    private static let queryValueAllowed: CharacterSet = {
        var set = CharacterSet.urlQueryAllowed
        set.remove(charactersIn: "&=+#")
        return set
    }()

    public static func classifyError(_ error: Error) -> (reason: DriveUploadCleanupReason, summary: String?) {
        if error is CancellationError {
            return (.cancelled, nil)
        }
        if let urlError = error as? URLError, urlError.code == .cancelled {
            return (.cancelled, nil)
        }
        let message = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return (.failed, message.isEmpty ? nil : message)
    }

    public static func relativePath(
        fileID: String,
        reason: DriveUploadCleanupReason,
        error: String? = nil
    ) -> String {
        var query = "reason=\(reason.rawValue)"
        if reason == .failed, let rawError = error {
            let trimmed = rawError.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let truncated = trimmed.count > maxErrorCharacters
                    ? String(trimmed.prefix(maxErrorCharacters))
                    : trimmed
                if let encoded = truncated.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) {
                    query += "&error=\(encoded)"
                }
            }
        }
        return "/drive/files/\(fileID)?\(query)"
    }
}

/// Throttled 1-second progress reporter for native Cloud Drive uploads.
/// - Emits at most once per `intervalMs` (default 1000ms) with computed `bytes_per_second`.
/// - Skips ticks whenever a previous `/progress` request is still in flight (never queues concurrent requests).
/// - Silently ignores reporting errors so control-plane hiccups never interrupt the underlying S3 PUT.
/// - Immediately halts reporting and cancels any in-flight progress request when `stop()` is called.
public final class ThrottledDriveUploadProgressReporter: @unchecked Sendable {
    public typealias SendHandler = @Sendable (DriveUploadProgressPayload) async throws -> Void
    public typealias Clock = @Sendable () -> Int64

    private let lock = NSLock()
    private let totalBytes: Int
    private let intervalMs: Int64
    private let nowMs: Clock
    private let ownerScope: Scope
    private let send: SendHandler
    private let startedAtMs: Int64

    private var lastEmitAtMs: Int64
    private var lastEmitBytes: Int = 0
    private var latestBytes: Int = 0
    private var latestPhase: DriveTransferProgressPhase = .uploading
    private var dirty: Bool = false
    private var inFlight: Bool = false
    private var stopped: Bool = false
    private var activeTask: Task<Void, Never>?
    private var detachAbort: Disposable?

    public convenience init(
        ownerScope: Scope,
        totalBytes: Int,
        clock: any ClockService,
        intervalMs: Int64 = 1000,
        send: @escaping SendHandler
    ) {
        self.init(
            ownerScope: ownerScope,
            totalBytes: totalBytes,
            intervalMs: intervalMs,
            nowMs: { clock.monotonicMs() },
            send: send
        )
    }

    public init(
        ownerScope: Scope,
        totalBytes: Int,
        intervalMs: Int64 = 1000,
        nowMs: @escaping Clock,
        send: @escaping SendHandler
    ) {
        self.totalBytes = max(0, totalBytes)
        self.ownerScope = ownerScope
        self.intervalMs = max(50, intervalMs)
        self.nowMs = nowMs
        self.send = send
        let start = nowMs()
        self.startedAtMs = start
        self.lastEmitAtMs = start
        self.detachAbort = ownerScope.onAbort { [weak self] in
            self?.stop()
        }
    }

    deinit {
        detachAbort?()
    }

    @discardableResult
    public func report(sentBytes: Int, phase: DriveTransferProgressPhase = .uploading) -> Bool {
        lock.lock()
        if stopped {
            lock.unlock()
            return false
        }
        let next = max(0, sentBytes)
        if next != latestBytes || phase != latestPhase {
            latestBytes = max(latestBytes, next)
            latestPhase = phase
            dirty = true
        }
        return dispatchLocked(force: false)
    }

    @discardableResult
    public func flush() -> Bool {
        lock.lock()
        guard !stopped, dirty else {
            lock.unlock()
            return false
        }
        return dispatchLocked(force: true)
    }

    public func stop() {
        lock.lock()
        stopped = true
        let task = activeTask
        activeTask = nil
        let detach = detachAbort
        detachAbort = nil
        lock.unlock()
        detach?()
        task?.cancel()
    }

    /// Must be called with `lock` held; always unlocks before returning.
    private func dispatchLocked(force: Bool) -> Bool {
        if stopped || inFlight {
            lock.unlock()
            return false
        }
        let now = nowMs()
        let elapsed = now - lastEmitAtMs
        if !force && elapsed < intervalMs {
            lock.unlock()
            return false
        }
        if !force && !dirty && latestBytes == lastEmitBytes {
            lock.unlock()
            return false
        }

        let clamped = totalBytes > 0
            ? min(totalBytes, max(0, latestBytes))
            : max(0, latestBytes)
        let deltaBytes = clamped - lastEmitBytes
        let bytesPerSecond: Int?
        if elapsed > 0 && deltaBytes > 0 {
            bytesPerSecond = Int((Double(deltaBytes) * 1000.0 / Double(elapsed)).rounded())
        } else if now > startedAtMs && clamped > 0 {
            bytesPerSecond = Int((Double(clamped) * 1000.0 / Double(now - startedAtMs)).rounded())
        } else {
            bytesPerSecond = nil
        }

        let payload = DriveUploadProgressPayload(
            phase: latestPhase,
            transferredBytes: clamped,
            totalBytes: totalBytes > 0 ? totalBytes : nil,
            bytesPerSecond: bytesPerSecond
        )
        lastEmitAtMs = now
        lastEmitBytes = clamped
        dirty = false
        inFlight = true
        let send = self.send

        guard let task = try? ownerScope.launch({ [weak self] in
            defer { self?.finishSend() }
            do {
                try await send(payload)
            } catch {
                // Progress reporting errors are silently ignored and never break the upload.
            }
        }) else {
            inFlight = false
            lock.unlock()
            return false
        }
        activeTask = task
        lock.unlock()
        return true
    }

    private func finishSend() {
        lock.lock()
        inFlight = false
        activeTask = nil
        lock.unlock()
    }
}

public enum AttachmentCrypto {
    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Encrypts `plaintext` using a fresh random 256-bit AES-GCM key and 12-byte IV.
    /// Layout matches `connector-v3`'s `fetchDriveFile`: `ciphertext || 16-byte tag` with explicit `iv_base64url`.
    public static func sealOneTime(_ plaintext: Data) throws -> SealedAttachmentPayload {
        let key = SymmetricKey(size: .bits256)
        let keyData = key.withUnsafeBytes { Data($0) }
        let nonce = AES.GCM.Nonce()
        let ivData = Data(nonce)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce)
        var combined = Data(capacity: sealed.ciphertext.count + sealed.tag.count)
        combined.append(sealed.ciphertext)
        combined.append(sealed.tag)
        return SealedAttachmentPayload(
            ciphertextAndTag: combined,
            keyBase64URL: Base64URL.encode(keyData),
            ivBase64URL: Base64URL.encode(ivData),
            sha256Hex: sha256Hex(combined)
        )
    }

    public static func openOneTime(_ ciphertextAndTag: Data, keyBase64URL: String, ivBase64URL: String) throws -> Data {
        guard let keyData = Base64URL.decode(keyBase64URL),
              let ivData = Base64URL.decode(ivBase64URL),
              ciphertextAndTag.count >= 16
        else {
            throw PairingError(.invalidPairingCode, "Invalid encrypted attachment envelope")
        }
        let key = SymmetricKey(data: keyData)
        let nonce = try AES.GCM.Nonce(data: ivData)
        let tagStart = ciphertextAndTag.count - 16
        let box = try AES.GCM.SealedBox(
            nonce: nonce,
            ciphertext: ciphertextAndTag[..<tagStart],
            tag: ciphertextAndTag[tagStart...]
        )
        return try AES.GCM.open(box, using: key)
    }
}

public actor AttachmentTransferService {
    public static let defaultInlineMaxBytes = 10 * 1024 * 1024

    private let auth: AuthSession
    private let tunnels: DeviceTunnelPool
    private let httpService: any HttpService
    private let clock: any ClockService
    private let ownerScope: Scope
    private let inlineMaxBytes: Int

    public init(
        ownerScope: Scope,
        auth: AuthSession,
        tunnels: DeviceTunnelPool,
        httpService: any HttpService,
        clock: any ClockService,
        inlineMaxBytes: Int = defaultInlineMaxBytes
    ) {
        self.auth = auth
        self.tunnels = tunnels
        self.httpService = httpService
        self.clock = clock
        self.ownerScope = ownerScope
        self.inlineMaxBytes = inlineMaxBytes
    }

    private struct PresignedTarget: Decodable {
        let url: String
        let headers: [String: String]?
    }

    private struct DriveFileItem: Decodable {
        let id: String
    }

    private struct CreateUploadResponse: Decodable {
        let file: DriveFileItem
        let upload: PresignedTarget
    }

    private struct DownloadURLResponse: Decodable {
        let download: PresignedTarget
    }

    private struct CompleteBody: Encodable {
        let etag: String?
    }

    private func makeProgressReporter(fileID: String, totalBytes: Int) -> ThrottledDriveUploadProgressReporter {
        let auth = self.auth
        let scope = self.ownerScope
        return ThrottledDriveUploadProgressReporter(ownerScope: scope, totalBytes: totalBytes, clock: clock) { payload in
            let body = try JSONEncoder().encode(payload)
            _ = try await auth.authenticatedProxyRequest(
                method: "POST",
                relativePath: "/drive/uploads/\(fileID)/progress",
                headers: ["Content-Type": "application/json", "Accept": "application/json"],
                body: body,
                scope: scope
            )
        }
    }

    private func cleanupUpload(fileID: String, error: Error) async {
        let (reason, summary) = DriveUploadCleanupPath.classifyError(error)
        let relativePath = DriveUploadCleanupPath.relativePath(
            fileID: fileID,
            reason: reason,
            error: summary
        )
        let auth = self.auth
        let scope = self.ownerScope
        // Run in an ownerScope child task so cancellation of the caller's upload Task still notifies the server,
        // while disposal of `ownerScope` (e.g. account sign-out) cancels cleanly with zero leaks.
        if let task = try? scope.launch(priority: .utility, {
            _ = try? await auth.authenticatedProxyRequest(
                method: "DELETE",
                relativePath: relativePath,
                headers: ["Accept": "application/json"],
                scope: scope
            )
        }) {
            await task.value
        }
    }

    public func upload(
        _ input: AttachmentUploadInput,
        to deviceID: String,
        deviceName: String? = nil,
        sessionID: String? = nil,
        cwd: String? = nil
    ) async throws -> UploadedAttachmentRef {
        let device = try await tunnels.deviceClient(for: deviceID)

        if input.data.count <= inlineMaxBytes {
            let saved = try await device.saveAttachment(
                filename: input.filename,
                dataBase64: input.data.base64EncodedString(),
                sessionID: sessionID,
                cwd: cwd
            )
            return UploadedAttachmentRef(
                path: saved.path,
                name: input.filename,
                mimeType: input.mimeType,
                sizeBytes: saved.sizeBytes
            )
        }

        // Large file (> 10 MiB): Cloud Drive presigned PUT -> `aa.v3.Device/fetch_drive_file`.
        // LAN direct and 1-hop relayed devices cannot access cloud Drive (`lan_scope_forbidden`).
        if await tunnels.isLanDevice(deviceID) {
            throw LanError(.lanScopeForbidden, "内网连接设备单文件附件上限为 10 MB，暂不支持经由云盘中转超大文件。")
        }
        let isEncrypted = await tunnels.requiresE2EE(deviceID)
        let uploadBytes: Data
        let uploadSHA: String
        let keyB64: String?
        let ivB64: String?

        if isEncrypted {
            let sealed = try AttachmentCrypto.sealOneTime(input.data)
            uploadBytes = sealed.ciphertextAndTag
            uploadSHA = sealed.sha256Hex
            keyB64 = sealed.keyBase64URL
            ivB64 = sealed.ivBase64URL
        } else {
            uploadBytes = input.data
            uploadSHA = AttachmentCrypto.sha256Hex(input.data)
            keyB64 = nil
            ivB64 = nil
        }

        let createPayload = DriveCreateUploadPayload(
            purpose: "transfer",
            sizeBytes: uploadBytes.count,
            sha256: uploadSHA,
            filename: isEncrypted ? nil : input.filename,
            mimeType: isEncrypted ? nil : (input.mimeType ?? "application/octet-stream"),
            folder: "/Transfers",
            onConflict: "rename",
            encryptionMode: isEncrypted ? "ephemeral_key" : "none",
            encryptionNonce: ivB64,
            sourceKind: .attachment,
            sourceDeviceID: deviceID,
            sourceDeviceName: deviceName
        )
        let createBody = try JSONEncoder().encode(createPayload)
        let createResp = try await auth.authenticatedProxyRequest(
            method: "POST",
            relativePath: "/drive/uploads",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: createBody
        )
        guard (200..<300).contains(createResp.status) else {
            throw ControlHTTPError.serverError(status: createResp.status, code: "drive_upload_init", message: "申请云盘上传地址失败")
        }
        let created = try JSONDecoder().decode(CreateUploadResponse.self, from: createResp.body)
        let reporter = makeProgressReporter(fileID: created.file.id, totalBytes: uploadBytes.count)

        do {
            try Task.checkCancellation()
            // Direct PUT to presigned S3/R2 URL (never goes through control server).
            guard URL(string: created.upload.url) != nil else {
                throw ControlHTTPError.invalidServerURL(created.upload.url)
            }
            let putReq = HttpRequest(
                method: "PUT",
                url: created.upload.url,
                headers: created.upload.headers ?? [:],
                body: uploadBytes
            )
            let putResp = try await httpService.upload(
                putReq,
                onBytesSent: { sent, _ in
                    reporter.report(sentBytes: Int(max(0, sent)), phase: .uploading)
                },
                scope: ownerScope
            )
            reporter.stop()
            guard putResp.isSuccessful else {
                throw ControlHTTPError.network("云盘直传文件失败 (HTTP \(putResp.status))")
            }
            let etag = putResp.header("ETag")

            try Task.checkCancellation()
            let completeResp = try await auth.authenticatedProxyRequest(
                method: "POST",
                relativePath: "/drive/files/\(created.file.id)/complete",
                headers: ["Content-Type": "application/json", "Accept": "application/json"],
                body: try JSONEncoder().encode(CompleteBody(etag: etag))
            )
            guard (200..<300).contains(completeResp.status) else {
                throw ControlHTTPError.serverError(status: completeResp.status, code: "drive_upload_complete", message: "确认云盘上传失败")
            }

            let dlResp = try await auth.authenticatedProxyRequest(
                method: "GET",
                relativePath: "/drive/files/\(created.file.id)/download-url",
                headers: ["Accept": "application/json"]
            )
            guard (200..<300).contains(dlResp.status) else {
                throw ControlHTTPError.serverError(status: dlResp.status, code: "drive_download_url", message: "获取云盘下载链接失败")
            }
            let download = try JSONDecoder().decode(DownloadURLResponse.self, from: dlResp.body)

            let saved = try await device.fetchDriveFile(
                downloadURL: download.download.url,
                filename: input.filename,
                sha256Hex: uploadSHA,
                aesGcmKeyBase64url: keyB64,
                ivBase64url: ivB64
            )
            return UploadedAttachmentRef(
                path: saved.path,
                name: input.filename,
                mimeType: input.mimeType,
                sizeBytes: saved.sizeBytes
            )
        } catch {
            reporter.stop()
            await cleanupUpload(fileID: created.file.id, error: error)
            throw error
        }
    }

    /// Uploads raw bytes directly into a user Cloud Drive folder (`POST /drive/uploads` → presigned `PUT` → `/complete`),
    /// reporting throttled 1-second progress and automatically cleaning up the reserved file record with
    /// `reason=cancelled|failed` if the presigned upload or completion step fails or is cancelled.
    public func uploadToDriveFolder(
        filename: String,
        mimeType: String?,
        data: Data,
        folder: String,
        onUploadCreated: (@Sendable (String) -> Void)? = nil
    ) async throws -> String {
        let normalizedFolder: String = {
            let trimmed = folder.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed.hasPrefix("drive:") { return "/" }
            return trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
        }()

        let createPayload = DriveCreateUploadPayload(
            purpose: "transfer",
            sizeBytes: data.count,
            sha256: AttachmentCrypto.sha256Hex(data),
            filename: filename,
            mimeType: mimeType ?? "application/octet-stream",
            folder: normalizedFolder,
            onConflict: "rename",
            encryptionMode: "none",
            sourceKind: .mobile
        )
        let createBody = try JSONEncoder().encode(createPayload)
        let createResp = try await auth.authenticatedProxyRequest(
            method: "POST",
            relativePath: "/drive/uploads",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: createBody
        )
        guard (200..<300).contains(createResp.status) else {
            throw ControlHTTPError.serverError(status: createResp.status, code: "drive_upload_init", message: "申请云盘上传地址失败")
        }
        let created = try JSONDecoder().decode(CreateUploadResponse.self, from: createResp.body)
        onUploadCreated?(created.file.id)
        let reporter = makeProgressReporter(fileID: created.file.id, totalBytes: data.count)

        do {
            try Task.checkCancellation()
            guard URL(string: created.upload.url) != nil else {
                throw ControlHTTPError.invalidServerURL(created.upload.url)
            }
            let putReq = HttpRequest(
                method: "PUT",
                url: created.upload.url,
                headers: created.upload.headers ?? [:],
                body: data
            )
            let putResp = try await httpService.upload(
                putReq,
                onBytesSent: { sent, _ in
                    reporter.report(sentBytes: Int(max(0, sent)), phase: .uploading)
                },
                scope: ownerScope
            )
            reporter.stop()
            guard putResp.isSuccessful else {
                throw ControlHTTPError.network("云盘直传文件失败 (HTTP \(putResp.status))")
            }
            let etag = putResp.header("ETag")

            try Task.checkCancellation()
            let completeResp = try await auth.authenticatedProxyRequest(
                method: "POST",
                relativePath: "/drive/files/\(created.file.id)/complete",
                headers: ["Content-Type": "application/json", "Accept": "application/json"],
                body: try JSONEncoder().encode(CompleteBody(etag: etag))
            )
            guard (200..<300).contains(completeResp.status) else {
                throw ControlHTTPError.serverError(status: completeResp.status, code: "drive_upload_complete", message: "确认云盘上传失败")
            }
            return created.file.id
        } catch {
            reporter.stop()
            await cleanupUpload(fileID: created.file.id, error: error)
            throw error
        }
    }
}
