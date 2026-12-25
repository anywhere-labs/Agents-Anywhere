"use client"

// Compile-time alias target for `@/lib/state/assistant-context` under `AA_MOBILE_EMBED=1`.
//   - Outside `<MobileProvidersScope>` (e.g. `AgentModels` on device pages), `useOptionalAssistant()` returns `null`.
//   - Inside `<MobileProvidersScope>` (`chrome.route.kind === "providers"`), provides cloud-synced Model Gateway v2
//     profiles (`/providers` + `/assistant/tokens` overrides) and account KEK/DEK passphrase encryption
//     (`/assistant/encryption`) via `control-http.ts` (`http.request` through native Keychain/Keystore auth),
//     with zero QuickJS-WASM, zero Pi-Agent-Core, and zero IDB vault.

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { runMobileTokensDeviceFlow } from "@/components/mobile-embed/mobile-tokens-device-flow"
import {
  ControlApiError,
  deleteAssistantEncryption,
  deleteUserProvider,
  fetchAssistantEncryption,
  listUserProviders,
  putAssistantKeyEnvelope,
  putUserProvider,
  resetAssistantEncryption,
} from "@/lib/api/control-http"
import {
  computeProviderHash,
  encryptProvider,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
  type ProviderPlainPayload,
} from "@/lib/assistant/crypto"
import {
  buildTokensProfile,
  disconnectAccountTokens,
  fetchTokensCatalog,
  loadAccountTokens,
  loadAccountTokensBalance,
  saveAccountTokensOverrides,
  type TokensCatalogResult,
} from "@/lib/assistant/tokens"
import {
  deriveOrchesModelsFromProfiles,
  EMPTY_TOKENS_OVERRIDES,
  endpointsToWireConfig,
  localAccountProviderToProfile,
  normalizeBaseUrl,
  normalizeProfileModelEntries,
  type ModelProviderProfile,
} from "@/lib/providers/gateway"
import {
  buildLocalAccountProvider,
  decodeCloudProvider,
  type AccountProviderInput,
  type ProviderSyncContext,
} from "@/lib/providers/sync"
import { useWorkbench } from "@/lib/state/workbench-context"
import type {
  AssistantContextValue,
  TokensDeviceFlowState,
  TokensErrorState,
} from "@/lib/state/assistant-context"
import type { LocalAccountProvider } from "@/lib/storage/idb"
import type {
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
  UserProviderRecordView,
} from "@/lib/types/v3"

export const DRAFT_RUN_ID = "__draft__"

const MobileAssistantContext = createContext<AssistantContextValue | null>(null)

// In-memory session DEK cache (never written to WebView storage; cleared on lock or app process exit).
const sessionDekByUser = new Map<string, { dekEpoch: number; dek: Uint8Array<ArrayBuffer> }>()
const activeDeviceFlows = new Map<string, AbortController>()

const MOBILE_DEVICE_TAG = "mobile-embed"

function unsupportedOrches(): never {
  throw new Error("Orches runtime is not available inside the mobile embed bundle")
}

function toProviderPlainPayload(record: LocalAccountProvider): ProviderPlainPayload {
  const isV2 =
    (record.schemaVersion ?? 1) >= 2 ||
    (record.endpoints !== undefined && record.endpoints.length > 0) ||
    record.modelEntries !== undefined
  if (isV2) {
    const endpoints =
      record.endpoints && record.endpoints.length > 0
        ? endpointsToWireConfig(record.endpoints)
        : record.baseUrl.trim()
          ? [{ format: record.apiFormat, base_url: normalizeBaseUrl(record.baseUrl) }]
          : []
    const modelEntries =
      record.modelEntries !== undefined
        ? normalizeProfileModelEntries(record.modelEntries)
        : record.models.map((id) => ({ id, enabled: true, source: "manual" as const }))
    const enabledIds = modelEntries.filter((m) => m.enabled !== false).map((m) => m.id)
    const primaryEp = endpoints.find((ep) => Boolean(ep.base_url)) ?? endpoints[0]
    return {
      schema_version: 2,
      model_mode: record.modelMode ?? "manual",
      name: record.name,
      base_url: primaryEp?.base_url ?? record.baseUrl,
      api_format: primaryEp?.format ?? record.apiFormat,
      api_key: record.apiKey,
      ...(enabledIds[0] ? { model: enabledIds[0] } : {}),
      models: enabledIds,
      endpoints,
      model_entries: modelEntries,
      ...(record.modelsFetchedAt ? { models_fetched_at: record.modelsFetchedAt } : {}),
    }
  }
  return {
    name: record.name,
    base_url: record.baseUrl,
    api_format: record.apiFormat,
    api_key: record.apiKey,
    ...(record.model ? { model: record.model } : {}),
    models: record.models,
  }
}

async function decodeCloudProviders(
  remote: readonly UserProviderRecordView[],
  ctx: ProviderSyncContext,
  hasDek: boolean
): Promise<{ providers: LocalAccountProvider[]; lockedCount: number }> {
  const providers: LocalAccountProvider[] = []
  let lockedCount = 0

  for (const item of remote) {
    if (item.deleted) continue
    if (item.encrypted && (!hasDek || !item.nonce || !item.ciphertext)) {
      lockedCount++
      continue
    }
    try {
      const decoded = await decodeCloudProvider(ctx, item)
      if (decoded) {
        providers.push(decoded)
      } else if (item.encrypted) {
        lockedCount++
      }
    } catch {
      if (item.encrypted) {
        lockedCount++
      }
    }
  }

  providers.sort((a, b) => b.updatedAt - a.updatedAt)
  return { providers, lockedCount }
}

export function MobileProvidersScope({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl ?? "/api/control"
  const accountId = activeAccount?.accountId ?? "mobile::native"
  const userId = activeAccount?.user.id ?? "mobile::native"

  const [accountProviders, setAccountProviders] = useState<LocalAccountProvider[]>([])
  const [providersHydrated, setProvidersHydrated] = useState(false)
  const [lockedCloudProvidersCount, setLockedCloudProvidersCount] = useState(0)
  const [providersSyncing, setProvidersSyncing] = useState(false)
  const [providersSyncError, setProvidersSyncError] = useState<string | null>(null)
  const [encryptionEnabled, setEncryptionEnabled] = useState(false)
  const [envelope, setEnvelope] = useState<AssistantKeyEnvelopeView | null>(null)
  const [dekBytes, setDekBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)

  const [tokensStatus, setTokensStatus] = useState<AssistantTokensView | null>(null)
  const [tokensBalance, setTokensBalance] = useState<AssistantTokensBalanceView | null>(null)
  const [tokensBalanceLoading, setTokensBalanceLoading] = useState(false)
  const [tokensCatalog, setTokensCatalog] = useState<TokensCatalogResult | null>(null)
  const [tokensOverrides, setTokensOverrides] = useState<TokensModelOverrides>(EMPTY_TOKENS_OVERRIDES)
  const [tokensLoading, setTokensLoading] = useState(false)
  const [tokensError, setTokensError] = useState<TokensErrorState | null>(null)
  const scopeId = useId()
  const [tokensDeviceFlow, setTokensDeviceFlow] = useState<TokensDeviceFlowState | null>(null)

  const loadTokensFromServer = useCallback(async () => {
    setTokensLoading(true)
    try {
      const token = await getFreshAccessToken()
      const status = await loadAccountTokens(serverUrl, token)
      setTokensStatus(status)
      setTokensOverrides(status.model_overrides ?? EMPTY_TOKENS_OVERRIDES)
      if (status.connected && status.key && status.tokens_url) {
        try {
          const cat = await fetchTokensCatalog(status.tokens_url, status.key)
          setTokensCatalog(cat)
        } catch {
          // Keep fallback Tokens endpoints functional even if direct catalog probe is blocked or offline.
        }
      } else {
        setTokensCatalog(null)
      }
    } catch {
      // Optional endpoint on older servers.
    } finally {
      setTokensLoading(false)
    }
  }, [getFreshAccessToken, serverUrl])

  const loadFromServer = useCallback(
    async (overrideDek?: Uint8Array<ArrayBuffer> | null) => {
      setProvidersSyncing(true)
      try {
        const token = await getFreshAccessToken()
        let activeDek = overrideDek !== undefined ? overrideDek : (sessionDekByUser.get(userId)?.dek ?? null)
        let activeEnv: AssistantKeyEnvelopeView | null = null
        let activeEncEnabled = false
        try {
          const enc = await fetchAssistantEncryption(serverUrl, token)
          activeEncEnabled = enc.enabled
          activeEnv = enc.envelope
          setEncryptionEnabled(enc.enabled)
          setEnvelope(enc.envelope)
          if (enc.enabled && enc.envelope) {
            const cached = sessionDekByUser.get(userId)
            if (!activeDek && cached && cached.dekEpoch === enc.envelope.dek_epoch) {
              activeDek = cached.dek
              setDekBytes(activeDek)
            } else if (cached && cached.dekEpoch !== enc.envelope.dek_epoch) {
              sessionDekByUser.delete(userId)
              activeDek = null
              setDekBytes(null)
            }
          } else {
            sessionDekByUser.delete(userId)
            activeDek = null
            setDekBytes(null)
          }
        } catch {
          // Keep providers working if encryption status endpoint is unavailable.
        }

        const remote = await listUserProviders(serverUrl, token)
        const syncCtx: ProviderSyncContext = {
          accountId,
          userId,
          serverUrl,
          deviceTabId: MOBILE_DEVICE_TAG,
          getAccessToken: getFreshAccessToken,
          getEncryption: () => ({
            enabled: activeEncEnabled,
            dek: activeDek,
            keyVersion: activeEnv?.key_version ?? null,
            dekEpoch: activeEnv?.dek_epoch ?? null,
          }),
        }
        const decoded = await decodeCloudProviders(remote.providers, syncCtx, Boolean(activeDek))
        setAccountProviders(decoded.providers)
        setLockedCloudProvidersCount(decoded.lockedCount)
        setProvidersSyncError(null)
      } catch (err) {
        if (!(err instanceof ControlApiError && (err.status === 404 || err.status === 501))) {
          setProvidersSyncError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setProvidersHydrated(true)
        setProvidersSyncing(false)
      }
    },
    [accountId, getFreshAccessToken, serverUrl, userId]
  )

  useEffect(() => {
    queueMicrotask(() => {
      void loadFromServer()
      void loadTokensFromServer()
    })
  }, [loadFromServer, loadTokensFromServer])

  const pushOneProvider = useCallback(
    async (
      record: LocalAccountProvider,
      activeDek: Uint8Array<ArrayBuffer> | null,
      activeEnv: AssistantKeyEnvelopeView | null,
      isEnc: boolean
    ): Promise<LocalAccountProvider> => {
      const token = await getFreshAccessToken()
      const plain = toProviderPlainPayload(record)
      const hash = await computeProviderHash(plain)
      let body: Record<string, unknown>
      if (isEnc) {
        if (!activeDek || !activeEnv) {
          throw new Error("Account encryption is locked; unlock with your password before syncing providers")
        }
        const sealed = await encryptProvider(activeDek, userId, record.id, plain)
        body = {
          encrypted: true,
          updated_at: record.updatedAt,
          hash,
          device: MOBILE_DEVICE_TAG,
          key_version: activeEnv.key_version,
          dek_epoch: activeEnv.dek_epoch,
          nonce: sealed.nonce,
          ciphertext: sealed.ciphertext,
        }
      } else {
        body = {
          encrypted: false,
          updated_at: record.updatedAt,
          hash,
          device: MOBILE_DEVICE_TAG,
          name: plain.name,
          base_url: plain.base_url,
          api_format: plain.api_format,
          api_key: plain.api_key,
          model: plain.model ?? null,
          models: plain.models,
          ...(plain.schema_version && plain.schema_version >= 2
            ? {
                schema_version: plain.schema_version,
                model_mode: plain.model_mode ?? "manual",
                endpoints: plain.endpoints ?? [],
                model_entries: plain.model_entries ?? [],
                models_fetched_at: plain.models_fetched_at ?? null,
              }
            : {}),
        }
      }
      const saved = await putUserProvider(serverUrl, token, record.id, body)
      return {
        ...record,
        updatedAt: saved.updated_at,
        hash: saved.hash,
        syncedHash: saved.hash,
        encrypted: isEnc,
      }
    },
    [getFreshAccessToken, serverUrl, userId]
  )

  const saveAccountProvider = useCallback(
    async (input: AccountProviderInput): Promise<LocalAccountProvider | null> => {
      const existing = input.id ? (accountProviders.find((p) => p.id === input.id) ?? null) : null
      const draft = await buildLocalAccountProvider(accountId, input, existing)
      const synced = await pushOneProvider(draft, dekBytes, envelope, encryptionEnabled)
      setAccountProviders((prev) =>
        [synced, ...prev.filter((p) => p.id !== synced.id)].sort((a, b) => b.updatedAt - a.updatedAt)
      )
      setProvidersSyncError(null)
      return synced
    },
    [accountId, accountProviders, dekBytes, encryptionEnabled, envelope, pushOneProvider]
  )

  const deleteAccountProvider = useCallback(
    async (id: string): Promise<void> => {
      const token = await getFreshAccessToken()
      await deleteUserProvider(serverUrl, token, id, {
        device: MOBILE_DEVICE_TAG,
        updatedAt: Date.now(),
      })
      setAccountProviders((prev) => prev.filter((p) => p.id !== id))
      setProvidersSyncError(null)
    },
    [getFreshAccessToken, serverUrl]
  )

  const syncProvidersNow = useCallback(async () => {
    await loadFromServer()
  }, [loadFromServer])

  const saveTokensOverrides = useCallback(
    async (overrides: TokensModelOverrides) => {
      const next: TokensModelOverrides = {
        ...overrides,
        updated_at: Date.now(),
      }
      const token = await getFreshAccessToken()
      const saved = await saveAccountTokensOverrides(serverUrl, token, next)
      setTokensStatus(saved)
      setTokensOverrides(saved.model_overrides ?? next)
    },
    [getFreshAccessToken, serverUrl]
  )

  const refreshTokens = useCallback(async () => {
    await loadTokensFromServer()
  }, [loadTokensFromServer])

  const disconnectTokens = useCallback(async () => {
    const token = await getFreshAccessToken()
    await disconnectAccountTokens(serverUrl, token)
    setTokensCatalog(null)
    setTokensBalance(null)
    setTokensError(null)
    await loadTokensFromServer()
  }, [getFreshAccessToken, loadTokensFromServer, serverUrl])

  const cancelTokensDeviceConnect = useCallback(() => {
    activeDeviceFlows.get(scopeId)?.abort()
    activeDeviceFlows.delete(scopeId)
    setTokensDeviceFlow(null)
  }, [scopeId])

  useEffect(() => {
    return () => {
      activeDeviceFlows.get(scopeId)?.abort()
      activeDeviceFlows.delete(scopeId)
    }
  }, [accountId, scopeId, userId])

  const startTokensDeviceConnect = useCallback(
    async (options: { tokensUrl: string; clientId?: string }) => {
      activeDeviceFlows.get(scopeId)?.abort()
      const ctrl = new AbortController()
      activeDeviceFlows.set(scopeId, ctrl)

      setTokensError(null)
      try {
        const outcome = await runMobileTokensDeviceFlow({
          serverUrl,
          tokensUrl: options.tokensUrl,
          clientId: options.clientId,
          signal: ctrl.signal,
          getFreshAccessToken,
          onStateChange: setTokensDeviceFlow,
        })
        if (ctrl.signal.aborted || outcome.kind === "aborted") return
        if (outcome.kind === "server_upgrade_required") {
          toast.error(t("assistant.tokensDeviceServerUpgradeRequired"))
          return
        }
        if (outcome.kind === "denied") {
          toast.message(t("assistant.tokensDeviceDenied"))
          return
        }
        if (outcome.kind === "expired") {
          toast.error(t("assistant.tokensDeviceExpired"))
          return
        }
        if (outcome.kind === "error") {
          toast.error(outcome.message)
          return
        }

        const connectedView = outcome.tokens
        setTokensStatus(connectedView)
        setTokensOverrides(connectedView.model_overrides ?? EMPTY_TOKENS_OVERRIDES)
        setTokensError(null)
        toast.success(t("assistant.tokensConnected"))

        // Best-effort catalog & balance refresh (non-blocking if CSP/offline blocks direct catalog fetch).
        if (connectedView.connected && connectedView.key && connectedView.tokens_url) {
          void fetchTokensCatalog(connectedView.tokens_url, connectedView.key)
            .then((cat) => setTokensCatalog(cat))
            .catch(() => undefined)
        }
        void getFreshAccessToken()
          .then((freshToken) => loadAccountTokensBalance(serverUrl, freshToken))
          .then((bal) => setTokensBalance(bal))
          .catch(() => undefined)
      } finally {
        if (activeDeviceFlows.get(scopeId) === ctrl) {
          activeDeviceFlows.delete(scopeId)
        }
      }
    },
    [getFreshAccessToken, scopeId, serverUrl, t]
  )

  const enableEncryption = useCallback(
    async (password: string) => {
      const token = await getFreshAccessToken()
      const dek = generateDek()
      const wrapped = await wrapDekWithPassword(password, dek)
      const res = await putAssistantKeyEnvelope(serverUrl, token, {
        ...wrapped,
        expected_version: envelope?.key_version ?? null,
        device: MOBILE_DEVICE_TAG,
      })
      setEncryptionEnabled(res.enabled)
      setEnvelope(res.envelope)
      setDekBytes(dek)
      if (res.envelope) {
        sessionDekByUser.set(userId, { dekEpoch: res.envelope.dek_epoch, dek })
        const resealed: LocalAccountProvider[] = []
        for (const item of accountProviders) {
          resealed.push(await pushOneProvider({ ...item, updatedAt: Date.now() }, dek, res.envelope, true))
        }
        if (resealed.length > 0) {
          setAccountProviders(resealed.sort((a, b) => b.updatedAt - a.updatedAt))
        }
      }
      await loadFromServer(dek)
    },
    [accountProviders, envelope?.key_version, getFreshAccessToken, loadFromServer, pushOneProvider, serverUrl, userId]
  )

  const unlockEncryption = useCallback(
    async (password: string) => {
      if (!envelope) throw new Error("Account encryption envelope not loaded")
      const dek = await unwrapDekWithPassword(password, envelope)
      sessionDekByUser.set(userId, { dekEpoch: envelope.dek_epoch, dek })
      setDekBytes(dek)
      await loadFromServer(dek)
    },
    [envelope, loadFromServer, userId]
  )

  const lockEncryption = useCallback(async () => {
    sessionDekByUser.delete(userId)
    setDekBytes(null)
    await loadFromServer(null)
  }, [loadFromServer, userId])

  const changeEncryptionPassword = useCallback(
    async (newPassword: string) => {
      if (!dekBytes || !envelope) throw new Error("Unlock encryption first before changing password")
      const token = await getFreshAccessToken()
      const wrapped = await wrapDekWithPassword(newPassword, dekBytes)
      const res = await putAssistantKeyEnvelope(serverUrl, token, {
        ...wrapped,
        expected_version: envelope.key_version,
        device: MOBILE_DEVICE_TAG,
      })
      setEnvelope(res.envelope)
      if (res.envelope) {
        sessionDekByUser.set(userId, { dekEpoch: res.envelope.dek_epoch, dek: dekBytes })
      }
    },
    [dekBytes, envelope, getFreshAccessToken, serverUrl, userId]
  )

  const resetEncryption = useCallback(
    async (newPassword?: string) => {
      const token = await getFreshAccessToken()
      let nextDek: Uint8Array<ArrayBuffer> | null = null
      let newEnvelope = null
      if (newPassword && newPassword.trim()) {
        nextDek = generateDek()
        newEnvelope = await wrapDekWithPassword(newPassword, nextDek)
      }
      const res = await resetAssistantEncryption(serverUrl, token, {
        confirm_wipe: true,
        new_envelope: newEnvelope,
        wipe_drive_vfs: true,
        device: MOBILE_DEVICE_TAG,
      })
      setEncryptionEnabled(res.enabled)
      setEnvelope(res.envelope)
      setDekBytes(nextDek)
      if (nextDek && res.envelope) {
        sessionDekByUser.set(userId, { dekEpoch: res.envelope.dek_epoch, dek: nextDek })
      } else {
        sessionDekByUser.delete(userId)
      }
      await loadFromServer(nextDek)
      return {
        wipedConversations: res.wiped_conversations,
        wipedDriveFiles: res.wiped_drive_files,
        wipedProviders: res.wiped_providers ?? 0,
      }
    },
    [getFreshAccessToken, loadFromServer, serverUrl, userId]
  )

  const disableEncryption = useCallback(
    async (confirmWipe: boolean) => {
      const token = await getFreshAccessToken()
      const res = await deleteAssistantEncryption(serverUrl, token, confirmWipe)
      sessionDekByUser.delete(userId)
      setEncryptionEnabled(res.enabled)
      setEnvelope(res.envelope)
      setDekBytes(null)
      await loadFromServer(null)
    },
    [getFreshAccessToken, loadFromServer, serverUrl, userId]
  )

  const refreshTokensBalance = useCallback(async () => {
    if (!tokensStatus?.connected) {
      setTokensBalance(null)
      return
    }
    setTokensBalanceLoading(true)
    try {
      const token = await getFreshAccessToken()
      const res = await loadAccountTokensBalance(serverUrl, token)
      setTokensBalance(res)
    } catch {
      // Non-fatal on older servers or transient errors
    } finally {
      setTokensBalanceLoading(false)
    }
  }, [getFreshAccessToken, serverUrl, tokensStatus?.connected])

  const tokensProfile = useMemo<ModelProviderProfile | null>(() => {
    if (!tokensStatus?.connected || !tokensStatus.key) return null
    return buildTokensProfile({
      status: tokensStatus,
      source: "server",
      catalog: tokensCatalog,
      overrides: tokensOverrides,
    })
  }, [tokensCatalog, tokensOverrides, tokensStatus])

  const modelProfiles = useMemo<ModelProviderProfile[]>(() => {
    const custom = accountProviders.map(localAccountProviderToProfile)
    return tokensProfile ? [tokensProfile, ...custom] : custom
  }, [accountProviders, tokensProfile])

  const orchesSelectableModels = useMemo(
    () => deriveOrchesModelsFromProfiles(modelProfiles),
    [modelProfiles]
  )

  const value = useMemo<AssistantContextValue>(
    () => ({
      hydrated: providersHydrated,
      drawerOpen: false,
      setDrawerOpen: () => undefined,
      conversations: [],
      activeConversationId: null,
      activeConversation: null,
      selectConversation: () => undefined,
      startNewConversation: async () => null,
      renameConversation: async () => undefined,
      deleteConversation: async () => undefined,
      runsById: {},
      getRunState: () => null,
      draftError: null,
      clearDraftError: () => undefined,
      running: false,
      sendMessage: async () => unsupportedOrches(),
      retryLastTurn: async () => unsupportedOrches(),
      rewindBeforeMessage: async () => unsupportedOrches(),
      stopRun: () => undefined,
      connectDeviceSession: async () => undefined,
      disconnectDeviceSession: async () => undefined,
      syncing: false,
      syncError: null,
      syncNow: async () => undefined,
      conflict: null,
      resolveConflictKeepLocal: async () => undefined,
      resolveConflictUseCloud: async () => undefined,
      encryptionEnabled,
      envelope,
      encryptionUnlocked: Boolean(dekBytes),
      enableEncryption,
      unlockEncryption,
      lockEncryption,
      changeEncryptionPassword,
      resetEncryption,
      disableEncryption,
      accountProviders,
      modelProfiles,
      tokensProfile,
      tokensCatalog,
      tokensOverrides,
      saveTokensOverrides,
      orchesSelectableModels,
      providersHydrated,
      lockedCloudProvidersCount,
      offlineProvidersMergedCount: 0,
      dismissOfflineProvidersMergedNotice: () => undefined,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      tokensStatus,
      tokensSource: tokensStatus?.connected ? "server" : null,
      tokensBalance,
      tokensBalanceLoading,
      refreshTokensBalance,
      tokensModels: tokensCatalog?.legacyItems ?? [],
      enabledTokensModels: tokensCatalog?.legacyItems ?? [],
      tokensModelConfigs: {},
      updateTokensModelConfig: async () => undefined,
      tokensLoading,
      tokensError,
      tokensDeviceFlow,
      canUseDeviceFlow: true,
      startTokensDeviceConnect,
      cancelTokensDeviceConnect,
      refreshTokens,
      disconnectTokens,
      activeModel: null,
      setActiveModel: async () => undefined,
      byokModels: [],
      saveByokModel: async () => undefined,
      deleteByokModel: async () => undefined,
      approvalMode: "ask",
      setApprovalMode: async () => undefined,
      vfsFiles: [],
      vfsSyncing: false,
      refreshVfs: async () => undefined,
      writeVfsFile: async () => unsupportedOrches(),
      readVfsFile: async () => unsupportedOrches(),
      deleteVfsFile: async () => undefined,
      syncVfsWithDrive: async () => ({ uploaded: 0, downloaded: 0, enabled: false }),
      answerToolConfirm: () => undefined,
      pendingToolConfirm: null,
    }),
    [
      accountProviders,
      cancelTokensDeviceConnect,
      changeEncryptionPassword,
      dekBytes,
      deleteAccountProvider,
      disableEncryption,
      disconnectTokens,
      enableEncryption,
      encryptionEnabled,
      envelope,
      lockEncryption,
      lockedCloudProvidersCount,
      modelProfiles,
      orchesSelectableModels,
      providersHydrated,
      providersSyncError,
      providersSyncing,
      refreshTokens,
      refreshTokensBalance,
      resetEncryption,
      saveAccountProvider,
      saveTokensOverrides,
      startTokensDeviceConnect,
      syncProvidersNow,
      tokensBalance,
      tokensBalanceLoading,
      tokensCatalog,
      tokensDeviceFlow,
      tokensError,
      tokensLoading,
      tokensOverrides,
      tokensProfile,
      tokensStatus,
      unlockEncryption,
    ]
  )

  return createElement(MobileAssistantContext, { value }, children)
}

export function useOptionalAssistant(): AssistantContextValue | null {
  return useContext(MobileAssistantContext)
}

export function useAssistant(): AssistantContextValue {
  const ctx = useContext(MobileAssistantContext)
  if (!ctx) {
    throw new Error("useAssistant must be used inside MobileProvidersScope in mobile embed mode")
  }
  return ctx
}
