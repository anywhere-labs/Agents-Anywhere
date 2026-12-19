// Guarded multi-account token refresh & login-epoch tracking (P1-1).
//
// Invariants:
// - Background token refresh and profile sync NEVER change `active_account_id` in IndexedDB or memory.
// - Signing out (single or all), session expiry, or explicit re-login immediately invalidates the
//   account's in-memory generation and detaches any in-flight refresh promise so stale refreshes
//   cannot resurrect a removed account or clobber a newer login epoch.
// - Conditional IDB persistence (`updateAccountSessionIfCurrent`) verifies existence + `loginEpoch`
//   atomically inside a single readwrite transaction, preventing cross-tab resurrection as well.

import { SessionExpiredError } from "@/lib/auth/session"
import type { StoredAccountSession } from "@/lib/storage/idb"
import type { UserView } from "@/lib/types/v3"

export interface AccountSessionVaultPort {
  listAccounts(): Promise<StoredAccountSession[]>
  updateAccountSessionIfCurrent(
    session: StoredAccountSession,
    options?: { expectedEpoch?: string | null; updateCredentials?: boolean }
  ): Promise<StoredAccountSession | null>
}

export interface GuardedRefreshParams {
  current: StoredAccountSession
  vault: AccountSessionVaultPort
  withLock: <T>(name: string, task: () => Promise<T>) => Promise<T>
  refreshCredentials: (stored: StoredAccountSession) => Promise<StoredAccountSession>
  isExpiredAccount: (accountId: string) => boolean
  expireSession: (stored: StoredAccountSession) => Promise<void>
  getActiveAccount: () => StoredAccountSession | null
  setActiveAccount: (next: StoredAccountSession) => void
  patchAccountInList: (next: StoredAccountSession) => void
  onSessionPersisted?: (next: StoredAccountSession, isActiveAccount: boolean) => void
  isAuthExpiredError: (err: unknown) => boolean
  now?: () => number
}

export interface GuardedProfilePersistParams {
  accountId: string
  expectedEpoch: string | null
  freshUser: UserView
  vault: AccountSessionVaultPort
  withLock: <T>(name: string, task: () => Promise<T>) => Promise<T>
  getActiveAccount: () => StoredAccountSession | null
  setActiveAccount: (next: StoredAccountSession) => void
  patchAccountInList: (next: StoredAccountSession) => void
}

interface InFlightRefreshEntry {
  gen: number
  promise: Promise<string>
}

export class AccountSessionGuard {
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Map<string, InFlightRefreshEntry>()
  private globalEpoch = 0

  getGeneration(accountId: string): number {
    return (this.generations.get(accountId) ?? 0) + this.globalEpoch
  }

  isCurrent(accountId: string, capturedGen: number): boolean {
    return this.getGeneration(accountId) === capturedGen
  }

  /**
   * Immediately invalidates an account's login generation and detaches any in-flight refresh.
   * Must be called synchronously on sign-out, expiry, re-login, and cross-tab sign-out notices.
   */
  invalidateAccount(accountId: string): number {
    const next = (this.generations.get(accountId) ?? 0) + 1
    this.generations.set(accountId, next)
    this.inFlight.delete(accountId)
    return next + this.globalEpoch
  }

  /** Immediately invalidates every account's generation and detaches all in-flight refreshes. */
  invalidateAll(): void {
    this.globalEpoch += 1_000_000
    this.inFlight.clear()
  }

  /**
   * Deduplicates & runs an in-flight Desktop SSO token fetch, detaching cleanly on invalidation.
   */
  runDeduplicated(accountId: string, factory: () => Promise<string>): Promise<string> {
    const startGen = this.getGeneration(accountId)
    const existing = this.inFlight.get(accountId)
    if (existing && existing.gen === startGen) {
      return existing.promise
    }
    const promise = factory().finally(() => {
      const entry = this.inFlight.get(accountId)
      if (entry && entry.promise === promise) {
        this.inFlight.delete(accountId)
      }
    })
    this.inFlight.set(accountId, { gen: startGen, promise })
    return promise
  }

  /**
   * Refreshes an account's token while strictly preventing:
   * 1. Switching the active account back to `current.accountId` when the user switched mid-refresh.
   * 2. Re-inserting `current.accountId` when the user signed out mid-refresh (in this tab or another).
   * 3. Overwriting a newer login epoch when the user signed out and signed back in mid-refresh.
   */
  async refreshAccessToken(params: GuardedRefreshParams): Promise<string> {
    const {
      current,
      vault,
      withLock,
      refreshCredentials,
      isExpiredAccount,
      expireSession,
      getActiveAccount,
      setActiveAccount,
      patchAccountInList,
      onSessionPersisted,
      isAuthExpiredError,
    } = params
    const now = params.now ?? Date.now
    const accountId = current.accountId
    const startGen = this.getGeneration(accountId)
    const expectedEpoch = current.loginEpoch ?? null

    if (isExpiredAccount(accountId)) throw new SessionExpiredError()
    if (current.expiresAt - now() > 60_000) {
      return current.accessToken
    }
    if (!current.refreshToken) {
      if (current.expiresAt <= now()) {
        if (this.isCurrent(accountId, startGen)) {
          await expireSession(current)
        }
        throw new SessionExpiredError()
      }
      return current.accessToken
    }

    const existing = this.inFlight.get(accountId)
    if (existing && existing.gen === startGen) {
      return existing.promise
    }

    const promise = withLock(`aa-v3-token-refresh:${accountId}`, async () => {
      if (!this.isCurrent(accountId, startGen)) {
        throw new SessionExpiredError("Account session was invalidated during token refresh")
      }
      const listed = await vault.listAccounts()
      const stored = listed.find((a) => a.accountId === accountId)
      // Account was removed (signed out here or in another tab) or replaced by a newer login epoch.
      if (!stored || (stored.loginEpoch ?? null) !== expectedEpoch) {
        throw new SessionExpiredError("Account session no longer active")
      }

      let next: StoredAccountSession
      let didRefresh = false
      if (stored.expiresAt - now() > 60_000) {
        const liveActive = getActiveAccount()
        const liveUser =
          liveActive?.accountId === stored.accountId && (liveActive.loginEpoch ?? null) === expectedEpoch
            ? liveActive.user
            : stored.user
        next = { ...stored, user: liveUser }
      } else if (!stored.refreshToken) {
        if (stored.expiresAt <= now()) {
          if (this.isCurrent(accountId, startGen)) {
            await expireSession(stored)
          }
          throw new SessionExpiredError()
        }
        return stored.accessToken
      } else {
        try {
          next = await refreshCredentials(stored)
          didRefresh = true
        } catch (err) {
          if (isAuthExpiredError(err)) {
            if (this.isCurrent(accountId, startGen)) {
              await expireSession(stored)
            }
            throw new SessionExpiredError()
          }
          throw err
        }
      }

      // Re-check in-memory invalidation AFTER the async network refresh!
      if (!this.isCurrent(accountId, startGen)) {
        throw new SessionExpiredError("Account session was invalidated during token refresh")
      }

      let committed: StoredAccountSession = {
        ...next,
        loginEpoch: stored.loginEpoch,
        lastUsedAt: stored.lastUsedAt,
      }

      if (didRefresh) {
        // Atomic conditional update: NEVER writes `active_account_id`, NEVER resurrects a removed account.
        const written = await vault.updateAccountSessionIfCurrent(committed, {
          expectedEpoch,
          updateCredentials: true,
        })
        if (!written || !this.isCurrent(accountId, startGen)) {
          throw new SessionExpiredError("Account session was removed during token refresh")
        }
        // Keep live user entitlements in memory while adopting persisted metadata (lastUsedAt/loginEpoch).
        committed = {
          ...written,
          user: next.user,
        }
        const liveActiveNow = getActiveAccount()
        const isStillActive =
          liveActiveNow?.accountId === committed.accountId &&
          (liveActiveNow.loginEpoch ?? null) === expectedEpoch
        onSessionPersisted?.(committed, isStillActive)
      }

      const tokenChanged =
        didRefresh ||
        committed.accessToken !== current.accessToken ||
        committed.expiresAt !== current.expiresAt ||
        committed.refreshToken !== current.refreshToken

      if (tokenChanged && this.isCurrent(accountId, startGen)) {
        const liveActive = getActiveAccount()
        if (
          liveActive?.accountId === committed.accountId &&
          (liveActive.loginEpoch ?? null) === expectedEpoch
        ) {
          setActiveAccount(committed)
        }
        patchAccountInList(committed)
      }

      return committed.accessToken
    })

    const entry: InFlightRefreshEntry = { gen: startGen, promise }
    this.inFlight.set(accountId, entry)
    try {
      return await promise
    } finally {
      if (this.inFlight.get(accountId) === entry) {
        this.inFlight.delete(accountId)
      }
    }
  }

  /**
   * Conditionally persists a refreshed user profile WITHOUT switching `active_account_id` or
   * resurrecting a signed-out account.
   */
  async persistRefreshedProfile(params: GuardedProfilePersistParams): Promise<boolean> {
    const {
      accountId,
      expectedEpoch,
      freshUser,
      vault,
      withLock,
      getActiveAccount,
      setActiveAccount,
      patchAccountInList,
    } = params
    const startGen = this.getGeneration(accountId)

    let persisted = false
    await withLock(`aa-v3-token-refresh:${accountId}`, async () => {
      if (!this.isCurrent(accountId, startGen)) return
      const latest = (await vault.listAccounts()).find((a) => a.accountId === accountId)
      if (!latest || (latest.loginEpoch ?? null) !== expectedEpoch) return
      const written = await vault.updateAccountSessionIfCurrent(
        { ...latest, user: freshUser },
        { expectedEpoch, updateCredentials: false }
      )
      if (!written || !this.isCurrent(accountId, startGen)) return
      persisted = true
      const withLiveUser: StoredAccountSession = { ...written, user: freshUser }
      const liveActive = getActiveAccount()
      if (
        liveActive?.accountId === accountId &&
        (liveActive.loginEpoch ?? null) === expectedEpoch
      ) {
        setActiveAccount(withLiveUser)
      }
      patchAccountInList(withLiveUser)
    })
    return persisted
  }
}

/**
 * Pure list-patch helper: updates an account ONLY if it still exists in the list with matching epoch.
 * Never re-inserts a removed account!
 */
export function patchExistingAccountInList(
  prev: StoredAccountSession[],
  updated: StoredAccountSession
): StoredAccountSession[] {
  let changed = false
  const targetEpoch = updated.loginEpoch ?? null
  const next = prev.map((a) => {
    if (a.accountId !== updated.accountId) return a
    if ((a.loginEpoch ?? null) !== targetEpoch) return a
    changed = true
    return updated
  })
  return changed ? next : prev
}
