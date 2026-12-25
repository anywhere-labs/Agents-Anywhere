import { describe, expect, it, vi } from "vitest"

import { ControlApiError, resolveQrServerUrl } from "@/lib/api/control-http"
import { MobileLoginQrController } from "@/components/workbench/use-mobile-login-qr"
import { parseNativeMessage } from "@/lib/mobile-embed/protocol"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"
import type {
  MobileLoginQrCreateResponse,
  MobileLoginStatus,
  MobileLoginStatusResponse,
} from "@/lib/types/v3"

describe("QR matrix & SVG encoder (ISO/IEC 18004)", () => {
  it("encodes short payloads into Version 1 (21x21) with valid finder patterns", () => {
    const qr = encodeQrMatrix("hello", "M")
    expect(qr.version).toBe(1)
    expect(qr.size).toBe(21)
    expect(qr.ecc).toBe("M")
    expect(qr.modules).toHaveLength(21 * 21)

    // Top-left, top-right, and bottom-left 7x7 finder corners must have dark centers at (3,3), (17,3), (3,17).
    expect(qr.modules[3 * 21 + 3]).toBe(true)
    expect(qr.modules[3 * 21 + (21 - 4)]).toBe(true)
    expect(qr.modules[(21 - 4) * 21 + 3]).toBe(true)

    const svg = buildQrSvgPath(qr, 4)
    expect(svg.viewBoxSize).toBe(29)
    expect(svg.pathData.startsWith("M")).toBe(true)
  })

  it("encodes full UTF-8 v3 mobile-login JSON payloads deterministically (Version >= 7)", () => {
    const payload = JSON.stringify({
      type: "agents-anywhere.mobile-login",
      version: 3,
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      userId: "usr_0192837465abcdef",
      userLabel: "李白 · Agents Anywhere (libai@example.com)",
      loginToken: "aaml_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
      expiresAt: "2026-12-11T04:00:00Z",
    })
    const a = encodeQrMatrix(payload, "M")
    const b = encodeQrMatrix(payload, "M")
    expect(a.version).toBeGreaterThanOrEqual(7)
    expect(a.modules).toEqual(b.modules)
  })

  it("falls back to ECC Level L when payload exceeds Version 20-M capacity", () => {
    const qr = encodeQrMatrix("A".repeat(720), "M")
    expect(qr.ecc).toBe("L")
    expect(qr.version).toBeLessThanOrEqual(20)
    expect(() => encodeQrMatrix("A".repeat(900), "M")).toThrow(RangeError)
  })
})

describe("resolveQrServerUrl", () => {
  it("resolves relative /api/control paths against browser origin", () => {
    expect(resolveQrServerUrl("/api/control", "https://v3.agents-anywhere.com/")).toBe(
      "https://v3.agents-anywhere.com/api/control"
    )
  })

  it("preserves and normalizes explicit http/https control plane URLs", () => {
    expect(resolveQrServerUrl("http://127.0.0.1:18080/")).toBe("http://127.0.0.1:18080")
    expect(resolveQrServerUrl("https://self-hosted.example.com/api/control/")).toBe(
      "https://self-hosted.example.com/api/control"
    )
  })
})

describe("mobile embed providers route & chrome.prefs protocol", () => {
  it("parses chrome.route providers and chrome.prefs messages", () => {
    const routeMsg = parseNativeMessage({
      v: 3,
      type: "chrome.route",
      kind: "providers",
      user_id: "usr_123",
    })
    expect(routeMsg).toMatchObject({
      v: 3,
      type: "chrome.route",
      kind: "providers",
      user_id: "usr_123",
    })

    const prefsMsg = parseNativeMessage({
      v: 3,
      type: "chrome.prefs",
      detail: "normal",
      subagent_detail: "verbose",
      send_while_running: "steer",
      notifications_enabled: true,
    })
    expect(prefsMsg).toMatchObject({
      v: 3,
      type: "chrome.prefs",
      detail: "normal",
      subagent_detail: "verbose",
      send_while_running: "steer",
      notifications_enabled: true,
    })
  })
})

describe("MobileLoginQrController stale confirm & generation race guards (P2-8)", () => {
  function makeQr(token: string, userId = "usr_1"): MobileLoginQrCreateResponse {
    return {
      login_token: token,
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      expires_in: 300,
      server_time: new Date().toISOString(),
      user_id: userId,
      display_name: "Alice",
      user_email: "alice@example.test",
    }
  }

  function makeStatus(
    status: MobileLoginStatus,
    deviceName: string | null = null
  ): MobileLoginStatusResponse {
    return {
      status,
      device_name: deviceName,
      user_id: "usr_1",
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      server_time: new Date().toISOString(),
    }
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it("ignores late confirm success, 410 expired, and errors from QR A after QR B is minted", async () => {
    const tokens = [makeQr("tok_A1"), makeQr("tok_B1"), makeQr("tok_A2"), makeQr("tok_B2"), makeQr("tok_A3"), makeQr("tok_B3")]
    let mintIdx = 0
    const confirmCalls: Array<{
      loginToken: string
      deferred: ReturnType<typeof createDeferred<MobileLoginStatusResponse>>
    }> = []
    const onConfirmError = vi.fn()

    const controller = new MobileLoginQrController({
      getFreshAccessToken: async () => "at_1",
      formatFullAccessRequired: () => "Full access required",
      onConfirmError,
      pollIntervalMs: 60_000,
      createQr: async () => tokens[mintIdx++]!,
      fetchStatus: async () => makeStatus("pending_scan"),
      confirmLogin: async (_server, _token, loginToken) => {
        const deferred = createDeferred<MobileLoginStatusResponse>()
        confirmCalls.push({ loginToken, deferred })
        return deferred.promise
      },
    })

    const accountA = { accountId: "acct_1", serverUrl: "https://control.example.test" }
    const accountB = { accountId: "acct_2", serverUrl: "https://control.example.test" }

    try {
      // 1) Late confirm SUCCESS from QR A must NOT overwrite QR B's status, deviceName, or confirmBusy.
      controller.syncContext(true, accountA)
      await vi.waitFor(() => expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_A1"))
      const confirmA1 = controller.handleConfirm(true)
      await vi.waitFor(() => expect(confirmCalls).toHaveLength(1))
      expect(controller.getSnapshot().confirmBusy).toBe(true)

      await controller.mintQr()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B1")
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().deviceName).toBeNull()
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      confirmCalls[0]!.deferred.resolve(makeStatus("approved", "Phone A"))
      await confirmA1

      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B1")
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().deviceName).toBeNull()
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      // 2) Late confirm 410 EXPIRED from QR A must NOT expire QR B (even across account switch).
      await controller.mintQr()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_A2")
      const confirmA2 = controller.handleConfirm(true)
      await vi.waitFor(() => expect(confirmCalls).toHaveLength(2))

      controller.syncContext(true, accountB)
      await vi.waitFor(() => expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B2"))
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      confirmCalls[1]!.deferred.reject(new ControlApiError(410, "expired", "QR expired"))
      await confirmA2

      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B2")
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().deviceName).toBeNull()
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      // 3) Late confirm generic ERROR from QR A must NOT fire toast or overwrite QR B's status/confirmBusy.
      await controller.mintQr()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_A3")
      const confirmA3 = controller.handleConfirm(true)
      await vi.waitFor(() => expect(confirmCalls).toHaveLength(3))

      await controller.mintQr()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B3")
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      // Start an active confirm on QR B BEFORE QR A's confirm settles so we also verify QR A's
      // `finally` block cannot clear QR B's `confirmBusy = true`.
      const confirmB3 = controller.handleConfirm(true)
      await vi.waitFor(() => expect(confirmCalls).toHaveLength(4))
      expect(controller.getSnapshot().confirmBusy).toBe(true)

      confirmCalls[2]!.deferred.reject(new Error("stale network error"))
      await confirmA3

      expect(onConfirmError).not.toHaveBeenCalled()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_B3")
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().confirmBusy).toBe(true)

      // Now settle QR B's own confirm -> updates cleanly and clears confirmBusy.
      confirmCalls[3]!.deferred.resolve(makeStatus("approved", "Phone B"))
      await confirmB3

      expect(controller.getSnapshot().status).toBe("approved")
      expect(controller.getSnapshot().deviceName).toBe("Phone B")
      expect(controller.getSnapshot().confirmBusy).toBe(false)
    } finally {
      controller.dispose()
    }
  })

  it("ignores late confirm responses after dialog closes (deactivate)", async () => {
    const deferredConfirm = createDeferred<MobileLoginStatusResponse>()
    const onConfirmError = vi.fn()

    const controller = new MobileLoginQrController({
      getFreshAccessToken: async () => "at_1",
      formatFullAccessRequired: () => "Full access required",
      onConfirmError,
      pollIntervalMs: 60_000,
      createQr: async () => makeQr("tok_close"),
      fetchStatus: async () => makeStatus("pending_scan"),
      confirmLogin: async () => deferredConfirm.promise,
    })

    try {
      controller.syncContext(true, { accountId: "acct_1", serverUrl: "https://control.example.test" })
      await vi.waitFor(() => expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_close"))
      const pending = controller.handleConfirm(true)
      await vi.waitFor(() => expect(controller.getSnapshot().confirmBusy).toBe(true))

      controller.syncContext(false, null)
      expect(controller.getSnapshot().qrRecord).toBeNull()
      expect(controller.getSnapshot().confirmBusy).toBe(false)

      deferredConfirm.resolve(makeStatus("approved", "Late Phone"))
      await pending

      expect(controller.getSnapshot().qrRecord).toBeNull()
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().deviceName).toBeNull()
      expect(controller.getSnapshot().confirmBusy).toBe(false)
      expect(onConfirmError).not.toHaveBeenCalled()
    } finally {
      controller.dispose()
    }
  })

  it("ignores late status poll responses from QR A after QR B is minted", async () => {
    const tokens = [makeQr("tok_poll_A"), makeQr("tok_poll_B")]
    let mintIdx = 0
    const deferredPollA = createDeferred<MobileLoginStatusResponse>()
    let pollCalls = 0

    const controller = new MobileLoginQrController({
      getFreshAccessToken: async () => "at_1",
      formatFullAccessRequired: () => "Full access required",
      onConfirmError: vi.fn(),
      pollIntervalMs: 10,
      createQr: async () => tokens[mintIdx++]!,
      fetchStatus: async (_server, _token, loginToken) => {
        pollCalls += 1
        if (loginToken === "tok_poll_A") return deferredPollA.promise
        return makeStatus("pending_scan")
      },
      confirmLogin: async () => makeStatus("approved"),
    })

    try {
      controller.syncContext(true, { accountId: "acct_1", serverUrl: "https://control.example.test" })
      await vi.waitFor(() => expect(pollCalls).toBeGreaterThanOrEqual(1))

      await controller.mintQr()
      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_poll_B")

      deferredPollA.resolve(makeStatus("pending_web_confirm", "Stale Poll Phone"))
      await Promise.resolve()
      await Promise.resolve()

      expect(controller.getSnapshot().qrRecord?.login_token).toBe("tok_poll_B")
      expect(controller.getSnapshot().status).toBe("pending_scan")
      expect(controller.getSnapshot().deviceName).toBeNull()
    } finally {
      controller.dispose()
    }
  })
})
