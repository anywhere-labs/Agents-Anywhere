"use client"

/**
 * Self-contained React hook for Tokens Anywhere OAuth 2.0 / RFC 8628 Device Flow,
 * managed API key refresh, catalog loading, USD balance polling, and per-model overrides.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import {
  EMPTY_TOKENS_OVERRIDES,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  buildTokensProfile,
  DEFAULT_DEVICE_CLIENT_ID,
  disconnectAccountTokens,
  fetchManagedTokensKey,
  fetchTokensBalanceWithAccessToken,
  fetchTokensCatalog,
  launchTokensAuthorize,
  loadAccountTokens,
  loadAccountTokensBalance,
  pollTokensDeviceOnce,
  refreshLocalTokensGrant,
  revokeTokensGrant,
  saveAccountTokensOverrides,
  startTokensDeviceFlow,
  TokensAuthError,
  type TokensCatalogResult,
  type TokensModelItem,
} from "@/lib/providers/tokens"
import {
  vault,
  type StoredAccountSession,
  type TokensModelConfig,
  type UserPreferences,
} from "@/lib/storage/idb"
import type {
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
} from "@/lib/types/v3"

export interface TokensErrorState {
  message: string
  isAuthError: boolean
}

export interface TokensDeviceFlowState {
  tokensUrl: string
  clientId: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  status: "starting" | "waiting" | "exchanging"
}

export type TokensConnectionSource = "server" | "local" | null

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve(true)
    }, Math.max(0, ms))
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function localConnectionToView(conn: {
  tokensUrl: string
  clientId: string
  key: string
  connectedAt: number
}): AssistantTokensView {
  return {
    connected: true,
    key: conn.key,
    prefix: conn.key.slice(0, 11),
    connected_at: new Date(conn.connectedAt).toISOString(),
    refreshed_at: null,
    kept: null,
    hint: null,
    tokens_url: conn.tokensUrl,
    client_id: conn.clientId,
  }
}

export function useTokensConnection({
  activeAccount,
  effectiveAccountId,
  desktopMode,
  preferences,
  getFreshAccessToken,
  updatePreferences,
}: {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  desktopMode: boolean
  preferences: UserPreferences
  getFreshAccessToken: () => Promise<string>
  updatePreferences: (patch: Partial<UserPreferences>) => Promise<UserPreferences>
}) {
  const { t } = useI18n()

  const [tokensStatus, setTokensStatus] = useState<AssistantTokensView | null>(null)
  const [tokensSource, setTokensSource] = useState<TokensConnectionSource>(null)
  const [tokensBalance, setTokensBalance] = useState<AssistantTokensBalanceView | null>(null)
  const [tokensBalanceLoading, setTokensBalanceLoading] = useState(false)
  const localTokensAccessRef = useRef<{
    accountId: string
    token: string
    expiresAt: number
  } | null>(null)
  const [tokensCatalog, setTokensCatalog] = useState<TokensCatalogResult | null>(null)
  const [localTokensOverrides, setLocalTokensOverrides] = useState<TokensModelOverrides | null>(null)
  const [tokensModels, setTokensModels] = useState<TokensModelItem[]>([])
  const [tokensLoading, setTokensLoading] = useState(false)
  const [tokensError, setTokensError] = useState<TokensErrorState | null>(null)
  const [tokensDeviceFlow, setTokensDeviceFlow] = useState<TokensDeviceFlowState | null>(null)

  const deviceAbortRef = useRef<AbortController | null>(null)
  const tokensModelConfigsRef = useRef<Record<string, TokensModelConfig>>(
    preferences.assistantTokensModelConfigs ?? {},
  )
  useEffect(() => {
    tokensModelConfigsRef.current = preferences.assistantTokensModelConfigs ?? {}
  }, [preferences.assistantTokensModelConfigs])

  useEffect(() => {
    return () => {
      deviceAbortRef.current?.abort()
      deviceAbortRef.current = null
    }
  }, [])

  const tokensModelConfigs = useMemo<Record<string, TokensModelConfig>>(
    () => preferences.assistantTokensModelConfigs ?? {},
    [preferences.assistantTokensModelConfigs],
  )

  const tokensOverrides = useMemo<TokensModelOverrides>(() => {
    if (tokensSource === "server" && tokensStatus?.model_overrides) {
      return tokensStatus.model_overrides
    }
    return localTokensOverrides ?? EMPTY_TOKENS_OVERRIDES
  }, [localTokensOverrides, tokensSource, tokensStatus])

  const tokensProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!tokensStatus?.connected || !tokensSource) return null
    return buildTokensProfile({
      status: tokensStatus,
      source: tokensSource,
      catalog: tokensCatalog,
      overrides: tokensOverrides,
      legacyModelConfigs: tokensModelConfigs,
    })
  }, [tokensCatalog, tokensModelConfigs, tokensOverrides, tokensSource, tokensStatus])

  const resetLocalState = useCallback(() => {
    deviceAbortRef.current?.abort()
    deviceAbortRef.current = null
    setTokensStatus(null)
    setTokensSource(null)
    setTokensBalance(null)
    setTokensCatalog(null)
    setLocalTokensOverrides(null)
    setTokensModels([])
    setTokensError(null)
    setTokensDeviceFlow(null)
  }, [])

  const abortDeviceFlow = useCallback(() => {
    deviceAbortRef.current?.abort()
    deviceAbortRef.current = null
    setTokensDeviceFlow(null)
  }, [])

  const refreshTokens = useCallback(async () => {
    if (!effectiveAccountId) return
    setTokensLoading(true)
    try {
      let serverStatus: AssistantTokensView | null = null
      let serverError: string | null = null
      if (activeAccount) {
        try {
          const tok = await getFreshAccessToken()
          serverStatus = await loadAccountTokens(activeAccount.serverUrl, tok)
        } catch (err) {
          serverError = err instanceof Error ? err.message : String(err)
        }
      }

      if (serverStatus?.connected && serverStatus.key) {
        setTokensStatus(serverStatus)
        setTokensSource("server")
        try {
          const catalog = await fetchTokensCatalog(serverStatus.tokens_url, serverStatus.key)
          setTokensCatalog(catalog)
          setTokensModels(catalog.legacyItems)
          setTokensError(null)
        } catch (err) {
          setTokensCatalog(null)
          setTokensModels([])
          setTokensError({
            message: err instanceof Error ? err.message : String(err),
            isAuthError: err instanceof TokensAuthError,
          })
        }
        return
      }

      const local = await vault.getLocalTokensConnection(effectiveAccountId)
      if (local) {
        let activeLocal = local
        setTokensStatus(localConnectionToView(activeLocal))
        setTokensSource("local")
        try {
          const catalog = await fetchTokensCatalog(activeLocal.tokensUrl, activeLocal.key)
          setTokensCatalog(catalog)
          setTokensModels(catalog.legacyItems)
          setTokensError(null)
          return
        } catch (err) {
          if (err instanceof TokensAuthError && activeLocal.refreshToken) {
            try {
              const refreshed = await refreshLocalTokensGrant(
                activeLocal.tokensUrl,
                activeLocal.clientId,
                activeLocal.refreshToken,
              )
              activeLocal = {
                ...activeLocal,
                refreshToken: refreshed.refreshToken ?? activeLocal.refreshToken,
              }
              await vault.saveLocalTokensConnection(effectiveAccountId, activeLocal)
              const freshKey = await fetchManagedTokensKey(
                activeLocal.tokensUrl,
                activeLocal.clientId,
                refreshed.accessToken,
              )
              activeLocal = { ...activeLocal, key: freshKey }
              await vault.saveLocalTokensConnection(effectiveAccountId, activeLocal)
              setTokensStatus(localConnectionToView(activeLocal))
              const catalog = await fetchTokensCatalog(activeLocal.tokensUrl, freshKey)
              setTokensCatalog(catalog)
              setTokensModels(catalog.legacyItems)
              setTokensError(null)
              return
            } catch (refreshErr) {
              setTokensCatalog(null)
              setTokensModels([])
              setTokensError({
                message: refreshErr instanceof Error ? refreshErr.message : String(refreshErr),
                isAuthError: refreshErr instanceof TokensAuthError,
              })
              return
            }
          }
          setTokensCatalog(null)
          setTokensModels([])
          setTokensError({
            message: err instanceof Error ? err.message : String(err),
            isAuthError: err instanceof TokensAuthError,
          })
          return
        }
      }

      if (serverStatus) {
        setTokensStatus(serverStatus)
        setTokensSource(null)
        setTokensCatalog(null)
        setTokensModels([])
        setTokensError(null)
      } else {
        setTokensStatus(null)
        setTokensSource(null)
        setTokensCatalog(null)
        setTokensModels([])
        setTokensError(
          serverError && !desktopMode ? { message: serverError, isAuthError: false } : null,
        )
      }
    } finally {
      setTokensLoading(false)
    }
  }, [activeAccount, desktopMode, effectiveAccountId, getFreshAccessToken])

  const startTokensDeviceConnect = useCallback(
    async (options: { tokensUrl: string; clientId?: string }) => {
      if (!effectiveAccountId) return
      deviceAbortRef.current?.abort()
      const ctrl = new AbortController()
      deviceAbortRef.current = ctrl
      const targetAccountId = effectiveAccountId
      const clientId = options.clientId?.trim() || DEFAULT_DEVICE_CLIENT_ID

      setTokensError(null)
      setTokensDeviceFlow({
        tokensUrl: options.tokensUrl,
        clientId,
        userCode: "",
        verificationUri: "",
        verificationUriComplete: "",
        expiresAt: Date.now() + 600_000,
        status: "starting",
      })

      let session
      try {
        session = await startTokensDeviceFlow({
          tokensUrl: options.tokensUrl,
          clientId,
          signal: ctrl.signal,
        })
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setTokensDeviceFlow(null)
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return
      }

      if (ctrl.signal.aborted) return
      setTokensDeviceFlow({
        tokensUrl: session.tokensUrl,
        clientId: session.clientId,
        userCode: session.userCode,
        verificationUri: session.verificationUri,
        verificationUriComplete: session.verificationUriComplete,
        expiresAt: session.expiresAt,
        status: "waiting",
      })

      void launchTokensAuthorize(session.verificationUriComplete).catch(() => undefined)

      let intervalSec = session.intervalSec
      try {
        while (!ctrl.signal.aborted) {
          const remainingMs = session.expiresAt - Date.now()
          if (remainingMs <= 0) {
            setTokensDeviceFlow(null)
            toast.error(t("assistant.tokensDeviceExpired"))
            return
          }
          const waitMs = Math.min(intervalSec * 1000, remainingMs)
          const woke = await sleepAbortable(waitMs, ctrl.signal)
          if (!woke || ctrl.signal.aborted) return
          if (Date.now() >= session.expiresAt) {
            setTokensDeviceFlow(null)
            toast.error(t("assistant.tokensDeviceExpired"))
            return
          }

          let pollRes
          try {
            pollRes = await pollTokensDeviceOnce({ ...session, intervalSec }, ctrl.signal)
          } catch (err) {
            if (ctrl.signal.aborted) return
            intervalSec = Math.min(30, intervalSec + 2)
            if (err instanceof Error && /unauthorized_client|invalid_client/i.test(err.message)) {
              setTokensDeviceFlow(null)
              toast.error(err.message)
              return
            }
            continue
          }

          if (pollRes.status === "pending") {
            intervalSec = pollRes.intervalSec
            continue
          }
          if (pollRes.status === "denied") {
            setTokensDeviceFlow(null)
            toast.message(t("assistant.tokensDeviceDenied"))
            return
          }
          if (pollRes.status === "expired") {
            setTokensDeviceFlow(null)
            toast.error(t("assistant.tokensDeviceExpired"))
            return
          }

          setTokensDeviceFlow((cur) => (cur ? { ...cur, status: "exchanging" } : null))
          const secretKey = await fetchManagedTokensKey(
            session.tokensUrl,
            session.clientId,
            pollRes.accessToken,
            ctrl.signal,
          )
          if (ctrl.signal.aborted) {
            if (pollRes.refreshToken) {
              await revokeTokensGrant(session.tokensUrl, session.clientId, pollRes.refreshToken)
            }
            return
          }

          const previous = await vault.getLocalTokensConnection(targetAccountId).catch(() => null)
          const savedConn = {
            tokensUrl: session.tokensUrl,
            clientId: session.clientId,
            key: secretKey,
            refreshToken: pollRes.refreshToken,
            connectedAt: Date.now(),
          }
          await vault.saveLocalTokensConnection(targetAccountId, savedConn)

          if (previous?.refreshToken && previous.refreshToken !== pollRes.refreshToken) {
            void revokeTokensGrant(previous.tokensUrl, previous.clientId, previous.refreshToken)
          }

          setTokensStatus(localConnectionToView(savedConn))
          setTokensSource("local")
          setTokensDeviceFlow(null)

          try {
            const catalog = await fetchTokensCatalog(savedConn.tokensUrl, savedConn.key)
            setTokensCatalog(catalog)
            setTokensModels(catalog.legacyItems)
            setTokensError(null)
          } catch (err) {
            setTokensCatalog(null)
            setTokensModels([])
            setTokensError({
              message: err instanceof Error ? err.message : String(err),
              isAuthError: err instanceof TokensAuthError,
            })
          }
          toast.success(t("assistant.tokensConnected"))
          return
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setTokensDeviceFlow(null)
          toast.error(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (deviceAbortRef.current === ctrl) {
          deviceAbortRef.current = null
        }
      }
    },
    [effectiveAccountId, t],
  )

  const refreshTokensBalance = useCallback(async () => {
    if (!tokensStatus?.connected) {
      setTokensBalance(null)
      return
    }
    setTokensBalanceLoading(true)
    try {
      if (tokensSource === "server" && activeAccount) {
        try {
          const token = await getFreshAccessToken()
          const res = await loadAccountTokensBalance(activeAccount.serverUrl, token)
          setTokensBalance(res)
        } catch {
          // Non-fatal
        }
        return
      }
      if (tokensSource === "local" && effectiveAccountId) {
        const local = await vault.getLocalTokensConnection(effectiveAccountId).catch(() => null)
        if (!local) {
          setTokensBalance(null)
          return
        }
        const cached = localTokensAccessRef.current
        if (cached && cached.accountId === effectiveAccountId && Date.now() < cached.expiresAt) {
          try {
            const res = await fetchTokensBalanceWithAccessToken(local.tokensUrl, cached.token)
            setTokensBalance(res)
            return
          } catch (err) {
            if (!(err instanceof TokensAuthError)) return
            localTokensAccessRef.current = null
          }
        }
        if (!local.refreshToken) {
          setTokensBalance({
            connected: true,
            currency: "USD",
            tokens_url: local.tokensUrl,
            billing_url: `${local.tokensUrl.replace(/\/+$/, "")}/console/settings/billing/`,
            reason: "reconnect_required",
          })
          return
        }
        try {
          const refreshed = await refreshLocalTokensGrant(
            local.tokensUrl,
            local.clientId,
            local.refreshToken,
          )
          if (refreshed.refreshToken && refreshed.refreshToken !== local.refreshToken) {
            await vault.saveLocalTokensConnection(effectiveAccountId, {
              ...local,
              refreshToken: refreshed.refreshToken,
            })
          }
          localTokensAccessRef.current = {
            accountId: effectiveAccountId,
            token: refreshed.accessToken,
            expiresAt: Date.now() + 45 * 60 * 1000,
          }
          const res = await fetchTokensBalanceWithAccessToken(local.tokensUrl, refreshed.accessToken)
          setTokensBalance(res)
        } catch {
          // Non-fatal
        }
      }
    } finally {
      setTokensBalanceLoading(false)
    }
  }, [activeAccount, effectiveAccountId, getFreshAccessToken, tokensSource, tokensStatus?.connected])

  const disconnectTokens = useCallback(async () => {
    if (!effectiveAccountId) return
    abortDeviceFlow()
    localTokensAccessRef.current = null
    setTokensBalance(null)
    if (tokensSource === "local" || !activeAccount) {
      const local = await vault.getLocalTokensConnection(effectiveAccountId).catch(() => null)
      if (local?.refreshToken) {
        await revokeTokensGrant(local.tokensUrl, local.clientId, local.refreshToken)
      }
      await vault.clearLocalTokensConnection(effectiveAccountId)
      await refreshTokens()
      return
    }
    const token = await getFreshAccessToken()
    await disconnectAccountTokens(activeAccount.serverUrl, token)
    await refreshTokens()
  }, [
    abortDeviceFlow,
    activeAccount,
    effectiveAccountId,
    getFreshAccessToken,
    refreshTokens,
    tokensSource,
  ])

  const saveTokensOverrides = useCallback(
    async (nextOverrides: TokensModelOverrides) => {
      if (!effectiveAccountId) return
      const payload: TokensModelOverrides = {
        models: nextOverrides.models,
        disabled_formats: nextOverrides.disabled_formats,
        manual_models: nextOverrides.manual_models,
        updated_at: Date.now(),
      }
      if (tokensSource === "server" && activeAccount) {
        const token = await getFreshAccessToken()
        const updated = await saveAccountTokensOverrides(activeAccount.serverUrl, token, payload)
        setTokensStatus(updated)
      } else {
        await vault.saveLocalTokensOverrides(effectiveAccountId, payload)
        setLocalTokensOverrides(payload)
      }
      if (Object.keys(tokensModelConfigsRef.current).length > 0) {
        await updatePreferences({ assistantTokensModelConfigs: {} }).catch(() => undefined)
      }
    },
    [activeAccount, effectiveAccountId, getFreshAccessToken, tokensSource, updatePreferences],
  )

  return {
    tokensStatus,
    tokensSource,
    tokensBalance,
    tokensBalanceLoading,
    tokensCatalog,
    tokensOverrides,
    tokensProfile,
    tokensModels,
    tokensLoading,
    tokensError,
    tokensDeviceFlow,
    setLocalTokensOverrides,
    resetLocalState,
    abortDeviceFlow,
    refreshTokens,
    refreshTokensBalance,
    startTokensDeviceConnect,
    cancelTokensDeviceConnect: abortDeviceFlow,
    disconnectTokens,
    saveTokensOverrides,
  }
}
