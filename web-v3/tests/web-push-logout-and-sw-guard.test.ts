import "fake-indexeddb/auto"

import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { setControlHttpTransport, type ControlHttpResponse } from "@/lib/api/control-http"
import { subscribeWebPush, unsubscribeWebPush } from "@/lib/notifications/web-push"
import {
  _resetWebPushAuthForTests,
  authorizeWebPushBinding,
  readLocalWebPushEnabledState,
  readWebPushAllowlist,
  reconcileWebPushAllowlist,
  unbindAccountsWebPushOnSignOut,
} from "@/lib/notifications/web-push-auth"
import { vault, type StoredAccountSession } from "@/lib/storage/idb"
import { updateLocalPrefs } from "@/lib/workbench/local-prefs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeStoredAccount(opts: {
  serverUrl: string
  userId: string
  accessToken?: string
  authMode?: "local" | "oidc"
}): StoredAccountSession {
  return {
    accountId: `${opts.serverUrl}::${opts.userId}`,
    serverUrl: opts.serverUrl,
    authMode: opts.authMode ?? "local",
    accessToken: opts.accessToken ?? `tok_${opts.userId}`,
    refreshToken: opts.authMode === "oidc" ? null : `rt_${opts.userId}`,
    expiresAt: Date.now() + 3600_000,
    user: {
      id: opts.userId,
      email: `${opts.userId}@example.test`,
      display_name: opts.userId,
      role: "member",
      created_at: "2026-12-01T00:00:00Z",
      plan: null,
      entitlements: {},
      active_context: null,
    },
    lastUsedAt: Date.now(),
  }
}

function makeFakePushSubscription(
  endpoint = "https://push.example.test/sub/shared-browser",
  opts: { unsubscribeRejects?: boolean } = {}
) {
  const unsubscribe = vi.fn(async () => {
    if (opts.unsubscribeRejects) {
      throw new Error("Network offline: cannot reach push service")
    }
    return true
  })
  const sub = {
    endpoint,
    toJSON: () => ({
      endpoint,
      keys: {
        p256dh: "B" + "A".repeat(86),
        auth: "0123456789abcdef012345",
      },
    }),
    unsubscribe,
  } as unknown as PushSubscription
  return { sub, unsubscribe }
}

function loadServiceWorkerWithIndexedDb(opts: { currentEndpoint?: string | null } = {}) {
  const swSource = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8")
  const listeners = new Map<string, (event: unknown) => void>()
  const showNotification = vi.fn(async () => undefined)
  const openWindow = vi.fn(async () => undefined)
  const focus = vi.fn(async () => undefined)
  const postMessage = vi.fn()
  let currentEndpoint = opts.currentEndpoint ?? null

  const sandbox = {
    URL,
    indexedDB: globalThis.indexedDB,
    self: {
      indexedDB: globalThis.indexedDB,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn)
      },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: vi.fn(async () => []),
        openWindow,
      },
      registration: {
        showNotification,
        pushManager: {
          getSubscription: vi.fn(async () =>
            currentEndpoint ? { endpoint: currentEndpoint } : null
          ),
        },
      },
    },
  }
  vm.runInNewContext(swSource, sandbox)

  const dispatchPush = async (payload: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = []
    listeners.get("push")!({
      data: { json: () => payload },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    })
    await Promise.all(waits)
  }

  return {
    dispatchPush,
    showNotification,
    setCurrentEndpoint: (next: string | null) => {
      currentEndpoint = next
    },
    focus,
    postMessage,
    openWindow,
  }
}

function makeJsonResponse(status: number, body: unknown): ControlHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({ "Content-Type": "application/json" }),
    text: async () => JSON.stringify(body),
  }
}

function setupBrowserPushMocks(params: {
  subscription: PushSubscription | null
  subscribeReturns?: PushSubscription
}) {
  let activeSub = params.subscription
  const subscribe = vi.fn(async () => {
    activeSub = params.subscribeReturns ?? params.subscription
    return activeSub!
  })
  const getSubscription = vi.fn(async () => activeSub)
  const reg = {
    pushManager: {
      getSubscription,
      subscribe,
    },
  }
  const prevWindow = globalThis.window
  const prevNavigator = globalThis.navigator
  const prevNotification = globalThis.Notification
  const localStorageMap = new Map<string, string>()

  const mockWindow = {
    isSecureContext: true,
    PushManager: function PushManager() {},
    localStorage: {
      getItem: (k: string) => localStorageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localStorageMap.set(k, v)
      },
      removeItem: (k: string) => {
        localStorageMap.delete(k)
      },
      clear: () => {
        localStorageMap.clear()
      },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const mockNavigator = {
    userAgent: "Mozilla/5.0 Chrome/135.0",
    serviceWorker: {
      getRegistration: vi.fn(async () => reg),
      register: vi.fn(async () => reg),
      ready: Promise.resolve(reg),
    },
  }
  const mockNotification = {
    permission: "granted" as NotificationPermission,
    requestPermission: vi.fn(async () => "granted" as NotificationPermission),
  }

  Object.defineProperty(globalThis, "window", { value: mockWindow, configurable: true, writable: true })
  Object.defineProperty(globalThis, "navigator", { value: mockNavigator, configurable: true, writable: true })
  Object.defineProperty(globalThis, "Notification", {
    value: mockNotification,
    configurable: true,
    writable: true,
  })

  return {
    setActiveSub: (next: PushSubscription | null) => {
      activeSub = next
    },
    restore: () => {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window
      } else {
        Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true, writable: true })
      }
      if (prevNavigator === undefined) {
        delete (globalThis as unknown as { navigator?: unknown }).navigator
      } else {
        Object.defineProperty(globalThis, "navigator", {
          value: prevNavigator,
          configurable: true,
          writable: true,
        })
      }
      if (prevNotification === undefined) {
        delete (globalThis as unknown as { Notification?: unknown }).Notification
      } else {
        Object.defineProperty(globalThis, "Notification", {
          value: prevNotification,
          configurable: true,
          writable: true,
        })
      }
    },
  }
}

describe("P1-5 — Web Push logout unbinding, multi-account preservation & SW allowlist guard", () => {
  let restoreTransport: (() => void) | null = null
  let restoreBrowser: (() => void) | null = null

  beforeEach(async () => {
    await vault._resetForTests()
    await _resetWebPushAuthForTests()
  })

  afterEach(async () => {
    restoreTransport?.()
    restoreTransport = null
    restoreBrowser?.()
    restoreBrowser = null
    vi.restoreAllMocks()
    await vault._resetForTests()
    await _resetWebPushAuthForTests()
  })

  it("single-account logout unregisters server subscription with version, unsubscribes PushManager, clears SW allowlist, and suppresses late pushes", async () => {
    const endpoint = "https://push.example.test/sub/single-1"
    const { sub, unsubscribe } = makeFakePushSubscription(endpoint)
    const browser = setupBrowserPushMocks({ subscription: sub })
    restoreBrowser = browser.restore

    const httpCalls: Array<{ serverUrl: string; method: string; path: string; auth: string | null }> = []
    restoreTransport = setControlHttpTransport(async (serverUrl, relPath, init) => {
      const headers = new Headers(init.headers)
      httpCalls.push({
        serverUrl,
        method: init.method ?? "GET",
        path: relPath,
        auth: headers.get("Authorization"),
      })
      if (init.method === "PUT" && relPath === "/push/subscription") {
        return makeJsonResponse(200, {
          ok: true,
          client_id: "cli_web_single",
          subscription_version: "ver_single_1",
        })
      }
      if (init.method === "DELETE" && relPath.startsWith("/push/subscription")) {
        return makeJsonResponse(200, { ok: true, removed: true })
      }
      return makeJsonResponse(404, { detail: "unexpected" })
    })

    const acctA = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://server-a.test", userId: "usr_alice" })
    )
    updateLocalPrefs(acctA.accountId, { webPushEnabled: true })

    // Subscribe via subscribeWebPush (omitting accountId/userId just like notification-monitor.tsx does!).
    await subscribeWebPush({
      serverUrl: acctA.serverUrl,
      token: acctA.accessToken,
      clientId: "cli_web_single",
      vapidPublicKey: "B" + "A".repeat(86),
    })

    const sw = loadServiceWorkerWithIndexedDb({ currentEndpoint: endpoint })

    // Before logout: push for Alice is displayed.
    await sw.dispatchPush({
      title: "Approval needed · Deploy",
      body: "Claude · Mac",
      event_type: "approval",
      url: "/sessions/dev_1/claude%3As1",
      user_id: "usr_alice",
      client_id: "cli_web_single",
      subscription_version: "ver_single_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(1)

    // Sign out Alice (single account -> 0 remaining).
    await vault.removeAccountSession(acctA.accountId)
    const res = await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: [acctA],
      remainingAccounts: [],
      clientId: "cli_web_single",
    })

    expect(res.unsubscribedBrowser).toBe(true)
    expect(res.serverUnbindsAttempted).toBe(1)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(readLocalWebPushEnabledState(acctA.accountId)).toBe(false)

    // Server received version-guarded DELETE /push/subscription for Alice's client & subscription_version.
    expect(httpCalls).toContainEqual({
      serverUrl: "https://server-a.test",
      method: "DELETE",
      path: "/push/subscription?client_id=cli_web_single&subscription_version=ver_single_1",
      auth: "Bearer tok_usr_alice",
    })

    // SW allowlist is now empty -> late push for Alice is strictly suppressed!
    const state = await readWebPushAllowlist()
    expect(state?.initialized).toBe(true)
    expect(state?.bindings).toEqual([])

    await sw.dispatchPush({
      title: "LEAKED SESSION TITLE",
      body: "Should never appear after logout",
      event_type: "approval",
      url: "/sessions/dev_1/claude%3As2",
      user_id: "usr_alice",
      client_id: "cli_web_single",
      subscription_version: "ver_single_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(1)
  })

  it("multi-account logout preserves Account B's browser PushManager subscription while blocking Account A in SW", async () => {
    const endpoint = "https://push.example.test/sub/multi-shared"
    const { sub, unsubscribe } = makeFakePushSubscription(endpoint)
    const browser = setupBrowserPushMocks({ subscription: sub })
    restoreBrowser = browser.restore

    const deletedPaths: Array<{ serverUrl: string; path: string }> = []
    restoreTransport = setControlHttpTransport(async (serverUrl, relPath, init) => {
      if (init.method === "PUT" && relPath === "/push/subscription") {
        const ver = serverUrl.includes("server-a") ? "ver_a_1" : "ver_b_1"
        return makeJsonResponse(200, { ok: true, client_id: "cli_web_multi", subscription_version: ver })
      }
      if (init.method === "DELETE" && relPath.startsWith("/push/subscription")) {
        deletedPaths.push({ serverUrl, path: relPath })
        return makeJsonResponse(200, { ok: true, removed: true })
      }
      return makeJsonResponse(404, { detail: "unexpected" })
    })

    const acctA = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://server-a.test", userId: "usr_alice", authMode: "oidc" })
    )
    const acctB = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://server-b.test", userId: "usr_bob", authMode: "oidc" })
    )
    updateLocalPrefs(acctA.accountId, { webPushEnabled: true })
    updateLocalPrefs(acctB.accountId, { webPushEnabled: true })

    // Both Account A and Account B enable Web Push sharing the same browser PushManager endpoint.
    await subscribeWebPush({
      serverUrl: acctA.serverUrl,
      token: acctA.accessToken,
      clientId: "cli_web_multi",
      accountId: acctA.accountId,
      userId: acctA.user.id,
      vapidPublicKey: "B" + "A".repeat(86),
    })
    await subscribeWebPush({
      serverUrl: acctB.serverUrl,
      token: acctB.accessToken,
      clientId: "cli_web_multi",
      accountId: acctB.accountId,
      userId: acctB.user.id,
      vapidPublicKey: "B" + "A".repeat(86),
    })

    // Log out ONLY Account A (OIDC mode -> no local refresh token; server unbind uses Bearer token).
    await vault.removeAccountSession(acctA.accountId)
    const res = await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: [acctA],
      remainingAccounts: [acctB],
      clientId: "cli_web_multi",
    })

    // CRITICAL: browser PushManager subscription MUST NOT be unsubscribed because Account B is still active!
    expect(res.unsubscribedBrowser).toBe(false)
    expect(unsubscribe).not.toHaveBeenCalled()

    // ONLY Account A was unbound on Server A; Server B was NOT touched!
    expect(deletedPaths).toEqual([
      {
        serverUrl: "https://server-a.test",
        path: "/push/subscription?client_id=cli_web_multi&subscription_version=ver_a_1",
      },
    ])

    const sw = loadServiceWorkerWithIndexedDb({ currentEndpoint: endpoint })

    // Late push for Account A -> SUPPRESSED by SW!
    await sw.dispatchPush({
      title: "Alice secret title",
      body: "Must be blocked",
      event_type: "approval",
      url: "/sessions/dev_a/claude%3As1",
      user_id: "usr_alice",
      client_id: "cli_web_multi",
      subscription_version: "ver_a_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(0)

    // Push for Account B -> STILL DELIVERED cleanly!
    await sw.dispatchPush({
      title: "Bob approval",
      body: "Codex · Bob Mac",
      event_type: "approval",
      url: "/sessions/dev_b/codex%3As1",
      user_id: "usr_bob",
      client_id: "cli_web_multi",
      subscription_version: "ver_b_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(1)
    expect(sw.showNotification).toHaveBeenLastCalledWith(
      "Bob approval",
      expect.objectContaining({ body: "Codex · Bob Mac" })
    )

    // Toggling Web Push OFF in settings for Account B (now last active account) DOES unsubscribe PushManager.
    await unsubscribeWebPush({
      serverUrl: acctB.serverUrl,
      token: acctB.accessToken,
      clientId: "cli_web_multi",
      accountId: acctB.accountId,
      remainingAccounts: [],
    })
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    // Subsequent push for Account B is now suppressed too!
    await sw.dispatchPush({
      title: "Bob after disable",
      event_type: "approval",
      url: "/sessions/dev_b/codex%3As2",
      user_id: "usr_bob",
      client_id: "cli_web_multi",
      subscription_version: "ver_b_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(1)
  })

  it("offline / expired-session logout clears SW allowlist and suppresses late pushes even when server & PushManager unsubscribe fail", async () => {
    const endpoint = "https://push.example.test/sub/offline-1"
    const { sub, unsubscribe } = makeFakePushSubscription(endpoint, { unsubscribeRejects: true })
    const browser = setupBrowserPushMocks({ subscription: sub })
    restoreBrowser = browser.restore

    // Simulate offline / 401 failures on every server call.
    restoreTransport = setControlHttpTransport(async () => {
      throw new TypeError("Failed to fetch (offline)")
    })

    const acct = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://server-off.test", userId: "usr_offline" })
    )
    updateLocalPrefs(acct.accountId, { webPushEnabled: true })
    await authorizeWebPushBinding({
      accountId: acct.accountId,
      userId: "usr_offline",
      serverUrl: acct.serverUrl,
      clientId: "cli_web_off",
      endpoint,
      subscriptionVersion: "ver_off_1",
    })

    // Expire session while completely offline (clearLocalPref: false preserves preference if user signs back in).
    await vault.removeAccountSession(acct.accountId)
    await expect(
      unbindAccountsWebPushOnSignOut({
        accountsToSignOut: [acct],
        remainingAccounts: [],
        clientId: "cli_web_off",
        clearLocalPref: false,
      })
    ).resolves.toMatchObject({ unsubscribedBrowser: true, serverUnbindsAttempted: 1 })
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    const sw = loadServiceWorkerWithIndexedDb({ currentEndpoint: endpoint })

    // Late push with user_id -> SUPPRESSED!
    await sw.dispatchPush({
      title: "Offline expired secret",
      body: "Must not show",
      event_type: "activity",
      url: "/sessions/dev_1/claude%3As1",
      user_id: "usr_offline",
      client_id: "cli_web_off",
      subscription_version: "ver_off_1",
    })
    // Legacy push WITHOUT user_id/client_id -> ALSO SUPPRESSED because allowlist is empty!
    await sw.dispatchPush({
      title: "Legacy offline secret",
      body: "Must not show",
      event_type: "activity",
      url: "/sessions/dev_1/claude%3As2",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(0)
  })

  it("blocks stale subscription_version after re-login, handles mid-flight subscribe race, and stays compatible with legacy servers", async () => {
    const endpoint = "https://push.example.test/sub/relogin"
    const { sub } = makeFakePushSubscription(endpoint)
    const browser = setupBrowserPushMocks({ subscription: sub })
    restoreBrowser = browser.restore

    // 1) Re-login mints v2: SW drops stale v1 push and shows fresh v2 push.
    await authorizeWebPushBinding({
      accountId: "https://s.test::usr_relog",
      userId: "usr_relog",
      serverUrl: "https://s.test",
      clientId: "cli_relog",
      endpoint,
      subscriptionVersion: "ver_2",
    })
    const sw = loadServiceWorkerWithIndexedDb({ currentEndpoint: endpoint })
    await sw.dispatchPush({
      title: "Stale v1",
      event_type: "approval",
      url: "/sessions/dev_1/s1",
      user_id: "usr_relog",
      client_id: "cli_relog",
      subscription_version: "ver_1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(0)

    await sw.dispatchPush({
      title: "Fresh v2",
      event_type: "approval",
      url: "/sessions/dev_1/s2",
      user_id: "usr_relog",
      client_id: "cli_relog",
      subscription_version: "ver_2",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(1)

    // 2) Mid-flight subscribeWebPush racing with signOutAccount MUST NOT resurrect allowlist and MUST issue compensating DELETE!
    await _resetWebPushAuthForTests()
    const acctRace = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://race.test", userId: "usr_race" })
    )
    let resolvePut!: (res: ControlHttpResponse) => void
    const compensatingDeletes: string[] = []
    restoreTransport = setControlHttpTransport(async (_serverUrl, relPath, init) => {
      if (init.method === "PUT" && relPath === "/push/subscription") {
        return new Promise<ControlHttpResponse>((resolve) => {
          resolvePut = resolve
        })
      }
      if (init.method === "DELETE" && relPath.startsWith("/push/subscription")) {
        compensatingDeletes.push(relPath)
        return makeJsonResponse(200, { ok: true, removed: true })
      }
      return makeJsonResponse(404, {})
    })

    const subPromise = subscribeWebPush({
      serverUrl: acctRace.serverUrl,
      token: acctRace.accessToken,
      clientId: "cli_race",
      vapidPublicKey: "B" + "A".repeat(86),
    })

    // Wait a tick for PUT /push/subscription to start, then sign out while it is in flight!
    await vi.waitFor(() => expect(resolvePut).toBeTypeOf("function"))
    await vault.removeAccountSession(acctRace.accountId)
    resolvePut(
      makeJsonResponse(200, {
        ok: true,
        client_id: "cli_race",
        subscription_version: "ver_race_9",
      })
    )
    await subPromise

    expect(compensatingDeletes).toEqual([
      "/push/subscription?client_id=cli_race&subscription_version=ver_race_9",
    ])
    expect((await readWebPushAllowlist())?.bindings ?? []).toEqual([])

    // 3) Legacy server omitting subscription_version & user_id: works while logged in, blocked once reconciled/logged out.
    const acctLegacy = await vault.saveAccountSession(
      makeStoredAccount({ serverUrl: "https://legacy.test", userId: "usr_leg" })
    )
    updateLocalPrefs(acctLegacy.accountId, { webPushEnabled: true })
    await reconcileWebPushAllowlist({
      accounts: [acctLegacy],
      clientId: "cli_leg",
    })
    await sw.dispatchPush({
      title: "Legacy server alert",
      event_type: "approval",
      url: "/sessions/dev_leg/s1",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(2)

    await vault.removeAccountSession(acctLegacy.accountId)
    await reconcileWebPushAllowlist({ accounts: [], clientId: "cli_leg" })
    await sw.dispatchPush({
      title: "Legacy server alert after logout",
      event_type: "approval",
      url: "/sessions/dev_leg/s2",
    })
    expect(sw.showNotification).toHaveBeenCalledTimes(2)
  })
})
