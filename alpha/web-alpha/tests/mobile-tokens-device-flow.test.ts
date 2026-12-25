import { afterEach, describe, expect, it } from "vitest"

import { runMobileTokensDeviceFlow } from "@/components/mobile-embed/mobile-tokens-device-flow"
import { launchTokensAuthorize } from "@/lib/providers/tokens"
import {
  MobileBridge,
  setMobileBridgeActive,
  setMobileBridgeForTests,
} from "@/lib/mobile-embed/bridge"
import {
  base64ToUtf8,
  MobileControlHttpAdapter,
  utf8ToBase64,
} from "@/lib/mobile-embed/http-adapter"
import {
  BRIDGE_PROTOCOL_ID,
  BRIDGE_PROTOCOL_VERSION,
  type WebToNativeMessage,
} from "@/lib/mobile-embed/protocol"
import type { TokensDeviceFlowState } from "@/lib/state/account-providers-context"

interface MockHttpReply {
  status: number
  body: unknown
}

function setupMockMobileHost(
  responder: (method: string, path: string, body: unknown) => MockHttpReply
) {
  const sent: WebToNativeMessage[] = []
  const requests: Array<{ method: string; path: string; body: unknown }> = []

  const bridge = new MobileBridge({
    window: null,
    transport: "ios",
    send: (msg) => {
      sent.push(msg)
      if (msg.type === "http.request") {
        const parsedBody = msg.body_base64 ? JSON.parse(base64ToUtf8(msg.body_base64)) : null
        requests.push({ method: msg.method, path: msg.path, body: parsedBody })
        const reply = responder(msg.method, msg.path, parsedBody)
        queueMicrotask(() => {
          bridge.receive({
            v: BRIDGE_PROTOCOL_VERSION,
            proto: BRIDGE_PROTOCOL_ID,
            type: "http.response",
            req_id: msg.req_id,
            status: reply.status,
            headers: { "content-type": "application/json" },
            body_base64: utf8ToBase64(JSON.stringify(reply.body)),
          })
        })
      }
    },
  })

  setMobileBridgeForTests(bridge)
  setMobileBridgeActive(true)
  const uninstallHttp = new MobileControlHttpAdapter(bridge).install()

  return {
    bridge,
    sent,
    requests,
    cleanup() {
      uninstallHttp()
      setMobileBridgeActive(false)
      setMobileBridgeForTests(null)
    },
  }
}

describe("mobile embed Tokens Anywhere RFC 8628 device flow", () => {
  let cleanupHost: (() => void) | null = null

  afterEach(() => {
    cleanupHost?.()
    cleanupHost = null
    setMobileBridgeActive(false)
    setMobileBridgeForTests(null)
  })

  it("opens authorize URLs via native nav.open_link instead of navigating the WebView", async () => {
    const host = setupMockMobileHost(() => ({ status: 200, body: {} }))
    cleanupHost = host.cleanup

    await launchTokensAuthorize("https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH")

    expect(host.sent).toContainEqual({
      v: BRIDGE_PROTOCOL_VERSION,
      type: "nav.open_link",
      url: "https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH",
    })
  })

  it("completes start -> native nav.open_link -> pending -> slow_down -> approved over http.request bridge", async () => {
    let pollStep = 0
    const host = setupMockMobileHost((method, path) => {
      if (method === "POST" && path === "/assistant/tokens/device/start") {
        return {
          status: 200,
          body: {
            tokens_url: "https://tokens-anywhere.cn",
            client_id: "aa-desktop",
            device_code: "dc_mobile_test_0001",
            user_code: "KLMN-7890",
            verification_uri: "https://tokens-anywhere.cn/oauth/device/",
            verification_uri_complete: "https://tokens-anywhere.cn/oauth/device/?user_code=KLMN-7890",
            expires_in: 600,
            interval: 3,
          },
        }
      }
      if (method === "POST" && path === "/assistant/tokens/device/poll") {
        pollStep += 1
        if (pollStep === 1) return { status: 200, body: { status: "pending", interval: 3, tokens: null } }
        if (pollStep === 2) return { status: 200, body: { status: "pending", interval: 8, tokens: null } }
        return {
          status: 200,
          body: {
            status: "approved",
            interval: null,
            tokens: {
              connected: true,
              key: "sk-ta-mobile-approved-0001",
              prefix: "sk-ta-mo...",
              connected_at: "2026-12-22T14:00:00Z",
              refreshed_at: "2026-12-22T14:00:00Z",
              kept: false,
              hint: null,
              tokens_url: "https://tokens-anywhere.cn",
              client_id: "aa-web",
              available_sites: ["https://tokens-anywhere.com", "https://tokens-anywhere.cn"],
            },
          },
        }
      }
      return { status: 404, body: { detail: "not found" } }
    })
    cleanupHost = host.cleanup

    const states: Array<TokensDeviceFlowState | null> = []
    const sleepTargets: number[] = []
    let fakeNow = 1_700_000_000_000
    const ctrl = new AbortController()

    const outcome = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.cn",
      signal: ctrl.signal,
      getFreshAccessToken: async () => "",
      onStateChange: (s) => states.push(s),
      nowFn: () => fakeNow,
      sleepFn: async (targetAtMs) => {
        sleepTargets.push(targetAtMs - fakeNow)
        fakeNow = targetAtMs
        return true
      },
    })

    expect(outcome.kind).toBe("approved")
    if (outcome.kind === "approved") {
      expect(outcome.tokens.connected).toBe(true)
      expect(outcome.tokens.key).toBe("sk-ta-mobile-approved-0001")
      expect(outcome.tokens.tokens_url).toBe("https://tokens-anywhere.cn")
    }

    // State progression: starting -> waiting -> exchanging -> null
    expect(states.map((s) => s?.status ?? null)).toEqual(["starting", "waiting", "exchanging", null])
    // Respects initial 3s interval, then updated 8s slow_down interval on 3rd poll.
    expect(sleepTargets).toEqual([3000, 3000, 8000])
    // Native bridge opened verification_uri_complete cleanly.
    expect(host.sent).toContainEqual({
      v: BRIDGE_PROTOCOL_VERSION,
      type: "nav.open_link",
      url: "https://tokens-anywhere.cn/oauth/device/?user_code=KLMN-7890",
    })
    // HTTP bridge sent exact relative paths.
    expect(host.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /assistant/tokens/device/start",
      "POST /assistant/tokens/device/poll",
      "POST /assistant/tokens/device/poll",
      "POST /assistant/tokens/device/poll",
    ])
  })

  it("returns server_upgrade_required when connected to an older server-v3 lacking device endpoints (404)", async () => {
    const host = setupMockMobileHost(() => ({
      status: 404,
      body: { detail: "Not Found" },
    }))
    cleanupHost = host.cleanup

    const states: Array<TokensDeviceFlowState | null> = []
    const ctrl = new AbortController()
    const outcome = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.com",
      signal: ctrl.signal,
      getFreshAccessToken: async () => "",
      onStateChange: (s) => states.push(s),
    })

    expect(outcome).toEqual({ kind: "server_upgrade_required" })
    expect(states.map((s) => s?.status ?? null)).toEqual(["starting", null])
  })

  it("handles denied, expired, transient 503 retry, and clean cancellation", async () => {
    // 1. Denied
    let mode: "denied" | "expired" | "retry_then_approve" = "denied"
    let attempts = 0
    const host = setupMockMobileHost((_method, path) => {
      if (path.endsWith("/start")) {
        return {
          status: 200,
          body: {
            tokens_url: "https://tokens-anywhere.com",
            client_id: "aa-desktop",
            device_code: "dc_edge_0001",
            user_code: "EDGE-0001",
            verification_uri: "https://tokens-anywhere.com/oauth/device/",
            verification_uri_complete: "https://tokens-anywhere.com/oauth/device/?user_code=EDGE-0001",
            expires_in: 600,
            interval: 2,
          },
        }
      }
      attempts += 1
      if (mode === "denied") return { status: 200, body: { status: "denied" } }
      if (mode === "expired") return { status: 200, body: { status: "expired" } }
      if (attempts === 1) return { status: 503, body: { code: "unavailable", message: "Upstream blip" } }
      return {
        status: 200,
        body: {
          status: "approved",
          tokens: {
            connected: true,
            key: "sk-ta-retry-ok-1234",
            prefix: "sk-ta-re...",
            connected_at: "2026-12-22T14:00:00Z",
            refreshed_at: "2026-12-22T14:00:00Z",
            kept: false,
            hint: null,
            tokens_url: "https://tokens-anywhere.com",
            client_id: "aa-web",
          },
        },
      }
    })
    cleanupHost = host.cleanup

    let fakeNow = 1_700_000_000_000
    const fastSleep = async (targetAtMs: number) => {
      fakeNow = targetAtMs
      return true
    }

    const denied = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.com",
      signal: new AbortController().signal,
      getFreshAccessToken: async () => "",
      onStateChange: () => undefined,
      nowFn: () => fakeNow,
      sleepFn: fastSleep,
    })
    expect(denied).toEqual({ kind: "denied" })

    // 2. Expired
    mode = "expired"
    const expired = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.com",
      signal: new AbortController().signal,
      getFreshAccessToken: async () => "",
      onStateChange: () => undefined,
      nowFn: () => fakeNow,
      sleepFn: fastSleep,
    })
    expect(expired).toEqual({ kind: "expired" })

    // 3. Transient 503 backs off (+2s) and succeeds on retry
    mode = "retry_then_approve"
    attempts = 0
    const waits: number[] = []
    const recovered = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.com",
      signal: new AbortController().signal,
      getFreshAccessToken: async () => "",
      onStateChange: () => undefined,
      nowFn: () => fakeNow,
      sleepFn: async (targetAtMs) => {
        waits.push(targetAtMs - fakeNow)
        fakeNow = targetAtMs
        return true
      },
    })
    expect(recovered.kind).toBe("approved")
    expect(waits).toEqual([2000, 4000])

    // 4. Cancel during sleep returns aborted immediately
    const abortCtrl = new AbortController()
    const cancelled = await runMobileTokensDeviceFlow({
      serverUrl: "/api/control",
      tokensUrl: "https://tokens-anywhere.com",
      signal: abortCtrl.signal,
      getFreshAccessToken: async () => "",
      onStateChange: () => undefined,
      nowFn: () => fakeNow,
      sleepFn: async () => {
        abortCtrl.abort()
        return false
      },
    })
    expect(cancelled).toEqual({ kind: "aborted" })
  })
})
