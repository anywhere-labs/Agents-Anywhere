import { afterEach, describe, expect, it, vi } from "vitest"
import { ErrorCode, MeshCallError, MethodNotFoundError, PermissionDeniedError, UnauthenticatedError, UnavailableError, type Mesh } from "meshcall/web"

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

  it("refreshes router token at most once per cached token on router PermissionDeniedError (unary & stream) and skips server-sourced denials", async () => {
    const fakeNow = 4_000_000
    let issueCalls = 0
    let meshNumber = 0
    let behavior: "upgrade_once" | "always_router_denied" | "server_denied" = "upgrade_once"

    const client = new ControlPlaneClient(
      {
        serverUrl: "https://control.example.test",
        getAccessToken: async () => "bearer_1",
        clientId: "cli_perm",
      },
      {
        now: () => fakeNow,
        issueToken: async () => {
          issueCalls += 1
          return { tokens: [makeTokenEntry(`mt_perm_${issueCalls}`, fakeNow + 3600_000)] }
        },
        createMesh: (_url, tokenSource) => {
          const id = ++meshNumber
          return {
            connect: async () => {
              await tokenSource()
            },
            unary: async () => {
              if (behavior === "server_denied") {
                throw new PermissionDeniedError("not room owner", { details: { source: "server" } })
              }
              if (behavior === "always_router_denied") {
                throw new PermissionDeniedError("scope missing", { details: { source: "router" } })
              }
              if (id === 1) {
                throw new PermissionDeniedError("aa.chat.v1.Chat scope missing", {
                  details: { source: "router" },
                })
              }
              return { devices: [{ id: `upgraded_mesh_${id}` }] }
            },
            serverStream: () => {
              async function* gen() {
                if (behavior === "always_router_denied") {
                  throw new PermissionDeniedError("stream scope missing", { details: { source: "router" } })
                }
                if (id === 2) {
                  throw new PermissionDeniedError("stream scope missing", { details: { source: "router" } })
                }
                yield { type: "snapshot", devices: [] }
              }
              return gen()
            },
            close: async () => undefined,
          } as unknown as Mesh
        },
      }
    )

    // 1. Unary call hits router PermissionDeniedError on mesh #1 -> refreshes once to mesh #2 & succeeds!
    const devs = await client.listDevices()
    expect(devs[0]?.id).toBe("upgraded_mesh_2")
    expect(issueCalls).toBe(2)

    // 2. Stream hits router PermissionDeniedError before first item on mesh #2 -> refreshes once to mesh #3 & yields!
    const items: unknown[] = []
    for await (const ev of client.watchDevices()) {
      items.push(ev)
      break
    }
    expect(items.length).toBe(1)
    expect(issueCalls).toBe(3)

    // 3. Server-sourced PermissionDeniedError does NOT trigger any token refresh!
    behavior = "server_denied"
    await expect(client.listDevices()).rejects.toBeInstanceOf(PermissionDeniedError)
    expect(issueCalls).toBe(3)

    // 4. Persistent router PermissionDeniedError refreshes ONCE and then surfaces the error without looping!
    behavior = "always_router_denied"
    await expect(client.listDevices()).rejects.toBeInstanceOf(PermissionDeniedError)
    expect(issueCalls).toBe(4)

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

describe("DeviceTunnelManager safe tunnel-refresh retry rules (P1-7)", () => {
  const device = { id: "dev_p1_7", name: "Mac", mode_hint: "normal" as const, presence: "online" as const }

  function installRefreshedLocalProvider(
    freshMesh: Record<string, unknown>,
    onRefresh: () => void
  ): {
    manager: DeviceTunnelManager
    pool: Map<string, unknown>
  } {
    const manager = new DeviceTunnelManager("acct_1", null)
    const pool = (manager as unknown as { pool: Map<string, unknown> }).pool
    // Stub openTunnelForDevice(device, true, failedPooled) to simulate opening a fresh tunnel #2
    // without dialing a real WebSocket while exercising the real `withRefresh` + `device-api` + generated client path.
    const origOpen = (
      manager as unknown as {
        openTunnelForDevice: (d: unknown, force?: boolean, failed?: unknown) => Promise<unknown>
      }
    ).openTunnelForDevice.bind(manager)
    ;(
      manager as unknown as {
        openTunnelForDevice: (d: unknown, force?: boolean, failed?: unknown) => Promise<unknown>
      }
    ).openTunnelForDevice = async (d, force, failed) => {
      if (force) {
        onRefresh()
        const fresh = {
          deviceId: device.id,
          mode: "normal",
          tunnelId: "tun_fresh_2",
          expiresAtMs: Date.now() + 3600_000,
          mesh: freshMesh,
        }
        pool.set(device.id, fresh)
        return fresh
      }
      return origOpen(d, force, failed)
    }
    return { manager, pool }
  }

  it("never replays Terminals.create after dispatch when remaining TTL <= 5s and first reply drops", async () => {
    const createInvocations: Array<{ tunnel: string; request: unknown }> = []
    let refreshedCount = 0
    let staleClosed = false

    const makeTerminalPayload = (id: string) => ({
      id,
      title: "Shell",
      cwd: "/repo",
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      mode: "pty",
      owner: "user",
      status: "running",
      created_at: "2026-12-21T00:00:00Z",
      seq: 1,
    })

    const freshMesh = {
      unary: async (_service: string, method: string, request: unknown) => {
        if (method === "create") {
          createInvocations.push({ tunnel: "fresh", request })
          return makeTerminalPayload("term_dup")
        }
        throw new Error(`unexpected fresh call: ${method}`)
      },
      close: async () => undefined,
    }

    const { manager, pool } = installRefreshedLocalProvider(freshMesh, () => {
      refreshedCount += 1
    })

    const staleMesh = {
      unary: async (service: string, method: string, request: unknown) => {
        if (service === "aa.v3.Terminals" && method === "create") {
          // Server executes side-effecting process spawn, then network drops the reply.
          createInvocations.push({ tunnel: "stale", request })
          throw new UnavailableError("Connection was lost", { retryable: true })
        }
        throw new Error(`unexpected stale call: ${service}.${method}`)
      },
      close: async () => {
        staleClosed = true
      },
    }
    pool.set(device.id, {
      deviceId: device.id,
      mode: "normal",
      tunnelId: "tun_expiring_1",
      expiresAtMs: Date.now() + 5_000,
      mesh: staleMesh,
    })

    await expect(
      manager.createTerminal(device, { shell: "/bin/sh", args: ["-c", "echo once"], cwd: "/repo" })
    ).rejects.toThrow(UnavailableError)

    expect(createInvocations).toHaveLength(1)
    expect(createInvocations[0]?.tunnel).toBe("stale")
    expect(refreshedCount).toBe(0)
    expect(pool.has(device.id)).toBe(false)
    expect(staleClosed).toBe(true)
  })

  it("never replays Device.fs_write after dispatch when remaining TTL <= 5s and reply drops", async () => {
    let writeCount = 0
    let refreshedCount = 0

    const freshMesh = {
      unary: async () => {
        writeCount += 1
        return { path: "/repo/a.txt", size_bytes: 2, mtime: "2026-12-21T00:00:00Z", sha256: "abc" }
      },
      close: async () => undefined,
    }
    const { manager, pool } = installRefreshedLocalProvider(freshMesh, () => {
      refreshedCount += 1
    })

    pool.set(device.id, {
      deviceId: device.id,
      mode: "normal",
      tunnelId: "tun_expiring_write",
      expiresAtMs: Date.now() + 4_000,
      mesh: {
        unary: async () => {
          writeCount += 1
          throw new UnavailableError("Connection was lost", { retryable: true })
        },
        close: async () => undefined,
      },
    })

    await expect(manager.writeFile(device, "/repo/a.txt", "hi")).rejects.toThrow(UnavailableError)
    expect(writeCount).toBe(1)
    expect(refreshedCount).toBe(0)
    expect(pool.has(device.id)).toBe(false)
  })

  it("allows Terminals.create to refresh and retry when failed BEFORE dispatch (HTTP 401 handshake refusal)", async () => {
    let staleAttempts = 0
    let freshAttempts = 0
    let refreshedCount = 0

    const freshMesh = {
      unary: async (_service: string, method: string) => {
        if (method === "create") {
          freshAttempts += 1
          return {
            id: "term_ok",
            title: "Shell",
            cwd: "/repo",
            shell: "/bin/sh",
            cols: 80,
            rows: 24,
            mode: "pty",
            owner: "user",
            status: "running",
            created_at: "2026-12-21T00:00:00Z",
            seq: 1,
          }
        }
        throw new Error(`unexpected ${method}`)
      },
      close: async () => undefined,
    }
    const { manager, pool } = installRefreshedLocalProvider(freshMesh, () => {
      refreshedCount += 1
    })

    pool.set(device.id, {
      deviceId: device.id,
      mode: "normal",
      tunnelId: "tun_401",
      expiresAtMs: Date.now() + 5_000,
      mesh: {
        unary: async () => {
          staleAttempts += 1
          throw new UnauthenticatedError("The Router refused the credentials (HTTP 401)", {
            details: { source: "router" },
          })
        },
        close: async () => undefined,
      },
    })

    const created = await manager.createTerminal(device, { cwd: "/repo" })
    expect(created.id).toBe("term_ok")
    expect(staleAttempts).toBe(1)
    expect(freshAttempts).toBe(1)
    expect(refreshedCount).toBe(1)
  })

  it("still refreshes and retries read-only RPCs (Terminals.list, Device.info) when remaining TTL <= 5s", async () => {
    let listAttempts = 0
    let refreshedCount = 0

    const freshMesh = {
      unary: async (_service: string, method: string) => {
        if (method === "list") {
          listAttempts += 1
          return { terminals: [] }
        }
        throw new Error(`unexpected ${method}`)
      },
      close: async () => undefined,
    }
    const { manager, pool } = installRefreshedLocalProvider(freshMesh, () => {
      refreshedCount += 1
    })

    pool.set(device.id, {
      deviceId: device.id,
      mode: "normal",
      tunnelId: "tun_expiring_read",
      expiresAtMs: Date.now() + 5_000,
      mesh: {
        unary: async () => {
          listAttempts += 1
          throw new UnavailableError("Connection was lost", { retryable: true })
        },
        close: async () => undefined,
      },
    })

    const res = await manager.listTerminals(device)
    expect(res.terminals).toEqual([])
    expect(listAttempts).toBe(2)
    expect(refreshedCount).toBe(1)
  })

  it("preserves a fixed client_request_id across tunnel-refresh retries on createSession", async () => {
    const seenRequestIds: string[] = []
    let refreshedCount = 0

    const sessionPayload = {
      id: "claude:s1",
      agent: { id: "claude", title: "Claude Code" },
      title: "New",
      cwd: "/repo",
      status: "running",
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
      capabilities: {},
      selections: [],
      commands: [],
      actions: [],
      ext: {},
    }

    const freshMesh = {
      unary: async (_service: string, _method: string, request: Record<string, unknown>) => {
        seenRequestIds.push(String(request.client_request_id))
        return { session: sessionPayload }
      },
      close: async () => undefined,
    }
    const { manager, pool } = installRefreshedLocalProvider(freshMesh, () => {
      refreshedCount += 1
    })

    pool.set(device.id, {
      deviceId: device.id,
      mode: "normal",
      tunnelId: "tun_expiring_create_session",
      expiresAtMs: Date.now() + 5_000,
      mesh: {
        unary: async (_service: string, _method: string, request: Record<string, unknown>) => {
          seenRequestIds.push(String(request.client_request_id))
          throw new UnavailableError("Connection was lost", { retryable: true })
        },
        close: async () => undefined,
      },
    })

    const created = await manager.createSession(device, {
      agent: "claude",
      cwd: "/repo",
      initial_send: { client_msg_id: "cmsg_fixed_1", content: "hi" },
    })
    expect(created.id).toBe("claude:s1")
    expect(refreshedCount).toBe(1)
    expect(seenRequestIds).toHaveLength(2)
    expect(seenRequestIds[0]).toBe(seenRequestIds[1])
    expect(seenRequestIds[0]).toMatch(/^req_/)
  })
})
