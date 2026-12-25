import { describe, expect, it } from "vitest"

import { messages } from "@/lib/i18n"
import {
  MAX_OAUTH_REDIRECT_URI_LENGTH,
  buildDenyRedirect,
  buildSignInHref,
  canApprove,
  defaultSelectedScopes,
  isSafeOAuthRedirectUri,
  parseAuthorizeQuery,
  redirectHostLabel,
  safeNextPath,
  visibleScopes,
} from "@/lib/oauth/consent"
import type { McpConsentScopeView } from "@/lib/types/v3"

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

function query(overrides: Record<string, string | null> = {}): URLSearchParams {
  const base: Record<string, string | null> = {
    response_type: "code",
    client_id: "aamcpcl_123",
    redirect_uri: "http://127.0.0.1:4321/callback",
    scope: "devices:read sessions:read devices:read",
    state: "s t&a=te",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    resource: "https://aa.example.test/mcp",
    ...overrides,
  }
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(base)) if (v !== null) params.set(k, v)
  return params
}

const PREVIEW_SCOPES: McpConsentScopeView[] = [
  { scope: "devices:read", default_checked: true, high_risk: false },
  { scope: "sessions:read", default_checked: true, high_risk: false },
  { scope: "sessions:write", default_checked: false, high_risk: false },
  { scope: "approvals:answer", default_checked: false, high_risk: true },
]

describe("parseAuthorizeQuery", () => {
  it("parses a full MCP authorization request", () => {
    expect(parseAuthorizeQuery(query())).toEqual({
      ok: true,
      request: {
        clientId: "aamcpcl_123",
        redirectUri: "http://127.0.0.1:4321/callback",
        scopes: ["devices:read", "sessions:read"],
        state: "s t&a=te",
        codeChallenge: CHALLENGE,
        codeChallengeMethod: "S256",
      },
    })
  })

  it("defaults the PKCE method to S256 and tolerates a missing scope, state and response_type", () => {
    const parsed = parseAuthorizeQuery(
      query({ code_challenge_method: null, scope: null, state: null, response_type: null })
    )
    expect(parsed.ok && parsed.request).toMatchObject({ scopes: [], state: null, codeChallengeMethod: "S256" })
  })

  it.each([
    [{ client_id: null }, "missing_client_id"],
    [{ client_id: "  " }, "missing_client_id"],
    [{ redirect_uri: null }, "missing_redirect_uri"],
    [{ redirect_uri: "   " }, "missing_redirect_uri"],
    [{ redirect_uri: "javascript:void(0)" }, "invalid_redirect_uri"],
    [{ redirect_uri: "data:text/html,ok" }, "invalid_redirect_uri"],
    [{ redirect_uri: "http://example.com/callback" }, "invalid_redirect_uri"],
    [{ redirect_uri: "https://example.com/cb#frag" }, "invalid_redirect_uri"],
    [{ redirect_uri: "unknownapp://callback" }, "invalid_redirect_uri"],
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ code_challenge: null }, "missing_code_challenge"],
    [{ code_challenge_method: "plain" }, "unsupported_code_challenge_method"],
  ] as const)("rejects %j with %s", (overrides, error) => {
    expect(parseAuthorizeQuery(query(overrides))).toEqual({ ok: false, error })
  })

  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://agents-anywhere.local/orches-cli",
    "http://localhost:4321/callback",
    "http://127.0.0.1:4321/callback",
    "http://[::1]:4321/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "vscode://agents-anywhere.mcp/callback",
    "dev.agentsanywhere.desktop.v3://oauth/cb",
  ])("accepts valid redirect_uri %s", (uri) => {
    const parsed = parseAuthorizeQuery(query({ redirect_uri: uri }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.request.redirectUri).toBe(uri)
  })
})

describe("isSafeOAuthRedirectUri", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://agents-anywhere.local/orches-cli",
    "https://example.com:8443/cb?x=1",
    "https://[::1]:8443/cb",
    "http://localhost/cb",
    "http://localhost:4321/cb",
    "http://127.0.0.1:4321/cb",
    "http://[::1]:4321/cb",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "vscode://ext/cb",
    "vscode-insiders://ext/cb",
    "windsurf://ext/cb",
    "claude://oauth/cb",
    "zed://oauth/cb",
    "kiro://oauth/cb",
    "trae://oauth/cb",
    "antigravity://oauth/cb",
    "raycast://oauth/cb",
    "cherry-studio://oauth/cb",
    "dev.agentsanywhere.desktop.v3://oauth/cb",
    "com.example.my-client://auth/cb?ok=1",
  ])("allows %s", (uri) => {
    expect(isSafeOAuthRedirectUri(uri)).toBe(true)
  })

  it.each([
    "",
    "   ",
    "https://example.com/cb ",
    " https://example.com/cb",
    "https://example.com/cb\n",
    `https://example.com/${"a".repeat(MAX_OAUTH_REDIRECT_URI_LENGTH)}`,
    "https://example.com/cb#fragment",
    "https://example.com/cb#",
    "javascript:void(0)",
    "JAVASCRIPT:void(0)",
    "javascript://example.com/%0avoid(0)",
    "data:text/html,hello",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "blob:https://example.com/123",
    "about:blank",
    "filesystem:https://example.com/temp/a",
    "view-source:https://example.com/",
    "jar:https://example.com/a.jar!/b",
    "mailto:user@example.com",
    "tel:+15551234567",
    "ftp://example.com/cb",
    "ws://localhost:4321/cb",
    "wss://example.com/cb",
    "http://example.com/cb",
    "http://192.168.1.10:4321/cb",
    "http://127.0.0.2:4321/cb",
    "http://0.0.0.0:4321/cb",
    "http://2130706433:4321/cb",
    "http://localhost.evil.test/cb",
    "https://user:pass@example.com/cb",
    "http://user@localhost:4321/cb",
    "http://localhost\\@evil.test/cb",
    "https://example.com:99999/cb",
    "cursor:callback",
    "https:example.com/cb",
    "dev.agentsanywhere.desktop.v3:cb",
    "cursor://",
    "unknownscheme://callback",
    "com..example://callback",
    ".com.example://callback",
    "com.example.://callback",
  ])("rejects %s", (uri) => {
    expect(isSafeOAuthRedirectUri(uri)).toBe(false)
  })

  it("keeps zh-CN and en invalid_redirect_uri copy in parity", () => {
    expect(messages["zh-CN"]["oauth.error.invalid_redirect_uri"]).toBeTruthy()
    expect(messages.en["oauth.error.invalid_redirect_uri"]).toBeTruthy()
  })
})

describe("sign-in round trip", () => {
  it("returns to the exact consent URL after signing in", () => {
    const returnTo = `/oauth/authorize?${query().toString()}`
    const href = buildSignInHref(returnTo)
    const url = new URL(href, "https://app.example.test")
    expect(url.pathname).toBe("/sign-in")
    expect(url.searchParams.get("add")).toBeNull()
    expect(safeNextPath(url.searchParams.get("next"))).toBe(returnTo)

    const add = new URL(buildSignInHref(returnTo, { addAccount: true }), "https://app.example.test")
    expect(add.searchParams.get("add")).toBe("1")
  })

  it("only accepts same-origin paths as the next destination", () => {
    expect(safeNextPath("/oauth/authorize?client_id=x")).toBe("/oauth/authorize?client_id=x")
    expect(safeNextPath(null)).toBeNull()
    expect(safeNextPath("")).toBeNull()
    expect(safeNextPath("https://evil.example/")).toBeNull()
    expect(safeNextPath("//evil.example/")).toBeNull()
    expect(safeNextPath("/\\evil.example/")).toBeNull()
    expect(safeNextPath("javascript:alert(1)")).toBeNull()
  })
})

describe("deny redirect", () => {
  it("appends access_denied and the original state", () => {
    const url = new URL(buildDenyRedirect("http://127.0.0.1:4321/callback?x=1", "s t&a=te"))
    expect(url.origin + url.pathname).toBe("http://127.0.0.1:4321/callback")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      x: "1",
      error: "access_denied",
      state: "s t&a=te",
    })
  })

  it("omits state when the client sent none and supports custom schemes", () => {
    expect(buildDenyRedirect("cursor://anysphere.cursor-mcp/oauth/callback", null)).toBe(
      "cursor://anysphere.cursor-mcp/oauth/callback?error=access_denied"
    )
  })
})

describe("consent selections", () => {
  it("labels where the code goes", () => {
    expect(redirectHostLabel("http://127.0.0.1:4321/callback")).toBe("127.0.0.1:4321")
    expect(redirectHostLabel("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai")
    expect(redirectHostLabel("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(
      "cursor://anysphere.cursor-mcp"
    )
  })

  it("offers only requested scopes, or all of them when none are known", () => {
    expect(visibleScopes(PREVIEW_SCOPES, ["devices:read"]).map((s) => s.scope)).toEqual(["devices:read"])
    expect(visibleScopes(PREVIEW_SCOPES, ["mcp"]).map((s) => s.scope)).toHaveLength(4)
    expect(visibleScopes(PREVIEW_SCOPES, []).map((s) => s.scope)).toHaveLength(4)
  })

  it("never pre-checks the high-risk approvals scope", () => {
    const forced = PREVIEW_SCOPES.map((s) => ({ ...s, default_checked: true }))
    expect(defaultSelectedScopes(forced)).not.toContain("approvals:answer")
    expect(defaultSelectedScopes(PREVIEW_SCOPES)).toEqual(["devices:read", "sessions:read"])
  })

  it("requires at least one scope and one device", () => {
    expect(canApprove({ scopes: ["devices:read"], deviceIds: ["d1"] })).toBe(true)
    expect(canApprove({ scopes: [], deviceIds: ["d1"] })).toBe(false)
    expect(canApprove({ scopes: ["devices:read"], deviceIds: [] })).toBe(false)
  })
})
