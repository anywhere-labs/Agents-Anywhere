"use client"

// Service Worker-readable Web Push authorization allowlist (P1-5).
//
// Stored in a dedicated minimal IndexedDB database (`aa-v3-push-auth`, store `"state"`, key `"allowlist"`)
// containing ONLY non-sensitive identifiers (accountId, userId, serverUrl, clientId, endpoint, subscriptionVersion)
// so `public/sw.js` can verify incoming pushes even when all tabs are closed or offline without accessing
// tokens or secrets in `aa-v3-vault`.
//
// Multi-account invariant:
// - Logging out or disabling Web Push for Account A removes ONLY Account A from the allowlist and unbinds
//   Account A on the server, while keeping the shared browser `PushManager` subscription alive whenever
//   another signed-in account in this browser still has Web Push active.

import { deleteWebPushSubscription, normalizeServerUrl } from "@/lib/api/control-http"
import { isDesktopApp } from "@/lib/platform/desktop"
import { updateLocalPrefs } from "@/lib/workbench/local-prefs"

export const WEB_PUSH_AUTH_DB = "aa-v3-push-auth"
export const WEB_PUSH_AUTH_DB_VERSION = 1
export const WEB_PUSH_AUTH_STORE = "state"
export const WEB_PUSH_AUTH_KEY = "allowlist"

export interface WebPushAuthorizedBinding {
  accountId: string
  userId: string
  serverUrl: string
  clientId: string
  endpoint: string | null
  subscriptionVersion: string | null
  updatedAt: number
}

export interface WebPushAllowlistState {
  version: 1
  initialized: boolean
  bindings: WebPushAuthorizedBinding[]
  updatedAt: number
}

export interface WebPushAccountLike {
  accountId: string
  serverUrl: string
  accessToken?: string | null
  authMode?: string
  user?: { id: string } | null
}

let memoryState: WebPushAllowlistState | null = null
let opQueue: Promise<unknown> = Promise.resolve()

function serializeAuthOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = opQueue.then(fn, fn)
  opQueue = next.catch(() => undefined)
  return next
}

function hasIndexedDb(): boolean {
  return typeof globalThis !== "undefined" && typeof globalThis.indexedDB !== "undefined"
}

function openAuthDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = globalThis.indexedDB.open(WEB_PUSH_AUTH_DB, WEB_PUSH_AUTH_DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(WEB_PUSH_AUTH_STORE)) {
        db.createObjectStore(WEB_PUSH_AUTH_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error("Failed to open Web Push auth IndexedDB"))
    req.onblocked = () => reject(new Error("Web Push auth IndexedDB open blocked"))
  })
}

async function readStateRaw(): Promise<WebPushAllowlistState | null> {
  if (!hasIndexedDb()) {
    return memoryState ? structuredClone(memoryState) : null
  }
  const db = await openAuthDb()
  try {
    return await new Promise<WebPushAllowlistState | null>((resolve, reject) => {
      const tx = db.transaction(WEB_PUSH_AUTH_STORE, "readonly")
      const req = tx.objectStore(WEB_PUSH_AUTH_STORE).get(WEB_PUSH_AUTH_KEY)
      req.onsuccess = () => {
        const val = req.result as WebPushAllowlistState | undefined
        resolve(val ?? null)
      }
      req.onerror = () => reject(req.error ?? new Error("Failed to read Web Push allowlist"))
    })
  } finally {
    try {
      db.close()
    } catch {
      // Ignore close errors.
    }
  }
}

async function updateStateAtomic(
  updater: (prev: WebPushAllowlistState | null) => WebPushAllowlistState
): Promise<WebPushAllowlistState> {
  return serializeAuthOp(async () => {
    if (!hasIndexedDb()) {
      const next = updater(memoryState ? structuredClone(memoryState) : null)
      memoryState = structuredClone(next)
      return structuredClone(next)
    }
    const db = await openAuthDb()
    try {
      return await new Promise<WebPushAllowlistState>((resolve, reject) => {
        const tx = db.transaction(WEB_PUSH_AUTH_STORE, "readwrite")
        const store = tx.objectStore(WEB_PUSH_AUTH_STORE)
        const getReq = store.get(WEB_PUSH_AUTH_KEY)
        let computed: WebPushAllowlistState | null = null
        getReq.onsuccess = () => {
          const prev = (getReq.result as WebPushAllowlistState | undefined) ?? null
          try {
            computed = updater(prev)
            store.put(computed, WEB_PUSH_AUTH_KEY)
          } catch (err) {
            tx.abort()
            reject(err)
          }
        }
        getReq.onerror = () => reject(getReq.error ?? new Error("Failed to read Web Push allowlist"))
        tx.oncomplete = () => resolve(computed!)
        tx.onerror = () => reject(tx.error ?? new Error("Failed to write Web Push allowlist"))
        tx.onabort = () => reject(tx.error ?? new Error("Web Push allowlist transaction aborted"))
      })
    } finally {
      try {
        db.close()
      } catch {
        // Ignore close errors.
      }
    }
  })
}

function normalizeBinding(binding: WebPushAuthorizedBinding): WebPushAuthorizedBinding {
  return {
    accountId: binding.accountId.trim(),
    userId: binding.userId.trim(),
    serverUrl: normalizeServerUrl(binding.serverUrl),
    clientId: binding.clientId.trim(),
    endpoint: binding.endpoint?.trim() || null,
    subscriptionVersion: binding.subscriptionVersion?.trim() || null,
    updatedAt: binding.updatedAt,
  }
}

export function readLocalWebPushEnabledState(accountId: string): boolean | undefined {
  if (typeof window === "undefined") return undefined
  try {
    const raw = window.localStorage.getItem(`aa-v3.workbench.${accountId}`)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { webPushEnabled?: unknown }
    if (typeof parsed?.webPushEnabled === "boolean") {
      return parsed.webPushEnabled
    }
    return undefined
  } catch {
    return undefined
  }
}

export async function readWebPushAllowlist(): Promise<WebPushAllowlistState | null> {
  return readStateRaw()
}

export async function authorizeWebPushBinding(
  binding: Omit<WebPushAuthorizedBinding, "updatedAt">
): Promise<WebPushAllowlistState> {
  const now = Date.now()
  const normalized = normalizeBinding({ ...binding, updatedAt: now })
  return updateStateAtomic((prev) => {
    const existing = Array.isArray(prev?.bindings) ? prev.bindings : []
    const filtered = existing.filter((b) => b && b.accountId !== normalized.accountId)
    return {
      version: 1,
      initialized: true,
      bindings: [...filtered, normalized],
      updatedAt: now,
    }
  })
}

export async function revokeWebPushBindings(accountIds: string[]): Promise<{
  removed: WebPushAuthorizedBinding[]
  remaining: WebPushAuthorizedBinding[]
  state: WebPushAllowlistState
}> {
  const toRemove = new Set(accountIds.map((id) => id.trim()).filter(Boolean))
  const removed: WebPushAuthorizedBinding[] = []
  const now = Date.now()
  const state = await updateStateAtomic((prev) => {
    const existing = Array.isArray(prev?.bindings) ? prev.bindings : []
    const remaining: WebPushAuthorizedBinding[] = []
    for (const item of existing) {
      if (!item || toRemove.has(item.accountId)) {
        if (item) removed.push(item)
      } else {
        remaining.push(item)
      }
    }
    return {
      version: 1,
      initialized: true,
      bindings: remaining,
      updatedAt: now,
    }
  })
  return { removed, remaining: state.bindings, state }
}

export async function clearAllWebPushBindings(): Promise<{
  removed: WebPushAuthorizedBinding[]
  state: WebPushAllowlistState
}> {
  const removed: WebPushAuthorizedBinding[] = []
  const now = Date.now()
  const state = await updateStateAtomic((prev) => {
    if (Array.isArray(prev?.bindings)) {
      removed.push(...prev.bindings)
    }
    return {
      version: 1,
      initialized: true,
      bindings: [],
      updatedAt: now,
    }
  })
  return { removed, state }
}

export function hasRemainingAccountWithWebPush(params: {
  remainingAccounts: ReadonlyArray<{ accountId: string }>
  remainingBindings: ReadonlyArray<WebPushAuthorizedBinding>
}): boolean {
  if (params.remainingAccounts.length === 0) return false
  const remainingIds = new Set(params.remainingAccounts.map((a) => a.accountId))
  if (params.remainingBindings.some((b) => remainingIds.has(b.accountId))) {
    return true
  }
  return params.remainingAccounts.some((a) => readLocalWebPushEnabledState(a.accountId) === true)
}

async function defaultGetActivePushSubscription(): Promise<PushSubscription | null> {
  if (typeof window === "undefined" || isDesktopApp()) return null
  if (window.isSecureContext !== true || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    return null
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("/")
    if (!reg) return null
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

export async function reconcileWebPushAllowlist(params: {
  accounts: ReadonlyArray<WebPushAccountLike>
  clientId: string | null
  getActiveSubscription?: () => Promise<PushSubscription | null>
}): Promise<WebPushAllowlistState> {
  if (isDesktopApp()) {
    return { version: 1, initialized: true, bindings: [], updatedAt: Date.now() }
  }
  const getSub = params.getActiveSubscription ?? defaultGetActivePushSubscription
  const activeSub = await getSub().catch(() => null)
  const activeEndpoint = activeSub?.endpoint?.trim() || null
  const byAccountId = new Map(params.accounts.map((a) => [a.accountId, a]))
  const now = Date.now()

  const nextState = await updateStateAtomic((prev) => {
    const existing = Array.isArray(prev?.bindings) ? prev.bindings : []
    const kept: WebPushAuthorizedBinding[] = []
    const keptIds = new Set<string>()
    for (const item of existing) {
      if (!item || !byAccountId.has(item.accountId)) continue
      if (readLocalWebPushEnabledState(item.accountId) === false) continue
      kept.push(item)
      keptIds.add(item.accountId)
    }

    // Upgrade bridge: if a pre-upgrade browser already has a PushSubscription and a signed-in account
    // opted into `webPushEnabled`, seed a legacy entry until `subscribeWebPush` refreshes `subscriptionVersion`.
    if (activeEndpoint && params.clientId) {
      for (const acct of params.accounts) {
        if (keptIds.has(acct.accountId)) continue
        if (readLocalWebPushEnabledState(acct.accountId) !== true) continue
        const userId = acct.user?.id?.trim() || ""
        if (!userId) continue
        kept.push(
          normalizeBinding({
            accountId: acct.accountId,
            userId,
            serverUrl: acct.serverUrl,
            clientId: params.clientId,
            endpoint: activeEndpoint,
            subscriptionVersion: null,
            updatedAt: now,
          })
        )
        keptIds.add(acct.accountId)
      }
    }

    return {
      version: 1,
      initialized: true,
      bindings: kept,
      updatedAt: now,
    }
  })

  // Clean up an orphaned browser PushSubscription if zero signed-in accounts want Web Push.
  if (
    activeSub &&
    !hasRemainingAccountWithWebPush({
      remainingAccounts: params.accounts,
      remainingBindings: nextState.bindings,
    })
  ) {
    await activeSub.unsubscribe().catch(() => undefined)
  }

  return nextState
}

/**
 * Unbinds Web Push for one or more signed-out / expired accounts:
 * 1. Immediately revokes them from the SW allowlist in IndexedDB (offline-safe).
 * 2. Unsubscribes browser-level `PushManager` ONLY when no remaining local account still has Web Push active.
 * 3. Sends best-effort server `DELETE /push/subscription` (with captured `subscription_version` when known)
 *    for every signed-out account carrying an access token (covers both OIDC and local accounts).
 */
export async function unbindAccountsWebPushOnSignOut(params: {
  accountsToSignOut: ReadonlyArray<WebPushAccountLike>
  remainingAccounts: ReadonlyArray<{ accountId: string }>
  clientId: string | null
  clearLocalPref?: boolean
  getActiveSubscription?: () => Promise<PushSubscription | null>
  deleteServerSubscription?: typeof deleteWebPushSubscription
}): Promise<{ unsubscribedBrowser: boolean; serverUnbindsAttempted: number }> {
  if (isDesktopApp()) {
    return { unsubscribedBrowser: false, serverUnbindsAttempted: 0 }
  }
  const ids = params.accountsToSignOut.map((a) => a.accountId).filter(Boolean)
  let removedBindings: WebPushAuthorizedBinding[] = []
  let remainingBindings: WebPushAuthorizedBinding[] = []

  if (params.remainingAccounts.length === 0) {
    const cleared = await clearAllWebPushBindings().catch(() => ({
      removed: [] as WebPushAuthorizedBinding[],
      state: { version: 1 as const, initialized: true, bindings: [], updatedAt: Date.now() },
    }))
    removedBindings = cleared.removed
    remainingBindings = []
  } else if (ids.length > 0) {
    const revoked = await revokeWebPushBindings(ids).catch(() => ({
      removed: [] as WebPushAuthorizedBinding[],
      remaining: [] as WebPushAuthorizedBinding[],
      state: { version: 1 as const, initialized: true, bindings: [], updatedAt: Date.now() },
    }))
    removedBindings = revoked.removed
    remainingBindings = revoked.remaining
  }

  if (params.clearLocalPref !== false) {
    for (const id of ids) {
      if (readLocalWebPushEnabledState(id) === true) {
        updateLocalPrefs(id, { webPushEnabled: false })
      }
    }
  }

  const keepBrowserPush = hasRemainingAccountWithWebPush({
    remainingAccounts: params.remainingAccounts,
    remainingBindings,
  })
  let unsubscribedBrowser = false
  if (!keepBrowserPush) {
    const getSub = params.getActiveSubscription ?? defaultGetActivePushSubscription
    const existing = await getSub().catch(() => null)
    if (existing) {
      await existing.unsubscribe().catch(() => undefined)
      unsubscribedBrowser = true
    }
  }

  const removedByAccount = new Map(removedBindings.map((b) => [b.accountId, b]))
  const deleteFn = params.deleteServerSubscription ?? deleteWebPushSubscription
  let serverUnbindsAttempted = 0
  const clientId = params.clientId?.trim() || null
  if (clientId) {
    await Promise.all(
      params.accountsToSignOut.map(async (acct) => {
        if (!acct.serverUrl || !acct.accessToken) return
        serverUnbindsAttempted += 1
        const binding = removedByAccount.get(acct.accountId)
        await deleteFn(acct.serverUrl, acct.accessToken, binding?.clientId || clientId, {
          subscriptionVersion: binding?.subscriptionVersion ?? null,
        }).catch(() => undefined)
      })
    )
  }

  return { unsubscribedBrowser, serverUnbindsAttempted }
}

export async function _resetWebPushAuthForTests(): Promise<void> {
  memoryState = null
  if (!hasIndexedDb()) return
  await new Promise<void>((resolve) => {
    const req = globalThis.indexedDB.deleteDatabase(WEB_PUSH_AUTH_DB)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}
