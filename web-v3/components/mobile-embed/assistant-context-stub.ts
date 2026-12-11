"use client"

// Compile-time alias target for `@/lib/state/assistant-context` under `AA_MOBILE_EMBED=1`.
//   - Outside `<MobileProvidersScope>` (e.g. `AgentModels` on device pages), `useOptionalAssistant()` returns `null`.
//   - Inside `<MobileProvidersScope>` (`chrome.route.kind === "providers"`), provides cloud-synced BYOK model
//     providers (`/providers`) and account KEK/DEK passphrase encryption (`/assistant/encryption`) via `control-http.ts`
//     (`http.request` through native Keychain/Keystore auth), with zero QuickJS-WASM, zero Pi-Agent-Core, and zero IDB vault.

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"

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
  decryptProvider,
  encryptProvider,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
  type ProviderPlainPayload,
} from "@/lib/assistant/crypto"
import {
  buildLocalAccountProvider,
  normalizeAccountModels,
  type AccountProviderInput,
} from "@/lib/providers/sync"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AssistantContextValue } from "@/lib/state/assistant-context"
import type { LocalAccountProvider } from "@/lib/storage/idb"
import type { AssistantKeyEnvelopeView, UserProviderRecordView } from "@/lib/types/v3"

export const DRAFT_RUN_ID = "__draft__"

const MobileAssistantContext = createContext<AssistantContextValue | null>(null)

// In-memory session DEK cache (never written to WebView storage; cleared on lock or app process exit).
const sessionDekByUser = new Map<string, { dekEpoch: number; dek: Uint8Array<ArrayBuffer> }>()

const MOBILE_DEVICE_TAG = "mobile-embed"

function unsupportedOrches(): never {
  throw new Error("Orches runtime is not available inside the mobile embed bundle")
}

async function decodeCloudProviders(
  remote: readonly UserProviderRecordView[],
  accountId: string,
  userId: string,
  dek: Uint8Array<ArrayBuffer> | null
): Promise<{ providers: LocalAccountProvider[]; lockedCount: number }> {
  const providers: LocalAccountProvider[] = []
  let lockedCount = 0

  for (const item of remote) {
    if (item.deleted) continue
    if (item.encrypted) {
      if (!dek || !item.nonce || !item.ciphertext) {
        lockedCount++
        continue
      }
      try {
        const plain = await decryptProvider(dek, userId, item.id, item.nonce, item.ciphertext)
        const normalized = normalizeAccountModels(plain.model, plain.models)
        providers.push({
          key: `${accountId}::${item.id}`,
          accountId,
          id: item.id,
          name: plain.name,
          baseUrl: plain.base_url,
          apiFormat: plain.api_format,
          apiKey: plain.api_key,
          ...(normalized.model ? { model: normalized.model } : {}),
          models: normalized.models,
          updatedAt: item.updated_at,
          deleted: false,
          hash: item.hash,
          syncedHash: item.hash,
          encrypted: true,
        })
      } catch {
        lockedCount++
      }
    } else if (item.name && item.base_url && item.api_format) {
      const normalized = normalizeAccountModels(item.model ?? undefined, item.models ?? undefined)
      providers.push({
        key: `${accountId}::${item.id}`,
        accountId,
        id: item.id,
        name: item.name,
        baseUrl: item.base_url,
        apiFormat: item.api_format,
        apiKey: item.api_key ?? "",
        ...(normalized.model ? { model: normalized.model } : {}),
        models: normalized.models,
        updatedAt: item.updated_at,
        deleted: false,
        hash: item.hash,
        syncedHash: item.hash,
        encrypted: false,
      })
    }
  }

  providers.sort((a, b) => b.updatedAt - a.updatedAt)
  return { providers, lockedCount }
}

export function MobileProvidersScope({ children }: { children: ReactNode }) {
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

  const loadFromServer = useCallback(
    async (overrideDek?: Uint8Array<ArrayBuffer> | null) => {
      setProvidersSyncing(true)
      try {
        const token = await getFreshAccessToken()
        let activeDek = overrideDek !== undefined ? overrideDek : (sessionDekByUser.get(userId)?.dek ?? null)
        try {
          const enc = await fetchAssistantEncryption(serverUrl, token)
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
        const decoded = await decodeCloudProviders(remote.providers, accountId, userId, activeDek)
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
    })
  }, [loadFromServer])

  const pushOneProvider = useCallback(
    async (
      record: LocalAccountProvider,
      activeDek: Uint8Array<ArrayBuffer> | null,
      activeEnv: AssistantKeyEnvelopeView | null,
      isEnc: boolean
    ): Promise<LocalAccountProvider> => {
      const token = await getFreshAccessToken()
      const plain: ProviderPlainPayload = {
        name: record.name,
        base_url: record.baseUrl,
        api_format: record.apiFormat,
        api_key: record.apiKey,
        ...(record.model ? { model: record.model } : {}),
        models: record.models,
      }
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
      providersHydrated,
      lockedCloudProvidersCount,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      tokensStatus: null,
      tokensSource: null,
      tokensModels: [],
      enabledTokensModels: [],
      tokensModelConfigs: {},
      updateTokensModelConfig: async () => undefined,
      tokensLoading: false,
      tokensError: null,
      tokensDeviceFlow: null,
      canUseDeviceFlow: false,
      startTokensDeviceConnect: async () => undefined,
      cancelTokensDeviceConnect: () => undefined,
      refreshTokens: async () => undefined,
      disconnectTokens: async () => undefined,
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
      changeEncryptionPassword,
      dekBytes,
      deleteAccountProvider,
      disableEncryption,
      enableEncryption,
      encryptionEnabled,
      envelope,
      lockEncryption,
      lockedCloudProvidersCount,
      providersHydrated,
      providersSyncError,
      providersSyncing,
      resetEncryption,
      saveAccountProvider,
      syncProvidersNow,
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
