import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { deviceState, resolveDeviceError } from "@/components/workbench/device-status"
import {
  MAX_AUTO_FILL_PAGES,
  MIN_SCROLLABLE_OVERFLOW_PX,
  didOlderHistoryAdvance,
  shouldAutoFillOlderHistory,
  type AutoFillCheckParams,
} from "@/lib/timeline/auto-fill"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function baseAutoFill(overrides: Partial<AutoFillCheckParams> = {}): AutoFillCheckParams {
  return {
    hasMore: true,
    loadingOlder: false,
    connecting: false,
    historyLoading: false,
    offline: false,
    hasConnectError: false,
    scrollHeight: 800,
    clientHeight: 800,
    attempts: 0,
    stopped: false,
    ...overrides,
  }
}

describe("Conversation first-screen history auto-fill", () => {
  it("triggers when has_more is true and content does not fill the viewport enough to scroll", () => {
    expect(shouldAutoFillOlderHistory(baseAutoFill({ scrollHeight: 800, clientHeight: 800 }))).toBe(true)
    expect(
      shouldAutoFillOlderHistory(
        baseAutoFill({ scrollHeight: 800 + MIN_SCROLLABLE_OVERFLOW_PX - 1, clientHeight: 800 })
      )
    ).toBe(true)
  })

  it("stops once the viewport has enough overflow to scroll cleanly above the autoload threshold", () => {
    expect(
      shouldAutoFillOlderHistory(
        baseAutoFill({ scrollHeight: 800 + MIN_SCROLLABLE_OVERFLOW_PX, clientHeight: 800 })
      )
    ).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ scrollHeight: 1400, clientHeight: 800 }))).toBe(false)
  })

  it("blocks auto-fill when there is no more history, already loading, offline, errored, or capped", () => {
    expect(shouldAutoFillOlderHistory(baseAutoFill({ hasMore: false }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ loadingOlder: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ connecting: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ historyLoading: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ offline: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ hasConnectError: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ stopped: true }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ clientHeight: 0 }))).toBe(false)
    expect(shouldAutoFillOlderHistory(baseAutoFill({ attempts: MAX_AUTO_FILL_PAGES }))).toBe(false)
  })

  it("detects whether an older-history fetch actually made progress", () => {
    expect(didOlderHistoryAdvance({ messageCount: 2, floorSeq: 50 }, { messageCount: 12, floorSeq: 40 })).toBe(true)
    expect(didOlderHistoryAdvance({ messageCount: 2, floorSeq: 50 }, { messageCount: 2, floorSeq: 45 })).toBe(true)
    expect(didOlderHistoryAdvance({ messageCount: 2, floorSeq: 50 }, { messageCount: 2, floorSeq: 50 })).toBe(false)
  })

  it("wires auto-fill and per-session MessageScroller reset into the session workspace page", () => {
    const pageSrc = readFileSync(
      path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(pageSrc).toContain("shouldAutoFillOlderHistory")
    expect(pageSrc).toContain("didOlderHistoryAdvance")
    expect(pageSrc).toContain('<MessageScroller key={`${deviceId}:${sessionId}`}')
  })
})

describe("Device error aggregation and trailing error icon", () => {
  const onlineNormal = { presence: "online" as const, mode_hint: "normal" as const }
  const onlineEncrypted = { presence: "online" as const, mode_hint: "encrypted" as const }
  const offlineNormal = { presence: "offline" as const, mode_hint: "normal" as const }

  it("flags devices with status RPC errors, encrypted mesh errors, or session fan-out errors/timeouts as problem", () => {
    const rpcErr = resolveDeviceError({ infoError: { code: "device_error", message: "connection refused" } })
    expect(rpcErr).toEqual({ code: "device_error", message: "connection refused" })
    expect(deviceState(onlineNormal, { paired: false, error: rpcErr })).toBe("problem")

    const meshErr = resolveDeviceError({
      encryptedMeshState: { status: "error", error: "Noise handshake failed" },
    })
    expect(meshErr).toEqual({ code: "mesh_error", message: "Noise handshake failed" })
    expect(deviceState(onlineEncrypted, { paired: true, error: meshErr })).toBe("problem")

    const mergeTimeout = resolveDeviceError({
      mergeSlice: { status: "timeout", error_code: "timeout", error_message: "Device timed out" },
    })
    expect(mergeTimeout).toEqual({ code: "timeout", message: "Device timed out" })
    expect(deviceState(onlineNormal, { paired: false, error: mergeTimeout })).toBe("problem")

    const mergeErr = resolveDeviceError({
      mergeSlice: { status: "error", error_message: "Connector crashed" },
    })
    expect(mergeErr).toEqual({ code: "device_error", message: "Connector crashed" })
    expect(deviceState(onlineNormal, { paired: false, error: mergeErr })).toBe("problem")
  })

  it("does not misclassify healthy, offline, or unpaired encrypted devices as problem", () => {
    expect(
      resolveDeviceError({
        infoError: { code: "e2e_not_paired", message: "Not paired" },
        mergeSlice: { status: "encrypted" },
      })
    ).toBeNull()
    expect(deviceState(onlineEncrypted, { paired: false, error: null })).toBe("locked")
    expect(deviceState(offlineNormal, { paired: false, error: { code: "timeout" } })).toBe("offline")
    expect(
      resolveDeviceError({
        encryptedMeshState: { status: "ready" },
        mergeSlice: { status: "ok" },
      })
    ).toBeNull()
    expect(deviceState(onlineNormal, { paired: false, error: null })).toBe("online")
  })

  it("renders DeviceProblemIcon after device names in sidebar and device pickers", () => {
    const sidebarDevicesSrc = readFileSync(
      path.join(root, "components/workbench/sidebar/sidebar-devices-section.tsx"),
      "utf8"
    )
    const sidebarDetailSrc = readFileSync(
      path.join(root, "components/workbench/sidebar/sidebar-detail-panes.tsx"),
      "utf8"
    )
    const newConvSrc = readFileSync(path.join(root, "components/workbench/new-conversation.tsx"), "utf8")
    const projectDlgSrc = readFileSync(path.join(root, "components/workbench/project-dialog.tsx"), "utf8")
    const previewsSrc = readFileSync(path.join(root, "app/(workbench)/previews/page.tsx"), "utf8")
    expect(sidebarDevicesSrc).toContain("<DeviceProblemIcon device={dev} />")
    expect(sidebarDetailSrc).toContain("<DeviceProblemIcon device={dev} />")
    expect(newConvSrc).toContain("<DeviceProblemIcon device={device} withTooltip={false} />")
    expect(newConvSrc).toContain("<DeviceProblemIcon device={d} withTooltip={false} />")
    expect(projectDlgSrc).toContain("<DeviceProblemIcon device={d} withTooltip={false} />")
    expect(previewsSrc).toContain("<DeviceProblemIcon device={d} />")
  })
})
