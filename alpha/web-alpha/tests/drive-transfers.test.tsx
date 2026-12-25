import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { TransferRow } from "@/components/drive/drive-uploads"
import { driveFileHref, driveHref, driveTransfersHref } from "@/lib/drive/paths"
import {
  createThrottledDriveProgressReporter,
  type DriveProgressReportPayload,
} from "@/lib/drive/progress-reporter"
import {
  computeDevicePushTimeoutMs,
  DEVICE_DRIVE_UPLOAD_MAX,
  isActiveTransferStatus,
  LEGACY_DEVICE_DRIVE_UPLOAD_MAX,
  mergeDriveTransferTasks,
  type DriveTransferTask,
} from "@/lib/drive/transfers-context"
import type { DriveTransferTaskView } from "@/lib/types/v3"

describe("drive transfers helpers", () => {
  it("builds transfer tab URLs while preserving folder paths", () => {
    expect(driveTransfersHref()).toBe("/drive?tab=transfers")
    expect(driveTransfersHref("/")).toBe("/drive?tab=transfers")
    expect(driveTransfersHref("/Reports/2026")).toBe("/drive?path=/Reports/2026&tab=transfers")
    expect(driveHref("/Reports/2026")).toBe("/drive?path=/Reports/2026")
    expect(driveFileHref("/Reports/2026", "drv_123")).toBe("/drive?path=/Reports/2026&file=drv_123")
  })

  it("classifies active vs terminal transfer statuses accurately", () => {
    expect(isActiveTransferStatus("queued")).toBe(true)
    expect(isActiveTransferStatus("reading")).toBe(true)
    expect(isActiveTransferStatus("uploading")).toBe(true)
    expect(isActiveTransferStatus("done")).toBe(false)
    expect(isActiveTransferStatus("failed")).toBe(false)
    expect(isActiveTransferStatus("cancelled")).toBe(false)
  })

  it("scales direct device push timeouts between 2 min and 30 min and preserves legacy fallback cap", () => {
    expect(computeDevicePushTimeoutMs(0)).toBe(120_000)
    expect(computeDevicePushTimeoutMs(10 * 1024 * 1024)).toBe(140_000)
    expect(computeDevicePushTimeoutMs(500 * 1024 * 1024)).toBe(1_120_000)
    expect(computeDevicePushTimeoutMs(2 * 1024 * 1024 * 1024)).toBe(1_800_000)
    expect(LEGACY_DEVICE_DRIVE_UPLOAD_MAX).toBe(256 * 1024 * 1024)
    expect(DEVICE_DRIVE_UPLOAD_MAX).toBe(LEGACY_DEVICE_DRIVE_UPLOAD_MAX)
  })

  it("deduplicates local + remote transfers by fileId and hydrates live direct-stream progress", () => {
    const localDeviceTask: DriveTransferTask = {
      id: "drv_tx_1",
      fileId: "drv_abc",
      name: "dataset.tar.gz",
      folder: "/Datasets",
      size: 100 * 1024 * 1024,
      transferred: 0,
      status: "uploading",
      sourceKind: "device",
      sourceDeviceId: "dev_1",
      sourceDeviceName: "Mac Studio",
      sourcePath: "/Users/me/dataset.tar.gz",
      directStream: true,
      canCancel: true,
      canRetry: true,
      createdAt: 1000,
    }
    const remoteLedger: DriveTransferTaskView[] = [
      {
        id: "drv_abc",
        file_id: "drv_abc",
        name: "dataset.tar.gz",
        encrypted: false,
        folder: "/Datasets",
        drive_path: "/Datasets/dataset.tar.gz",
        size_bytes: 100 * 1024 * 1024,
        transferred_bytes: 42 * 1024 * 1024,
        bytes_per_second: 14 * 1024 * 1024,
        status: "uploading",
        source_kind: "device",
        source_device_id: "dev_1",
        source_device_name: "Mac Studio",
        source_path: "/Users/me/dataset.tar.gz",
        error: null,
        created_at_ms: 1000,
        updated_at_ms: 4000,
        completed_at_ms: null,
      },
      {
        id: "drv_mcp",
        file_id: "drv_mcp",
        name: "release.dmg",
        encrypted: false,
        folder: "/Releases",
        drive_path: "/Releases/release.dmg",
        size_bytes: 50 * 1024 * 1024,
        transferred_bytes: 25 * 1024 * 1024,
        bytes_per_second: 5 * 1024 * 1024,
        status: "uploading",
        source_kind: "mcp",
        source_device_id: "dev_2",
        source_device_name: "Linux Box",
        source_path: "/tmp/release.dmg",
        error: null,
        created_at_ms: 2000,
        updated_at_ms: 4000,
        completed_at_ms: null,
      },
      {
        id: "drv_enc",
        file_id: "drv_enc",
        name: null,
        encrypted: true,
        folder: "/Transfers",
        drive_path: null,
        size_bytes: 12 * 1024 * 1024,
        transferred_bytes: 12 * 1024 * 1024,
        bytes_per_second: null,
        status: "done",
        source_kind: "attachment",
        source_device_id: "dev_1",
        source_device_name: "Mac Studio",
        source_path: null,
        error: null,
        created_at_ms: 500,
        updated_at_ms: 3000,
        completed_at_ms: 3000,
      },
    ]

    const merged = mergeDriveTransferTasks([localDeviceTask], remoteLedger)
    expect(merged).toHaveLength(3)
    // Active tasks sorted newest first: drv_mcp (2000) then local drv_tx_1 (1000), then finished drv_enc.
    expect(merged[0]!.id).toBe("remote:drv_mcp")
    expect(merged[0]!.sourceKind).toBe("mcp")
    expect(merged[0]!.canCancel).toBe(false)
    expect(merged[0]!.canRetry).toBe(false)

    expect(merged[1]!.id).toBe("drv_tx_1")
    expect(merged[1]!.transferred).toBe(42 * 1024 * 1024)
    expect(merged[1]!.bytesPerSecond).toBe(14 * 1024 * 1024)
    expect(merged[1]!.canCancel).toBe(true)

    expect(merged[2]!.id).toBe("remote:drv_enc")
    expect(merged[2]!.encrypted).toBe(true)
    expect(merged[2]!.name).toBe("")
    expect(merged[2]!.status).toBe("done")
  })

  it("throttles browser progress reporting to 1-second intervals and drops overlapping in-flight posts", async () => {
    let now = 10_000
    const sent: DriveProgressReportPayload[] = []
    let releaseFirst: (() => void) | null = null
    let callIdx = 0

    const reporter = createThrottledDriveProgressReporter({
      totalBytes: 10_000,
      intervalMs: 1000,
      now: () => now,
      send: (payload) => {
        sent.push(payload)
        callIdx += 1
        if (callIdx === 1) {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return Promise.resolve()
      },
    })

    // Before 1000ms elapsed: throttled.
    now = 10_400
    reporter.report(1000)
    expect(sent).toHaveLength(0)

    // At 1000ms elapsed: fires first POST (stays in flight).
    now = 11_000
    reporter.report(2000)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.transferred_bytes).toBe(2000)
    expect(sent[0]!.bytes_per_second).toBe(2000)

    // While first POST is still in flight at +2s: skipped instead of piling up.
    now = 12_500
    reporter.report(5000)
    expect(sent).toHaveLength(1)

    // After first POST resolves, next tick at +3.5s sends delta cleanly.
    releaseFirst!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    now = 13_500
    reporter.report(7000)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.transferred_bytes).toBe(7000)
    expect(sent[1]!.bytes_per_second).toBe(2000)

    reporter.stop()
    now = 16_000
    reporter.report(9000)
    expect(sent).toHaveLength(2)
  })

  it("renders live byte progress + speed for directStream transfers and privacy-safe encrypted attachments", () => {
    const directWithProgress = renderToStaticMarkup(
      <ul>
        <TransferRow
          task={{
            id: "remote:drv_mcp",
            fileId: "drv_mcp",
            name: "release.dmg",
            folder: "/Releases",
            size: 100 * 1024 * 1024,
            transferred: 50 * 1024 * 1024,
            bytesPerSecond: 10 * 1024 * 1024,
            status: "uploading",
            sourceKind: "mcp",
            sourceDeviceId: "dev_2",
            sourceDeviceName: "Linux Box",
            sourcePath: "/tmp/release.dmg",
            directStream: true,
            fromRemote: true,
            canCancel: false,
            canRetry: false,
            createdAt: Date.now(),
          }}
          onCancel={() => undefined}
          onRetry={() => undefined}
          onDismiss={() => undefined}
          onOpenFile={() => undefined}
        />
      </ul>
    )
    expect(directWithProgress).toContain("50 MB / 100 MB · 50%")
    expect(directWithProgress).toContain("10 MB/s")
    expect(directWithProgress).toContain("Orches · Linux Box")
    expect(directWithProgress).not.toContain("取消上传")
    expect(directWithProgress).not.toContain("Cancel upload")

    const encryptedAttachment = renderToStaticMarkup(
      <ul>
        <TransferRow
          task={{
            id: "remote:drv_enc",
            fileId: "drv_enc",
            name: "",
            encrypted: true,
            folder: "/Transfers",
            size: 16 * 1024 * 1024,
            transferred: 16 * 1024 * 1024,
            status: "done",
            sourceKind: "attachment",
            sourceDeviceId: "dev_1",
            sourceDeviceName: "Mac Studio",
            fromRemote: true,
            canCancel: false,
            canRetry: false,
            createdAt: Date.now(),
            completedAt: Date.now(),
          }}
          onCancel={() => undefined}
          onRetry={() => undefined}
          onDismiss={() => undefined}
          onOpenFile={() => undefined}
        />
      </ul>
    )
    expect(encryptedAttachment).toMatch(/加密附件|Encrypted attachment/)
    expect(encryptedAttachment).toMatch(/对话附件 · Mac Studio|Chat attachment · Mac Studio/)
  })
})
