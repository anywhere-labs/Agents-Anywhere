// Symmetric attachment transfer matching `docs/v3/client-experience-proposal.md` §3.2:
// - ≤ 8 MiB: inline over device tunnel via `aa.v3.Device/save_attachment`.
// - > 8 MiB: presigned Cloud Drive upload to `/Transfers/` + `aa.v3.Device/fetch_drive_file`.
//   For encrypted devices, encrypts locally with a random one-time 256-bit AES-GCM key before uploading;
//   the key and 12-byte IV travel ONLY over the Noise_IK device tunnel.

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
    public static let defaultInlineMaxBytes = 8 * 1024 * 1024

    private let auth: AuthSession
    private let tunnels: DeviceTunnelPool
    private let inlineMaxBytes: Int
    private let urlSession: URLSession

    public init(
        auth: AuthSession,
        tunnels: DeviceTunnelPool,
        inlineMaxBytes: Int = defaultInlineMaxBytes,
        urlSession: URLSession = .shared
    ) {
        self.auth = auth
        self.tunnels = tunnels
        self.inlineMaxBytes = inlineMaxBytes
        self.urlSession = urlSession
    }

    public func upload(
        _ input: AttachmentUploadInput,
        to deviceID: String,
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

        // Large file (> 8 MiB): Cloud Drive presigned PUT -> `aa.v3.Device/fetch_drive_file`.
        let isEncrypted = await tunnels.requiresE2EE(deviceID)
        let uploadBytes: Data
        let uploadSHA: String
        let keyB64: String?
        let ivB64: String?
        let uploadFilename: String

        if isEncrypted {
            let sealed = try AttachmentCrypto.sealOneTime(input.data)
            uploadBytes = sealed.ciphertextAndTag
            uploadSHA = sealed.sha256Hex
            keyB64 = sealed.keyBase64URL
            ivB64 = sealed.ivBase64URL
            uploadFilename = "enc_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12)).bin"
        } else {
            uploadBytes = input.data
            uploadSHA = AttachmentCrypto.sha256Hex(input.data)
            keyB64 = nil
            ivB64 = nil
            uploadFilename = input.filename
        }

        struct CreateUploadBody: Encodable {
            let purpose: String
            let size_bytes: Int
            let sha256: String
            let filename: String
            let mime_type: String?
            let folder: String
            let on_conflict: String
            let encryption_mode: String
        }
        struct PresignedTarget: Decodable {
            let url: String
            let headers: [String: String]?
        }
        struct DriveFileItem: Decodable {
            let id: String
        }
        struct CreateUploadResponse: Decodable {
            let file: DriveFileItem
            let upload: PresignedTarget
        }
        struct DownloadURLResponse: Decodable {
            let download: PresignedTarget
        }

        let createBody = try JSONEncoder().encode(CreateUploadBody(
            purpose: "transfer",
            size_bytes: uploadBytes.count,
            sha256: uploadSHA,
            filename: uploadFilename,
            mime_type: isEncrypted ? "application/octet-stream" : input.mimeType,
            folder: "/Transfers",
            on_conflict: "rename",
            encryption_mode: isEncrypted ? "e2ee" : "none"
        ))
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

        // Direct PUT to presigned S3/R2 URL (never goes through control server).
        guard let putURL = URL(string: created.upload.url) else {
            throw ControlHTTPError.invalidServerURL(created.upload.url)
        }
        var putReq = URLRequest(url: putURL)
        putReq.httpMethod = "PUT"
        for (k, v) in created.upload.headers ?? [:] {
            putReq.setValue(v, forHTTPHeaderField: k)
        }
        let (_, putRawResp) = try await urlSession.upload(for: putReq, from: uploadBytes)
        guard let putHTTP = putRawResp as? HTTPURLResponse, (200..<300).contains(putHTTP.statusCode) else {
            throw ControlHTTPError.network("云盘直传文件失败")
        }
        let etag = putHTTP.value(forHTTPHeaderField: "ETag")

        struct CompleteBody: Encodable { let etag: String? }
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
    }

    /// Uploads raw bytes directly into a user Cloud Drive folder (`POST /drive/uploads` → presigned `PUT` → `/complete`),
    /// automatically cleaning up the reserved file record if the presigned upload or completion step fails.
    public func uploadToDriveFolder(
        filename: String,
        mimeType: String?,
        data: Data,
        folder: String
    ) async throws -> String {
        struct CreateUploadBody: Encodable {
            let purpose: String
            let size_bytes: Int
            let sha256: String
            let filename: String
            let mime_type: String?
            let folder: String
            let on_conflict: String
            let encryption_mode: String
        }
        struct PresignedTarget: Decodable {
            let url: String
            let headers: [String: String]?
        }
        struct DriveFileItem: Decodable {
            let id: String
        }
        struct CreateUploadResponse: Decodable {
            let file: DriveFileItem
            let upload: PresignedTarget
        }
        struct CompleteBody: Encodable {
            let etag: String?
        }

        let normalizedFolder: String = {
            let trimmed = folder.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed.hasPrefix("drive:") { return "/" }
            return trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
        }()

        let createBody = try JSONEncoder().encode(CreateUploadBody(
            purpose: "transfer",
            size_bytes: data.count,
            sha256: AttachmentCrypto.sha256Hex(data),
            filename: filename,
            mime_type: mimeType ?? "application/octet-stream",
            folder: normalizedFolder,
            on_conflict: "rename",
            encryption_mode: "none"
        ))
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

        do {
            guard let putURL = URL(string: created.upload.url) else {
                throw ControlHTTPError.invalidServerURL(created.upload.url)
            }
            var putReq = URLRequest(url: putURL)
            putReq.httpMethod = "PUT"
            for (k, v) in created.upload.headers ?? [:] {
                putReq.setValue(v, forHTTPHeaderField: k)
            }
            let (_, putRawResp) = try await urlSession.upload(for: putReq, from: data)
            guard let putHTTP = putRawResp as? HTTPURLResponse, (200..<300).contains(putHTTP.statusCode) else {
                throw ControlHTTPError.network("云盘直传文件失败")
            }
            let etag = putHTTP.value(forHTTPHeaderField: "ETag")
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
            _ = try? await auth.authenticatedProxyRequest(
                method: "DELETE",
                relativePath: "/drive/files/\(created.file.id)",
                headers: ["Accept": "application/json"]
            )
            throw error
        }
    }
}
