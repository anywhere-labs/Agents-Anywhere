import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DeadlineExceededError, UnauthenticatedError, UnavailableError } from "meshcall/web"

import { PageContainer } from "@/components/console/page-header"
import { threadMemory } from "@/components/conversation/virtual"
import { ControlApiError } from "@/lib/api/control-http"
import { runScriptInSandbox } from "@/lib/assistant/js-sandbox/host"
import { clearAttachmentPreviews, rememberPreview, sentPreview } from "@/lib/attachments/previews"
import { refreshOidcSession } from "@/lib/auth/oidc"
import { SessionExpiredError } from "@/lib/auth/session"
import { ControlPlaneClient } from "@/lib/mesh/control-client"
import { vault, type StoredAccountSession } from "@/lib/storage/idb"
import { createMeshTerminalTransport, isFatalAttachError } from "@/lib/terminal/mesh-transport"
import { untilAnswered } from "@/lib/workbench/sign-in"

describe("Batch A2 UI layout, error states, and resource leak fixes", () => {
  it("PageContainer allows caller pt-20 to override default top padding across all breakpoints", () => {
    const html = renderToStaticMarkup(createElement(PageContainer, { className: "max-w-4xl pt-20 pb-8" }, "Body"))
    expect(html).toMatch(/\bpt-20\b/)
    expect(html).not.toMatch(/\bsm:pt-10\b/)
    expect(html).not.toMatch(/\bpt-10\b/)
  })

  it("createMeshTerminalTransport cancels duplex when closed during attach handshake", async () => {
    let resolveAttach!: (duplex: unknown) => void
    let closeSendCalled = false
    let cancelReason: string | undefined

    const transport = createMeshTerminalTransport(
      {
        attachTerminal: () =>
          new Promise((resolve) => {
            resolveAttach = resolve as (duplex: unknown) => void
          }) as ReturnType<Parameters<typeof createMeshTerminalTransport>[0]["attachTerminal"]>,
      },
      { id: "dev-1", mode_hint: "normal", presence: "online" }
    )

    const link = transport.attach(
      { id: "term-1", mode: "control", label: "web", cols: 80, rows: 24 },
      {
        frame: () => {},
        closed: () => {},
      }
    )

    // Close before attach resolves.
    link.close()

    resolveAttach({
      async send() {},
      async closeSend() {
        closeSendCalled = true
      },
      async cancel(reason?: string) {
        cancelReason = reason
      },
      async *[Symbol.asyncIterator]() {},
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(closeSendCalled).toBe(true)
    expect(cancelReason).toBe("detached")
  })

  it("runScriptInSandbox terminates worker cleanly if postMessage throws synchronously", async () => {
    let terminated = false
    const outcome = await runScriptInSandbox({
      code: "1 + 1",
      workspace: {
        listFiles: async () => [],
        readText: async () => "",
        writeText: async (path: string, content: string) => ({ path, size: content.length }),
      },
      createWorker: () => ({
        onmessage: null,
        onerror: null,
        postMessage() {
          throw new Error("DataCloneError")
        },
        terminate() {
          terminated = true
        },
      }),
    })

    expect(terminated).toBe(true)
    expect(outcome.ok).toBe(false)
    expect(outcome.error?.message ?? "").toMatch(/DataCloneError/)
  })

  it("rememberPreview bounds cache with LRU eviction and revokes object URLs on clear", () => {
    const revoked: string[] = []
    const origRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
    try {
      clearAttachmentPreviews()
      for (let i = 0; i < 105; i++) {
        rememberPreview(`/tmp/img-${i}.png`, `blob:test-${i}`)
      }
      expect(sentPreview("/tmp/img-0.png")).toBeUndefined()
      expect(sentPreview("/tmp/img-104.png")).toBe("blob:test-104")
      expect(revoked).toContain("blob:test-0")
      clearAttachmentPreviews()
      expect(sentPreview("/tmp/img-104.png")).toBeUndefined()
      expect(revoked).toContain("blob:test-104")
    } finally {
      URL.revokeObjectURL = origRevoke
    }
  })

  it("threadMemory.setOpened caps retained entries", () => {
    threadMemory.reset()
    for (let i = 0; i < 1100; i++) {
      threadMemory.setOpened(`k-${i}`, true)
    }
    expect(threadMemory.opened.size).toBe(1000)
    expect(threadMemory.opened.has("k-0")).toBe(false)
    expect(threadMemory.opened.has("k-1099")).toBe(true)
    threadMemory.reset()
  })
})

describe("Batch B storm, auth-loop, and lifecycle fixes", () => {
  const baseSession: StoredAccountSession = {
    accountId: "https://aa.example.test::usr_1",
    serverUrl: "https://aa.example.test",
    authMode: "oidc",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    tokenEndpoint: "https://idp.example.test/oauth/token",
    oidcClientId: "client_1",
    oidcIssuer: "https://idp.example.test",
    expiresAt: Date.now() - 1000,
    user: {
      id: "usr_1",
      email: "a@example.test",
      display_name: "Alice",
      avatar: null,
      role: "member",
      created_at: "2026-01-01T00:00:00Z",
      plan: null,
      entitlements: {},
      active_context: null,
    },
    lastUsedAt: Date.now() - 1000,
  }

  it("refreshOidcSession throws SessionExpiredError on missing refresh token or 401/invalid_client", async () => {
    await expect(
      refreshOidcSession({ ...baseSession, refreshToken: null })
    ).rejects.toBeInstanceOf(SessionExpiredError)

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid_client" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    )
    vi.stubGlobal("fetch", fetchMock)
    try {
      await expect(refreshOidcSession(baseSession)).rejects.toBeInstanceOf(SessionExpiredError)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("refreshOidcSession preserves rotated refresh_token when /auth/me fails transiently", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "new-access",
            refresh_token: "new-rotated-refresh",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      // Transient 503 on /auth/me must not throw away the rotated refresh token.
      return new Response(JSON.stringify({ detail: "upstream busy" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)
    try {
      const next = await refreshOidcSession(baseSession)
      expect(next.accessToken).toBe("new-access")
      expect(next.refreshToken).toBe("new-rotated-refresh")
      expect(next.user.id).toBe("usr_1")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("untilAnswered honors AbortSignal and maxAttempts cap with backoff on DeadlineExceededError", async () => {
    let calls = 0
    await expect(
      untilAnswered(
        async () => {
          calls += 1
          throw new DeadlineExceededError("still running")
        },
        { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 }
      )
    ).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(calls).toBe(3)

    const abort = new AbortController()
    let calls2 = 0
    const pending = untilAnswered(
      async () => {
        calls2 += 1
        abort.abort()
        throw new DeadlineExceededError("still running")
      },
      { signal: abort.signal, maxAttempts: 10, baseDelayMs: 50 }
    )
    await expect(pending).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(calls2).toBe(1)
  })

  it("isFatalAttachError marks SessionExpiredError, UnauthenticatedError, and ControlApiError 401/403/404 as fatal", () => {
    expect(isFatalAttachError(new SessionExpiredError())).toBe(true)
    expect(isFatalAttachError(new UnauthenticatedError("expired"))).toBe(true)
    expect(isFatalAttachError(new ControlApiError(401, "unauthenticated", "unauthorized"))).toBe(true)
    expect(isFatalAttachError(new ControlApiError(403, "forbidden", "forbidden"))).toBe(true)
    expect(isFatalAttachError(new ControlApiError(404, "not_found", "missing"))).toBe(true)
    expect(isFatalAttachError(new ControlApiError(502, "bad_gateway", "bad gateway"))).toBe(false)
    expect(isFatalAttachError(new UnavailableError("transient", { retryable: true }))).toBe(false)
  })

  it("vault.updatePreferences serializes concurrent patches without losing sibling keys", async () => {
    await vault._resetForTests()
    await Promise.all([
      vault.updatePreferences({ defaultServerUrl: "https://one.example.test" }),
      vault.updatePreferences({ assistantPrimary: true }),
      vault.updatePreferences({ orchesEnabled: false }),
    ])
    const prefs = await vault.getPreferences()
    expect(prefs.defaultServerUrl).toBe("https://one.example.test")
    expect(prefs.assistantPrimary).toBe(true)
    expect(prefs.orchesEnabled).toBe(false)
    await vault._resetForTests()
  })

  it("ControlPlaneClient refreshes once on UnavailableError even with fresh token and closes mesh on connect failure", async () => {
    let issueCalls = 0
    let closedMeshes = 0
    let attempt = 0
    const client = new ControlPlaneClient(
      {
        serverUrl: "https://aa.example.test",
        getAccessToken: async () => "bearer-1",
        clientId: "cli_1",
      },
      {
        issueToken: async () => {
          issueCalls += 1
          return {
            tokens: [
              {
                router_id: "r1",
                router_url: "wss://router.example.test",
                token_id: `tok_${issueCalls}`,
                token: `mt_tok_${issueCalls}`,
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
              },
            ],
          }
        },
        createMesh: () => {
          const myAttempt = ++attempt
          return {
            async connect() {
              if (myAttempt === 1) throw new Error("ws failed")
            },
            async close() {
              closedMeshes += 1
            },
            async unary() {
              if (myAttempt === 2) {
                throw new UnavailableError("ws 1006 after router restart", { retryable: true })
              }
              return { devices: [] }
            },
          } as unknown as import("meshcall/web").Mesh
        },
      }
    )

    // First call fails during connect() -> must close the failed Mesh without leaking.
    await expect(client.listDevices()).rejects.toThrow("ws failed")
    expect(closedMeshes).toBe(1)

    // Second call connects (attempt 2), gets UnavailableError -> forces 1 token refresh & succeeds (attempt 3).
    const devices = await client.listDevices()
    expect(devices).toEqual([])
    expect(issueCalls).toBe(3)
    await client.close()
  })
})
