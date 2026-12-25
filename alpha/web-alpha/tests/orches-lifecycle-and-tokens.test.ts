import { afterEach, describe, expect, it, vi } from "vitest"

import {
  completeTokensCallback,
  DEFAULT_DEVICE_CLIENT_ID,
  detectTokensRegion,
  fetchManagedTokensKey,
  fetchTokensModels,
  normalizeTokensOrigin,
  pickDefaultTokensModel,
  pollTokensDeviceOnce,
  refreshLocalTokensGrant,
  resolveAvailableTokensSites,
  startTokensConnect,
  startTokensDeviceFlow,
  TOKENS_SITES,
  TokensAuthError,
} from "@/lib/providers/tokens"

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k)
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
  }
}

describe("Tokens Anywhere hardened PKCE & auth error flow", () => {
  const originalFetch = globalThis.fetch
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = originalWindow
    vi.restoreAllMocks()
  })

  function installWindow() {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    ;(globalThis as { window?: unknown }).window = {
      location: { origin: "https://aa.example.com", assign: vi.fn() },
      localStorage,
      sessionStorage,
    }
    return { localStorage, sessionStorage }
  }

  it("stores PKCE state in localStorage and defaults returnTo to /orches?settings=orches", async () => {
    const { localStorage } = installWindow()
    const url = await startTokensConnect({
      tokensUrl: "https://tokens.example.com/",
      clientId: "aa-client",
    })
    expect(url).toContain("https://tokens.example.com/oauth/authorize/?")
    expect(url).toContain("code_challenge_method=S256")
    const stored = JSON.parse(localStorage.getItem("aa.v3.tokens.pending") ?? "null")
    expect(stored).toMatchObject({
      tokensUrl: "https://tokens.example.com",
      clientId: "aa-client",
      returnTo: "/orches?settings=orches",
    })
    expect(typeof stored.createdAt).toBe("number")
  })

  it("rejects expired PKCE state cleanly", async () => {
    const { localStorage } = installWindow()
    localStorage.setItem(
      "aa.v3.tokens.pending",
      JSON.stringify({
        tokensUrl: "https://tokens.example.com",
        clientId: "aa-client",
        verifier: "v",
        state: "st-1",
        redirectUri: "https://aa.example.com/oauth/tokens/callback",
        returnTo: "/orches",
        createdAt: Date.now() - 20 * 60 * 1000,
      })
    )
    await expect(
      completeTokensCallback({
        code: "c1",
        state: "st-1",
        serverUrl: "https://aa.example.com",
        userAccessToken: "tok",
      })
    ).rejects.toThrow(/expired/i)
  })

  it("throws TokensAuthError on HTTP 401 when listing models", async () => {
    installWindow()
    globalThis.fetch = vi.fn(async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch
    await expect(fetchTokensModels("https://tokens.example.com", "sk-bad")).rejects.toBeInstanceOf(TokensAuthError)
  })

  it("normalizes Tokens origins and detects .cn / .com / custom regions", () => {
    expect(normalizeTokensOrigin("tokens-anywhere.cn/")).toBe(TOKENS_SITES.cn)
    expect(normalizeTokensOrigin("https://tokens-anywhere.com/console/")).toBe(TOKENS_SITES.com)
    expect(detectTokensRegion(TOKENS_SITES.cn)).toBe("cn")
    expect(detectTokensRegion(`${TOKENS_SITES.com}/`)).toBe("com")
    expect(detectTokensRegion("https://tokens.internal.test")).toBe("custom")
  })

  it("runs RFC 8628 device flow start, pending, slow_down, approved, denied, expired & managed key", async () => {
    installWindow()
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const body = init?.body ? String(init.body) : ""
      calls.push(`${url}|${body}`)
      if (url.endsWith("/api/v1/oauth/device")) {
        return new Response(
          JSON.stringify({
            device_code: "dev_code_123",
            user_code: "ABCD-EFGH",
            verification_uri: "https://tokens-anywhere.cn/oauth/device/",
            verification_uri_complete: "https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH",
            expires_in: 600,
            interval: 3,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      if (url.endsWith("/api/v1/oauth/token")) {
        const pollIdx = calls.filter((c) => c.startsWith("https://tokens-anywhere.cn/api/v1/oauth/token")).length
        if (pollIdx === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 })
        }
        if (pollIdx === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 })
        }
        if (pollIdx === 3) {
          return new Response(
            JSON.stringify({ access_token: "ta_at_ok", refresh_token: "ta_rt_ok", expires_in: 3600 }),
            { status: 200 }
          )
        }
        if (pollIdx === 4) {
          return new Response(JSON.stringify({ error: "access_denied" }), { status: 400 })
        }
        return new Response(JSON.stringify({ error: "expired_token" }), { status: 400 })
      }
      if (url.endsWith("/api/v1/keys/managed")) {
        return new Response(JSON.stringify({ secret: "sk-managed-123" }), { status: 201 })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    const session = await startTokensDeviceFlow({ tokensUrl: TOKENS_SITES.cn })
    expect(session.clientId).toBe(DEFAULT_DEVICE_CLIENT_ID)
    expect(session.userCode).toBe("ABCD-EFGH")
    expect(session.verificationUriComplete).toBe("https://tokens-anywhere.cn/oauth/device/?user_code=ABCD-EFGH")

    const p1 = await pollTokensDeviceOnce(session)
    expect(p1).toEqual({ status: "pending", intervalSec: 3 })

    const p2 = await pollTokensDeviceOnce(session)
    expect(p2).toEqual({ status: "pending", intervalSec: 8 })

    const p3 = await pollTokensDeviceOnce(session)
    expect(p3).toEqual({ status: "approved", accessToken: "ta_at_ok", refreshToken: "ta_rt_ok", expiresIn: 3600 })

    const secret = await fetchManagedTokensKey(TOKENS_SITES.cn, DEFAULT_DEVICE_CLIENT_ID, "ta_at_ok")
    expect(secret).toBe("sk-managed-123")

    const p4 = await pollTokensDeviceOnce(session)
    expect(p4).toEqual({ status: "denied" })

    const p5 = await pollTokensDeviceOnce(session)
    expect(p5).toEqual({ status: "expired" })
  })

  it("serializes concurrent local grant refreshes into a single request and surfaces invalid_grant as TokensAuthError", async () => {
    installWindow()
    let count = 0
    globalThis.fetch = vi.fn(async () => {
      count += 1
      await new Promise((r) => setTimeout(r, 15))
      return new Response(
        JSON.stringify({ access_token: "ta_at_new", refresh_token: "ta_rt_new" }),
        { status: 200 }
      )
    }) as unknown as typeof fetch

    const [a, b] = await Promise.all([
      refreshLocalTokensGrant(TOKENS_SITES.com, DEFAULT_DEVICE_CLIENT_ID, "ta_rt_1"),
      refreshLocalTokensGrant(TOKENS_SITES.com, DEFAULT_DEVICE_CLIENT_ID, "ta_rt_1"),
    ])
    expect(count).toBe(1)
    expect(a).toEqual({ accessToken: "ta_at_new", refreshToken: "ta_rt_new" })
    expect(b).toEqual(a)

    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
    ) as unknown as typeof fetch
    await expect(
      refreshLocalTokensGrant(TOKENS_SITES.com, DEFAULT_DEVICE_CLIENT_ID, "ta_rt_dead")
    ).rejects.toBeInstanceOf(TokensAuthError)
  })

  it("picks smart default models on both .com (Claude) and .cn (DeepSeek)", () => {
    const cnPicked = pickDefaultTokensModel([
      { id: "MiniMax-M3", ownedBy: "minimax", format: "openai-completions", baseUrl: "https://tokens-anywhere.cn/v1", name: "MiniMax M3" },
      { id: "deepseek-flash", ownedBy: "deepseek", format: "anthropic-messages", baseUrl: "https://tokens-anywhere.cn", name: "DeepSeek Flash" },
    ])
    expect(cnPicked?.id).toBe("deepseek-flash")

    const comPicked = pickDefaultTokensModel([
      { id: "deepseek-flash", ownedBy: "deepseek", format: "anthropic-messages", baseUrl: "https://tokens-anywhere.com", name: "DeepSeek Flash" },
      { id: "claude-fable-5-2", ownedBy: "anthropic", format: "anthropic-messages", baseUrl: "https://tokens-anywhere.com", name: "Claude Fable 5.2" },
    ])
    expect(comPicked?.id).toBe("claude-fable-5-2")
  })

  it("resolves deduplicated server-advertised Tokens sites and sends selected tokens_url on callback", async () => {
    expect(
      resolveAvailableTokensSites({
        tokens_url: "https://tokens-anywhere.com/",
        available_sites: [
          "https://tokens-anywhere.com/",
          "https://tokens-anywhere.cn",
          "https://tokens-anywhere.com",
        ],
      })
    ).toEqual(["https://tokens-anywhere.com", "https://tokens-anywhere.cn"])

    expect(resolveAvailableTokensSites({ tokens_url: "https://tokens-anywhere.cn/" })).toEqual([
      "https://tokens-anywhere.cn",
    ])
    expect(resolveAvailableTokensSites(null)).toEqual([])

    const { localStorage } = installWindow()
    const authUrl = await startTokensConnect({
      tokensUrl: TOKENS_SITES.cn,
      clientId: "aa-web",
      returnTo: "/orches",
    })
    expect(authUrl).toContain("https://tokens-anywhere.cn/oauth/authorize/?")
    const pending = JSON.parse(localStorage.getItem("aa.v3.tokens.pending") ?? "{}")

    let savedBody: Record<string, unknown> | null = null
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url === "https://tokens-anywhere.cn/api/v1/oauth/token") {
        return new Response(
          JSON.stringify({ access_token: "ta_at_cn", refresh_token: "ta_rt_cn", expires_in: 3600 }),
          { status: 200 }
        )
      }
      if (url === "https://tokens-anywhere.cn/api/v1/keys/managed") {
        return new Response(JSON.stringify({ secret: "sk-cn-1234567890" }), { status: 201 })
      }
      if (url === "https://aa.example.com/assistant/tokens") {
        savedBody = JSON.parse(String(init?.body ?? "{}"))
        return new Response(
          JSON.stringify({
            connected: true,
            key: "sk-cn-1234567890",
            prefix: "sk-cn-12",
            connected_at: "2026-12-07T00:00:00Z",
            refreshed_at: "2026-12-07T00:00:00Z",
            kept: false,
            hint: null,
            tokens_url: TOKENS_SITES.cn,
            client_id: "aa-web",
            available_sites: [TOKENS_SITES.com, TOKENS_SITES.cn],
          }),
          { status: 200 }
        )
      }
      return new Response("unexpected", { status: 404 })
    }) as unknown as typeof fetch

    const res = await completeTokensCallback({
      code: "code-cn-1",
      state: pending.state,
      iss: TOKENS_SITES.cn,
      serverUrl: "https://aa.example.com",
      userAccessToken: "aa-user-tok",
    })
    expect(res).toEqual({
      key: "sk-cn-1234567890",
      tokensUrl: TOKENS_SITES.cn,
      kept: false,
      returnTo: "/orches",
    })
    expect(savedBody).toEqual({
      key: "sk-cn-1234567890",
      refresh: "ta_rt_cn",
      tokens_url: TOKENS_SITES.cn,
    })
  })
})
