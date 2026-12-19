import { describe, expect, it } from "vitest"

import { resolveQrServerUrl } from "@/lib/api/control-http"
import { parseNativeMessage } from "@/lib/mobile-embed/protocol"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"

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
