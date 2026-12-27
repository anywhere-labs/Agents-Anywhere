"use client"

// Compile-time alias target for `@/lib/state/account-providers-context` under `AA_MOBILE_EMBED=1`.
//   - Outside `<MobileProvidersScope>` (e.g. `AgentModels` on device pages), `useOptionalAccountProviders()` returns `null`.
//   - Inside `<MobileProvidersScope>` (`chrome.route.kind === "providers"`), provides cloud-synced Model Gateway v2
//     profiles (`/providers` + `/assistant/tokens` overrides) and account KEK/DEK passphrase encryption
//     (`/assistant/encryption`) via the host-agnostic `useHostHttp()` / `useHostUi()` / `useHostMirror()` services,
//     with zero IDB vault dependency and zero `useWorkbench()` coupling.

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

import { useI18n } from "@/components/i18n-provider"
import { runMobileTokensDeviceFlow } from "@/components/mobile-embed/mobile-tokens-device-flow"
import { ControlApiError } from "@/lib/api/control-http"
import { createHostProvidersClient } from "@/lib/api/host-http-client"
import { shallowEqual, useHostHttp, useHostMirror, useHostUi } from "@/lib/kernel"
import { isModelCredentialsRestricted, useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import {
  computeProviderHash,
  encryptProvider,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
  type ProviderPlainPayload,
} from "@/lib/providers/crypto"
import {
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
import {
  buildTokensProfile,
  fetchTokensCatalog,
  type TokensCatalogResult,
} from "@/lib/providers/tokens"
import type {
  AccountProvidersContextValue,
  TokensDeviceFlowState,
  TokensErrorState,
} from "@/lib/state/account-providers-context"
import type { LocalAccountProvider } from "@/lib/storage/idb"
import type {
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
  UserProviderRecordView,
} from "@/lib/types/v3"

const MobileAccountProvidersContext = createContext<AccountProvidersContextValue | null>(null)

// In-memory session DEK cache (never written to WebView storage; cleared on lock or app process exit).
const sessionDekByUser = new Map<string, { dekEpoch: number; dek: Uint8Array<ArrayBuffer> }>()
const activeDeviceFlows = new Map<string, AbortController>()

const MOBILE_DEVICE_TAG = "mobile-embed"

type DecodeProviderCtx = Pick<ProviderSyncContext, "accountId" | "userId" | "getEncryption">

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
  ctx: DecodeProviderCtx,
  hasDek: boolean,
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
  const hostHttp = useHostHttp()
  const hostUi = useHostUi()
  const identity = useHostMirror(
    (s) => ({
      accountId: s.accountId ?? "mobile::native",
      userId: s.userId ?? "mobile::native",
    }),
    shallowEqual,
  )
  const { accountId, userId } = identity
  const hideModelCredentials = useModelCredentialsRestricted()
  const providersClient = useMemo(() => createHostProvidersClient(hostHttp), [hostHttp])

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

  const loadTokensFromServer = useCallback(
    async (signal?: AbortSignal) => {
      if (hideModelCredentials || isModelCredentialsRestricted()) {
        setTokensStatus(null)
        setTokensBalance(null)
        setTokensCatalog(null)
        setTokensLoading(false)
        return
      }
      setTokensLoading(true)
      try {
        const status = await providersClient.fetchTokens(signal)
        if (signal?.aborted) return
        setTokensStatus(status)
        setTokensOverrides(status.model_overrides ?? EMPTY_TOKENS_OVERRIDES)
        if (status.connected && status.key && status.tokens_url) {
          try {
            const cat = await fetchTokensCatalog(status.tokens_url, status.key)
            if (!signal?.aborted) setTokensCatalog(cat)
          } catch {
            // Keep fallback Tokens endpoints functional even if direct catalog probe is blocked or offline.
          }
        } else {
          setTokensCatalog(null)
        }
      } catch {
        // Optional endpoint on older servers.
      } finally {
        if (!signal?.aborted) setTokensLoading(false)
      }
    },
    [hideModelCredentials, providersClient],
  )

  const loadFromServer = useCallback(
    async (overrideDek?: Uint8Array<ArrayBuffer> | null, signal?: AbortSignal) => {
      setProvidersSyncing(true)
      try {
        let activeDek =
          overrideDek !== undefined ? overrideDek : (sessionDekByUser.get(userId)?.dek ?? null)
        let activeEnv: AssistantKeyEnvelopeView | null = null
        let activeEncEnabled = false
        try {
          const enc = await providersClient.fetchEncryption(signal)
          if (signal?.aborted) return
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
          if (signal?.aborted) return
          // Keep providers working if encryption status endpoint is unavailable.
        }

        if (hideModelCredentials || isModelCredentialsRestricted()) {
          setAccountProviders([])
          setLockedCloudProvidersCount(0)
          setProvidersSyncError(null)
          return
        }

        const remote = await providersClient.listProviders(signal)
        if (signal?.aborted) return
        const decodeCtx: DecodeProviderCtx = {
          accountId,
          userId,
          getEncryption: () => ({
            enabled: activeEncEnabled,
            dek: activeDek,
            keyVersion: activeEnv?.key_version ?? null,
            dekEpoch: activeEnv?.dek_epoch ?? null,
          }),
        }
        const decoded = await decodeCloudProviders(remote.providers, decodeCtx, Boolean(activeDek))
        if (signal?.aborted) return
        setAccountProviders(decoded.providers)
        setLockedCloudProvidersCount(decoded.lockedCount)
        setProvidersSyncError(null)
      } catch (err) {
        if (signal?.aborted) return
        if (!(err instanceof ControlApiError && (err.status === 404 || err.status === 501))) {
          setProvidersSyncError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!signal?.aborted) {
          setProvidersHydrated(true)
          setProvidersSyncing(false)
        }
      }
    },
    [accountId, hideModelCredentials, providersClient, userId],
  )

  useEffect(() => {
    const controller = new AbortController()
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void loadFromServer(undefined, controller.signal)
      if (hideModelCredentials || isModelCredentialsRestricted()) {
        setTokensStatus(null)
        setTokensBalance(null)
        setTokensCatalog(null)
      } else {
        void loadTokensFromServer(controller.signal)
      }
    })
    return () => {
      controller.abort()
    }
  }, [hideModelCredentials, loadFromServer, loadTokensFromServer])

  const pushOneProvider = useCallback(
    async (
      record: LocalAccountProvider,
      activeDek: Uint8Array<ArrayBuffer> | null,
      activeEnv: AssistantKeyEnvelopeView | null,
      isEnc: boolean,
    ): Promise<LocalAccountProvider> => {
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
      const saved = await providersClient.putProvider(record.id, body)
      return {
        ...record,
        updatedAt: saved.updated_at,
        hash: saved.hash,
        syncedHash: saved.hash,
        encrypted: isEnc,
      }
    },
    [providersClient, userId],
  )

  const saveAccountProvider = useCallback(
    async (input: AccountProviderInput): Promise<LocalAccountProvider | null> => {
      const existing = input.id ? (accountProviders.find((p) => p.id === input.id) ?? null) : null
      const draft = await buildLocalAccountProvider(accountId, input, existing)
      const synced = await pushOneProvider(draft, dekBytes, envelope, encryptionEnabled)
      setAccountProviders((prev) =>
        [synced, ...prev.filter((p) => p.id !== synced.id)].sort((a, b) => b.updatedAt - a.updatedAt),
      )
      setProvidersSyncError(null)
      return synced
    },
    [accountId, accountProviders, dekBytes, encryptionEnabled, envelope, pushOneProvider],
  )

  const deleteAccountProvider = useCallback(
    async (id: string): Promise<void> => {
      await providersClient.deleteProvider(id, {
        device: MOBILE_DEVICE_TAG,
        updatedAt: Date.now(),
      })
      setAccountProviders((prev) => prev.filter((p) => p.id !== id))
      setProvidersSyncError(null)
    },
    [providersClient],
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
      const saved = await providersClient.putTokensOverrides(next)
      setTokensStatus(saved)
      setTokensOverrides(saved.model_overrides ?? next)
    },
    [providersClient],
  )

  const refreshTokens = useCallback(async () => {
    await loadTokensFromServer()
  }, [loadTokensFromServer])

  const disconnectTokens = useCallback(async () => {
    await providersClient.deleteTokens()
    setTokensCatalog(null)
    setTokensBalance(null)
    setTokensError(null)
    await loadTokensFromServer()
  }, [loadTokensFromServer, providersClient])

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
          hostHttp,
          tokensUrl: options.tokensUrl,
          clientId: options.clientId,
          signal: ctrl.signal,
          onStateChange: setTokensDeviceFlow,
          openAuthorizeUrl: async (url) => {
            hostUi.openExternalUrl(url)
          },
        })
        if (ctrl.signal.aborted || outcome.kind === "aborted") return
        if (outcome.kind === "server_upgrade_required") {
          hostUi.toast(t("assistant.tokensDeviceServerUpgradeRequired"), "danger")
          return
        }
        if (outcome.kind === "denied") {
          hostUi.toast(t("assistant.tokensDeviceDenied"), "info")
          return
        }
        if (outcome.kind === "expired") {
          hostUi.toast(t("assistant.tokensDeviceExpired"), "danger")
          return
        }
        if (outcome.kind === "error") {
          hostUi.toast(outcome.message, "danger")
          return
        }

        const connectedView = outcome.tokens
        setTokensStatus(connectedView)
        setTokensOverrides(connectedView.model_overrides ?? EMPTY_TOKENS_OVERRIDES)
        setTokensError(null)
        hostUi.toast(t("assistant.tokensConnected"), "success")

        if (connectedView.connected && connectedView.key && connectedView.tokens_url) {
          void fetchTokensCatalog(connectedView.tokens_url, connectedView.key)
            .then((cat) => setTokensCatalog(cat))
            .catch(() => undefined)
        }
        void providersClient
          .fetchTokensBalance()
          .then((bal) => setTokensBalance(bal))
          .catch(() => undefined)
      } finally {
        if (activeDeviceFlows.get(scopeId) === ctrl) {
          activeDeviceFlows.delete(scopeId)
        }
      }
    },
    [hostHttp, hostUi, providersClient, scopeId, t],
  )

  const enableEncryption = useCallback(
    async (password: string) => {
      const dek = generateDek()
      const wrapped = await wrapDekWithPassword(password, dek)
      const res = await providersClient.putKeyEnvelope({
        ...wrapped,
        expected_version: envelope?.key_version ?? null,
        device: MOBILE_DEVICE_TAG,
      })
      setEncryptionEnabled(res.enabled)
      setEnvelope(res.envelope)
      setDekBytes(dek)
      if (res.envelope) {
        sessionDekByUser.set(userId, { dekEpoch: res.envelope.dek_epoch, dek })
        let itemsToReseal = accountProviders
        if (isModelCredentialsRestricted()) {
          try {
            const remote = await providersClient.listProviders()
            const decodeCtx: DecodeProviderCtx = {
              accountId,
              userId,
              getEncryption: () => ({
                enabled: false,
                dek: null,
                keyVersion: null,
                dekEpoch: null,
              }),
            }
            itemsToReseal = (await decodeCloudProviders(remote.providers, decodeCtx, false)).providers
          } catch {
            itemsToReseal = []
          }
        }
        const resealed: LocalAccountProvider[] = []
        for (const item of itemsToReseal) {
          resealed.push(
            await pushOneProvider({ ...item, updatedAt: Date.now() }, dek, res.envelope, true),
          )
        }
        if (resealed.length > 0 && !isModelCredentialsRestricted()) {
          setAccountProviders(resealed.sort((a, b) => b.updatedAt - a.updatedAt))
        }
      }
      await loadFromServer(dek)
    },
    [
      accountId,
      accountProviders,
      envelope?.key_version,
      loadFromServer,
      providersClient,
      pushOneProvider,
      userId,
    ],
  )

  const unlockEncryption = useCallback(
    async (password: string) => {
      if (!envelope) throw new Error("Account encryption envelope not loaded")
      const dek = await unwrapDekWithPassword(password, envelope)
      sessionDekByUser.set(userId, { dekEpoch: envelope.dek_epoch, dek })
      setDekBytes(dek)
      await loadFromServer(dek)
    },
    [envelope, loadFromServer, userId],
  )

  const lockEncryption = useCallback(async () => {
    sessionDekByUser.delete(userId)
    setDekBytes(null)
    await loadFromServer(null)
  }, [loadFromServer, userId])

  const changeEncryptionPassword = useCallback(
    async (newPassword: string) => {
      if (!dekBytes || !envelope) throw new Error("Unlock encryption first before changing password")
      const wrapped = await wrapDekWithPassword(newPassword, dekBytes)
      const res = await providersClient.putKeyEnvelope({
        ...wrapped,
        expected_version: envelope.key_version,
        device: MOBILE_DEVICE_TAG,
      })
      setEnvelope(res.envelope)
      if (res.envelope) {
        sessionDekByUser.set(userId, { dekEpoch: res.envelope.dek_epoch, dek: dekBytes })
      }
    },
    [dekBytes, envelope, providersClient, userId],
  )

  const resetEncryption = useCallback(
    async (newPassword?: string) => {
      let nextDek: Uint8Array<ArrayBuffer> | null = null
      let newEnvelope = null
      if (newPassword && newPassword.trim()) {
        nextDek = generateDek()
        newEnvelope = await wrapDekWithPassword(newPassword, nextDek)
      }
      const res = await providersClient.resetEncryption({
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
    [loadFromServer, providersClient, userId],
  )

  const disableEncryption = useCallback(
    async (confirmWipe: boolean) => {
      const res = await providersClient.deleteEncryption(confirmWipe)
      sessionDekByUser.delete(userId)
      setEncryptionEnabled(res.enabled)
      setEnvelope(res.envelope)
      setDekBytes(null)
      await loadFromServer(null)
    },
    [loadFromServer, providersClient, userId],
  )

  const refreshTokensBalance = useCallback(async () => {
    if (hideModelCredentials || isModelCredentialsRestricted() || !tokensStatus?.connected) {
      setTokensBalance(null)
      return
    }
    setTokensBalanceLoading(true)
    try {
      const res = await providersClient.fetchTokensBalance()
      setTokensBalance(res)
    } catch {
      // Non-fatal
    } finally {
      setTokensBalanceLoading(false)
    }
  }, [hideModelCredentials, providersClient, tokensStatus?.connected])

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

  const value = useMemo<AccountProvidersContextValue>(
    () => ({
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
      tokensLoading,
      tokensError,
      tokensDeviceFlow,
      canUseDeviceFlow: true,
      startTokensDeviceConnect,
      cancelTokensDeviceConnect,
      refreshTokens,
      disconnectTokens,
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
    ],
  )

  return createElement(MobileAccountProvidersContext, { value }, children)
}

export function useOptionalAccountProviders(): AccountProvidersContextValue | null {
  return useContext(MobileAccountProvidersContext)
}

export function useAccountProviders(): AccountProvidersContextValue {
  const ctx = useContext(MobileAccountProvidersContext)
  if (!ctx) {
    throw new Error(
      "useAccountProviders must be used inside MobileProvidersScope in mobile embed mode",
    )
  }
  return ctx
}
