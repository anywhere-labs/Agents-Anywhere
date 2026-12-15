import { afterEach, describe, expect, it, vi } from "vitest"
import { ErrorCode, MeshCallError, MethodNotFoundError, UnauthenticatedError, UnavailableError, type Mesh } from "meshcall/web"

import { AapClientError, connectAapWeb } from "@/lib/aap/web-client"
import { completeOidcCallback, startOidcLogin } from "@/lib/auth/oidc"
import { ControlPlaneClient } from "@/lib/mesh/control-client"
import { DeviceTunnelManager, isUnsupportedSlotsMethodError } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import { emitNetworkWake, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import type { RouterTokenEntry } from "@/lib/types/v3"

function makeTokenEntry(token: string, expiresAtMs: number): RouterTokenEntry {
  return {
    router_id: "r1",
    router_url: "wss://router.example.test",
    token,
    token_id: `tid_${token}`,
    expires_at: new Date(expiresAtMs).toISOString(),
  }
}

describe("ControlPlaneClient token lifecycle & single-flight coalescing", () => {
  it("keeps live Mesh open past token TTL without closing it, and fetches fresh token on WS reconnect", async () => {
    let fakeNow = 1_000_000
    let issueCalls = 0
    let closeCalls = 0
    let unaryCalls = 0
    let capturedSource: (() => Promise<string>) | null = null

    const client = new ControlPlaneClient(
      {
        serverUrl: "https://control.example.test",
        getAccessToken: async () => "bearer_1",
        clientId: "cli_1",
      },
      {
        now: () => fakeNow,
        issueToken: async () => {
          issueCalls += 1
          // 4-hour TTL
          return { tokens: [makeTokenEntry(`mt_${issueCalls}`, fakeNow + 4 * 3600_000)] }
        },
        createMesh: (_url, tokenSource) => {
          capturedSource = tokenSource
          return {
            connect: async () => {
              await tokenSource()
            },
            unary: async () => {
              unaryCalls += 1
              return { devices: [] }
            },
            close: async () => {
              closeCalls += 1
            },
          } as unknown as Mesh
        },
      }
    )

    await client.listDevices()
    expect(issueCalls).toBe(1)
    expect(closeCalls).toBe(0)

    // Advance past the 4-hour token expiry while the WS Mesh is still live.
    fakeNow += 5 * 3600_000
    await client.listDevices()
    expect(unaryCalls).toBe(2)
    expect(closeCalls).toBe(0)
    expect(issueCalls).toBe(1)

    // When the underlying WS reconnects and invokes `tokenSource()` again, it fetches a brand-new token.
    const nextToken = await capturedSource!()
    expect(nextToken).toBe("mt_2")
    expect(issueCalls).toBe(2)

    await client.close()
  })

  it("coalesces concurrent 401 forceRefresh calls into one reconnect and renews expired proxy 1006 errors", async () => {
    let fakeNow = 2_000_000
    let issueCalls = 0
    let meshNumber = 0
    let closeCalls = 0

    const client = new ControlPlaneClient(
      {
        serverUrl: "https://control.example.test",
        getAccessToken: async () => "bearer_1",
        clientId: "cli_1",
      },
      {
        now: () => fakeNow,
        issueToken: async () => {
          issueCalls += 1
          await new Promise((r) => setTimeout(r, 10))
          return { tokens: [makeTokenEntry(`mt_${issueCalls}`, fakeNow + 300_000)] }
        },
        createMesh: (_url, tokenSource) => {
          const id = ++meshNumber
          return {
            connect: async () => {
              await tokenSource()
            },
            unary: async () => {
              if (id === 1) {
                throw new UnauthenticatedError("token expired", { details: { source: "router" } })
              }
              if (id === 2 && fakeNow > 2_500_000) {
                throw new UnavailableError("Connection was lost", { retryable: true })
              }
              return { devices: [{ id: `from_mesh_${id}` }] }
            },
            close: async () => {
              closeCalls += 1
            },
          } as unknown as Mesh
        },
      }
    )

    // Prime mesh #1 via a dummy connect then trigger two concurrent unary calls that both hit 401.
    const [a, b] = await Promise.all([client.listDevices(), client.listDevices()])
    expect(a[0]?.id).toBe("from_mesh_2")
    expect(b[0]?.id).toBe("from_mesh_2")
    // Initial issue (#1) + ONE coalesced refresh (#2) — NOT two clobbering refreshes!
    expect(issueCalls).toBe(2)
    expect(meshNumber).toBe(2)
    expect(closeCalls).toBe(1)

    // Advance past token expiry and simulate a reverse proxy turning WS 401 into 1006 UnavailableError.
    fakeNow = 3_000_000
    const afterProxy1006 = await client.listDevices()
    expect(afterProxy1006[0]?.id).toBe("from_mesh_3")
    expect(issueCalls).toBe(3)

    await client.close()
  })
})

describe("DeviceTunnelManager attachTerminal revocation and expired-tunnel eviction", () => {
  it("evicts expired tunnel when attachTerminal receives UnavailableError (proxy 1006)", async () => {
    let closed = false
    const fakeDuplex = {
      trailers: {},
      send: async () => undefined,
      closeSend: async () => undefined,
      cancel: async () => undefined,
      next: async () => {
        throw new UnavailableError("Connection was lost", { retryable: true })
      },
      return: async () => ({ done: true as const, value: undefined }),
      [Symbol.asyncIterator]() {
        return fakeDuplex
      },
    }
    const fakeMesh = {
      duplex: () => fakeDuplex,
      close: async () => {
        closed = true
      },
    }

    const manager = new DeviceTunnelManager("acct_1", null)
    const pool = (manager as unknown as { pool: Map<string, unknown> }).pool
    pool.set("dev_1", {
      deviceId: "dev_1",
      mode: "normal",
      tunnelId: "tun_1",
      expiresAtMs: Date.now() - 10_000,
      mesh: fakeMesh,
    })

    const duplex = await manager.attachTerminal(
      { id: "dev_1", mode_hint: "normal", presence: "online" },
      { id: "term_1", mode: "control", cols: 80, rows: 24 }
    )

    await expect(duplex.next()).rejects.toThrow(UnavailableError)
    expect(pool.has("dev_1")).toBe(false)
    expect(closed).toBe(true)
  })

  it("emits clientRevoked and throws PairingError(tunnel_revoked) when attachTerminal hits E2EE revocation", async () => {
    const revokedIds: string[] = []
    const fakeDuplex = {
      trailers: {},
      send: async () => undefined,
      closeSend: async () => undefined,
      cancel: async () => undefined,
      next: async () => {
        throw new UnauthenticatedError("client revoked", {
          details: { source: "server", reason: "client_revoked" },
        })
      },
      return: async () => ({ done: true as const, value: undefined }),
      [Symbol.asyncIterator]() {
        return fakeDuplex
      },
    }
    const fakeMesh = {
      duplex: () => fakeDuplex,
      close: async () => undefined,
    }

    const manager = new DeviceTunnelManager("acct_1", null)
    manager.onClientRevoked((id) => revokedIds.push(id))
    const pool = (manager as unknown as { pool: Map<string, unknown> }).pool
    pool.set("dev_enc", {
      deviceId: "dev_enc",
      mode: "encrypted",
      tunnelId: "tun_enc",
      expiresAtMs: Date.now() + 3600_000,
      mesh: fakeMesh,
      pinnedPub: "PUB_KEY",
    })

    const duplex = await manager.attachTerminal(
      { id: "dev_enc", mode_hint: "encrypted", presence: "online" },
      { id: "term_1", mode: "control", cols: 80, rows: 24 }
    )

    await expect(duplex.next()).rejects.toSatisfy(
      (err: unknown) => err instanceof PairingError && err.code === "tunnel_revoked"
    )
    expect(revokedIds).toEqual(["dev_enc"])
    expect(pool.has("dev_enc")).toBe(false)
  })
})

describe("OIDC PKCE localStorage persistence & TTL", () => {
  const origWindow = globalThis.window
  const origLocalStorage = globalThis.localStorage
  const origSessionStorage = globalThis.sessionStorage
  const origFetch = globalThis.fetch

  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true })
    Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true })
    Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true })
    globalThis.fetch = origFetch
  })

  function installMemoryStorages() {
    const local = new Map<string, string>()
    const session = new Map<string, string>()
    const wrap = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(),
    })
    Object.defineProperty(globalThis, "localStorage", { value: wrap(local), configurable: true, writable: true })
    Object.defineProperty(globalThis, "sessionStorage", { value: wrap(session), configurable: true, writable: true })
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "https://v3.agents-anywhere.com" },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => true,
      },
      configurable: true,
      writable: true,
    })
    return { local, session }
  }

  it("survives sessionStorage reset (Desktop reload) and expires after 15 minutes", async () => {
    const { local, session } = installMemoryStorages()
    const authUrl = await startOidcLogin({
      serverUrl: "https://v3.agents-anywhere.com",
      oidc: {
        issuer: "https://account.agents-anywhere.com",
        client_id: "aa-web",
        authorization_endpoint: "https://account.agents-anywhere.com/oauth/authorize",
        token_endpoint: "https://account.agents-anywhere.com/oauth/token",
        userinfo_endpoint: "https://account.agents-anywhere.com/oauth/userinfo",
        jwks_uri: "https://account.agents-anywhere.com/.well-known/jwks.json",
        end_session_endpoint: "https://account.agents-anywhere.com/oauth/logout",
        scopes: "openid profile email offline_access entitlements",
      },
      returnTo: "/settings",
    })
    const state = new URL(authUrl).searchParams.get("state")!
    expect(state).toBeTruthy()
    expect(local.has("aa.v3.oidc.pending")).toBe(true)

    // Simulate reload clearing sessionStorage.
    session.clear()

    // Expire the stored attempt by shifting createdAt > 15 minutes into the past.
    const stored = JSON.parse(local.get("aa.v3.oidc.pending")!) as Record<string, unknown>
    local.set("aa.v3.oidc.pending", JSON.stringify({ ...stored, createdAt: Date.now() - 16 * 60_000 }))
    await expect(completeOidcCallback({ code: "code_1", state })).rejects.toThrow(/expired/i)
    expect(local.has("aa.v3.oidc.pending")).toBe(false)

    // Fresh attempt succeeds even with empty sessionStorage.
    local.set("aa.v3.oidc.pending", JSON.stringify({ ...stored, createdAt: Date.now() }))
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({ access_token: "at_oidc", refresh_token: "rt_oidc", expires_in: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      return new Response(
        JSON.stringify({ id: "u_1", email: "a@b.test", display_name: "Alice" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    }) as unknown as typeof fetch

    const res = await completeOidcCallback({ code: "code_2", state })
    expect(res.returnTo).toBe("/settings")
    expect(res.session.accessToken).toBe("at_oidc")
    expect(local.has("aa.v3.oidc.pending")).toBe(false)
  })
})

describe("sleepAbortableWithWake", () => {
  it("resolves immediately on abort or emitNetworkWake", async () => {
    const ac = new AbortController()
    const abortPromise = sleepAbortableWithWake(30_000, ac.signal)
    ac.abort()
    expect(await abortPromise).toBe("aborted")

    const origWindow = globalThis.window
    const target = new EventTarget()
    Object.defineProperty(globalThis, "window", { value: target, configurable: true, writable: true })
    try {
      const wakePromise = sleepAbortableWithWake(30_000)
      emitNetworkWake()
      expect(await wakePromise).toBe("woken")
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true })
    }
  })
})

describe("legacy watch_slots / get_slots backward compatibility", () => {
  it("maps MeshCall METHOD_NOT_FOUND to AapClientError(unsupported_capability) and recognizes legacy internal Unknown method errors", async () => {
    const fakeRpc = {
      unary: async () => {
        throw new MethodNotFoundError("Unknown method aap.v1.Sessions.get_slots")
      },
      serverStream: () => ({
        async *[Symbol.asyncIterator]() {
          throw new MethodNotFoundError("Unknown method aap.v1.Sessions.watch_slots")
        },
        cancel: async () => undefined,
      }),
    }
    const aap = connectAapWeb(fakeRpc as unknown as Mesh, { instance: "dev_1" })
    await expect(aap.getSlots({ session_id: "dsh:s1" })).rejects.toMatchObject({
      name: "AapClientError",
      code: "unsupported_capability",
      meshCode: ErrorCode.METHOD_NOT_FOUND,
    })

    // Also match older Connector v3.0.0-beta.7 forwarding `internal` Unknown method errors from DSH v1.1.0.
    const legacyForwarded = new AapClientError("internal", "Unknown method aap.v1.Sessions.watch_slots", {
      meshCode: ErrorCode.INTERNAL,
    })
    expect(isUnsupportedSlotsMethodError(legacyForwarded)).toBe(true)
    expect(
      isUnsupportedSlotsMethodError(
        new MeshCallError(ErrorCode.INTERNAL, "Unknown method aap.v1.Sessions.watch_slots")
      )
    ).toBe(true)
    expect(isUnsupportedSlotsMethodError(new AapClientError("internal", "network reset"))).toBe(false)
  })

  it("watchSessionSlots waits peacefully until abort on unsupported watch_slots instead of triggering premature EOF reconnect loop", async () => {
    const fakeMesh = {
      serverStream: () => ({
        async *[Symbol.asyncIterator]() {
          throw new MeshCallError(ErrorCode.INTERNAL, "Unknown method aap.v1.Sessions.watch_slots", {
            details: { aap_code: "internal" },
          })
        },
        cancel: async () => undefined,
      }),
      close: async () => undefined,
    } as unknown as Mesh

    const manager = new DeviceTunnelManager("acct_1", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("dev_dsh", {
      deviceId: "dev_dsh",
      mode: "normal",
      tunnelId: "tun_dsh",
      expiresAtMs: Date.now() + 60_000,
      mesh: fakeMesh,
    })

    const ac = new AbortController()
    const iter = manager
      .watchSessionSlots({ id: "dev_dsh", mode_hint: "normal", presence: "online" }, "dsh:s1", ["document"], ac.signal)
      [Symbol.asyncIterator]()

    const nextPromise = iter.next()
    const raced = await Promise.race([
      nextPromise.then((res) => ({ kind: "settled" as const, res })),
      new Promise<{ kind: "still_open" }>((resolve) => setTimeout(() => resolve({ kind: "still_open" }), 50)),
    ])
    expect(raced.kind).toBe("still_open")

    ac.abort()
    const afterAbort = await nextPromise
    expect(afterAbort.done).toBe(true)
  })
})
