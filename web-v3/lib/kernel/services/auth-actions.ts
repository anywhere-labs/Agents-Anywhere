/**
 * Account sign-in, sign-out, expiry, and token-refresh executors backing `AuthDomainService`.
 * Extracted from `auth-domain.ts` so the Cordis service stays concise (<= 350L) and focused on
 * lifecycle & store ownership.
 */

import {
  ControlApiError,
  fetchMe,
  logoutLocalSession,
  refreshLocalSession,
} from "@/lib/api/control-http"
import { AccountSessionGuard, patchExistingAccountInList } from "@/lib/auth/account-session-guard"
import { refreshOidcSession } from "@/lib/auth/oidc"
import { SESSION_EXPIRED_FLAG, SessionExpiredError } from "@/lib/auth/session"
import { unbindAccountsWebPushOnSignOut } from "@/lib/notifications/web-push-auth"
import type { DesktopBridge } from "@/lib/platform/desktop"
import { vault, type StoredAccountSession } from "@/lib/storage/idb"
import type { UserView } from "@/lib/types/v3"
import { invalidateDriveQuota } from "@/lib/workbench/device-info"
import {
  clearDesktopLocalOnlyProfileFlag,
  isDesktopAuthExpiredError,
  withCrossTabLock,
  type AuthSyncMessage,
} from "./auth-helpers"

export interface AuthCommitPatch {
  readonly accounts?: StoredAccountSession[]
  readonly activeAccountId?: string | null
  readonly desktopSsoAccount?: StoredAccountSession | null
  readonly bumpEpoch?: boolean
}

export interface SignOutHooks {
  readonly beforeDesktopLogout?: () => Promise<void>
  readonly afterDesktopLogout?: () => Promise<void>
  readonly desktopActiveProfileId?: string | null
  readonly desktopLoggedIn?: boolean
}

export interface AuthActionsHost {
  readonly guard: AccountSessionGuard
  readonly expiredAccounts: Set<string>
  getDesktopBridge(): DesktopBridge | null
  getSnapshot(): {
    readonly accounts: StoredAccountSession[]
    readonly allAccounts: StoredAccountSession[]
    readonly activeAccountId: string | null
    readonly activeAccount: StoredAccountSession | null
    readonly desktopSsoAccount: StoredAccountSession | null
    readonly clientIdentity: { readonly clientId: string } | null
  }
  commit(patch: AuthCommitPatch): void
  broadcast(msg: AuthSyncMessage): void
  setDesktopSsoUser(next: { readonly accountId: string; readonly user: UserView } | null): void
  refreshDesktopState(): Promise<unknown>
}

export async function runExpireSession(
  host: AuthActionsHost,
  session: StoredAccountSession,
): Promise<void> {
  if (session.authMode === "desktop_sso") return
  const removed = await vault.removeAccountSession(session.accountId, {
    expectedEpoch: session.loginEpoch ?? null,
  })
  if (!removed) return
  host.guard.invalidateAccount(session.accountId)
  host.expiredAccounts.add(session.accountId)
  try {
    sessionStorage.setItem(SESSION_EXPIRED_FLAG, session.user?.email ?? "")
  } catch {
    // Ignore storage failures.
  }
  const rest = await vault.listAccounts()
  const currentClientId =
    host.getSnapshot().clientIdentity?.clientId ??
    (await vault.getOrCreateClientIdentity().catch(() => null))?.clientId ??
    null
  await unbindAccountsWebPushOnSignOut({
    accountsToSignOut: [session],
    remainingAccounts: rest,
    clientId: currentClientId,
    clearLocalPref: false,
  }).catch(() => undefined)
  invalidateDriveQuota({ clear: true })
  const prev = host.getSnapshot()
  host.commit({
    accounts: rest,
    activeAccountId:
      prev.activeAccountId === session.accountId ? (rest[0]?.accountId ?? null) : prev.activeAccountId,
    bumpEpoch: true,
  })
  host.broadcast({
    type: "session_expired",
    accountId: session.accountId,
    email: session.user?.email ?? undefined,
  })
  if (session.authMode === "local" && session.refreshToken) {
    await logoutLocalSession(session.serverUrl, session.refreshToken).catch(() => undefined)
  }
}

export async function runGetFreshAccessToken(host: AuthActionsHost): Promise<string> {
  const current = host.getSnapshot().activeAccount
  if (!current) throw new Error("Not signed in")

  if (current.authMode === "desktop_sso") {
    const bridge = host.getDesktopBridge()
    if (!bridge) throw new Error("Desktop bridge unavailable")
    return host.guard.runDeduplicated(current.accountId, async () => {
      try {
        const tok = await bridge.auth.getAccessToken(60)
        return tok.access_token
      } catch (err) {
        if (isDesktopAuthExpiredError(err)) {
          host.setDesktopSsoUser(null)
          void host.refreshDesktopState()
          throw new SessionExpiredError(err instanceof Error ? err.message : String(err))
        }
        throw err
      }
    })
  }

  return host.guard.refreshAccessToken({
    current,
    vault,
    withLock: withCrossTabLock,
    refreshCredentials: async (stored) => {
      if (stored.authMode === "oidc") return refreshOidcSession(stored)
      const refreshed = await refreshLocalSession(stored.serverUrl, stored.refreshToken!)
      return {
        ...stored,
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token,
        expiresAt: Date.now() + refreshed.expires_in * 1000,
        user: refreshed.user,
      }
    },
    isExpiredAccount: (accountId) => host.expiredAccounts.has(accountId),
    expireSession: (session) => runExpireSession(host, session),
    getActiveAccount: () => host.getSnapshot().activeAccount,
    setActiveAccount: (next) => {
      host.commit({ accounts: patchExistingAccountInList(host.getSnapshot().accounts, next) })
    },
    patchAccountInList: (next) => {
      host.commit({ accounts: patchExistingAccountInList(host.getSnapshot().accounts, next) })
    },
    onSessionPersisted: (next, isStillActive) => {
      if (isStillActive) invalidateDriveQuota()
      host.broadcast({ type: "session_updated", accountId: next.accountId })
    },
    isAuthExpiredError: (err) =>
      err instanceof SessionExpiredError || (err instanceof ControlApiError && err.status === 401),
  })
}

export async function runRefreshAccountProfile(
  host: AuthActionsHost,
  lastMeRefresh: { accountId: string; at: number },
  force: boolean,
): Promise<UserView | null> {
  const acct = host.getSnapshot().activeAccount
  if (!acct) return null
  const expectedEpoch = acct.loginEpoch ?? null
  const nowMs = Date.now()
  if (!force && lastMeRefresh.accountId === acct.accountId && nowMs - lastMeRefresh.at < 15_000) {
    return acct.user
  }
  lastMeRefresh.accountId = acct.accountId
  lastMeRefresh.at = nowMs
  try {
    const tok = await runGetFreshAccessToken(host)
    const freshUser = await fetchMe(acct.serverUrl, tok, { force })
    const liveNow = host.getSnapshot().activeAccount
    if (liveNow?.accountId !== acct.accountId || (liveNow?.loginEpoch ?? null) !== expectedEpoch) {
      return null
    }
    const prevUser = liveNow.user
    const userChanged = JSON.stringify(prevUser) !== JSON.stringify(freshUser)
    const entitlementsChanged =
      prevUser.plan !== freshUser.plan ||
      JSON.stringify(prevUser.entitlements ?? {}) !== JSON.stringify(freshUser.entitlements ?? {})
    if (userChanged) {
      if (acct.authMode === "desktop_sso") {
        host.setDesktopSsoUser({ accountId: acct.accountId, user: freshUser })
      } else {
        await host.guard.persistRefreshedProfile({
          accountId: acct.accountId,
          expectedEpoch,
          freshUser,
          vault,
          withLock: withCrossTabLock,
          getActiveAccount: () => host.getSnapshot().activeAccount,
          setActiveAccount: (next) => {
            host.commit({ accounts: patchExistingAccountInList(host.getSnapshot().accounts, next) })
          },
          patchAccountInList: (next) => {
            host.commit({ accounts: patchExistingAccountInList(host.getSnapshot().accounts, next) })
          },
        })
      }
    }
    if (force || entitlementsChanged) invalidateDriveQuota()
    return freshUser
  } catch (err) {
    if (err instanceof ControlApiError && err.status === 401) {
      if (acct.authMode === "desktop_sso") {
        host.setDesktopSsoUser(null)
        void host.refreshDesktopState()
      } else {
        void runExpireSession(host, acct)
      }
    }
    return null
  }
}

export async function runSignOutAccount(
  host: AuthActionsHost,
  accountId?: string,
  hooks?: SignOutHooks,
): Promise<void> {
  const snap = host.getSnapshot()
  const id = accountId ?? snap.activeAccount?.accountId
  if (!id) return
  const target = snap.allAccounts.find((a) => a.accountId === id)
  const isDesktopSsoMatch =
    target?.authMode === "desktop_sso" ||
    (snap.desktopSsoAccount !== null && snap.desktopSsoAccount.accountId === id)
  const stored = snap.accounts.find((a) => a.accountId === id)

  host.guard.invalidateAccount(id)

  if (isDesktopSsoMatch) {
    const bridge = host.getDesktopBridge()
    if (bridge) {
      await hooks?.beforeDesktopLogout?.()
      try {
        await bridge.auth.logout({ unbind: true })
      } catch (err) {
        await hooks?.afterDesktopLogout?.()
        throw err
      }
      await clearDesktopLocalOnlyProfileFlag(bridge, hooks?.desktopActiveProfileId ?? null)
      await hooks?.afterDesktopLogout?.()
    }
    host.setDesktopSsoUser(null)
    invalidateDriveQuota({ clear: true })
    host.commit({ desktopSsoAccount: null, bumpEpoch: true })
  }

  if (stored) {
    await vault.removeAccountSession(id)
    const rest = await vault.listAccounts()
    const current = host.getSnapshot()
    invalidateDriveQuota({ clear: true })
    host.commit({
      accounts: rest,
      activeAccountId:
        current.activeAccountId === id ? (rest[0]?.accountId ?? null) : current.activeAccountId,
      bumpEpoch: true,
    })
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: [stored],
      remainingAccounts: rest,
      clientId: current.clientIdentity?.clientId ?? null,
    }).catch(() => undefined)
    host.broadcast({ type: "signed_out", accountId: id })
    if (stored.authMode === "local" && stored.refreshToken) {
      await logoutLocalSession(stored.serverUrl, stored.refreshToken).catch(() => undefined)
    }
  }
}

export async function runSignOutAllAccounts(
  host: AuthActionsHost,
  hooks?: SignOutHooks,
): Promise<void> {
  host.guard.invalidateAll()
  const snap = host.getSnapshot()
  const accountsSnapshot = [...snap.accounts]
  const localRevocations = accountsSnapshot
    .filter((acct) => acct.authMode === "local" && Boolean(acct.refreshToken))
    .map((acct) => ({ serverUrl: acct.serverUrl, refreshToken: acct.refreshToken! }))

  const bridge = host.getDesktopBridge()
  if (bridge && hooks?.desktopLoggedIn) {
    await hooks.beforeDesktopLogout?.()
    try {
      await bridge.auth.logout({ unbind: true })
    } catch (err) {
      await hooks.afterDesktopLogout?.()
      throw err
    }
    await clearDesktopLocalOnlyProfileFlag(bridge, hooks.desktopActiveProfileId ?? null)
    await hooks.afterDesktopLogout?.()
    host.setDesktopSsoUser(null)
  }
  await vault.clearAllAccountSessions()
  invalidateDriveQuota({ clear: true })
  host.commit({ accounts: [], activeAccountId: null, desktopSsoAccount: null, bumpEpoch: true })
  await unbindAccountsWebPushOnSignOut({
    accountsToSignOut: accountsSnapshot,
    remainingAccounts: [],
    clientId: snap.clientIdentity?.clientId ?? null,
  }).catch(() => undefined)
  host.broadcast({ type: "signed_out_all" })
  for (const item of localRevocations) {
    await logoutLocalSession(item.serverUrl, item.refreshToken).catch(() => undefined)
  }
}
