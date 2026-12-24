/**
 * Layer 1 Cordis domain service — `AuthDomainService` (`"authDomain"`).
 *
 * Owns browser vault hydration, Desktop SSO account synthesis (via `ctx.hostEnv.desktopBridge`),
 * single-flight access-token refresh (`AccountSessionGuard`), cross-tab `BroadcastChannel` sync,
 * monotonic `authEpoch`, remote device logout handling, and user preferences — publishing a
 * single immutable `ObservableStore<AuthDomainSnapshot>` for lower layers and React slices.
 */

import { Context, Service } from "cordis"

import { AccountSessionGuard, patchExistingAccountInList } from "@/lib/auth/account-session-guard"
import { SESSION_EXPIRED_FLAG } from "@/lib/auth/session"
import {
  reconcileWebPushAllowlist,
  unbindAccountsWebPushOnSignOut,
} from "@/lib/notifications/web-push-auth"
import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import {
  evaluateRemoteLogoutSeq,
  readStoredRemoteLogoutSeq,
  writeStoredRemoteLogoutSeq,
} from "@/lib/platform/remote-logout"
import {
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type { UserView } from "@/lib/types/v3"
import { invalidateDriveQuota } from "@/lib/workbench/device-info"
import { ObservableStore, type ReadonlyObservableStore } from "@/lib/kernel/store"
import {
  runExpireSession,
  runGetFreshAccessToken,
  runRefreshAccountProfile,
  runSignOutAccount,
  runSignOutAllAccounts,
  type AuthActionsHost,
  type SignOutHooks,
} from "./auth-actions"
import {
  createInitialAuthDomainSnapshot,
  extractDesktopSsoInputs,
  handleAuthBroadcastMessage,
  mergeAllAccounts,
  resolveActiveAccount,
  runHandleRemoteLogout,
  runPersistAccountSession,
  runRegisterLocal,
  runSignInLocal,
  sameDesktopSsoInputs,
  synthesizeDesktopSsoAccount,
  type AuthDomainServiceConfig,
  type AuthDomainSnapshot,
  type AuthSignInHost,
  type AuthSyncHandlerHost,
  type AuthSyncMessage,
  type DesktopSsoInputs,
} from "./auth-helpers"

export type { SignOutHooks } from "./auth-actions"
export {
  createInitialAuthDomainSnapshot,
  OFFLINE_ACCOUNT_ID,
  type AuthDomainServiceConfig,
  type AuthDomainSnapshot,
} from "./auth-helpers"

export class AuthDomainService extends Service {
  static override readonly name = "authDomain"
  static readonly inject = ["hostEnv"] as const

  readonly store: ReadonlyObservableStore<AuthDomainSnapshot>
  private readonly _store: ObservableStore<AuthDomainSnapshot>
  private readonly _config: AuthDomainServiceConfig
  private readonly _guard = new AccountSessionGuard()
  private readonly _expiredAccounts = new Set<string>()
  private readonly _lastMeRefresh = { accountId: "", at: 0 }
  private _channel: BroadcastChannel | null = null
  private _desktopSsoInputs: DesktopSsoInputs = extractDesktopSsoInputs(null)
  private _desktopSsoUser: { readonly accountId: string; readonly user: UserView } | null = null
  private _lastRemoteLogoutSeq: number | null = null
  private _refreshDesktopStateHook: (() => Promise<unknown>) | null

  constructor(ctx: Context, config: AuthDomainServiceConfig = {}) {
    super(ctx, "authDomain")
    this._config = config
    this._store = config.store ?? new ObservableStore<AuthDomainSnapshot>(createInitialAuthDomainSnapshot())
    this.store = this._store
    this._refreshDesktopStateHook = config.onRefreshDesktopState ?? null
  }

  private _actionsHost(): AuthActionsHost {
    return {
      guard: this._guard,
      expiredAccounts: this._expiredAccounts,
      getDesktopBridge: () => this.ctx.hostEnv.desktopBridge,
      getSnapshot: () => this._store.getSnapshot(),
      commit: (patch) => this._commitAuthState(patch),
      broadcast: (msg) => this._broadcast(msg),
      setDesktopSsoUser: (next) => {
        this._desktopSsoUser = next
        this._commitAuthState({
          desktopSsoAccount: synthesizeDesktopSsoAccount(this._desktopSsoInputs, next),
        })
      },
      refreshDesktopState: async () => this._refreshDesktopStateHook?.(),
    }
  }

  /** Register a Desktop state refresh hook and return a reference-checked disposer. */
  setRefreshDesktopStateHook(fn: (() => Promise<unknown>) | null): () => void {
    this._refreshDesktopStateHook = fn
    if (!fn) return () => undefined
    return () => {
      if (this._refreshDesktopStateHook === fn) {
        this._refreshDesktopStateHook = null
      }
    }
  }

  getSnapshot(): AuthDomainSnapshot {
    return this._store.getSnapshot()
  }

  getAccountGeneration(accountId: string): number {
    return this._guard.getGeneration(accountId)
  }

  isAccountGenerationCurrent(accountId: string, gen: number): boolean {
    return this._guard.isCurrent(accountId, gen)
  }

  [Service.init]() {
    let alive = true
    if (!this._config.skipInitialHydration) {
      void this._hydrateFromVault(() => alive)
    }

    if (typeof BroadcastChannel !== "undefined") {
      try {
        const channel = new BroadcastChannel("aa-v3-auth")
        this._channel = channel
        channel.onmessage = (event: MessageEvent<AuthSyncMessage>) => {
          if (alive) {
            handleAuthBroadcastMessage(
              this._syncHandlerHost(),
              event.data,
              () => alive,
              (rest) => reconcileWebPushAllowlist({ accounts: rest, clientId: null }),
              SESSION_EXPIRED_FLAG,
            )
          }
        }
      } catch {
        this._channel = null
      }
    }

    return () => {
      alive = false
      if (this._channel) {
        this._channel.close()
        this._channel = null
      }
    }
  }

  private async _hydrateFromVault(isAlive: () => boolean): Promise<void> {
    try {
      const [identity, savedAccounts, savedActiveId, prefs] = await Promise.all([
        vault.getOrCreateClientIdentity(),
        vault.listAccounts(),
        vault.getActiveAccountId(),
        vault.getPreferences(),
      ])
      if (!isAlive()) return
      this._commitAuthState({
        accounts: savedAccounts,
        activeAccountId: savedActiveId ?? savedAccounts[0]?.accountId ?? null,
        clientIdentity: identity,
        preferences: prefs,
        ready: true,
      })
      void reconcileWebPushAllowlist({ accounts: savedAccounts, clientId: identity.clientId }).catch(
        () => undefined,
      )
    } catch {
      if (isAlive()) this._store.patch({ ready: true })
    }
  }

  private _commitAuthState(patch: {
    accounts?: StoredAccountSession[]
    activeAccountId?: string | null
    desktopSsoAccount?: StoredAccountSession | null
    clientIdentity?: ClientIdentityRecord | null
    preferences?: UserPreferences
    ready?: boolean
    bumpEpoch?: boolean
    remoteLogoutPromptSeq?: number
  }): void {
    const prev = this._store.getSnapshot()
    const accounts = patch.accounts ?? prev.accounts
    const desktopSsoAccount =
      patch.desktopSsoAccount !== undefined ? patch.desktopSsoAccount : prev.desktopSsoAccount
    const activeAccountId =
      patch.activeAccountId !== undefined ? patch.activeAccountId : prev.activeAccountId
    const allAccounts = mergeAllAccounts(accounts, desktopSsoAccount)
    const activeAccount = resolveActiveAccount(allAccounts, activeAccountId, desktopSsoAccount)
    const activeChanged = prev.activeAccount?.accountId !== activeAccount?.accountId
    this._store.patch({
      accounts,
      allAccounts,
      activeAccountId,
      activeAccount,
      desktopSsoAccount,
      clientIdentity: patch.clientIdentity !== undefined ? patch.clientIdentity : prev.clientIdentity,
      preferences: patch.preferences !== undefined ? patch.preferences : prev.preferences,
      ready: patch.ready !== undefined ? patch.ready : prev.ready,
      authEpoch: patch.bumpEpoch || activeChanged ? prev.authEpoch + 1 : prev.authEpoch,
      remoteLogoutPromptSeq:
        patch.remoteLogoutPromptSeq !== undefined
          ? patch.remoteLogoutPromptSeq
          : prev.remoteLogoutPromptSeq,
    })
  }

  private _broadcast(msg: AuthSyncMessage): void {
    try {
      this._channel?.postMessage(msg)
    } catch {
      // Ignore closed/unsupported BroadcastChannel.
    }
  }

  private _syncHandlerHost(): AuthSyncHandlerHost {
    return {
      guard: this._guard,
      expiredAccounts: this._expiredAccounts,
      getActiveAccountId: () => this._store.getSnapshot().activeAccountId,
      commit: (patch) => this._commitAuthState(patch),
      clearDesktopSsoUser: () => {
        this._desktopSsoUser = null
      },
      broadcast: (msg) => this._broadcast(msg),
      refreshDesktopState: async () => this._refreshDesktopStateHook?.(),
      bumpRemoteLogoutPrompt: () =>
        this._commitAuthState({ remoteLogoutPromptSeq: this._store.getSnapshot().remoteLogoutPromptSeq + 1 }),
    }
  }

  /** Synchronize Desktop Connector status into SSO account synthesis and remote-logout detection. */
  syncDesktopStatus(status: DesktopStateSnapshot["status"] | null | undefined): void {
    const nextInputs = extractDesktopSsoInputs(status)
    if (!sameDesktopSsoInputs(this._desktopSsoInputs, nextInputs)) {
      this._desktopSsoInputs = nextInputs
      this._commitAuthState({
        desktopSsoAccount: synthesizeDesktopSsoAccount(nextInputs, this._desktopSsoUser),
      })
    }
    if (!status) return
    if (this._lastRemoteLogoutSeq === null) {
      this._lastRemoteLogoutSeq = readStoredRemoteLogoutSeq()
    }
    const evaluation = evaluateRemoteLogoutSeq({
      seq: status.remote_logout_seq,
      loggedIn: nextInputs.loggedIn,
      lastHandledSeq: this._lastRemoteLogoutSeq,
    })
    if (evaluation.nextStoredSeq !== this._lastRemoteLogoutSeq) {
      this._lastRemoteLogoutSeq = evaluation.nextStoredSeq
      writeStoredRemoteLogoutSeq(evaluation.nextStoredSeq)
    }
    if (evaluation.shouldPromptSignIn) {
      void runHandleRemoteLogout(this._syncHandlerHost(), (accountsToSignOut, clientId) =>
        unbindAccountsWebPushOnSignOut({ accountsToSignOut, remainingAccounts: [], clientId }),
      )
    }
  }

  private _signInHost(): AuthSignInHost {
    return {
      guard: this._guard,
      expiredAccounts: this._expiredAccounts,
      getClientId: () => this._store.getSnapshot().clientIdentity?.clientId ?? null,
      commit: (patch) => this._commitAuthState(patch),
      broadcast: (msg) => this._broadcast(msg),
    }
  }

  expireSession = (session: StoredAccountSession) => runExpireSession(this._actionsHost(), session)
  getFreshAccessToken = () => runGetFreshAccessToken(this._actionsHost())
  refreshAccountProfile = (force = false) => runRefreshAccountProfile(this._actionsHost(), this._lastMeRefresh, force)
  signInLocal = (params: { serverUrl: string; email: string; password: string }) =>
    runSignInLocal(this._signInHost(), params)
  registerLocal = (params: {
    serverUrl: string
    email: string
    password: string
    displayName: string
    setupToken?: string
  }) => runRegisterLocal(this._signInHost(), params)
  saveOidcAccount = (session: StoredAccountSession) => runPersistAccountSession(this._signInHost(), session)
  signOutAccount = (accountId?: string, hooks?: SignOutHooks) => runSignOutAccount(this._actionsHost(), accountId, hooks)
  signOutAllAccounts = (hooks?: SignOutHooks) => runSignOutAllAccounts(this._actionsHost(), hooks)

  switchAccount = async (accountId: string): Promise<void> => {
    const snap = this._store.getSnapshot()
    const target = snap.allAccounts.find((a) => a.accountId === accountId)
    if (!target) return
    if (target.authMode !== "desktop_sso") {
      const selected = await vault.selectAccountSession(accountId)
      if (!selected) return
      invalidateDriveQuota({ clear: true })
      this._commitAuthState({
        accounts: patchExistingAccountInList(snap.accounts, { ...selected, user: target.user }),
        activeAccountId: accountId,
        bumpEpoch: true,
      })
      return
    }
    await vault.setActiveAccountId(accountId)
    invalidateDriveQuota({ clear: true })
    this._commitAuthState({ activeAccountId: accountId, bumpEpoch: true })
  }

  updatePreferences = async (patch: Partial<UserPreferences>): Promise<UserPreferences> => {
    const next = await vault.updatePreferences(patch)
    this._store.patch({ preferences: next })
    return next
  }

  regenerateClientIdentity = async (): Promise<ClientIdentityRecord> => {
    const fresh = await vault.regenerateClientIdentity()
    this._store.patch({ clientIdentity: fresh })
    return fresh
  }
}

declare module "cordis" {
  interface Context {
    authDomain: AuthDomainService
  }
}
