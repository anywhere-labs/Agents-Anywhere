// @vitest-environment happy-dom
/**
 * Behavioral & React 19 DOM regression suite for the Phase 3 4-layer Cordis Workbench domain stack:
 *   hostEnv → authDomain → topologyDomain → connectionDomain (per-account Fiber + per-device RPC
 *   sub-Contexts via `lib/generated/cordis.ts` + `meshcall/cordis/web`) → projectionDomain.
 */

import { act, createElement, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { CallOptions, MeshCallRpc, RpcStream } from "meshcall/web"
import {
  buildDeviceRouteTable,
  createWebKernel,
  createWorkbenchDomainStores,
  mountDeviceRpcScope,
  WebKernelProvider,
  WorkbenchDomainPlugin,
  type AuthDomainSnapshot,
  type WebKernel,
} from "@/lib/kernel"
import type { LanRelayedPeerInfo } from "@/lib/mesh/device-tunnel"
import type { TunnelRpcHost } from "@/lib/mesh/tunnel/types"
import type { DesktopBridge, DesktopStateSnapshot, LanPeerInfo } from "@/lib/platform/desktop"
import { DEFAULT_PREFERENCES, type StoredAccountSession } from "@/lib/storage/idb"
import {
  useWorkbenchDomains,
  type WorkbenchDomainsHandle,
} from "@/lib/state/use-workbench-domains"
import {
  useAuthSlice,
  useProjectionSlice,
  WorkbenchDomainStoresContext,
} from "@/lib/state/workbench-context"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = []
const mountedKernels: WebKernel[] = []

afterEach(async () => {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop()!
    await act(async () => {
      item.root.unmount()
    })
    item.container.remove()
  }
  while (mountedKernels.length > 0) {
    await mountedKernels.pop()!.dispose()
  }
})

function makeAccount(id: string, email = `${id}@example.com`): StoredAccountSession {
  return {
    accountId: `https://control.test::${id}`,
    serverUrl: "https://control.test",
    authMode: "local",
    accessToken: `tok-${id}`,
    refreshToken: `ref-${id}`,
    expiresAt: Date.now() + 3600_000,
    user: {
      id,
      email,
      display_name: `User ${id}`,
      avatar: null,
      role: "user",
      created_at: "2026-01-01T00:00:00Z",
      plan: null,
      entitlements: {},
      active_context: null,
    },
    lastUsedAt: Date.now(),
  }
}

function makeDevice(id: string, overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id,
    name: `Device ${id}`,
    color: null,
    platform: "macos",
    connector_version: "3.0.1",
    mode_hint: "normal",
    presence: "online",
    created_at: "2026-01-01T00:00:00Z",
    last_seen_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

function makeSession(deviceId: string, id: string): SessionSummary {
  return {
    id,
    device_id: deviceId,
    agent: "codex",
    title: `Session ${id}`,
    cwd: "/workspace",
    state: "idle",
    updated_at: "2026-01-01T00:00:00Z",
    unread: false,
    pinned: false,
    archived: false,
  }
}

describe("Phase 3 — 4-layer Cordis Workbench domain slice", () => {
  it("Topology route table enforces strict anti-detour precedence (local > cloud > direct LAN > 1-hop relayed)", () => {
    const localDevice = makeDevice("dev-local", { name: "My Mac Local", is_local: true, mode_hint: "normal" })
    const cloudDevices: DeviceRecord[] = [
      makeDevice("dev-local", { name: "Stale Cloud Name", mode_hint: "encrypted" }),
      makeDevice("dev-cloud-host", { name: "Office Box", presence: "online" }),
    ]
    const lanPeers: LanPeerInfo[] = [
      {
        peer_device_id: "dev-local",
        name: "Dup Local Over LAN",
        status: "online",
        added_at: "2026-01-01T00:00:00Z",
        e2e_public_key: "pk-dup",
        allow_relay: true,
        cloud_device_id: "dev-local",
      } as LanPeerInfo,
      {
        peer_device_id: "dev-lan-direct",
        name: "Studio Mac",
        status: "online",
        added_at: "2026-01-01T00:00:00Z",
        e2e_public_key: "pk-lan",
        allow_relay: true,
      } as LanPeerInfo,
    ]
    const relayedByHost: Record<string, LanRelayedPeerInfo[]> = {
      "dev-cloud-host": [
        {
          peer_device_id: "dev-lan-direct",
          name: "Dup Direct LAN Via Relay",
          status: "online",
          platform: "macos",
          allow_relay: true,
          relay_host_device_id: "dev-cloud-host",
          relay_host_name: "Office Box",
        },
        {
          peer_device_id: "dev-relayed-blocked",
          name: "No Relay Peer",
          status: "online",
          platform: "linux",
          allow_relay: false,
          relay_host_device_id: "dev-cloud-host",
          relay_host_name: "Office Box",
        },
        {
          peer_device_id: "dev-relayed-ok",
          name: "Lab GPU",
          status: "online",
          platform: "linux",
          allow_relay: true,
          relay_host_device_id: "dev-cloud-host",
          relay_host_name: "Office Box",
        },
      ],
    }

    const { devices, routeTable } = buildDeviceRouteTable({
      localDevice,
      hasLocalStatus: true,
      cloudDevices,
      lanPeers,
      cloudRelayedPeersByHost: relayedByHost,
    })

    // Sorted alphabetically by device name ("Lab GPU" < "My Mac Local" < "Office Box" < "Studio Mac")
    // with duplicates & allow_relay=false stripped before sort.
    expect(devices.map((d) => d.id)).toEqual([
      "dev-relayed-ok",
      "dev-local",
      "dev-cloud-host",
      "dev-lan-direct",
    ])
    expect(routeTable["dev-local"]?.routeKind).toBe("local")
    expect(routeTable["dev-local"]?.device.name).toBe("My Mac Local")
    expect(routeTable["dev-cloud-host"]?.routeKind).toBe("cloud")
    expect(routeTable["dev-lan-direct"]?.routeKind).toBe("lan_direct")
    expect(routeTable["dev-relayed-ok"]?.routeKind).toBe("lan_relayed")
    expect(routeTable["dev-relayed-ok"]?.relayHostId).toBe("dev-cloud-host")
    expect(routeTable["dev-relayed-blocked"]).toBeUndefined()
  })

  it("ConnectionDomainService mounts a per-account Cordis Fiber + per-device RPC sub-Contexts and atomically disposes them on account switch/sign-out", async () => {
    const stores = createWorkbenchDomainStores()
    const scopeCleanups = vi.fn()
    const kernel = createWebKernel({ mode: "web" })
    mountedKernels.push(kernel)
    await kernel.ready
    await kernel.usePlugin(WorkbenchDomainPlugin, {
      stores,
      skipInitialAuthHydration: true,
      onScopeCleanup: scopeCleanups,
    })

    const connection = kernel.ctx.get("connectionDomain")!
    const projection = kernel.ctx.get("projectionDomain")!
    const acctA = makeAccount("alice")
    const acctB = makeAccount("bob")

    // Activate Account A and let Cordis transition the per-account child Fiber to ACTIVE.
    stores.auth.patch({
      ready: true,
      clientIdentity: {
        clientId: "client-1",
        publicKey: "pub",
        privateKey: "priv",
        createdAt: "2026-01-01T00:00:00Z",
      },
      accounts: [acctA, acctB],
      allAccounts: [acctA, acctB],
      activeAccountId: acctA.accountId,
      activeAccount: acctA,
      preferences: DEFAULT_PREFERENCES,
    })
    const fiberA = connection.getActiveAccountFiber()
    expect(fiberA).not.toBeNull()
    await fiberA
    expect(fiberA!.isLive).toBe(true)
    expect(fiberA!.ctx.fiber.signal.aborted).toBe(false)
    expect(stores.connection.getSnapshot().accountId).toBe(acctA.accountId)

    // Mount two isolated per-device Cordis RPC sub-Contexts (`lib/generated/cordis.ts` + `meshcall/cordis/web`).
    const dev1 = makeDevice("dev-1")
    const dev2 = makeDevice("dev-2")
    const ctx1 = await connection.ensureDeviceRpcScope(dev1)
    const ctx2 = await connection.ensureDeviceRpcScope(dev2)
    expect(ctx1).not.toBeNull()
    expect(ctx2).not.toBeNull()
    expect(ctx1!.get("rpc:device")).toBeDefined()
    expect(ctx1!.get("rpc:agents")).toBeDefined()
    expect(ctx2!.get("rpc:device")).toBeDefined()
    expect(ctx1!.get("rpc:device")).not.toBe(ctx2!.get("rpc:device"))
    expect(stores.connection.getSnapshot().activeDeviceRpcIds).toEqual(["dev-1", "dev-2"])

    // Disposing only dev-1 leaves dev-2 live.
    await connection.disposeDeviceRpcScope("dev-1")
    expect(ctx1!.fiber.isLive).toBe(false)
    expect(ctx2!.fiber.isLive).toBe(true)
    expect(stores.connection.getSnapshot().activeDeviceRpcIds).toEqual(["dev-2"])

    // Seed projection data under Account A.
    projection.prependLocalSession(makeSession("dev-2", "sess-alice-1"))
    expect(stores.projection.getSnapshot().sessions).toHaveLength(1)

    // Switch to Account B: Account A Fiber + remaining child device RPC sub-Context MUST dispose atomically!
    stores.auth.patch({
      activeAccountId: acctB.accountId,
      activeAccount: acctB,
      authEpoch: stores.auth.getSnapshot().authEpoch + 1,
    })
    const fiberB = connection.getActiveAccountFiber()
    expect(fiberB).not.toBeNull()
    await fiberB
    await Promise.resolve()

    expect(fiberA!.ctx.fiber.signal.aborted).toBe(true)
    expect(ctx2!.fiber.isLive).toBe(false)
    expect(scopeCleanups).toHaveBeenCalledTimes(1)
    expect(stores.connection.getSnapshot().accountId).toBe(acctB.accountId)
    expect(stores.connection.getSnapshot().activeDeviceRpcIds).toEqual([])

    // Sign out completely: Account B Fiber disposes and projections clear to 0.
    stores.auth.patch({
      accounts: [],
      allAccounts: [],
      activeAccountId: null,
      activeAccount: null,
      authEpoch: stores.auth.getSnapshot().authEpoch + 1,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(fiberB!.ctx.fiber.signal.aborted).toBe(true)
    expect(stores.connection.getSnapshot().tunnelManager).toBeNull()
    expect(stores.projection.getSnapshot().sessions).toHaveLength(0)
    expect(scopeCleanups).toHaveBeenCalledTimes(2)
  })

  it("mountDeviceRpcScope routes generated rpc:device unary & server-stream calls through TunnelRpcHost and cancels streams on dispose", async () => {
    const kernel = createWebKernel({ mode: "web" })
    mountedKernels.push(kernel)
    await kernel.ready

    const unaryCalls: Array<{ service: string; method: string; instance?: string }> = []
    let streamAborted = false
    const fakeMesh: MeshCallRpc = {
      async unary<Req, Res>(service: string, method: string, _req: Req, options?: CallOptions): Promise<Res> {
        unaryCalls.push({ service, method, instance: options?.instance })
        return { projects: [] } as unknown as Res
      },
      serverStream<Req, Item>(_service: string, _method: string, _req: Req, options?: CallOptions): RpcStream<Item> {
        const signal = options?.signal
        const stream: RpcStream<Item> = {
          trailers: {},
          async next() {
            if (signal?.aborted) {
              streamAborted = true
              return { done: true, value: undefined }
            }
            return await new Promise<IteratorResult<Item>>((resolve) => {
              signal?.addEventListener(
                "abort",
                () => {
                  streamAborted = true
                  resolve({ done: true, value: undefined })
                },
                { once: true },
              )
            })
          },
          async return() {
            streamAborted = true
            return { done: true, value: undefined }
          },
          async throw(err) {
            throw err
          },
          async cancel() {
            streamAborted = true
          },
          [Symbol.asyncIterator]() {
            return this
          },
        }
        return stream
      },
      async clientStream() {
        throw new Error("unused")
      },
      withOptions() {
        return fakeMesh
      },
    }

    const rpcHost: TunnelRpcHost = {
      withRefresh: (_dev, fn) => fn(fakeMesh),
      streamWithRefresh: async function* <T>(_dev: unknown, open: (mesh: MeshCallRpc) => AsyncIterable<T>) {
        yield* open(fakeMesh)
      },
      openRawTunnel: async () => {
        throw new Error("unused")
      },
      sessionBridges: new Map(),
      bridgeKey: (d, s) => `${d}::${s}`,
    }

    const scope = await mountDeviceRpcScope(kernel.ctx, rpcHost, makeDevice("dev-rpc-42"))
    const rpcDevice = scope.ctx.get("rpc:device")!
    await rpcDevice.list_projects(true)
    expect(unaryCalls).toEqual([
      { service: "aa.v3.Device", method: "list_projects", instance: "dev-rpc-42" },
    ])

    const watchIter = rpcDevice.watch({})
    const nextPromise = watchIter.next()
    await scope.dispose()
    const ended = await nextPromise
    expect(ended.done).toBe(true)
    expect(streamAborted).toBe(true)
    expect(scope.fiber.isLive).toBe(false)
  })

  it("TopologyDomainService & AuthDomainService reactively bind DesktopBridge via ctx.hostEnv and clean up IPC listeners on dispose", async () => {
    let stateListener: ((snap: DesktopStateSnapshot) => void) | null = null
    let localListener: ((conn: DesktopStateSnapshot["localConnection"]) => void) | null = null
    const unsubState = vi.fn(() => {
      stateListener = null
    })
    const unsubLocal = vi.fn(() => {
      localListener = null
    })
    const getAccessToken = vi.fn(async () => ({ access_token: "desktop-sso-jwt-123" }))

    const initialSnap: DesktopStateSnapshot = {
      status: {
        logged_in: true,
        server_url: "https://alpha.agents-anywhere.com/api/control",
        device_name: "Studio M4",
        connector_version: "3.0.1",
        mode: "normal",
        user: { id: "u-desktop", email: "dev@anywhere.test", name: "Studio Dev" },
      },
      localConnection: {
        deviceId: "dev-m4",
        wsUrl: "ws://127.0.0.1:19999",
        token: "local-tok",
      },
    } as unknown as DesktopStateSnapshot

    const mockBridge = {
      platform: "darwin",
      version: "3.0.1",
      connector: {
        getState: vi.fn(async () => initialSnap),
        onState: vi.fn((cb: (s: DesktopStateSnapshot) => void) => {
          stateListener = cb
          return unsubState
        }),
        onLocalConnection: vi.fn((cb: (c: DesktopStateSnapshot["localConnection"]) => void) => {
          localListener = cb
          return unsubLocal
        }),
        refreshLocalConnection: vi.fn(async () => initialSnap.localConnection),
      },
      auth: {
        getAccessToken,
        logout: vi.fn(async () => undefined),
      },
    } as unknown as DesktopBridge

    const stores = createWorkbenchDomainStores()
    const kernel = createWebKernel({ mode: "web" })
    mountedKernels.push(kernel)
    await kernel.ready
    await kernel.usePlugin(WorkbenchDomainPlugin, { stores, skipInitialAuthHydration: true })

    // Upgrade hostEnv post-hydration (matching real Electron Desktop flow).
    kernel.syncHostEnv(mockBridge)
    await new Promise((r) => setTimeout(r, 0))

    expect(stores.topology.getSnapshot().localDevice?.id).toBe("dev-m4")
    expect(stores.topology.getSnapshot().routeTable["dev-m4"]?.routeKind).toBe("local")
    expect(stores.auth.getSnapshot().desktopSsoAccount?.authMode).toBe("desktop_sso")
    expect(stores.auth.getSnapshot().activeAccount?.user.email).toBe("dev@anywhere.test")

    const token = await kernel.ctx.get("authDomain")!.getFreshAccessToken()
    expect(token).toBe("desktop-sso-jwt-123")
    expect(getAccessToken).toHaveBeenCalledWith(60)
    expect(stateListener).not.toBeNull()
    expect(localListener).not.toBeNull()

    await kernel.dispose()
    expect(unsubState).toHaveBeenCalledTimes(1)
    expect(unsubLocal).toHaveBeenCalledTimes(1)
  })

  it("React 19 useAuthSlice / useProjectionSlice re-render ONLY subscribers whose selected slice changed", async () => {
    const stores = createWorkbenchDomainStores()
    const authRenders = vi.fn()
    const projRenders = vi.fn()

    function AuthBadge() {
      const accountId = useAuthSlice((s: AuthDomainSnapshot) => s.activeAccountId)
      authRenders(accountId)
      return createElement("span", { "data-testid": "auth" }, accountId ?? "none")
    }

    function SessionCounter() {
      const count = useProjectionSlice((s) => s.sessions.length)
      projRenders(count)
      return createElement("span", { "data-testid": "sessions" }, String(count))
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    mountedRoots.push({ root, container })

    await act(async () => {
      root.render(
        createElement(
          WorkbenchDomainStoresContext.Provider,
          { value: stores },
          createElement(AuthBadge),
          createElement(SessionCounter),
        ),
      )
    })

    expect(authRenders).toHaveBeenCalledTimes(1)
    expect(projRenders).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="sessions"]')?.textContent).toBe("0")

    // Mutate projection store only → AuthBadge MUST NOT re-render!
    await act(async () => {
      stores.projection.patch({
        sessions: [makeSession("dev-1", "s-1"), makeSession("dev-1", "s-2")],
      })
    })

    expect(projRenders).toHaveBeenCalledTimes(2)
    expect(authRenders).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="sessions"]')?.textContent).toBe("2")
  })

  it("React 19 <StrictMode> useWorkbenchDomains survives mount→unmount→remount without racing ctx, preserves refreshDesktopStateHook, and disposes old accountFiber on account switch", async () => {
    const getState = vi.fn(
      async (): Promise<DesktopStateSnapshot> =>
        ({
          status: {
            logged_in: true,
            server_url: "https://alpha.agents-anywhere.com/api/control",
            device_name: "StrictMode Mac",
            connector_version: "3.0.1",
            mode: "normal",
            user: { id: "u-strict", email: "strict@anywhere.test", name: "Strict User" },
          },
          localConnection: { deviceId: "dev-strict", wsUrl: "ws://127.0.0.1:19998", token: "tok" },
        }) as unknown as DesktopStateSnapshot,
    )
    const mockBridge = {
      platform: "darwin",
      version: "3.0.1",
      connector: {
        getState,
        onState: vi.fn(() => () => undefined),
        onLocalConnection: vi.fn(() => () => undefined),
        refreshLocalConnection: vi.fn(async () => null),
      },
      auth: {
        // Trigger a 401 expiry to verify AuthDomainService still holds TopologyDomainService's refresh hook!
        getAccessToken: vi.fn(async () => {
          throw new Error("401 session expired")
        }),
        logout: vi.fn(async () => undefined),
      },
    } as unknown as DesktopBridge

    const win = window as unknown as { aaDesktop?: DesktopBridge }
    const prevDesktop = win.aaDesktop
    win.aaDesktop = mockBridge

    let latestHandle: WorkbenchDomainsHandle | null = null
    function Harness() {
      latestHandle = useWorkbenchDomains({ skipInitialAuthHydration: true })
      return createElement("div", { "data-ready": String(latestHandle.servicesReady) })
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    mountedRoots.push({ root, container })

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <WebKernelProvider mode="web">
              <Harness />
            </WebKernelProvider>
          </StrictMode>,
        )
      })
      // Let deferred StrictMode timers & async plugin mounts settle completely.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })

      expect(latestHandle).not.toBeNull()
      const svcs = await latestHandle!.awaitServices()
      expect(svcs.auth).toBeDefined()
      expect(svcs.topology).toBeDefined()
      expect(svcs.connection).toBeDefined()
      expect(svcs.projection).toBeDefined()

      // Reference-checked disposer guard: disposing stale hook #1 must NEVER clear active hook #2.
      const staleHook = vi.fn(async () => undefined)
      const freshHook = vi.fn(async () => undefined)
      const clearStale = svcs.auth.setRefreshDesktopStateHook(staleHook)
      const clearFresh = svcs.auth.setRefreshDesktopStateHook(freshHook)
      clearStale() // Must be a no-op since freshHook replaced staleHook!
      // Restore TopologyDomainService's hook cleanly and verify calling getFreshAccessToken on 401 triggers getState().
      const restoreTopo = svcs.auth.setRefreshDesktopStateHook(() => svcs.topology.refreshDesktopState())
      clearFresh() // Also a no-op because restoreTopo replaced freshHook!
      const callsBefore = getState.mock.calls.length
      await expect(svcs.auth.getFreshAccessToken()).rejects.toThrow(/401|expired/i)
      await new Promise((r) => setTimeout(r, 10))
      expect(getState.mock.calls.length).toBeGreaterThan(callsBefore)
      restoreTopo()

      // Account switch under StrictMode: old accountFiber must become isLive === false & signal.aborted === true.
      const acctA = makeAccount("strict-a")
      const acctB = makeAccount("strict-b")
      latestHandle!.stores.auth.patch({
        ready: true,
        clientIdentity: {
          clientId: "strict-client",
          publicKey: "pub",
          privateKey: "priv",
          createdAt: "2026-01-01T00:00:00Z",
        },
        accounts: [acctA, acctB],
        allAccounts: [acctA, acctB],
        activeAccountId: acctA.accountId,
        activeAccount: acctA,
      })
      const fiberA = svcs.connection.getActiveAccountFiber()
      expect(fiberA).not.toBeNull()
      await fiberA
      expect(fiberA!.isLive).toBe(true)
      expect(fiberA!.ctx.fiber.signal.aborted).toBe(false)

      latestHandle!.stores.auth.patch({
        activeAccountId: acctB.accountId,
        activeAccount: acctB,
      })
      const fiberB = svcs.connection.getActiveAccountFiber()
      expect(fiberB).not.toBeNull()
      await fiberB
      await new Promise((r) => setTimeout(r, 10))

      expect(fiberA!.isLive).toBe(false)
      expect(fiberA!.ctx.fiber.signal.aborted).toBe(true)
      expect(fiberB!.isLive).toBe(true)

      // Real unmount cleans up fiberB cleanly after deferred timer runs.
      const popped = mountedRoots.pop()!
      await act(async () => {
        popped.root.unmount()
      })
      popped.container.remove()
      await new Promise((r) => setTimeout(r, 20))
      expect(fiberB!.isLive).toBe(false)
    } finally {
      if (prevDesktop === undefined) delete win.aaDesktop
      else win.aaDesktop = prevDesktop
    }
  })
})
