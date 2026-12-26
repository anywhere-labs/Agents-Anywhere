/**
 * Pure helper utilities shared by `AuthDomainService` to keep the Cordis service class focused
 * on lifecycle, single-flight refresh, and reactive store publishing.
 */

import {
  ControlApiError,
  loginWithPassword,
  normalizeServerUrl,
  registerWithPassword,
} from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import type { DesktopBridge, DesktopStateSnapshot } from "@/lib/platform/desktop"
import {
  DEFAULT_PREFERENCES,
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type { UserView } from "@/lib/types/v3"
import { invalidateDriveQuota } from "@/lib/workbench/device-info"
import type { ObservableStore } from "@/lib/kernel/store"

export interface AuthDomainSnapshot {
  readonly ready: boolean
  readonly accounts: StoredAccountSession[]
  readonly allAccounts: StoredAccountSession[]
  readonly activeAccountId: string | null
  readonly activeAccount: StoredAccountSession | null
  readonly desktopSsoAccount: StoredAccountSession | null
  readonly clientIdentity: ClientIdentityRecord | null
  readonly preferences: UserPreferences
  readonly authEpoch: number
  readonly remoteLogoutPromptSeq: number
}

export interface AuthDomainServiceConfig {
  readonly store?: ObservableStore<AuthDomainSnapshot>
  readonly skipInitialHydration?: boolean
  readonly onRefreshDesktopState?: () => Promise<unknown>
}

export function createInitialAuthDomainSnapshot(): AuthDomainSnapshot {
  return {
    ready: false,
    accounts: [],
    allAccounts: [],
    activeAccountId: null,
    activeAccount: null,
    desktopSsoAccount: null,
    clientIdentity: null,
    preferences: DEFAULT_PREFERENCES,
    authEpoch: 0,
    remoteLogoutPromptSeq: 0,
  }
}

export const OFFLINE_ACCOUNT_ID = "local::offline"

export type AuthSyncMessage =
  | { type: "session_expired"; accountId: string; email?: string }
  | { type: "signed_out"; accountId: string }
  | { type: "signed_out_all" }
  | { type: "session_updated"; accountId: string }

export interface DesktopSsoInputs {
  readonly loggedIn: boolean
  readonly serverUrl: string | null
  readonly userId: string | null
  readonly userEmail: string | null
  readonly userName: string | null
  readonly deviceName: string | null
}

export function withCrossTabLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined
  if (!locks?.request) return task()
  return locks.request(name, task) as Promise<T>
}

export function extractDesktopSsoInputs(
  status: DesktopStateSnapshot["status"] | null | undefined,
): DesktopSsoInputs {
  return {
    loggedIn: Boolean(status?.logged_in),
    serverUrl: status?.server_url ?? null,
    userId: status?.user?.id ?? null,
    userEmail: status?.user?.email ?? null,
    userName: status?.user?.name ?? null,
    deviceName: status?.device_name ?? null,
  }
}

export function sameDesktopSsoInputs(a: DesktopSsoInputs, b: DesktopSsoInputs): boolean {
  return (
    a.loggedIn === b.loggedIn &&
    a.serverUrl === b.serverUrl &&
    a.userId === b.userId &&
    a.userEmail === b.userEmail &&
    a.userName === b.userName &&
    a.deviceName === b.deviceName
  )
}

export function synthesizeDesktopSsoAccount(
  inputs: DesktopSsoInputs,
  desktopSsoUser: { readonly accountId: string; readonly user: UserView } | null,
): StoredAccountSession | null {
  if (!inputs.loggedIn || !inputs.serverUrl || !inputs.userId) return null
  const serverUrl = normalizeServerUrl(inputs.serverUrl)
  const accountId = `${serverUrl}::${inputs.userId}`
  const user: UserView =
    desktopSsoUser?.accountId === accountId
      ? desktopSsoUser.user
      : {
          id: inputs.userId,
          email: inputs.userEmail,
          display_name: inputs.userName || inputs.deviceName || inputs.userId,
          avatar: null,
          role: "user",
          created_at: new Date(0).toISOString(),
          plan: null,
          entitlements: {},
          active_context: null,
        }
  return {
    accountId,
    serverUrl,
    authMode: "desktop_sso",
    accessToken: "",
    refreshToken: null,
    expiresAt: Number.MAX_SAFE_INTEGER,
    user,
    lastUsedAt: 0,
  }
}

export function mergeAllAccounts(
  accounts: readonly StoredAccountSession[],
  desktopSsoAccount: StoredAccountSession | null,
): StoredAccountSession[] {
  if (!desktopSsoAccount) return [...accounts]
  if (accounts.some((a) => a.accountId === desktopSsoAccount.accountId)) return [...accounts]
  return [desktopSsoAccount, ...accounts]
}

export function resolveActiveAccount(
  allAccounts: readonly StoredAccountSession[],
  activeAccountId: string | null,
  desktopSsoAccount: StoredAccountSession | null,
): StoredAccountSession | null {
  return (
    allAccounts.find((a) => a.accountId === activeAccountId) ??
    desktopSsoAccount ??
    allAccounts[0] ??
    null
  )
}

export function isDesktopAuthExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return (
    err instanceof SessionExpiredError ||
    (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
    /(not signed in|not logged in|unauthenticated|session expired|refresh failed|invalid_grant|\b401\b|\b403\b)/iu.test(
      msg,
    )
  )
}

export async function clearDesktopLocalOnlyProfileFlag(
  bridge: DesktopBridge,
  profileId: string | null,
): Promise<void> {
  if (!profileId || !bridge.settings?.get || !bridge.settings?.update) return
  try {
    const settings = await bridge.settings.get()
    if (Array.isArray(settings.localOnlyProfiles) && settings.localOnlyProfiles.includes(profileId)) {
      await bridge.settings.update({
        localOnlyProfiles: settings.localOnlyProfiles.filter((pid) => pid !== profileId),
      })
    }
  } catch {
    // Non-fatal: sign-out already succeeded.
  }
}

export interface AuthSignInHost {
  readonly guard: { invalidateAccount(id: string): void }
  readonly expiredAccounts: Set<string>
  getClientId(): string | null
  commit(patch: { accounts: StoredAccountSession[]; activeAccountId: string; bumpEpoch: true }): void
  broadcast(msg: AuthSyncMessage): void
}

export async function runPersistAccountSession(
  host: AuthSignInHost,
  session: StoredAccountSession,
): Promise<void> {
  host.guard.invalidateAccount(session.accountId)
  host.expiredAccounts.delete(session.accountId)
  const saved = await vault.saveAccountSession(session)
  await vault.updatePreferences({ defaultServerUrl: session.serverUrl })
  const all = await vault.listAccounts()
  const hydratedList = all.map((a) => (a.accountId === saved.accountId ? { ...a, user: session.user } : a))
  invalidateDriveQuota({ clear: true })
  host.commit({ accounts: hydratedList, activeAccountId: saved.accountId, bumpEpoch: true })
  host.broadcast({ type: "session_updated", accountId: saved.accountId })
}

export async function runSignInLocal(
  host: AuthSignInHost,
  params: { serverUrl: string; email: string; password: string },
): Promise<void> {
  const serverUrl = normalizeServerUrl(params.serverUrl)
  const clientId = host.getClientId() ?? (await vault.getOrCreateClientIdentity()).clientId
  const res = await loginWithPassword(serverUrl, {
    email: params.email,
    password: params.password,
    client_id: clientId,
  })
  await runPersistAccountSession(host, {
    accountId: `${serverUrl}::${res.user.id}`,
    serverUrl,
    authMode: "local",
    accessToken: res.access_token,
    refreshToken: res.refresh_token,
    expiresAt: Date.now() + res.expires_in * 1000,
    user: res.user,
    lastUsedAt: Date.now(),
  })
}

export async function runRegisterLocal(
  host: AuthSignInHost,
  params: {
    serverUrl: string
    email: string
    password: string
    displayName: string
    setupToken?: string
  },
): Promise<void> {
  const serverUrl = normalizeServerUrl(params.serverUrl)
  const clientId = host.getClientId() ?? (await vault.getOrCreateClientIdentity()).clientId
  const res = await registerWithPassword(serverUrl, {
    email: params.email,
    password: params.password,
    display_name: params.displayName,
    setup_token: params.setupToken,
    client_id: clientId,
  })
  await runPersistAccountSession(host, {
    accountId: `${serverUrl}::${res.user.id}`,
    serverUrl,
    authMode: "local",
    accessToken: res.access_token,
    refreshToken: res.refresh_token,
    expiresAt: Date.now() + res.expires_in * 1000,
    user: res.user,
    lastUsedAt: Date.now(),
  })
}

export interface AuthSyncHandlerHost {
  readonly guard: { invalidateAccount(id: string): void; invalidateAll(): void }
  readonly expiredAccounts: Set<string>
  getActiveAccountId(): string | null
  commit(patch: {
    accounts?: StoredAccountSession[]
    activeAccountId?: string | null
    desktopSsoAccount?: StoredAccountSession | null
    bumpEpoch?: boolean
    remoteLogoutPromptSeq?: number
  }): void
  clearDesktopSsoUser(): void
  broadcast(msg: AuthSyncMessage): void
  refreshDesktopState(): Promise<unknown>
  bumpRemoteLogoutPrompt(): void
}

export function handleAuthBroadcastMessage(
  host: AuthSyncHandlerHost,
  msg: AuthSyncMessage,
  isAlive: () => boolean,
  reconcilePush: (accounts: StoredAccountSession[]) => Promise<unknown>,
  sessionExpiredFlagKey: string,
): void {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return
  if (msg.type === "session_expired" || msg.type === "signed_out") {
    host.guard.invalidateAccount(msg.accountId)
    if (msg.type === "session_expired") {
      host.expiredAccounts.add(msg.accountId)
      try {
        sessionStorage.setItem(sessionExpiredFlagKey, msg.email ?? "")
      } catch {
        // Ignore storage failures.
      }
    } else {
      host.expiredAccounts.delete(msg.accountId)
    }
    invalidateDriveQuota({ clear: true })
    void vault.listAccounts().then((rest) => {
      if (!isAlive()) return
      const curActive = host.getActiveAccountId()
      host.commit({
        accounts: rest,
        activeAccountId: curActive === msg.accountId ? (rest[0]?.accountId ?? null) : curActive,
        bumpEpoch: true,
      })
      void reconcilePush(rest).catch(() => undefined)
    })
  } else if (msg.type === "signed_out_all") {
    host.guard.invalidateAll()
    host.expiredAccounts.clear()
    invalidateDriveQuota({ clear: true })
    host.commit({ accounts: [], activeAccountId: null, bumpEpoch: true })
    void reconcilePush([]).catch(() => undefined)
  } else if (msg.type === "session_updated") {
    host.expiredAccounts.delete(msg.accountId)
    void vault.listAccounts().then((all) => {
      if (isAlive()) host.commit({ accounts: all })
    })
  }
}

export async function runHandleRemoteLogout(
  host: AuthSyncHandlerHost,
  unbindPush: (accounts: StoredAccountSession[], clientId: string | null) => Promise<unknown>,
): Promise<void> {
  host.guard.invalidateAll()
  const priorAccounts = await vault.listAccounts().catch(() => [])
  const priorIdentity = await vault.getOrCreateClientIdentity().catch(() => null)
  await vault.clearAllAccountSessions().catch(() => undefined)
  await unbindPush(priorAccounts, priorIdentity?.clientId ?? null).catch(() => undefined)
  invalidateDriveQuota({ clear: true })
  host.clearDesktopSsoUser()
  host.commit({ accounts: [], activeAccountId: null, desktopSsoAccount: null, bumpEpoch: true })
  host.broadcast({ type: "signed_out_all" })
  await host.refreshDesktopState()
  host.bumpRemoteLogoutPrompt()
}
