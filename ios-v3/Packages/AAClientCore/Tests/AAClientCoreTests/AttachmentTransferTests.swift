import Foundation
import Testing
@testable import AAClientCore

private final class AtomicInt64: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Int64

    init(_ initial: Int64) {
        self.storage = initial
    }

    var value: Int64 {
        get {
            lock.lock()
            defer { lock.unlock() }
            return storage
        }
        set {
            lock.lock()
            storage = newValue
            lock.unlock()
        }
    }
}

private actor RecordedProgressStore {
    var payloads: [DriveUploadProgressPayload] = []
    private var waiters: [(count: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func append(_ payload: DriveUploadProgressPayload) {
        payloads.append(payload)
        var remaining: [(Int, CheckedContinuation<Void, Never>)] = []
        for waiter in waiters {
            if payloads.count >= waiter.count {
                waiter.continuation.resume()
            } else {
                remaining.append(waiter)
            }
        }
        waiters = remaining
    }

    func waitForCount(_ count: Int) async {
        if payloads.count >= count { return }
        await withCheckedContinuation { continuation in
            waiters.append((count, continuation))
        }
    }
}

private actor Gate {
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if opened { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func open() {
        opened = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending {
            waiter.resume()
        }
    }
}

private func decodeJSONObject(_ data: Data) throws -> [String: Any] {
    let raw = try JSONSerialization.jsonObject(with: data)
    guard let dict = raw as? [String: Any] else {
        throw NSError(domain: "AttachmentTransferTests", code: 1)
    }
    return dict
}

@Test func driveCreateUploadPayloadEncodesPlaintextAttachmentAndMobileSourceKinds() throws {
    let sha = String(repeating: "a", count: 64)
    let attachmentPayload = DriveCreateUploadPayload(
        purpose: "transfer",
        sizeBytes: 15 * 1024 * 1024,
        sha256: sha,
        filename: "recording.mp4",
        mimeType: "video/mp4",
        folder: "/Transfers",
        onConflict: "rename",
        encryptionMode: "none",
        sourceKind: .attachment,
        sourceDeviceID: "dev-mac-1",
        sourceDeviceName: "MacBook Pro"
    )
    let attJSON = try decodeJSONObject(JSONEncoder().encode(attachmentPayload))
    #expect(attJSON["purpose"] as? String == "transfer")
    #expect(attJSON["size_bytes"] as? Int == 15 * 1024 * 1024)
    #expect(attJSON["sha256"] as? String == sha)
    #expect(attJSON["filename"] as? String == "recording.mp4")
    #expect(attJSON["mime_type"] as? String == "video/mp4")
    #expect(attJSON["folder"] as? String == "/Transfers")
    #expect(attJSON["encryption_mode"] as? String == "none")
    #expect(attJSON["encryption_nonce"] == nil)
    #expect(attJSON["source_kind"] as? String == "attachment")
    #expect(attJSON["source_device_id"] as? String == "dev-mac-1")
    #expect(attJSON["source_device_name"] as? String == "MacBook Pro")

    let mobilePayload = DriveCreateUploadPayload(
        purpose: "transfer",
        sizeBytes: 4096,
        sha256: sha,
        filename: "notes.pdf",
        mimeType: "application/pdf",
        folder: "/Docs",
        onConflict: "rename",
        encryptionMode: "none",
        sourceKind: .mobile
    )
    let mobileJSON = try decodeJSONObject(JSONEncoder().encode(mobilePayload))
    #expect(mobileJSON["source_kind"] as? String == "mobile")
    #expect(mobileJSON["source_device_id"] == nil)
    #expect(mobileJSON["source_device_name"] == nil)
    #expect(mobileJSON["filename"] as? String == "notes.pdf")
    #expect(mobileJSON["folder"] as? String == "/Docs")
}

@Test func driveCreateUploadPayloadEncryptedModeStripsPlaintextMetadata() throws {
    let sha = String(repeating: "b", count: 64)
    let longDeviceName = String(repeating: "机", count: 200)
    let payload = DriveCreateUploadPayload(
        purpose: "transfer",
        sizeBytes: 12 * 1024 * 1024,
        sha256: sha,
        filename: "secret-payroll.xlsx",
        mimeType: "application/vnd.ms-excel",
        folder: "/Transfers",
        onConflict: "rename",
        encryptionMode: "ephemeral_key",
        encryptionNonce: "ABCDEFGHIJKLMNOP",
        sourceKind: .attachment,
        sourceDeviceID: "dev-e2ee",
        sourceDeviceName: longDeviceName,
        sourcePath: "/Users/alice/secret-payroll.xlsx"
    )
    #expect(payload.filename == nil)
    #expect(payload.mimeType == nil)
    #expect(payload.sourcePath == nil)
    #expect(payload.sourceDeviceName?.count == 128)

    let json = try decodeJSONObject(JSONEncoder().encode(payload))
    #expect(json["encryption_mode"] as? String == "ephemeral_key")
    #expect(json["encryption_nonce"] as? String == "ABCDEFGHIJKLMNOP")
    #expect(json["source_kind"] as? String == "attachment")
    #expect(json["source_device_id"] as? String == "dev-e2ee")
    #expect(json["filename"] == nil)
    #expect(json["mime_type"] == nil)
    #expect(json["source_path"] == nil)
}

@Test func driveUploadCleanupPathFormatsCancelledFailedEncodingAndTruncation() {
    #expect(
        DriveUploadCleanupPath.relativePath(fileID: "drv_abc", reason: .cancelled, error: "ignored")
            == "/drive/files/drv_abc?reason=cancelled"
    )

    let failed = DriveUploadCleanupPath.relativePath(
        fileID: "drv_abc",
        reason: .failed,
        error: "HTTP 500: a+b=c&d#1 失败"
    )
    #expect(failed.hasPrefix("/drive/files/drv_abc?reason=failed&error="))
    let encodedPart = String(failed.dropFirst("/drive/files/drv_abc?reason=failed&error=".count))
    #expect(!encodedPart.contains("&"))
    #expect(!encodedPart.contains("="))
    #expect(!encodedPart.contains("+"))
    #expect(!encodedPart.contains("#"))
    #expect(encodedPart.removingPercentEncoding == "HTTP 500: a+b=c&d#1 失败")

    let oversized = String(repeating: "错", count: 650)
    let truncatedPath = DriveUploadCleanupPath.relativePath(fileID: "drv_big", reason: .failed, error: oversized)
    let truncatedEncoded = String(truncatedPath.dropFirst("/drive/files/drv_big?reason=failed&error=".count))
    #expect(truncatedEncoded.removingPercentEncoding?.count == 500)

    #expect(
        DriveUploadCleanupPath.relativePath(fileID: "drv_empty", reason: .failed, error: "   ")
            == "/drive/files/drv_empty?reason=failed"
    )

    let cancelClass = DriveUploadCleanupPath.classifyError(CancellationError())
    #expect(cancelClass.reason == .cancelled)
    #expect(cancelClass.summary == nil)

    let urlCancelClass = DriveUploadCleanupPath.classifyError(URLError(.cancelled))
    #expect(urlCancelClass.reason == .cancelled)
    #expect(urlCancelClass.summary == nil)

    let netFailClass = DriveUploadCleanupPath.classifyError(ControlHTTPError.network("upload broken"))
    #expect(netFailClass.reason == .failed)
    #expect(netFailClass.summary?.contains("upload broken") == true)
}

@Test func throttledProgressReporterEnforcesOneSecondWindowInFlightDedupAndStop() async {
    let clock = AtomicInt64(10_000)
    let store = RecordedProgressStore()
    let firstStarted = Gate()
    let firstRelease = Gate()
    let sendCounter = AtomicInt64(0)

    let reporter = ThrottledDriveUploadProgressReporter(
        ownerScope: Scope.root("test-progress-1"),
        totalBytes: 5_000_000,
        intervalMs: 1000,
        nowMs: { clock.value }
    ) { payload in
        let idx = sendCounter.value + 1
        sendCounter.value = idx
        await store.append(payload)
        if idx == 1 {
            await firstStarted.open()
            await firstRelease.wait()
        }
    }

    // Sub-second callbacks must be throttled.
    clock.value = 10_200
    #expect(!reporter.report(sentBytes: 200_000))
    clock.value = 10_999
    #expect(!reporter.report(sentBytes: 900_000))

    // At 1000ms elapsed, first report fires with exact rate (1_000_000 bytes / 1.0s = 1_000_000 B/s).
    clock.value = 11_000
    #expect(reporter.report(sentBytes: 1_000_000))
    await firstStarted.wait()
    await store.waitForCount(1)

    // While first request is still in flight, ticks past 1s MUST be skipped (no concurrent pile-up).
    clock.value = 12_500
    #expect(!reporter.report(sentBytes: 2_500_000))
    clock.value = 13_500
    #expect(!reporter.report(sentBytes: 3_500_000))
    #expect(await store.payloads.count == 1)

    // Release first in-flight request and let finishSend() clear `inFlight`.
    await firstRelease.open()
    // Spin briefly until reporter accepts the next tick at t=14_000 (3s after lastEmit=11_000, delta=3_000_000 -> 1_000_000 B/s).
    clock.value = 14_000
    var dispatchedSecond = false
    for _ in 0..<50 {
        if reporter.report(sentBytes: 4_000_000) {
            dispatchedSecond = true
            break
        }
        try? await Task.sleep(for: .milliseconds(5))
    }
    #expect(dispatchedSecond)
    await store.waitForCount(2)

    let recorded = await store.payloads
    #expect(recorded.count == 2)
    #expect(recorded[0] == DriveUploadProgressPayload(
        phase: .uploading,
        transferredBytes: 1_000_000,
        totalBytes: 5_000_000,
        bytesPerSecond: 1_000_000
    ))
    #expect(recorded[1] == DriveUploadProgressPayload(
        phase: .uploading,
        transferredBytes: 4_000_000,
        totalBytes: 5_000_000,
        bytesPerSecond: 1_000_000
    ))

    // Stopping halts all future reports immediately.
    reporter.stop()
    clock.value = 20_000
    #expect(!reporter.report(sentBytes: 5_000_000))
    #expect(!reporter.flush())
    #expect(await store.payloads.count == 2)
}

@Test func throttledProgressReporterSwallowsSendErrorsAndKeepsReporting() async {
    let clock = AtomicInt64(1_000)
    let store = RecordedProgressStore()

    let reporter = ThrottledDriveUploadProgressReporter(
        ownerScope: Scope.root("test-progress-2"),
        totalBytes: 2_000_000,
        intervalMs: 1000,
        nowMs: { clock.value }
    ) { payload in
        await store.append(payload)
        throw ControlHTTPError.network("transient progress error")
    }

    clock.value = 2_000
    #expect(reporter.report(sentBytes: 500_000))
    await store.waitForCount(1)

    // After first send throws, reporter recovers and emits on the next interval.
    clock.value = 3_000
    var dispatchedSecond = false
    for _ in 0..<50 {
        if reporter.report(sentBytes: 1_500_000) {
            dispatchedSecond = true
            break
        }
        try? await Task.sleep(for: .milliseconds(5))
    }
    #expect(dispatchedSecond)
    await store.waitForCount(2)
    #expect(await store.payloads.last?.transferredBytes == 1_500_000)
}
