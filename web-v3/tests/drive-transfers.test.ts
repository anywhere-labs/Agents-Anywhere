import { describe, expect, it } from "vitest"

import { driveFileHref, driveHref, driveTransfersHref } from "@/lib/drive/paths"
import { isActiveTransferStatus } from "@/lib/drive/transfers-context"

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
})
