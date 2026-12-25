// Cross-device Commit-Reveal + 8-character Crockford Base32 SAS pairing protocol.
// Aligned with `docs/v3/next-architecture-proposal.md` §1.9 and `contracts/aa-v3/sas-vectors.json`.

import CryptoKit
import Foundation
import Security

public enum PairingErrorCode: String, Codable, Sendable, Hashable {
    case e2eNotPaired = "e2e_not_paired"
    case e2eRequiredLocally = "e2e_required_locally"
    case e2eHandshakeFailed = "e2e_handshake_failed"
    case tunnelRevoked = "tunnel_revoked"
    case devicePubMismatch = "device_pub_mismatch"
    case invalidPairingCode = "invalid_pairing_code"
    case pairingRejected = "pairing_rejected"
    case pairingExpired = "pairing_expired"
    case pairingInvalidated = "pairing_invalidated"
    case pairingRateLimited = "pairing_rate_limited"

    /// True when retrying a background watch stream over the same trust state can never succeed
    /// and the watch loop must terminate immediately without backoff.
    public var isTerminalWatchError: Bool {
        switch self {
        case .e2eNotPaired, .e2eRequiredLocally, .tunnelRevoked, .devicePubMismatch, .pairingInvalidated:
            return true
        case .e2eHandshakeFailed, .invalidPairingCode, .pairingRejected, .pairingExpired, .pairingRateLimited:
            return false
        }
    }
}

public struct PairingError: Error, LocalizedError, Sendable, Hashable {
    public let code: PairingErrorCode
    public let message: String

    public init(_ code: PairingErrorCode, _ message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// Cryptographic framing and Crockford Base32 helpers for `aa-v3/sas`.
public enum SASProtocol {
    public static let commitDomain = "aa-v3/sas/commit"
    public static let codeDomain = "aa-v3/sas/code"
    public static let crockfordAlphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    private static let crockfordSet = Set(crockfordAlphabet)

    /// Frame a UTF-8 string as `uint32be(utf8_byte_length) || utf8_bytes`.
    private static func appendLengthPrefixedUTF8(_ value: String, to buffer: inout Data) {
        let utf8 = Data(value.utf8)
        var length = UInt32(utf8.count).bigEndian
        withUnsafeBytes(of: &length) { buffer.append(contentsOf: $0) }
        buffer.append(utf8)
    }

    private static func require32Bytes(_ data: Data, label: String) throws -> Data {
        guard data.count == 32 else {
            throw PairingError(.invalidPairingCode, "\(label) must be exactly 32 bytes (got \(data.count))")
        }
        return data
    }

    private static func decode32Bytes(_ base64url: String, label: String) throws -> Data {
        guard let raw = Base64URL.decode(base64url) else {
            throw PairingError(.invalidPairingCode, "\(label) is not valid base64url")
        }
        return try require32Bytes(raw, label: label)
    }

    /// Step 1 commitment:
    /// `SHA-256("aa-v3/sas/commit" || device_id || pairing_id || client_pub || nonce_c)`
    /// encoded as unpadded base64url.
    public static func computeCommit(
        deviceID: String,
        pairingID: String,
        clientPub: Data,
        nonceC: Data
    ) throws -> String {
        let digest = try computeCommitDigest(
            deviceID: deviceID,
            pairingID: pairingID,
            clientPub: clientPub,
            nonceC: nonceC
        )
        return Base64URL.encode(digest)
    }

    public static func computeCommit(
        deviceID: String,
        pairingID: String,
        clientPubBase64URL: String,
        nonceCBase64URL: String
    ) throws -> String {
        try computeCommit(
            deviceID: deviceID,
            pairingID: pairingID,
            clientPub: decode32Bytes(clientPubBase64URL, label: "client_pub"),
            nonceC: decode32Bytes(nonceCBase64URL, label: "nonce_c")
        )
    }

    public static func computeCommitDigest(
        deviceID: String,
        pairingID: String,
        clientPub: Data,
        nonceC: Data
    ) throws -> Data {
        var framed = Data()
        appendLengthPrefixedUTF8(commitDomain, to: &framed)
        appendLengthPrefixedUTF8(deviceID, to: &framed)
        appendLengthPrefixedUTF8(pairingID, to: &framed)
        framed.append(try require32Bytes(clientPub, label: "client_pub"))
        framed.append(try require32Bytes(nonceC, label: "nonce_c"))
        return Data(SHA256.hash(data: framed))
    }

    /// Encode the first 40 bits (bytes 0..4, big-endian) into 8 Crockford Base32 characters (`XXXX-XXXX`).
    public static func encodeSASFromDigest(_ digest: Data) throws -> String {
        guard digest.count >= 5 else {
            throw PairingError(.invalidPairingCode, "Digest must be at least 5 bytes")
        }
        let b0 = Int(digest[digest.startIndex])
        let b1 = Int(digest[digest.index(digest.startIndex, offsetBy: 1)])
        let b2 = Int(digest[digest.index(digest.startIndex, offsetBy: 2)])
        let b3 = Int(digest[digest.index(digest.startIndex, offsetBy: 3)])
        let b4 = Int(digest[digest.index(digest.startIndex, offsetBy: 4)])

        let indices = [
            (b0 >> 3) & 0x1F,
            ((b0 & 0x07) << 2) | ((b1 >> 6) & 0x03),
            (b1 >> 1) & 0x1F,
            ((b1 & 0x01) << 4) | ((b2 >> 4) & 0x0F),
            ((b2 & 0x0F) << 1) | ((b3 >> 7) & 0x01),
            (b3 >> 2) & 0x1F,
            ((b3 & 0x03) << 3) | ((b4 >> 5) & 0x07),
            b4 & 0x1F,
        ]
        let chars = indices.map { crockfordAlphabet[$0] }
        return "\(String(chars[0..<4]))-\(String(chars[4..<8]))"
    }

    /// Step 4 verification code:
    /// `SHA-256("aa-v3/sas/code" || device_id || pairing_id || client_pub || device_pub || nonce_c || nonce_d)`
    /// formatted as `XXXX-XXXX`.
    public static func computeCode(
        deviceID: String,
        pairingID: String,
        clientPub: Data,
        devicePub: Data,
        nonceC: Data,
        nonceD: Data
    ) throws -> String {
        var framed = Data()
        appendLengthPrefixedUTF8(codeDomain, to: &framed)
        appendLengthPrefixedUTF8(deviceID, to: &framed)
        appendLengthPrefixedUTF8(pairingID, to: &framed)
        framed.append(try require32Bytes(clientPub, label: "client_pub"))
        framed.append(try require32Bytes(devicePub, label: "device_pub"))
        framed.append(try require32Bytes(nonceC, label: "nonce_c"))
        framed.append(try require32Bytes(nonceD, label: "nonce_d"))
        let digest = Data(SHA256.hash(data: framed))
        return try encodeSASFromDigest(digest)
    }

    public static func computeCode(
        deviceID: String,
        pairingID: String,
        clientPubBase64URL: String,
        devicePubBase64URL: String,
        nonceCBase64URL: String,
        nonceDBase64URL: String
    ) throws -> String {
        try computeCode(
            deviceID: deviceID,
            pairingID: pairingID,
            clientPub: decode32Bytes(clientPubBase64URL, label: "client_pub"),
            devicePub: decode32Bytes(devicePubBase64URL, label: "device_pub"),
            nonceC: decode32Bytes(nonceCBase64URL, label: "nonce_c"),
            nonceD: decode32Bytes(nonceDBase64URL, label: "nonce_d")
        )
    }

    /// Generate a cryptographically random `pair_<128-bit-b64url>` pairing ID.
    public static func generatePairingID() -> String {
        "pair_\(Base64URL.encode(randomBytes(count: 16)))"
    }

    /// Generate a 32-byte cryptographically random nonce.
    public static func generateNonce() -> Data {
        randomBytes(count: 32)
    }

    /// Normalize an 8-char Crockford Base32 code (`O`→`0`, `I`/`L`→`1`, strips spaces/hyphens).
    public static func normalizeCode(_ input: String) -> String? {
        let cleaned = input
            .uppercased()
            .filter { !$0.isWhitespace && $0 != "-" }
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")
        guard cleaned.count == 8, cleaned.allSatisfy({ crockfordSet.contains($0) }) else {
            return nil
        }
        return cleaned
    }

    public static func formatCode(_ input: String) -> String? {
        guard let normalized = normalizeCode(input) else { return nil }
        let idx = normalized.index(normalized.startIndex, offsetBy: 4)
        return "\(normalized[..<idx])-\(normalized[idx...])"
    }

    /// Human-verifiable SHA-256 hex fingerprint (grouped 4-char blocks) from a 32-byte base64url X25519 public key.
    public static func formatKeyFingerprint(_ publicKeyBase64URL: String) throws -> String {
        let bytes = try decode32Bytes(publicKeyBase64URL, label: "public_key")
        let digest = Array(SHA256.hash(data: bytes)).prefix(16)
        let hex = digest.map { String(format: "%02X", $0) }.joined()
        var blocks: [String] = []
        var i = hex.startIndex
        while i < hex.endIndex {
            let next = hex.index(i, offsetBy: 4, limitedBy: hex.endIndex) ?? hex.endIndex
            blocks.append(String(hex[i..<next]))
            i = next
        }
        return blocks.joined(separator: " ")
    }

    private static func randomBytes(count: Int) -> Data {
        var data = Data(count: count)
        let status = data.withUnsafeMutableBytes { ptr in
            SecRandomCopyBytes(kSecRandomDefault, count, ptr.baseAddress!)
        }
        if status == errSecSuccess {
            return data
        }
        // Fallback using Swift's SystemRandomNumberGenerator if SecRandomCopyBytes ever fails.
        var rng = SystemRandomNumberGenerator()
        var fallback = Data(capacity: count)
        for _ in 0..<count {
            fallback.append(UInt8.random(in: 0...255, using: &rng))
        }
        return fallback
    }
}

/// Relay interface implemented by `ControlPlaneClient` (and fakes in unit tests).
public protocol SASRelayClient: Sendable {
    func pairingStart(
        deviceID: String,
        pairingID: String,
        clientPub: String,
        clientLabel: String,
        commit: String,
        platform: String
    ) async throws -> PairingStartResponse

    func pairingReveal(
        deviceID: String,
        pairingID: String,
        nonceC: String
    ) async throws -> PairingStatusResponse

    func pairingStatus(
        deviceID: String,
        pairingID: String
    ) async throws -> PairingStatusResponse
}

/// Pure, testable state snapshot of a client-driven Commit-Reveal SAS pairing ceremony.
public struct SASPairingChallenge: Sendable, Hashable {
    public let deviceID: String
    public let pairingID: String
    public let clientPub: String
    public let devicePub: String
    public let sasCode: String
    public let deviceKeyFingerprint: String
    public let expiresAt: String
}

/// Drives steps 1–4 of the Commit-Reveal SAS protocol without trusting server status for final trust decisions.
/// Trust is only persisted when the human confirms `sasCode` matches and `confirmAndPin(...)` is called.
public actor SASPairingCoordinator {
    private let relay: any SASRelayClient
    private let identity: ClientIdentityStore
    private let trust: TrustStore

    public init(relay: any SASRelayClient, identity: ClientIdentityStore, trust: TrustStore) {
        self.relay = relay
        self.identity = identity
        self.trust = trust
    }

    /// Runs Step 1 (`pairing_start`), polls Step 2 until `pending_reveal`, then runs Step 3 (`pairing_reveal`)
    /// and returns the locally computed `SASPairingChallenge` (`XXXX-XXXX`).
    public func requestChallenge(
        deviceID: String,
        clientLabel: String,
        platform: String = "ios",
        pollInterval: Duration = .milliseconds(750),
        maxAttempts: Int = 160
    ) async throws -> SASPairingChallenge {
        let clientPub = try identity.publicKey()
        let pairingID = SASProtocol.generatePairingID()
        let nonceC = SASProtocol.generateNonce()
        let nonceCB64 = Base64URL.encode(nonceC)
        let commit = try SASProtocol.computeCommit(
            deviceID: deviceID,
            pairingID: pairingID,
            clientPubBase64URL: clientPub,
            nonceCBase64URL: nonceCB64
        )

        _ = try await relay.pairingStart(
            deviceID: deviceID,
            pairingID: pairingID,
            clientPub: clientPub,
            clientLabel: clientLabel,
            commit: commit,
            platform: platform
        )

        var lastStatus: PairingStatusResponse?
        for _ in 0..<maxAttempts {
            try Task.checkCancellation()
            let status = try await relay.pairingStatus(deviceID: deviceID, pairingID: pairingID)
            lastStatus = status
            switch status.status {
            case "awaiting_allow":
                try await Task.sleep(for: pollInterval)
            case "pending_reveal":
                guard let devicePub = status.dPub, let nonceD = status.nonceD else {
                    throw PairingError(.invalidPairingCode, "设备尚未提供配对公钥或随机数")
                }
                if let existing = trust.record(for: deviceID), existing.devicePub != devicePub {
                    throw PairingError(
                        .devicePubMismatch,
                        "设备返回的加密公钥与已保存记录不一致，已拒绝配对。"
                    )
                }
                let revealStatus = try await relay.pairingReveal(
                    deviceID: deviceID,
                    pairingID: pairingID,
                    nonceC: nonceCB64
                )
                try Self.checkTerminalStatus(revealStatus.status)
                let sasCode = try SASProtocol.computeCode(
                    deviceID: deviceID,
                    pairingID: pairingID,
                    clientPubBase64URL: clientPub,
                    devicePubBase64URL: devicePub,
                    nonceCBase64URL: nonceCB64,
                    nonceDBase64URL: nonceD
                )
                let fingerprint = try SASProtocol.formatKeyFingerprint(devicePub)
                return SASPairingChallenge(
                    deviceID: deviceID,
                    pairingID: pairingID,
                    clientPub: clientPub,
                    devicePub: devicePub,
                    sasCode: sasCode,
                    deviceKeyFingerprint: fingerprint,
                    expiresAt: revealStatus.expiresAt
                )
            default:
                try Self.checkTerminalStatus(status.status)
                try await Task.sleep(for: pollInterval)
            }
        }
        let reason = lastStatus?.status ?? "timeout"
        throw PairingError(.pairingExpired, "等待设备允许配对超时（\(reason)）")
    }

    /// Step 5 (client side): called ONLY after the user confirms the 8-char SAS code matches on both devices.
    /// Pins `devicePub` into Keychain `TrustStore` with `verified_app` tier.
    public func confirmAndPin(challenge: SASPairingChallenge, deviceNameHint: String? = nil) throws -> DeviceTrustRecord {
        let record = DeviceTrustRecord(
            deviceID: challenge.deviceID,
            devicePub: challenge.devicePub,
            requireE2EE: true,
            trustTier: .verifiedApp,
            deviceNameHint: deviceNameHint
        )
        try trust.pin(record)
        return record
    }

    /// Advisory poll for UI progress while waiting for the remote desktop/CLI to approve Step 5.
    /// Server status is NEVER treated as a trust decision; caller must still verify via a real `Noise_IK` handshake.
    public func pollDeviceApprovalStatus(deviceID: String, pairingID: String) async throws -> String {
        let status = try await relay.pairingStatus(deviceID: deviceID, pairingID: pairingID)
        try Self.checkTerminalStatus(status.status)
        return status.status
    }

    private static func checkTerminalStatus(_ status: String) throws {
        switch status {
        case "rejected":
            throw PairingError(.pairingRejected, "设备端拒绝了本次配对请求")
        case "expired":
            throw PairingError(.pairingExpired, "配对请求已过期，请重新发起")
        case "invalidated":
            throw PairingError(.pairingInvalidated, "配对校验失败，已作废，请重新发起")
        default:
            break
        }
    }
}
