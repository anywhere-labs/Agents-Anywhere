"use client"

/**
 * Account sessions, IndexedDB vault hydration, cross-tab auth sync (`BroadcastChannel`),
 * remote-logout detection, token refresh coordination, profile refresh, sign-in/out, and preferences.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import {
  ControlApiError,
  fetchMe,
  loginWithPassword,
  logoutLocalSession,
  normalizeServerUrl,
  refreshLocalSession,
  registerWithPassword,
} from "@/lib/api/control-http"
import {
  AccountSessionGuard,
  patchExistingAccountInList,
} from "@/lib/auth/account-session-guard"
import { refreshOidcSession } from "@/lib/auth/oidc"
import { SESSION_EXPIRED_FLAG, SessionExpiredError } from "@/lib/auth/session"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  reconcileWebPushAllowlist,
  unbindAccountsWebPushOnSignOut,
} from "@/lib/notifications/web-push-auth"
import {
  getDesktopBridge,
  type DesktopLocalConnection,
  type DesktopStateSnapshot,
} from "@/lib/platform/desktop"
import {
  evaluateRemoteLogoutSeq,
  readStoredRemoteLogoutSeq,
  writeStoredRemoteLogoutSeq,
} from "@/lib/platform/remote-logout"
import {
  DEFAULT_PREFERENCES,
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import { invalidateDriveQuota } from "@/lib/workbench/device-info"
import {
  resetDeviceProjectsAccount,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import type { UserView } from "@/lib/types/v3"

import {
  OFFLINE_ACCOUNT_ID,
  useIsomorphicLayoutEffect,
  withCrossTabLock,
  type AuthSyncMessage,
} from "./helpers"

export interface UseWorkbenchAuthOptions {
  desktopState: DesktopStateSnapshot | null
  desktopLoggedIn: boolean
  desktopSsoAccount: StoredAccountSession | null
  setDesktopSsoUser: Dispatch<SetStateAction<{ accountId: string; user: UserView } | null>>
  refreshDesktopState: () => Promise<void>
  localConnRef: MutableRefObject<DesktopLocalConnection | null>
  tunnelsRef: MutableRefObject<DeviceTunnelManager | null>
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  preferencesRef: MutableRefObject<UserPreferences>
  projectsStateRef: MutableRefObject<DeviceProjectsState>
  accountGuardRef: MutableRefObject<AccountSessionGuard>
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
}

export function useWorkbenchAuth({
  desktopState,
  desktopLoggedIn,
  desktopSsoAccount,
  setDesktopSsoUser,
  refreshDesktopState,
  localConnRef,
  tunnelsRef,
  activeAccountRef,
  preferencesRef,
  projectsStateRef,
  accountGuardRef,
  updateProjectsState,
}: UseWorkbenchAuthOptions) {
  const [ready, setReady] = useState(false)
  const [accounts, setAccounts] = useState<StoredAccountSession[]>([])
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null)
  const [clientIdentity, setClientIdentity] = useState<ClientIdentityRecord | null>(null)
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_PREFERENCES)
  const [remoteLogoutPromptSeq, setRemoteLogoutPromptSeq] = useState(0)
  const lastRemoteLogoutSeqRef = useRef<number | null>(null)

  const expiredAccountsRef = useRef(new Set<string>())
  const authChannelRef = useRef<BroadcastChannel | null>(null)
  const lastMeRefreshRef = useRef<{ accountId: string; at: number }>({ accountId: "", at: 0 })

  const allAccounts = useMemo(() => {
    if (!desktopSsoAccount) return accounts
    if (accounts.some((a) => a.accountId === desktopSsoAccount.accountId)) return accounts
    return [desktopSsoAccount, ...accounts]
  }, [accounts, desktopSsoAccount])

  const activeAccount = useMemo(
    () =>
      allAccounts.find((a) => a.accountId === activeAccountId) ??
      desktopSsoAccount ??
      allAccounts[0] ??
      null,
    [allAccounts, activeAccountId, desktopSsoAccount]
  )

  useIsomorphicLayoutEffect(() => {
    activeAccountRef.current = activeAccount
  }, [activeAccount, activeAccountRef])

  useIsomorphicLayoutEffect(() => {
    preferencesRef.current = preferences
  }, [preferences, preferencesRef])

  // Initial IndexedDB vault hydration
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [identity, savedAccounts, savedActiveId, prefs] = await Promise.all([
          vault.getOrCreateClientIdentity(),
          vault.listAccounts(),
          vault.getActiveAccountId(),
          vault.getPreferences(),
        ])
        if (!alive) return
        const resolvedActiveId = savedActiveId ?? savedAccounts[0]?.accountId ?? null
        const resolvedActive =
          savedAccounts.find((a) => a.accountId === resolvedActiveId) ?? savedAccounts[0] ?? null
        if (!activeAccountRef.current && resolvedActive) {
          activeAccountRef.current = resolvedActive
        }
        setClientIdentity(identity)
        setAccounts(savedAccounts)
        setActiveAccountId(resolvedActiveId)
        setPreferences(prefs)
        void reconcileWebPushAllowlist({ accounts: savedAccounts, clientId: identity.clientId }).catch(
          () => undefined
        )
      } finally {
        if (alive) setReady(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [activeAccountRef])

  const broadcastAuthSync = useCallback((msg: AuthSyncMessage) => {
    try {
      authChannelRef.current?.postMessage(msg)
    } catch {
      // Ignore closed/unsupported BroadcastChannel.
    }
  }, [])

  // Detect remote device sign-out ("在此设备上登出"): when the local Connector wipes credentials
  // and advances `remote_logout_seq`, clear renderer auth state and open the standard sign-in dialog once.
  const desktopStatusPresent = Boolean(desktopState?.status)
  const desktopRemoteLogoutSeq = desktopState?.status?.remote_logout_seq
  useEffect(() => {
    if (!desktopStatusPresent) return
    if (lastRemoteLogoutSeqRef.current === null) {
      lastRemoteLogoutSeqRef.current = readStoredRemoteLogoutSeq()
    }
    const evaluation = evaluateRemoteLogoutSeq({
      seq: desktopRemoteLogoutSeq,
      loggedIn: desktopLoggedIn,
      lastHandledSeq: lastRemoteLogoutSeqRef.current,
    })
    if (evaluation.nextStoredSeq !== lastRemoteLogoutSeqRef.current) {
      lastRemoteLogoutSeqRef.current = evaluation.nextStoredSeq
      writeStoredRemoteLogoutSeq(evaluation.nextStoredSeq)
    }
    if (!evaluation.shouldPromptSignIn) return
    void (async () => {
      accountGuardRef.current.invalidateAll()
      activeAccountRef.current = null
      const priorAccounts = await vault.listAccounts().catch(() => [])
      const priorIdentity = await vault.getOrCreateClientIdentity().catch(() => null)
      await vault.clearAllAccountSessions().catch(() => undefined)
      await unbindAccountsWebPushOnSignOut({
        accountsToSignOut: priorAccounts,
        remainingAccounts: [],
        clientId: priorIdentity?.clientId ?? null,
      }).catch(() => undefined)
      invalidateDriveQuota({ clear: true })
      setDesktopSsoUser(null)
      setAccounts([])
      setActiveAccountId(null)
      broadcastAuthSync({ type: "signed_out_all" })
      await refreshDesktopState()
      setRemoteLogoutPromptSeq((n) => n + 1)
    })()
  }, [
    accountGuardRef,
    activeAccountRef,
    broadcastAuthSync,
    desktopLoggedIn,
    desktopRemoteLogoutSeq,
    desktopStatusPresent,
    refreshDesktopState,
    setDesktopSsoUser,
  ])

  // Cross-tab auth synchronization: propagate sign-out, expiry, and refreshed tokens
  // across browser tabs so stale tabs never keep spamming `POST /auth/refresh` (401).
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return
    let channel: BroadcastChannel | null = null
    try {
      channel = new BroadcastChannel("aa-v3-auth")
    } catch {
      return
    }
    authChannelRef.current = channel
    let alive = true
    channel.onmessage = (event: MessageEvent<AuthSyncMessage>) => {
      if (!alive) return
      const msg = event.data
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return
      if (msg.type === "session_expired") {
        accountGuardRef.current.invalidateAccount(msg.accountId)
        expiredAccountsRef.current.add(msg.accountId)
        try {
          sessionStorage.setItem(SESSION_EXPIRED_FLAG, msg.email ?? "")
        } catch {
          // Ignore storage failures.
        }
        invalidateDriveQuota({ clear: true })
        void vault.listAccounts().then((rest) => {
          if (!alive) return
          setAccounts(rest)
          setActiveAccountId((prev) => (prev === msg.accountId ? (rest[0]?.accountId ?? null) : prev))
          void reconcileWebPushAllowlist({ accounts: rest, clientId: null }).catch(() => undefined)
        })
      } else if (msg.type === "signed_out") {
        accountGuardRef.current.invalidateAccount(msg.accountId)
        expiredAccountsRef.current.delete(msg.accountId)
        invalidateDriveQuota({ clear: true })
        void vault.listAccounts().then((rest) => {
          if (!alive) return
          setAccounts(rest)
          setActiveAccountId((prev) => (prev === msg.accountId ? (rest[0]?.accountId ?? null) : prev))
          void reconcileWebPushAllowlist({ accounts: rest, clientId: null }).catch(() => undefined)
        })
      } else if (msg.type === "signed_out_all") {
        accountGuardRef.current.invalidateAll()
        expiredAccountsRef.current.clear()
        activeAccountRef.current = null
        invalidateDriveQuota({ clear: true })
        setAccounts([])
        setActiveAccountId(null)
        void reconcileWebPushAllowlist({ accounts: [], clientId: null }).catch(() => undefined)
      } else if (msg.type === "session_updated") {
        expiredAccountsRef.current.delete(msg.accountId)
        void vault.listAccounts().then((all) => {
          if (!alive) return
          const updated = all.find((a) => a.accountId === msg.accountId)
          if (updated && activeAccountRef.current?.accountId === updated.accountId) {
            activeAccountRef.current = updated
          }
          setAccounts(all)
        })
      }
    }
    return () => {
      alive = false
      if (authChannelRef.current === channel) authChannelRef.current = null
      channel?.close()
    }
  }, [accountGuardRef, activeAccountRef])

  const expireSession = useCallback(
    async (session: StoredAccountSession) => {
      if (session.authMode === "desktop_sso") return
      const expectedEpoch = session.loginEpoch ?? null
      const removed = await vault.removeAccountSession(session.accountId, { expectedEpoch })
      if (!removed) return
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.add(session.accountId)
      try {
        sessionStorage.setItem(SESSION_EXPIRED_FLAG, session.user?.email ?? "")
      } catch {
        // Ignore storage failures
      }
      const rest = await vault.listAccounts()
      const currentClientId =
        clientIdentity?.clientId ?? (await vault.getOrCreateClientIdentity().catch(() => null))?.clientId ?? null
      await unbindAccountsWebPushOnSignOut({
        accountsToSignOut: [session],
        remainingAccounts: rest,
        clientId: currentClientId,
        clearLocalPref: false,
      }).catch(() => undefined)
      invalidateDriveQuota({ clear: true })
      setAccounts(rest)
      setActiveAccountId((prev) => (prev === session.accountId ? (rest[0]?.accountId ?? null) : prev))
      broadcastAuthSync({
        type: "session_expired",
        accountId: session.accountId,
        email: session.user?.email ?? undefined,
      })
      if (session.authMode === "local" && session.refreshToken) {
        await logoutLocalSession(session.serverUrl, session.refreshToken).catch(() => undefined)
      }
    },
    [accountGuardRef, broadcastAuthSync, clientIdentity?.clientId]
  )

  const getFreshAccessToken = useCallback(async (): Promise<string> => {
    const current = activeAccountRef.current
    if (!current) throw new Error("Not signed in")

    // Desktop SSO custody: Connector refreshes and manages the token natively.
    if (current.authMode === "desktop_sso") {
      const bridge = getDesktopBridge()
      if (!bridge) throw new Error("Desktop bridge unavailable")
      return accountGuardRef.current.runDeduplicated(current.accountId, async () => {
        try {
          const tok = await bridge.auth.getAccessToken(60)
          return tok.access_token
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
            /(not signed in|not logged in|unauthenticated|session expired|refresh failed|invalid_grant|\b401\b|\b403\b)/iu.test(
              msg
            )
          ) {
            setDesktopSsoUser(null)
            void refreshDesktopState()
            throw new SessionExpiredError(msg)
          }
          throw err
        }
      })
    }

    return accountGuardRef.current.refreshAccessToken({
      current,
      vault,
      withLock: withCrossTabLock,
      refreshCredentials: async (stored) => {
        if (stored.authMode === "oidc") {
          return refreshOidcSession(stored)
        }
        const refreshed = await refreshLocalSession(stored.serverUrl, stored.refreshToken!)
        return {
          ...stored,
          accessToken: refreshed.access_token,
          refreshToken: refreshed.refresh_token,
          expiresAt: Date.now() + refreshed.expires_in * 1000,
          user: refreshed.user,
        }
      },
      isExpiredAccount: (accountId) => expiredAccountsRef.current.has(accountId),
      expireSession,
      getActiveAccount: () => activeAccountRef.current,
      setActiveAccount: (next) => {
        activeAccountRef.current = next
      },
      patchAccountInList: (next) => {
        setAccounts((prev) => patchExistingAccountInList(prev, next))
      },
      onSessionPersisted: (next, isStillActive) => {
        if (isStillActive) invalidateDriveQuota()
        broadcastAuthSync({ type: "session_updated", accountId: next.accountId })
      },
      isAuthExpiredError: (err) =>
        err instanceof SessionExpiredError || (err instanceof ControlApiError && err.status === 401),
    })
  }, [accountGuardRef, activeAccountRef, broadcastAuthSync, expireSession, refreshDesktopState, setDesktopSsoUser])

  const refreshAccountProfile = useCallback(
    async (force = false): Promise<UserView | null> => {
      const acct = activeAccountRef.current
      if (!acct) return null
      const expectedEpoch = acct.loginEpoch ?? null
      const nowMs = Date.now()
      if (
        !force &&
        lastMeRefreshRef.current.accountId === acct.accountId &&
        nowMs - lastMeRefreshRef.current.at < 15_000
      ) {
        return acct.user
      }
      lastMeRefreshRef.current = { accountId: acct.accountId, at: nowMs }
      try {
        const tok = await getFreshAccessToken()
        const freshUser = await fetchMe(acct.serverUrl, tok, { force })
        if (
          activeAccountRef.current?.accountId !== acct.accountId ||
          (activeAccountRef.current?.loginEpoch ?? null) !== expectedEpoch
        ) {
          return null
        }
        const prevUser = activeAccountRef.current.user
        const userChanged = JSON.stringify(prevUser) !== JSON.stringify(freshUser)
        const entitlementsChanged =
          prevUser.plan !== freshUser.plan ||
          JSON.stringify(prevUser.entitlements ?? {}) !== JSON.stringify(freshUser.entitlements ?? {})
        if (userChanged) {
          if (acct.authMode === "desktop_sso") {
            setDesktopSsoUser({ accountId: acct.accountId, user: freshUser })
          } else {
            await accountGuardRef.current.persistRefreshedProfile({
              accountId: acct.accountId,
              expectedEpoch,
              freshUser,
              vault,
              withLock: withCrossTabLock,
              getActiveAccount: () => activeAccountRef.current,
              setActiveAccount: (next) => {
                activeAccountRef.current = next
              },
              patchAccountInList: (next) => {
                setAccounts((prev) => patchExistingAccountInList(prev, next))
              },
            })
          }
        }
        if (force || entitlementsChanged) {
          invalidateDriveQuota()
        }
        return freshUser
      } catch (err) {
        if (err instanceof ControlApiError && err.status === 401) {
          if (acct.authMode === "desktop_sso") {
            setDesktopSsoUser(null)
            void refreshDesktopState()
          } else {
            void expireSession(acct)
          }
        }
        return null
      }
    },
    [accountGuardRef, activeAccountRef, expireSession, getFreshAccessToken, refreshDesktopState, setDesktopSsoUser]
  )

  const signInLocal = useCallback(
    async (params: { serverUrl: string; email: string; password: string }) => {
      const serverUrl = normalizeServerUrl(params.serverUrl)
      const identity = clientIdentity ?? (await vault.getOrCreateClientIdentity())
      const res = await loginWithPassword(serverUrl, {
        email: params.email,
        password: params.password,
        client_id: identity.clientId,
      })
      const session: StoredAccountSession = {
        accountId: `${serverUrl}::${res.user.id}`,
        serverUrl,
        authMode: "local",
        accessToken: res.access_token,
        refreshToken: res.refresh_token,
        expiresAt: Date.now() + res.expires_in * 1000,
        user: res.user,
        lastUsedAt: Date.now(),
      }
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.delete(session.accountId)
      const saved = await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      const hydratedList = all.map((a) =>
        a.accountId === saved.accountId ? { ...a, user: session.user } : a
      )
      const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
        ...saved,
        user: session.user,
      }
      activeAccountRef.current = liveSaved
      setAccounts(hydratedList)
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(saved.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
    },
    [accountGuardRef, activeAccountRef, broadcastAuthSync, clientIdentity]
  )

  const registerLocal = useCallback(
    async (params: {
      serverUrl: string
      email: string
      password: string
      displayName: string
      setupToken?: string
    }) => {
      const serverUrl = normalizeServerUrl(params.serverUrl)
      const identity = clientIdentity ?? (await vault.getOrCreateClientIdentity())
      const res = await registerWithPassword(serverUrl, {
        email: params.email,
        password: params.password,
        display_name: params.displayName,
        setup_token: params.setupToken,
        client_id: identity.clientId,
      })
      const session: StoredAccountSession = {
        accountId: `${serverUrl}::${res.user.id}`,
        serverUrl,
        authMode: "local",
        accessToken: res.access_token,
        refreshToken: res.refresh_token,
        expiresAt: Date.now() + res.expires_in * 1000,
        user: res.user,
        lastUsedAt: Date.now(),
      }
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.delete(session.accountId)
      const saved = await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: serverUrl })
      const all = await vault.listAccounts()
      const hydratedList = all.map((a) =>
        a.accountId === saved.accountId ? { ...a, user: session.user } : a
      )
      const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
        ...saved,
        user: session.user,
      }
      activeAccountRef.current = liveSaved
      setAccounts(hydratedList)
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(saved.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
    },
    [accountGuardRef, activeAccountRef, broadcastAuthSync, clientIdentity]
  )

  const saveOidcAccount = useCallback(
    async (session: StoredAccountSession) => {
      accountGuardRef.current.invalidateAccount(session.accountId)
      expiredAccountsRef.current.delete(session.accountId)
      const saved = await vault.saveAccountSession(session)
      await vault.updatePreferences({ defaultServerUrl: session.serverUrl })
      const all = await vault.listAccounts()
      const hydratedList = all.map((a) =>
        a.accountId === saved.accountId ? { ...a, user: session.user } : a
      )
      const liveSaved = hydratedList.find((a) => a.accountId === saved.accountId) ?? {
        ...saved,
        user: session.user,
      }
      activeAccountRef.current = liveSaved
      setAccounts(hydratedList)
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(saved.accountId)
      broadcastAuthSync({ type: "session_updated", accountId: saved.accountId })
    },
    [accountGuardRef, activeAccountRef, broadcastAuthSync]
  )

  const switchAccount = useCallback(
    async (accountId: string) => {
      const target = allAccounts.find((a) => a.accountId === accountId)
      if (!target) return
      activeAccountRef.current = target
      if (target.authMode !== "desktop_sso") {
        const selected = await vault.selectAccountSession(accountId)
        if (!selected) return
        const nextWithLiveUser: StoredAccountSession = { ...selected, user: target.user }
        activeAccountRef.current = nextWithLiveUser
        setAccounts((prev) => patchExistingAccountInList(prev, nextWithLiveUser))
      } else {
        await vault.setActiveAccountId(accountId)
      }
      invalidateDriveQuota({ clear: true })
      setActiveAccountId(accountId)
    },
    [activeAccountRef, allAccounts]
  )

  const signOutAccount = useCallback(
    async (accountId?: string) => {
      const id = accountId ?? activeAccountRef.current?.accountId
      if (!id) return
      const target = allAccounts.find((a) => a.accountId === id)
      const isDesktopSsoMatch =
        target?.authMode === "desktop_sso" ||
        (desktopSsoAccount !== null && desktopSsoAccount.accountId === id)
      const hasStoredSession = accounts.some((a) => a.accountId === id)

      // Synchronously invalidate the account's generation & detach any in-flight refresh BEFORE any await.
      accountGuardRef.current.invalidateAccount(id)

      if (isDesktopSsoMatch) {
        const bridge = getDesktopBridge()
        if (bridge) {
          const profileIdToClear = desktopState?.status?.active_profile_id ?? null
          // Close open local business streams first so even an older attached Connector drains immediately.
          const localId = localConnRef.current?.deviceId
          if (localId) {
            await tunnelsRef.current?.closeDevice(localId).catch(() => undefined)
          }
          try {
            await bridge.auth.logout({ unbind: true })
          } catch (err) {
            await refreshDesktopState()
            throw err
          }
          if (profileIdToClear && bridge.settings?.get && bridge.settings?.update) {
            try {
              const s = await bridge.settings.get()
              if (Array.isArray(s.localOnlyProfiles) && s.localOnlyProfiles.includes(profileIdToClear)) {
                await bridge.settings.update({
                  localOnlyProfiles: s.localOnlyProfiles.filter((pid) => pid !== profileIdToClear),
                })
              }
            } catch {
              // Non-fatal: sign-out already succeeded.
            }
          }
          await refreshDesktopState()
        }
        if (projectsStateRef.current.accountId === id) {
          updateProjectsState((prev) =>
            resetDeviceProjectsAccount(prev, OFFLINE_ACCOUNT_ID, {
              preserveDeviceId: localConnRef.current?.deviceId,
            })
          )
        }
        setDesktopSsoUser(null)
        invalidateDriveQuota({ clear: true })
      }

      if (hasStoredSession) {
        const stored = accounts.find((a) => a.accountId === id)
        // Remove from IDB FIRST so concurrent/cross-tab in-flight refreshes see the deletion immediately
        // and cannot resurrect the account while the server-side revoke request is in flight.
        await vault.removeAccountSession(id)
        const rest = await vault.listAccounts()
        if (projectsStateRef.current.accountId === id) {
          const nextAccountId = rest[0]?.accountId ?? OFFLINE_ACCOUNT_ID
          updateProjectsState((prev) =>
            resetDeviceProjectsAccount(prev, nextAccountId, {
              preserveDeviceId: !rest[0] ? localConnRef.current?.deviceId : null,
            })
          )
        }
        if (activeAccountRef.current?.accountId === id) {
          activeAccountRef.current = rest[0] ?? null
        }
        setAccounts(rest)
        invalidateDriveQuota({ clear: true })
        setActiveAccountId((prev) => (prev === id ? (rest[0]?.accountId ?? null) : prev))
        if (stored) {
          await unbindAccountsWebPushOnSignOut({
            accountsToSignOut: [stored],
            remainingAccounts: rest,
            clientId: clientIdentity?.clientId ?? null,
          }).catch(() => undefined)
        }
        broadcastAuthSync({ type: "signed_out", accountId: id })
        if (stored?.authMode === "local" && stored.refreshToken) {
          await logoutLocalSession(stored.serverUrl, stored.refreshToken).catch(() => undefined)
        }
      }
    },
    [
      accountGuardRef,
      accounts,
      activeAccountRef,
      allAccounts,
      broadcastAuthSync,
      clientIdentity?.clientId,
      desktopSsoAccount,
      desktopState?.status?.active_profile_id,
      localConnRef,
      projectsStateRef,
      refreshDesktopState,
      setDesktopSsoUser,
      tunnelsRef,
      updateProjectsState,
    ]
  )

  const signOutAllAccounts = useCallback(async () => {
    // Synchronously invalidate all account generations & detach every in-flight refresh BEFORE any await.
    accountGuardRef.current.invalidateAll()
    const accountsSnapshot = [...accounts]
    const localRevocations = accountsSnapshot
      .filter((acct) => acct.authMode === "local" && Boolean(acct.refreshToken))
      .map((acct) => ({ serverUrl: acct.serverUrl, refreshToken: acct.refreshToken! }))

    const bridge = getDesktopBridge()
    if (bridge && desktopState?.status?.logged_in) {
      const profileIdToClear = desktopState?.status?.active_profile_id ?? null
      const localId = localConnRef.current?.deviceId
      if (localId) {
        await tunnelsRef.current?.closeDevice(localId).catch(() => undefined)
      }
      try {
        await bridge.auth.logout({ unbind: true })
      } catch (err) {
        await refreshDesktopState()
        throw err
      }
      if (profileIdToClear && bridge.settings?.get && bridge.settings?.update) {
        try {
          const s = await bridge.settings.get()
          if (Array.isArray(s.localOnlyProfiles) && s.localOnlyProfiles.includes(profileIdToClear)) {
            await bridge.settings.update({
              localOnlyProfiles: s.localOnlyProfiles.filter((pid) => pid !== profileIdToClear),
            })
          }
        } catch {
          // Non-fatal: sign-out already succeeded.
        }
      }
      await refreshDesktopState()
      setDesktopSsoUser(null)
    }
    await vault.clearAllAccountSessions()
    updateProjectsState((prev) =>
      resetDeviceProjectsAccount(prev, OFFLINE_ACCOUNT_ID, {
        preserveDeviceId: localConnRef.current?.deviceId,
      })
    )
    activeAccountRef.current = null
    invalidateDriveQuota({ clear: true })
    setAccounts([])
    setActiveAccountId(null)
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: accountsSnapshot,
      remainingAccounts: [],
      clientId: clientIdentity?.clientId ?? null,
    }).catch(() => undefined)
    broadcastAuthSync({ type: "signed_out_all" })
    for (const item of localRevocations) {
      await logoutLocalSession(item.serverUrl, item.refreshToken).catch(() => undefined)
    }
  }, [
    accountGuardRef,
    accounts,
    activeAccountRef,
    broadcastAuthSync,
    clientIdentity?.clientId,
    desktopState?.status?.active_profile_id,
    desktopState?.status?.logged_in,
    localConnRef,
    refreshDesktopState,
    setDesktopSsoUser,
    tunnelsRef,
    updateProjectsState,
  ])

  const updatePreferences = useCallback(async (patch: Partial<UserPreferences>) => {
    const next = await vault.updatePreferences(patch)
    setPreferences(next)
    return next
  }, [])

  const setOrchesEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled ? { orchesEnabled: true } : { orchesEnabled: false, assistantPrimary: false }
      )
    },
    [updatePreferences]
  )

  const setOrchesAssistantEnabled = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true }
          : { orchesAssistantEnabled: false, assistantPrimary: false }
      )
    },
    [updatePreferences]
  )

  const setAssistantPrimary = useCallback(
    async (enabled: boolean) => {
      await updatePreferences(
        enabled
          ? { orchesEnabled: true, orchesAssistantEnabled: true, assistantPrimary: true }
          : { assistantPrimary: false }
      )
    },
    [updatePreferences]
  )

  return {
    ready,
    accounts,
    allAccounts,
    activeAccount,
    clientIdentity,
    setClientIdentity,
    preferences,
    setPreferences,
    remoteLogoutPromptSeq,
    expireSession,
    getFreshAccessToken,
    refreshAccountProfile,
    signInLocal,
    registerLocal,
    saveOidcAccount,
    switchAccount,
    signOutAccount,
    signOutAllAccounts,
    updatePreferences,
    setOrchesEnabled,
    setOrchesAssistantEnabled,
    setAssistantPrimary,
  }
}
