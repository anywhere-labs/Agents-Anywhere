import "fake-indexeddb/auto"

import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  AccountSessionGuard,
  patchExistingAccountInList,
} from "@/lib/auth/account-session-guard"
import { SessionExpiredError } from "@/lib/auth/session"
import { vault, type StoredAccountSession } from "@/lib/storage/idb"
import type { UserView } from "@/lib/types/v3"

function makeUser(id: string, name: string, overrides?: Partial<UserView>): UserView {
  return {
    id,
    email: `${id}@example.com`,
    display_name: name,
    role: "member",
    created_at: "2026-12-01T00:00:00Z",
    plan: null,
    entitlements: {},
    active_context: null,
    ...overrides,
  }
}

function makeSession(
  id: string,
  opts: {
    accessToken?: string
    refreshToken?: string | null
    expiresAt?: number
    lastUsedAt?: number
    loginEpoch?: string
    displayName?: string
  } = {}
): StoredAccountSession {
  return {
    accountId: `https://aa.local::${id}`,
    serverUrl: "https://aa.local",
    authMode: "local",
    accessToken: opts.accessToken ?? `access-${id}-1`,
    refreshToken: opts.refreshToken === undefined ? `refresh-${id}-1` : opts.refreshToken,
    expiresAt: opts.expiresAt ?? Date.now() - 10_000,
    user: makeUser(id, opts.displayName ?? id.toUpperCase()),
    lastUsedAt: opts.lastUsedAt ?? Date.now(),
    ...(opts.loginEpoch ? { loginEpoch: opts.loginEpoch } : {}),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("AccountSessionGuard + Vault conditional account updates (P1-1)", () => {
  beforeEach(async () => {
    await vault.clearAllAccountSessions()
  })

  it("keeps active account B when A's in-flight token refresh resolves after switching to B", async () => {
    const savedA = await vault.saveAccountSession(
      makeSession("a", { expiresAt: Date.now() - 5_000, lastUsedAt: 1000 })
    )
    const savedB = await vault.saveAccountSession(
      makeSession("b", { expiresAt: Date.now() + 3600_000, lastUsedAt: 2000 })
    )
    await vault.selectAccountSession(savedA.accountId)
    expect(await vault.getActiveAccountId()).toBe(savedA.accountId)

    const guard = new AccountSessionGuard()
    let activeAccount: StoredAccountSession | null = savedA
    let accountsList: StoredAccountSession[] = [savedA, savedB]
    const persistedEvents: Array<{ accountId: string; isActive: boolean }> = []
    const refreshDeferred = deferred<StoredAccountSession>()

    // 1. Account A starts token refresh (in-flight).
    const refreshPromise = guard.refreshAccessToken({
      current: savedA,
      vault,
      withLock: (_name, task) => task(),
      refreshCredentials: () => refreshDeferred.promise,
      isExpiredAccount: () => false,
      expireSession: async () => undefined,
      getActiveAccount: () => activeAccount,
      setActiveAccount: (next) => {
        activeAccount = next
      },
      patchAccountInList: (next) => {
        accountsList = patchExistingAccountInList(accountsList, next)
      },
      onSessionPersisted: (next, isActive) => {
        persistedEvents.push({ accountId: next.accountId, isActive })
      },
      isAuthExpiredError: () => false,
    })

    // 2. While A's refresh is in flight, user switches active account to B.
    const selectedB = await vault.selectAccountSession(savedB.accountId)
    expect(selectedB?.accountId).toBe(savedB.accountId)
    activeAccount = selectedB
    expect(await vault.getActiveAccountId()).toBe(savedB.accountId)

    // 3. Account A's refresh resolves.
    refreshDeferred.resolve({
      ...savedA,
      accessToken: "access-a-refreshed",
      refreshToken: "refresh-a-refreshed",
      expiresAt: Date.now() + 3600_000,
    })
    const token = await refreshPromise
    expect(token).toBe("access-a-refreshed")

    // Active account in BOTH IDB and memory MUST remain B!
    expect(await vault.getActiveAccountId()).toBe(savedB.accountId)
    expect(activeAccount?.accountId).toBe(savedB.accountId)
    expect(persistedEvents).toEqual([{ accountId: savedA.accountId, isActive: false }])

    // Account A's tokens were updated in-place without flipping active account.
    const storedAccounts = await vault.listAccounts()
    const storedA = storedAccounts.find((a) => a.accountId === savedA.accountId)
    expect(storedA?.accessToken).toBe("access-a-refreshed")
    expect(accountsList.find((a) => a.accountId === savedA.accountId)?.accessToken).toBe("access-a-refreshed")
  })

  it("never resurrects Account A when A is signed out while its token refresh is in flight", async () => {
    const savedA = await vault.saveAccountSession(
      makeSession("a", { expiresAt: Date.now() - 5_000, lastUsedAt: 1000 })
    )
    const savedB = await vault.saveAccountSession(
      makeSession("b", { expiresAt: Date.now() + 3600_000, lastUsedAt: 2000 })
    )
    await vault.selectAccountSession(savedA.accountId)

    const guard = new AccountSessionGuard()
    let activeAccount: StoredAccountSession | null = savedA
    let accountsList: StoredAccountSession[] = [savedA, savedB]
    const onPersisted = vi.fn()
    const refreshDeferred = deferred<StoredAccountSession>()

    // 1. Account A starts token refresh (in-flight).
    const refreshPromise = guard.refreshAccessToken({
      current: savedA,
      vault,
      withLock: (_name, task) => task(),
      refreshCredentials: () => refreshDeferred.promise,
      isExpiredAccount: () => false,
      expireSession: async () => undefined,
      getActiveAccount: () => activeAccount,
      setActiveAccount: (next) => {
        activeAccount = next
      },
      patchAccountInList: (next) => {
        accountsList = patchExistingAccountInList(accountsList, next)
      },
      onSessionPersisted: onPersisted,
      isAuthExpiredError: () => false,
    })

    // 2. While A's refresh is in flight, user signs out of A (leaving account list [B]).
    guard.invalidateAccount(savedA.accountId)
    await vault.removeAccountSession(savedA.accountId)
    accountsList = await vault.listAccounts()
    activeAccount = accountsList[0] ?? null
    expect(accountsList.map((a) => a.accountId)).toEqual([savedB.accountId])

    // 3. A's refresh resolves after sign-out.
    refreshDeferred.resolve({
      ...savedA,
      accessToken: "access-a-zombie",
      refreshToken: "refresh-a-zombie",
      expiresAt: Date.now() + 3600_000,
    })

    await expect(refreshPromise).rejects.toBeInstanceOf(SessionExpiredError)

    // Account list in IDB and memory MUST remain strictly [B] (A MUST NOT be resurrected).
    const persistedAfter = await vault.listAccounts()
    expect(persistedAfter.map((a) => a.accountId)).toEqual([savedB.accountId])
    expect(accountsList.map((a) => a.accountId)).toEqual([savedB.accountId])
    expect(await vault.getActiveAccountId()).toBe(savedB.accountId)
    expect(activeAccount?.accountId).toBe(savedB.accountId)
    expect(onPersisted).not.toHaveBeenCalled()
  })

  it("refuses cross-tab resurrection and epoch clobbering atomically inside IDB", async () => {
    const savedA = await vault.saveAccountSession(
      makeSession("a", { accessToken: "tok-epoch-1", expiresAt: Date.now() - 5_000 })
    )
    const savedB = await vault.saveAccountSession(
      makeSession("b", { accessToken: "tok-b", expiresAt: Date.now() + 3600_000 })
    )
    await vault.selectAccountSession(savedA.accountId)

    const guard = new AccountSessionGuard()
    const refreshDeferred = deferred<StoredAccountSession>()

    // Start refresh in Tab 1.
    const refreshPromise = guard.refreshAccessToken({
      current: savedA,
      vault,
      withLock: (_name, task) => task(),
      refreshCredentials: () => refreshDeferred.promise,
      isExpiredAccount: () => false,
      expireSession: async () => undefined,
      getActiveAccount: () => savedA,
      setActiveAccount: () => undefined,
      patchAccountInList: () => undefined,
      isAuthExpiredError: () => false,
    })

    // Simulate Tab 2 signing out A directly in IDB WITHOUT notifying Tab 1's in-memory guard yet.
    await vault.removeAccountSession(savedA.accountId)

    refreshDeferred.resolve({
      ...savedA,
      accessToken: "tok-zombie-from-tab-1",
      refreshToken: "ref-zombie",
      expiresAt: Date.now() + 3600_000,
    })
    await expect(refreshPromise).rejects.toBeInstanceOf(SessionExpiredError)
    expect((await vault.listAccounts()).map((a) => a.accountId)).toEqual([savedB.accountId])

    // Now simulate re-sign-in of A with a fresh loginEpoch: an older epoch update MUST be rejected!
    const reloggedA = await vault.saveAccountSession(
      makeSession("a", { accessToken: "tok-epoch-2", expiresAt: Date.now() + 3600_000 })
    )
    expect(reloggedA.loginEpoch).not.toBe(savedA.loginEpoch)

    const staleWrite = await vault.updateAccountSessionIfCurrent(
      { ...savedA, accessToken: "tok-from-stale-epoch-1" },
      { expectedEpoch: savedA.loginEpoch ?? null }
    )
    expect(staleWrite).toBeNull()

    // Stale 401 expiry for old epoch MUST NOT remove the fresh re-login!
    const staleRemove = await vault.removeAccountSession(savedA.accountId, {
      expectedEpoch: savedA.loginEpoch ?? null,
    })
    expect(staleRemove).toBe(false)

    const after = (await vault.listAccounts()).find((a) => a.accountId === savedA.accountId)
    expect(after?.accessToken).toBe("tok-epoch-2")
    expect(after?.loginEpoch).toBe(reloggedA.loginEpoch)
  })

  it("persistRefreshedProfile never switches active account or resurrects signed-out account", async () => {
    const savedA = await vault.saveAccountSession(makeSession("a", { displayName: "Alice Old" }))
    const savedB = await vault.saveAccountSession(makeSession("b", { displayName: "Bob" }))
    expect(await vault.getActiveAccountId()).toBe(savedB.accountId)

    const guard = new AccountSessionGuard()
    let activeAccount: StoredAccountSession | null = savedB
    let accountsList: StoredAccountSession[] = [savedB, savedA]

    // Updating A's profile while B is active keeps active_account_id = B.
    const ok = await guard.persistRefreshedProfile({
      accountId: savedA.accountId,
      expectedEpoch: savedA.loginEpoch ?? null,
      freshUser: makeUser("a", "Alice Fresh"),
      vault,
      withLock: (_n, task) => task(),
      getActiveAccount: () => activeAccount,
      setActiveAccount: (next) => {
        activeAccount = next
      },
      patchAccountInList: (next) => {
        accountsList = patchExistingAccountInList(accountsList, next)
      },
    })
    expect(ok).toBe(true)
    expect(await vault.getActiveAccountId()).toBe(savedB.accountId)
    expect(activeAccount?.accountId).toBe(savedB.accountId)
    expect(accountsList.find((a) => a.accountId === savedA.accountId)?.user.display_name).toBe("Alice Fresh")

    // After signing out A, persisting A's profile is a strict no-op and never re-inserts A.
    guard.invalidateAccount(savedA.accountId)
    await vault.removeAccountSession(savedA.accountId)
    const afterSignOut = await guard.persistRefreshedProfile({
      accountId: savedA.accountId,
      expectedEpoch: savedA.loginEpoch ?? null,
      freshUser: makeUser("a", "Alice Ghost"),
      vault,
      withLock: (_n, task) => task(),
      getActiveAccount: () => activeAccount,
      setActiveAccount: (next) => {
        activeAccount = next
      },
      patchAccountInList: (next) => {
        accountsList = patchExistingAccountInList(accountsList, next)
      },
    })
    expect(afterSignOut).toBe(false)
    expect((await vault.listAccounts()).map((a) => a.accountId)).toEqual([savedB.accountId])
  })
})
