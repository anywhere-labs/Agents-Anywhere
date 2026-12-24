"use client"

/**
 * Tokens Anywhere connection (account-shared & local RFC 8628 Device Flow), balance,
 * model catalog/overrides, BYOK models, and unified Model Gateway selectable profiles.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import {
  buildTokensProfile,
  DEFAULT_DEVICE_CLIENT_ID,
  defaultThinkingForModel,
  disconnectAccountTokens,
  fetchManagedTokensKey,
  fetchTokensBalanceWithAccessToken,
  fetchTokensCatalog,
  launchTokensAuthorize,
  loadAccountTokens,
  loadAccountTokensBalance,
  pickDefaultTokensModel,
  pollTokensDeviceOnce,
  refreshLocalTokensGrant,
  revokeTokensGrant,
  saveAccountTokensOverrides,
  startTokensDeviceFlow,
  TokensAuthError,
  type TokensCatalogResult,
  type TokensModelItem,
} from "@/lib/assistant/tokens"
import {
  deriveOrchesModelsFromProfiles,
  EMPTY_TOKENS_OVERRIDES,
  localAccountProviderToProfile,
  type ModelProviderProfile,
  type OrchesSelectableModel,
} from "@/lib/providers/gateway"
import {
  vault,
  type AssistantModelPref,
  type LocalAccountProvider,
  type SavedByokModel,
  type StoredAccountSession,
  type TokensModelConfig,
  type UserPreferences,
} from "@/lib/storage/idb"
import type {
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
} from "@/lib/types/v3"

import {
  localConnectionToView,
  sleepAbortable,
  type AssistantTranslate,
  type AssistantUpdatePreferences,
  type TokensConnectionSource,
  type TokensDeviceFlowState,
  type TokensErrorState,
} from "./types"

export interface UseAssistantTokensOptions {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  desktopMode: boolean
  preferences: UserPreferences
  getFreshAccessToken: () => Promise<string>
  updatePreferences: AssistantUpdatePreferences
  accountProviders: LocalAccountProvider[]
  t: AssistantTranslate
}

export function useAssistantTokens({
  activeAccount,
  effectiveAccountId,
  desktopMode,
  preferences,
  getFreshAccessToken,
  updatePreferences,
  accountProviders,
  t,
}: UseAssistantTokensOptions) {
  const [tokensStatus, setTokensStatus] = useState<AssistantTokensView | null>(null)
  const [tokensSource, setTokensSource] = useState<TokensConnectionSource>(null)
  const [tokensBalance, setTokensBalance] = useState<AssistantTokensBalanceView | null>(null)
  const [tokensBalanceLoading, setTokensBalanceLoading] = useState(false)
  const localTokensAccessRef = useRef<{ accountId: string; token: string; expiresAt: number } | null>(null)
  const [tokensCatalog, setTokensCatalog] = useState<TokensCatalogResult | null>(null)
  const [localTokensOverrides, setLocalTokensOverrides] = useState<TokensModelOverrides | null>(null)
  const [tokensModels, setTokensModels] = useState<TokensModelItem[]>([])
  const [tokensLoading, setTokensLoading] = useState(false)
  const [tokensError, setTokensError] = useState<TokensErrorState | null>(null)
  const [tokensDeviceFlow, setTokensDeviceFlow] = useState<TokensDeviceFlowState | null>(null)

  const deviceAbortRef = useRef<AbortController | null>(null)
  const assistantModelRef = useRef<AssistantModelPref | null>(preferences.assistantModel ?? null)
  const tokensModelConfigsRef = useRef<Record<string, TokensModelConfig>>(
    preferences.assistantTokensModelConfigs ?? {}
  )

  useEffect(() => {
    assistantModelRef.current = preferences.assistantModel ?? null
  }, [preferences.assistantModel])
  useEffect(() => {
    tokensModelConfigsRef.current = preferences.assistantTokensModelConfigs ?? {}
  }, [preferences.assistantTokensModelConfigs])

  const byokModels = useMemo<SavedByokModel[]>(() => {
    const saved = preferences.assistantByokModels ?? []
    // Seamlessly surface legacy single BYOK activeModel if user hasn't saved a profile list yet.
    const active = preferences.assistantModel
    if (
      active?.source === "byok" &&
      active.baseUrl &&
      active.model &&
      !saved.some((m) => m.id === active.byokId || (m.baseUrl === active.baseUrl && m.model === active.model))
    ) {
      return [
        {
          id: active.byokId ?? "byok-legacy",
          name: active.modelName || active.model,
          format: active.format,
          baseUrl: active.baseUrl,
          model: active.model,
          apiKey: active.apiKey ?? "",
        },
        ...saved,
      ]
    }
    return saved
  }, [preferences.assistantByokModels, preferences.assistantModel])

  const tokensModelConfigs = useMemo<Record<string, TokensModelConfig>>(
    () => preferences.assistantTokensModelConfigs ?? {},
    [preferences.assistantTokensModelConfigs]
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

  const modelProfiles = useMemo<ModelProviderProfile[]>(() => {
    const custom = accountProviders.map(localAccountProviderToProfile)
    return tokensProfile ? [tokensProfile, ...custom] : custom
  }, [accountProviders, tokensProfile])

  const orchesSelectableModels = useMemo<OrchesSelectableModel[]>(
    () => deriveOrchesModelsFromProfiles(modelProfiles),
    [modelProfiles]
  )

  const enabledTokensModels = useMemo<TokensModelItem[]>(() => {
    const disabledMap = tokensOverrides.models
    return tokensModels.filter((m) => {
      const ov = disabledMap[m.id]
      if (ov?.enabled !== undefined) return ov.enabled
      return tokensModelConfigs[m.id]?.enabled !== false
    })
  }, [tokensModelConfigs, tokensModels, tokensOverrides.models])

  const ensureTokensDefaultModel = useCallback(
    async (models: TokensModelItem[], forceSwitchIfTokens = false) => {
      const configs = tokensModelConfigsRef.current
      const enabled = models.filter((m) => configs[m.id]?.enabled !== false)
      if (enabled.length === 0) return
      const cur = assistantModelRef.current
      const shouldPick =
        !cur ||
        (forceSwitchIfTokens &&
          cur.source === "tokens" &&
          !enabled.some((m) => m.id === cur.model))
      if (!shouldPick) return
      const picked = pickDefaultTokensModel(enabled)
      if (!picked) return
      await updatePreferences({
        assistantModel: {
          source: "tokens",
          format: picked.format,
          baseUrl: picked.baseUrl,
          model: picked.id,
          modelName: picked.name,
          thinking: configs[picked.id]?.thinking ?? defaultThinkingForModel(picked.id),
          webSearch: cur?.webSearch ?? false,
        },
      })
    },
    [updatePreferences]
  )

  const refreshTokens = useCallback(async () => {
    if (!effectiveAccountId) return
    setTokensLoading(true)
    try {
      // 1. When signed in to a control plane, prefer its account-shared Tokens connection if connected.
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
          await ensureTokensDefaultModel(catalog.legacyItems, true)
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

      // 2. Local RFC 8628 Device Flow connection (Desktop offline mode or servers without /assistant/tokens).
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
          await ensureTokensDefaultModel(catalog.legacyItems, true)
          return
        } catch (err) {
          // If the managed key was rotated on Tokens, try one serialized grant refresh to re-fetch it.
          if (err instanceof TokensAuthError && activeLocal.refreshToken) {
            try {
              const refreshed = await refreshLocalTokensGrant(
                activeLocal.tokensUrl,
                activeLocal.clientId,
                activeLocal.refreshToken
              )
              activeLocal = {
                ...activeLocal,
                refreshToken: refreshed.refreshToken ?? activeLocal.refreshToken,
              }
              await vault.saveLocalTokensConnection(effectiveAccountId, activeLocal)
              const freshKey = await fetchManagedTokensKey(
                activeLocal.tokensUrl,
                activeLocal.clientId,
                refreshed.accessToken
              )
              activeLocal = { ...activeLocal, key: freshKey }
              await vault.saveLocalTokensConnection(effectiveAccountId, activeLocal)
              setTokensStatus(localConnectionToView(activeLocal))
              const catalog = await fetchTokensCatalog(activeLocal.tokensUrl, freshKey)
              setTokensCatalog(catalog)
              setTokensModels(catalog.legacyItems)
              setTokensError(null)
              await ensureTokensDefaultModel(catalog.legacyItems, true)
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

      // 3. Disconnected: surface server Tokens config if available so Web/Desktop PKCE still works when online.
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
          serverError && !desktopMode
            ? { message: serverError, isAuthError: false }
            : null
        )
      }
    } finally {
      setTokensLoading(false)
    }
  }, [activeAccount, desktopMode, effectiveAccountId, ensureTokensDefaultModel, getFreshAccessToken])

  const cancelTokensDeviceConnect = useCallback(() => {
    deviceAbortRef.current?.abort()
    deviceAbortRef.current = null
    setTokensDeviceFlow(null)
  }, [])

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

      // Open the verification page with user_code prefilled in the OS browser.
      void launchTokensAuthorize(session.verificationUriComplete).catch(() => undefined)

      // RFC 8628 background polling loop (respects interval, slow_down, abort, and wall-clock expiry).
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
            // Tolerate brief transient network blips until code expires, backing off slightly.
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

          // Approved! Exchange access_token for managed API key, seal in OS keychain, and fetch models.
          setTokensDeviceFlow((cur) => (cur ? { ...cur, status: "exchanging" } : null))
          const secretKey = await fetchManagedTokensKey(
            session.tokensUrl,
            session.clientId,
            pollRes.accessToken,
            ctrl.signal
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

          // Cleanly revoke any replaced local grant so stale managed keys don't pile up.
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
            await ensureTokensDefaultModel(catalog.legacyItems, true)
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
    [effectiveAccountId, ensureTokensDefaultModel, t]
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
          // Non-fatal: keep existing balance if any, or leave null so UI shows clean top-up link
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
            local.refreshToken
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
    cancelTokensDeviceConnect()
    localTokensAccessRef.current = null
    setTokensBalance(null)
    if (tokensSource === "local" || !activeAccount) {
      const local = await vault.getLocalTokensConnection(effectiveAccountId).catch(() => null)
      if (local?.refreshToken) {
        await revokeTokensGrant(local.tokensUrl, local.clientId, local.refreshToken)
      }
      await vault.clearLocalTokensConnection(effectiveAccountId)
      if (assistantModelRef.current?.source === "tokens") {
        await updatePreferences({ assistantModel: null })
      }
      await refreshTokens()
      return
    }
    const token = await getFreshAccessToken()
    await disconnectAccountTokens(activeAccount.serverUrl, token)
    if (assistantModelRef.current?.source === "tokens") {
      await updatePreferences({ assistantModel: null })
    }
    await refreshTokens()
  }, [
    activeAccount,
    cancelTokensDeviceConnect,
    effectiveAccountId,
    getFreshAccessToken,
    refreshTokens,
    tokensSource,
    updatePreferences,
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
    [activeAccount, effectiveAccountId, getFreshAccessToken, tokensSource, updatePreferences]
  )

  const setActiveModel = useCallback(
    async (pref: AssistantModelPref | null) => {
      await updatePreferences({ assistantModel: pref })
    },
    [updatePreferences]
  )

  const updateTokensModelConfig = useCallback(
    async (modelId: string, patch: Partial<TokensModelConfig>) => {
      const prevConfigs = tokensModelConfigsRef.current
      const nextEntry: TokensModelConfig = {
        ...(prevConfigs[modelId] ?? {}),
        ...patch,
      }
      const nextConfigs: Record<string, TokensModelConfig> = {
        ...prevConfigs,
        [modelId]: nextEntry,
      }
      tokensModelConfigsRef.current = nextConfigs

      const cur = assistantModelRef.current
      let nextActive: AssistantModelPref | null | undefined

      if (patch.enabled === false && cur?.source === "tokens" && cur.model === modelId) {
        const remaining = tokensModels.filter((m) => nextConfigs[m.id]?.enabled !== false)
        const fallbackTokens = pickDefaultTokensModel(remaining)
        if (fallbackTokens) {
          nextActive = {
            source: "tokens",
            format: fallbackTokens.format,
            baseUrl: fallbackTokens.baseUrl,
            model: fallbackTokens.id,
            modelName: fallbackTokens.name,
            thinking: nextConfigs[fallbackTokens.id]?.thinking ?? defaultThinkingForModel(fallbackTokens.id),
            webSearch: cur.webSearch,
          }
        } else if (byokModels[0]) {
          const b = byokModels[0]
          nextActive = {
            source: "byok",
            byokId: b.id,
            format: b.format,
            baseUrl: b.baseUrl,
            model: b.model,
            modelName: b.name,
            apiKey: b.apiKey,
            thinking: cur.thinking,
            webSearch: cur.webSearch,
          }
        } else {
          nextActive = null
        }
      } else if (patch.enabled === true && !cur) {
        const picked = tokensModels.find((m) => m.id === modelId)
        if (picked) {
          nextActive = {
            source: "tokens",
            format: picked.format,
            baseUrl: picked.baseUrl,
            model: picked.id,
            modelName: picked.name,
            thinking: nextEntry.thinking ?? defaultThinkingForModel(picked.id),
            webSearch: false,
          }
        }
      } else if (
        patch.thinking !== undefined &&
        cur?.source === "tokens" &&
        cur.model === modelId &&
        cur.thinking !== patch.thinking
      ) {
        nextActive = { ...cur, thinking: patch.thinking }
      }

      await updatePreferences({
        assistantTokensModelConfigs: nextConfigs,
        ...(nextActive !== undefined ? { assistantModel: nextActive } : {}),
      })
    },
    [byokModels, tokensModels, updatePreferences]
  )

  const saveByokModel = useCallback(
    async (entry: SavedByokModel, activate = true) => {
      const normalized: SavedByokModel = {
        ...entry,
        name: entry.name.trim() || entry.model.trim(),
        baseUrl: entry.baseUrl.trim().replace(/\/+$/, ""),
        model: entry.model.trim(),
        apiKey: entry.apiKey.trim(),
      }
      const nextList = [
        normalized,
        ...byokModels.filter((m) => m.id !== normalized.id),
      ]
      const patch: Partial<UserPreferences> = { assistantByokModels: nextList }
      if (activate || !preferences.assistantModel) {
        patch.assistantModel = {
          source: "byok",
          byokId: normalized.id,
          format: normalized.format,
          baseUrl: normalized.baseUrl,
          model: normalized.model,
          modelName: normalized.name,
          apiKey: normalized.apiKey,
          thinking: preferences.assistantModel?.thinking ?? "medium",
          webSearch: preferences.assistantModel?.webSearch ?? false,
        }
      }
      await updatePreferences(patch)
    },
    [byokModels, preferences.assistantModel, updatePreferences]
  )

  const deleteByokModel = useCallback(
    async (id: string) => {
      const nextList = byokModels.filter((m) => m.id !== id)
      const current = preferences.assistantModel
      const removedActive =
        current?.source === "byok" &&
        (current.byokId === id ||
          !nextList.some((m) => m.baseUrl === current.baseUrl && m.model === current.model))
      const fallback = nextList[0]
      await updatePreferences({
        assistantByokModels: nextList,
        ...(removedActive
          ? {
              assistantModel: fallback
                ? {
                    source: "byok",
                    byokId: fallback.id,
                    format: fallback.format,
                    baseUrl: fallback.baseUrl,
                    model: fallback.model,
                    modelName: fallback.name,
                    apiKey: fallback.apiKey,
                    thinking: current?.thinking ?? "medium",
                    webSearch: current?.webSearch ?? false,
                  }
                : null,
            }
          : {}),
      })
    },
    [byokModels, preferences.assistantModel, updatePreferences]
  )

  const resetTokensState = useCallback(() => {
    setTokensStatus(null)
    setTokensSource(null)
    setTokensCatalog(null)
    setLocalTokensOverrides(null)
    setTokensModels([])
    setTokensError(null)
    setTokensDeviceFlow(null)
  }, [])

  return {
    tokensStatus,
    tokensSource,
    tokensBalance,
    tokensBalanceLoading,
    refreshTokensBalance,
    tokensCatalog,
    tokensOverrides,
    saveTokensOverrides,
    tokensProfile,
    modelProfiles,
    orchesSelectableModels,
    tokensModels,
    enabledTokensModels,
    tokensModelConfigs,
    updateTokensModelConfig,
    tokensLoading,
    tokensError,
    tokensDeviceFlow,
    startTokensDeviceConnect,
    cancelTokensDeviceConnect,
    refreshTokens,
    disconnectTokens,
    setActiveModel,
    byokModels,
    saveByokModel,
    deleteByokModel,
    assistantModelRef,
    setLocalTokensOverrides,
    resetTokensState,
  }
}
