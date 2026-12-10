import { describe, expect, it } from "vitest"

import { driveFileHref, driveHref, driveTransfersHref } from "@/lib/drive/paths"
import {
  computeDevicePushTimeoutMs,
  DEVICE_DRIVE_UPLOAD_MAX,
  isActiveTransferStatus,
  LEGACY_DEVICE_DRIVE_UPLOAD_MAX,
} from "@/lib/drive/transfers-context"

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
})
