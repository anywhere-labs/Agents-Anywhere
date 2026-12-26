"use client"

/**
 * Account-level Model Providers, Tokens Anywhere OAuth / Device Flow, and Cloud Sync PIN (KEK/DEK)
 * provider (`AccountProvidersProvider`, aliased as `MobileProvidersScope`).
 *
 * Invariants:
 * - Local-first provider persistence in IDB vault (`aa-v3-vault`) with non-blocking 3-way cloud sync.
 * - Tolerates older control planes lacking `/providers` or `/assistant/encryption` endpoints.
 * - SSE reconnects never thrash on unrelated state updates.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { useI18n } from "@/components/i18n-provider"
import {
  ControlApiError,
  deleteAssistantEncryption,
  fetchAssistantEncryption,
  putAssistantKeyEnvelope,
  resetAssistantEncryption,
  streamAssistantEvents,
} from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { OFFLINE_ACCOUNT_ID } from "@/lib/kernel"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { isDesktopApp } from "@/lib/platform/desktop"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import {
  base64UrlToBytes,
  bytesToBase64Url,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
} from "@/lib/providers/crypto"
import {
  buildLegacyByokMigrationPlans,
  localAccountProviderToProfile,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  buildLocalAccountProvider,
  mergeOfflineAccountProviders,
  pushAllLocalProvidersToCloud,
  pushProviderToCloud,
  reconcileAccountProviders,
  type AccountProviderInput,
  type ProviderSyncContext,
} from "@/lib/providers/sync"
import type { TokensCatalogResult, TokensModelItem } from "@/lib/providers/tokens"
import {
  useTokensConnection,
  type TokensConnectionSource,
  type TokensDeviceFlowState,
  type TokensErrorState,
} from "@/lib/providers/use-tokens-connection"
import { useWorkbench } from "@/lib/state/workbench-context"
import { vault, type LocalAccountProvider } from "@/lib/storage/idb"
import type {
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
} from "@/lib/types/v3"

export type { TokensConnectionSource, TokensDeviceFlowState, TokensErrorState }

export interface AccountProvidersContextValue {
  // KEK/DEK Sync Encryption (PIN)
  encryptionEnabled: boolean
  envelope: AssistantKeyEnvelopeView | null
  encryptionUnlocked: boolean
  enableEncryption: (password: string) => Promise<void>
  unlockEncryption: (password: string) => Promise<void>
  lockEncryption: () => Promise<void>
  changeEncryptionPassword: (newPassword: string) => Promise<void>
  resetEncryption: (
    newPassword?: string,
  ) => Promise<{ wipedConversations: number; wipedDriveFiles: number; wipedProviders: number }>
  disableEncryption: (confirmWipe: boolean) => Promise<void>
  // Account-level local-first model providers & unified Model Gateway profiles
  accountProviders: LocalAccountProvider[]
  modelProfiles: ModelProviderProfile[]
  tokensProfile: ModelProviderProfile | null
  tokensCatalog: TokensCatalogResult | null
  tokensOverrides: TokensModelOverrides
  saveTokensOverrides: (overrides: TokensModelOverrides) => Promise<void>
  providersHydrated: boolean
  lockedCloudProvidersCount: number
  offlineProvidersMergedCount: number
  dismissOfflineProvidersMergedNotice: () => void
  providersSyncing: boolean
  providersSyncError: string | null
  saveAccountProvider: (input: AccountProviderInput) => Promise<LocalAccountProvider | null>
  deleteAccountProvider: (id: string) => Promise<void>
  syncProvidersNow: () => Promise<void>
  // Tokens Anywhere OAuth / Device Flow / Balance
  tokensStatus: AssistantTokensView | null
  tokensSource: TokensConnectionSource
  tokensBalance: AssistantTokensBalanceView | null
  tokensBalanceLoading: boolean
  refreshTokensBalance: () => Promise<void>
  tokensModels: TokensModelItem[]
  tokensLoading: boolean
  tokensError: TokensErrorState | null
  tokensDeviceFlow: TokensDeviceFlowState | null
  canUseDeviceFlow: boolean
  startTokensDeviceConnect: (options: { tokensUrl: string; clientId?: string }) => Promise<void>
  cancelTokensDeviceConnect: () => void
  refreshTokens: () => Promise<void>
  disconnectTokens: () => Promise<void>
}

const AccountProvidersContext = createContext<AccountProvidersContextValue | null>(null)

export function AccountProvidersProvider({ children }: { children: ReactNode }) {
  const { activeAccount, preferences, getFreshAccessToken, updatePreferences } = useWorkbench()
  const { t } = useI18n()

  const [deviceTabIdValue] = useState(() => `tab_${Math.random().toString(36).slice(2, 10)}`)
  const deviceTabId = useRef(deviceTabIdValue)

  const [encryptionEnabled, setEncryptionEnabled] = useState(false)
  const [envelope, setEnvelope] = useState<AssistantKeyEnvelopeView | null>(null)
  const [dekBytes, setDekBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)

  const [accountProviders, setAccountProviders] = useState<LocalAccountProvider[]>([])
  const [providersHydrated, setProvidersHydrated] = useState(false)
  const [lockedCloudProvidersCount, setLockedCloudProvidersCount] = useState(0)
  const [offlineProvidersMergedCount, setOfflineProvidersMergedCount] = useState(0)
  const [providersSyncing, setProvidersSyncing] = useState(false)
  const [providersSyncError, setProvidersSyncError] = useState<string | null>(null)

  const accountProvidersRef = useRef<LocalAccountProvider[]>([])
  const dekRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const envelopeRef = useRef<AssistantKeyEnvelopeView | null>(null)
  const encryptionEnabledRef = useRef(false)

  useEffect(() => {
    accountProvidersRef.current = accountProviders
  }, [accountProviders])
  useEffect(() => {
    dekRef.current = dekBytes
  }, [dekBytes])
  useEffect(() => {
    envelopeRef.current = envelope
  }, [envelope])
  useEffect(() => {
    encryptionEnabledRef.current = encryptionEnabled
  }, [encryptionEnabled])

  const desktopMode = isDesktopApp()
  const effectiveAccountId = activeAccount?.accountId ?? (desktopMode ? OFFLINE_ACCOUNT_ID : null)

  const tokens = useTokensConnection({
    activeAccount,
    effectiveAccountId,
    desktopMode,
    preferences,
    getFreshAccessToken,
    updatePreferences,
  })

  const modelProfiles = useMemo<ModelProviderProfile[]>(() => {
    const custom = accountProviders.map(localAccountProviderToProfile)
    return tokens.tokensProfile ? [tokens.tokensProfile, ...custom] : custom
  }, [accountProviders, tokens.tokensProfile])

  const makeSyncCtx = useCallback((): ProviderSyncContext | null => {
    if (!activeAccount) return null
    return {
      accountId: activeAccount.accountId,
      userId: activeAccount.user.id,
      serverUrl: activeAccount.serverUrl,
      deviceTabId: deviceTabId.current,
      getAccessToken: getFreshAccessToken,
      getEncryption: () => ({
        enabled: encryptionEnabledRef.current,
        dek: dekRef.current,
        keyVersion: envelopeRef.current?.key_version ?? null,
        dekEpoch: envelopeRef.current?.dek_epoch ?? null,
      }),
    }
  }, [activeAccount, getFreshAccessToken])

  const syncProvidersNow = useCallback(async () => {
    const ctx = makeSyncCtx()
    if (!ctx) {
      if (effectiveAccountId) {
        const local = await vault.listAccountProviders(effectiveAccountId, false)
        setAccountProviders(local)
      }
      setLockedCloudProvidersCount(0)
      setProvidersSyncError(null)
      return
    }
    setProvidersSyncing(true)
    try {
      const res = await reconcileAccountProviders(ctx, {
        localCopySuffix: t("providers.localCopySuffix"),
      })
      setAccountProviders(res.providers)
      setLockedCloudProvidersCount(res.lockedCount)
      setProvidersSyncError(null)
    } catch (err) {
      if (err instanceof ControlApiError && (err.status === 404 || err.status === 501)) {
        const local = await vault.listAccountProviders(ctx.accountId, false)
        setAccountProviders(local)
        setLockedCloudProvidersCount(0)
        setProvidersSyncError(null)
      } else {
        setProvidersSyncError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setProvidersSyncing(false)
    }
  }, [effectiveAccountId, makeSyncCtx, t])

  const saveAccountProvider = useCallback(
    async (input: AccountProviderInput): Promise<LocalAccountProvider | null> => {
      if (!effectiveAccountId) return null
      const existing = input.id
        ? (accountProvidersRef.current.find((p) => p.id === input.id) ??
          (await vault.getAccountProvider(effectiveAccountId, input.id)))
        : null
      const record = await buildLocalAccountProvider(effectiveAccountId, input, existing)
      await vault.saveAccountProvider(record)
      setAccountProviders((prev) =>
        [record, ...prev.filter((p) => p.id !== record.id)].sort((a, b) => b.updatedAt - a.updatedAt),
      )

      const ctx = makeSyncCtx()
      if (ctx && (!encryptionEnabledRef.current || dekRef.current)) {
        void pushProviderToCloud(ctx, record)
          .then((synced) => {
            setProvidersSyncError(null)
            setAccountProviders((prev) =>
              prev.map((p) => (p.id === synced.id && p.hash === synced.hash ? synced : p)),
            )
          })
          .catch((err) => {
            if (!(err instanceof ControlApiError && (err.status === 404 || err.status === 501))) {
              setProvidersSyncError(err instanceof Error ? err.message : String(err))
            }
          })
      }
      return record
    },
    [effectiveAccountId, makeSyncCtx],
  )

  const deleteAccountProvider = useCallback(
    async (id: string): Promise<void> => {
      if (!effectiveAccountId) return
      const existing =
        accountProvidersRef.current.find((p) => p.id === id) ??
        (await vault.getAccountProvider(effectiveAccountId, id))
      setAccountProviders((prev) => prev.filter((p) => p.id !== id))

      const ctx = makeSyncCtx()
      if (!ctx || !existing?.syncedHash) {
        await vault.deleteAccountProviderRecord(effectiveAccountId, id)
        return
      }
      const tombstone: LocalAccountProvider = {
        ...existing,
        apiKey: "",
        deleted: true,
        hash: "deleted",
        updatedAt: Date.now(),
      }
      await vault.saveAccountProvider(tombstone)
      void pushProviderToCloud(ctx, tombstone)
        .then(() => {
          setProvidersSyncError(null)
        })
        .catch((err) => {
          if (!(err instanceof ControlApiError && (err.status === 404 || err.status === 501))) {
            setProvidersSyncError(err instanceof Error ? err.message : String(err))
          }
        })
    },
    [effectiveAccountId, makeSyncCtx],
  )

  const activeAccountRef = useRef(activeAccount)
  const getFreshAccessTokenRef = useRef(getFreshAccessToken)
  const refreshTokensRef = useRef(tokens.refreshTokens)
  const resetTokensRef = useRef(tokens.resetLocalState)
  const abortDeviceFlowRef = useRef(tokens.abortDeviceFlow)
  const setLocalOverridesRef = useRef(tokens.setLocalTokensOverrides)
  const syncProvidersNowRef = useRef(syncProvidersNow)
  useEffect(() => {
    activeAccountRef.current = activeAccount
    getFreshAccessTokenRef.current = getFreshAccessToken
    refreshTokensRef.current = tokens.refreshTokens
    resetTokensRef.current = tokens.resetLocalState
    abortDeviceFlowRef.current = tokens.abortDeviceFlow
    setLocalOverridesRef.current = tokens.setLocalTokensOverrides
    syncProvidersNowRef.current = syncProvidersNow
  }, [
    activeAccount,
    getFreshAccessToken,
    syncProvidersNow,
    tokens.abortDeviceFlow,
    tokens.refreshTokens,
    tokens.resetLocalState,
    tokens.setLocalTokensOverrides,
  ])

  // Hydrate account encryption, local-first model providers, Tokens Anywhere, and shared SSE stream.
  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null
  useEffect(() => {
    const abort = new AbortController()
    const acct = activeAccountRef.current

    if (!effectiveAccountId) {
      queueMicrotask(() => {
        if (abort.signal.aborted) return
        setAccountProviders([])
        setProvidersHydrated(true)
        setLockedCloudProvidersCount(0)
        setProvidersSyncError(null)
        setEnvelope(null)
        envelopeRef.current = null
        setEncryptionEnabled(false)
        encryptionEnabledRef.current = false
        setDekBytes(null)
        dekRef.current = null
        resetTokensRef.current()
      })
      return () => {
        abort.abort()
      }
    }

    queueMicrotask(() => {
      if (!abort.signal.aborted) {
        setProvidersHydrated(false)
        abortDeviceFlowRef.current()
      }
    })

    ;(async () => {
      let mergedOfflineCount = 0
      if (acct && acct.accountId !== OFFLINE_ACCOUNT_ID) {
        try {
          const merged = await mergeOfflineAccountProviders(OFFLINE_ACCOUNT_ID, acct.accountId)
          mergedOfflineCount = merged.mergedCount
        } catch {
          // Best-effort offline credential merge; keep hydration moving.
        }
      }
      if (abort.signal.aborted) return
      const [localProvs, cachedDek, savedLocalOverrides] = await Promise.all([
        vault.listAccountProviders(effectiveAccountId, false),
        acct ? vault.getCachedAssistantDek(effectiveAccountId) : Promise.resolve(null),
        vault.getLocalTokensOverrides(effectiveAccountId).catch(() => null),
      ])
      if (abort.signal.aborted) return
      setAccountProviders(localProvs)
      setLocalOverridesRef.current(savedLocalOverrides)
      if (mergedOfflineCount > 0) {
        setOfflineProvidersMergedCount(mergedOfflineCount)
      }
      setProvidersHydrated(true)

      if (!acct) {
        setEnvelope(null)
        envelopeRef.current = null
        setEncryptionEnabled(false)
        encryptionEnabledRef.current = false
        setDekBytes(null)
        dekRef.current = null
        setLockedCloudProvidersCount(0)
        setProvidersSyncError(null)
        await refreshTokensRef.current()
        return
      }

      try {
        const token = await getFreshAccessTokenRef.current()
        const enc = await fetchAssistantEncryption(acct.serverUrl, token)
        if (abort.signal.aborted) return
        setEncryptionEnabled(enc.enabled)
        encryptionEnabledRef.current = enc.enabled
        setEnvelope(enc.envelope)
        envelopeRef.current = enc.envelope

        if (enc.enabled && enc.envelope && cachedDek) {
          if (cachedDek.dekEpoch === enc.envelope.dek_epoch) {
            const rawDek = base64UrlToBytes(cachedDek.dekB64)
            setDekBytes(rawDek)
            dekRef.current = rawDek
          } else {
            await vault.clearCachedAssistantDek(acct.accountId)
            setDekBytes(null)
            dekRef.current = null
          }
        } else {
          setDekBytes(null)
          dekRef.current = null
        }
      } catch {
        // Control plane may not expose /assistant/encryption yet; keep local providers working.
      }

      if (abort.signal.aborted) return
      await Promise.allSettled([syncProvidersNowRef.current(), refreshTokensRef.current()])
      if (isNativeMobileBridgeActive()) {
        return
      }

      const HEALTHY_SSE_RESET_MS = 10_000
      let sseAttempt = 0
      while (!abort.signal.aborted) {
        const startedAt = Date.now()
        try {
          const token = await getFreshAccessTokenRef.current()
          await streamAssistantEvents(
            acct.serverUrl,
            token,
            (msg) => {
              if (msg.event === "providers") {
                if (msg.data.device === deviceTabId.current) return
                void syncProvidersNowRef.current()
              } else if (msg.event === "assistant_encryption") {
                if (msg.data.reset) {
                  void vault.clearCachedAssistantDek(acct.accountId)
                  setDekBytes(null)
                  dekRef.current = null
                }
                void (async () => {
                  const tok = await getFreshAccessTokenRef.current()
                  const fresh = await fetchAssistantEncryption(acct.serverUrl, tok)
                  setEncryptionEnabled(fresh.enabled)
                  encryptionEnabledRef.current = fresh.enabled
                  setEnvelope(fresh.envelope)
                  envelopeRef.current = fresh.envelope
                  await syncProvidersNowRef.current()
                })().catch(() => undefined)
              } else if (msg.event === "assistant_tokens") {
                void refreshTokensRef.current()
              }
            },
            abort.signal,
          )
        } catch (err) {
          if (
            abort.signal.aborted ||
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError &&
              (err.status === 401 || err.status === 403 || err.status === 404 || err.status === 501))
          ) {
            break
          }
        }
        if (abort.signal.aborted) break
        if (Date.now() - startedAt >= HEALTHY_SSE_RESET_MS) {
          sseAttempt = 0
        }
        sseAttempt += 1
        const outcome = await sleepAbortableWithWake(
          jitteredBackoffMs(sseAttempt, 1000, 30_000),
          abort.signal,
        )
        if (outcome === "aborted") break
        if (outcome === "woken") sseAttempt = 0
      }
    })()

    return () => {
      abort.abort()
    }
  }, [effectiveAccountId, activeAccountId, activeServerUrl])

  // One-shot silent migration of legacy `assistantByokModels` into unified Model Gateway Profiles.
  const byokMigratedForRef = useRef<string | null>(null)
  useEffect(() => {
    if (!effectiveAccountId || !providersHydrated) return
    const legacyList = preferences.assistantByokModels ?? []
    if (legacyList.length === 0) return
    if (byokMigratedForRef.current === effectiveAccountId) return
    byokMigratedForRef.current = effectiveAccountId

    let cancelled = false
    void (async () => {
      const existingProfiles = accountProvidersRef.current.map(localAccountProviderToProfile)
      const plans = buildLegacyByokMigrationPlans(legacyList, existingProfiles)

      for (const plan of plans) {
        if (cancelled) return
        await saveAccountProvider({
          name: plan.name,
          apiKey: plan.defaultApiKey,
          modelMode: "manual",
          endpoints: plan.endpoints,
          modelEntries: plan.models,
        })
      }
      if (cancelled) return
      await updatePreferences({ assistantByokModels: [] }).catch(() => undefined)
    })()

    return () => {
      cancelled = true
    }
  }, [
    effectiveAccountId,
    preferences.assistantByokModels,
    providersHydrated,
    saveAccountProvider,
    updatePreferences,
  ])

  const enableEncryption = useCallback(
    async (password: string) => {
      if (!activeAccount) return
      const token = await getFreshAccessToken()
      const dek = generateDek()
      const wrapped = await wrapDekWithPassword(password, dek)
      const res = await putAssistantKeyEnvelope(activeAccount.serverUrl, token, {
        ...wrapped,
        expected_version: 0,
        device: deviceTabId.current,
      })
      setEncryptionEnabled(res.enabled)
      encryptionEnabledRef.current = res.enabled
      setEnvelope(res.envelope)
      envelopeRef.current = res.envelope
      setDekBytes(dek)
      dekRef.current = dek
      if (res.envelope) {
        await vault.saveCachedAssistantDek({
          accountId: activeAccount.accountId,
          dekB64: bytesToBase64Url(dek),
          keyVersion: res.envelope.key_version,
          dekEpoch: res.envelope.dek_epoch,
          unlockedAt: new Date().toISOString(),
        })
      }
      const pCtx = makeSyncCtx()
      if (pCtx) {
        await pushAllLocalProvidersToCloud(pCtx)
          .then((updated) => {
            setAccountProviders(updated)
            setLockedCloudProvidersCount(0)
          })
          .catch(() => undefined)
      }
    },
    [activeAccount, getFreshAccessToken, makeSyncCtx],
  )

  const unlockEncryption = useCallback(
    async (password: string) => {
      if (!activeAccount || !envelopeRef.current) return
      const dek = await unwrapDekWithPassword(password, envelopeRef.current)
      setDekBytes(dek)
      dekRef.current = dek
      await vault.saveCachedAssistantDek({
        accountId: activeAccount.accountId,
        dekB64: bytesToBase64Url(dek),
        keyVersion: envelopeRef.current.key_version,
        dekEpoch: envelopeRef.current.dek_epoch,
        unlockedAt: new Date().toISOString(),
      })
      await syncProvidersNow()
    },
    [activeAccount, syncProvidersNow],
  )

  const lockEncryption = useCallback(async () => {
    if (!activeAccount) return
    await vault.clearCachedAssistantDek(activeAccount.accountId)
    setDekBytes(null)
    dekRef.current = null
  }, [activeAccount])

  const changeEncryptionPassword = useCallback(
    async (newPassword: string) => {
      if (!activeAccount || !dekRef.current || !envelopeRef.current) {
        throw new Error("Unlock your current encryption key before changing the password")
      }
      const token = await getFreshAccessToken()
      const wrapped = await wrapDekWithPassword(newPassword, dekRef.current)
      const res = await putAssistantKeyEnvelope(activeAccount.serverUrl, token, {
        ...wrapped,
        expected_version: envelopeRef.current.key_version,
        device: deviceTabId.current,
      })
      setEnvelope(res.envelope)
      envelopeRef.current = res.envelope
      if (res.envelope) {
        await vault.saveCachedAssistantDek({
          accountId: activeAccount.accountId,
          dekB64: bytesToBase64Url(dekRef.current),
          keyVersion: res.envelope.key_version,
          dekEpoch: res.envelope.dek_epoch,
          unlockedAt: new Date().toISOString(),
        })
      }
    },
    [activeAccount, getFreshAccessToken],
  )

  const resetEncryption = useCallback(
    async (newPassword?: string) => {
      if (!activeAccount) return { wipedConversations: 0, wipedDriveFiles: 0, wipedProviders: 0 }
      const token = await getFreshAccessToken()
      let newDek: Uint8Array<ArrayBuffer> | null = null
      let wrapped: Awaited<ReturnType<typeof wrapDekWithPassword>> | null = null
      if (newPassword) {
        newDek = generateDek()
        wrapped = await wrapDekWithPassword(newPassword, newDek)
      }
      const res = await resetAssistantEncryption(activeAccount.serverUrl, token, {
        confirm_wipe: true,
        new_envelope: wrapped,
        wipe_drive_vfs: true,
        device: deviceTabId.current,
      })
      await Promise.all([
        vault.clearEncryptedAssistantConversations(activeAccount.accountId),
        vault.clearEncryptedAccountProviders(activeAccount.accountId),
      ])
      setEncryptionEnabled(res.enabled)
      encryptionEnabledRef.current = res.enabled
      setEnvelope(res.envelope)
      envelopeRef.current = res.envelope
      if (newDek && res.envelope) {
        setDekBytes(newDek)
        dekRef.current = newDek
        await vault.saveCachedAssistantDek({
          accountId: activeAccount.accountId,
          dekB64: bytesToBase64Url(newDek),
          keyVersion: res.envelope.key_version,
          dekEpoch: res.envelope.dek_epoch,
          unlockedAt: new Date().toISOString(),
        })
      } else {
        await vault.clearCachedAssistantDek(activeAccount.accountId)
        setDekBytes(null)
        dekRef.current = null
      }
      setLockedCloudProvidersCount(0)
      setAccountProviders(await vault.listAccountProviders(activeAccount.accountId, false))
      return {
        wipedConversations: res.wiped_conversations,
        wipedDriveFiles: res.wiped_drive_files,
        wipedProviders: res.wiped_providers ?? 0,
      }
    },
    [activeAccount, getFreshAccessToken],
  )

  const disableEncryption = useCallback(
    async (confirmWipe: boolean) => {
      if (!activeAccount) return
      const token = await getFreshAccessToken()
      await deleteAssistantEncryption(activeAccount.serverUrl, token, confirmWipe)
      await vault.clearCachedAssistantDek(activeAccount.accountId)
      if (confirmWipe) {
        await Promise.all([
          vault.clearEncryptedAssistantConversations(activeAccount.accountId),
          vault.clearEncryptedAccountProviders(activeAccount.accountId),
        ])
      }
      setEncryptionEnabled(false)
      encryptionEnabledRef.current = false
      setEnvelope(null)
      envelopeRef.current = null
      setDekBytes(null)
      dekRef.current = null
      setLockedCloudProvidersCount(0)
      setAccountProviders(await vault.listAccountProviders(activeAccount.accountId, false))
    },
    [activeAccount, getFreshAccessToken],
  )

  const dismissOfflineProvidersMergedNotice = useCallback(() => {
    setOfflineProvidersMergedCount(0)
  }, [])

  const value = useMemo<AccountProvidersContextValue>(
    () => ({
      encryptionEnabled,
      envelope,
      encryptionUnlocked: !encryptionEnabled || dekBytes !== null,
      enableEncryption,
      unlockEncryption,
      lockEncryption,
      changeEncryptionPassword,
      resetEncryption,
      disableEncryption,
      accountProviders,
      modelProfiles,
      tokensProfile: tokens.tokensProfile,
      tokensCatalog: tokens.tokensCatalog,
      tokensOverrides: tokens.tokensOverrides,
      saveTokensOverrides: tokens.saveTokensOverrides,
      providersHydrated,
      lockedCloudProvidersCount,
      offlineProvidersMergedCount,
      dismissOfflineProvidersMergedNotice,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      tokensStatus: tokens.tokensStatus,
      tokensSource: tokens.tokensSource,
      tokensBalance: tokens.tokensBalance,
      tokensBalanceLoading: tokens.tokensBalanceLoading,
      refreshTokensBalance: tokens.refreshTokensBalance,
      tokensModels: tokens.tokensModels,
      tokensLoading: tokens.tokensLoading,
      tokensError: tokens.tokensError,
      tokensDeviceFlow: tokens.tokensDeviceFlow,
      canUseDeviceFlow: desktopMode,
      startTokensDeviceConnect: tokens.startTokensDeviceConnect,
      cancelTokensDeviceConnect: tokens.cancelTokensDeviceConnect,
      refreshTokens: tokens.refreshTokens,
      disconnectTokens: tokens.disconnectTokens,
    }),
    [
      encryptionEnabled,
      envelope,
      dekBytes,
      enableEncryption,
      unlockEncryption,
      lockEncryption,
      changeEncryptionPassword,
      resetEncryption,
      disableEncryption,
      accountProviders,
      modelProfiles,
      providersHydrated,
      lockedCloudProvidersCount,
      offlineProvidersMergedCount,
      dismissOfflineProvidersMergedNotice,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      desktopMode,
      tokens.tokensProfile,
      tokens.tokensCatalog,
      tokens.tokensOverrides,
      tokens.saveTokensOverrides,
      tokens.tokensStatus,
      tokens.tokensSource,
      tokens.tokensBalance,
      tokens.tokensBalanceLoading,
      tokens.refreshTokensBalance,
      tokens.tokensModels,
      tokens.tokensLoading,
      tokens.tokensError,
      tokens.tokensDeviceFlow,
      tokens.startTokensDeviceConnect,
      tokens.cancelTokensDeviceConnect,
      tokens.refreshTokens,
      tokens.disconnectTokens,
    ],
  )

  return (
    <AccountProvidersContext.Provider value={value}>{children}</AccountProvidersContext.Provider>
  )
}

export function useAccountProviders(): AccountProvidersContextValue {
  const ctx = useContext(AccountProvidersContext)
  if (!ctx) {
    throw new Error("useAccountProviders must be used inside AccountProvidersProvider")
  }
  return ctx
}

export function useOptionalAccountProviders(): AccountProvidersContextValue | null {
  return useContext(AccountProvidersContext)
}

export const MobileProvidersScope = AccountProvidersProvider
