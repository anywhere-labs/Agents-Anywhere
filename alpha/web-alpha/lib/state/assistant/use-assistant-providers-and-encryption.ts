"use client"

/**
 * Shared account KEK/DEK encryption envelope, local-first model provider sync, legacy BYOK
 * migration, and the long-lived control-plane SSE stream (providers / encryption / Tokens / Orches).
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import {
  ControlApiError,
  deleteAssistantEncryption,
  fetchAssistantEncryption,
  putAssistantKeyEnvelope,
  resetAssistantEncryption,
  streamAssistantEvents,
} from "@/lib/api/control-http"
import {
  base64UrlToBytes,
  bytesToBase64Url,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
} from "@/lib/assistant/crypto"
import {
  applyRemoteConversationDeletion,
  type AssistantSyncContext,
} from "@/lib/assistant/sync"
import { SessionExpiredError } from "@/lib/auth/session"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import {
  buildLegacyByokMigrationPlans,
  localAccountProviderToProfile,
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
import {
  vault,
  type AssistantModelPref,
  type LocalAccountProvider,
  type LocalAssistantConversation,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type {
  AssistantKeyEnvelopeView,
  TokensModelOverrides,
} from "@/lib/types/v3"

import {
  OFFLINE_ACCOUNT_ID,
  type AssistantTranslate,
  type AssistantUpdatePreferences,
  type ConversationRunState,
} from "./types"

export interface UseAssistantProvidersAndEncryptionOptions {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  deviceTabId: MutableRefObject<string>
  preferences: UserPreferences
  orchesEnabled: boolean
  getFreshAccessToken: () => Promise<string>
  updatePreferences: AssistantUpdatePreferences
  makeSyncCtx: () => AssistantSyncContext | null
  dekRef: MutableRefObject<Uint8Array<ArrayBuffer> | null>
  envelopeRef: MutableRefObject<AssistantKeyEnvelopeView | null>
  encryptionEnabledRef: MutableRefObject<boolean>
  activeConvIdRef: MutableRefObject<string | null>
  runsRef: MutableRefObject<Record<string, ConversationRunState>>
  assistantModelRef: MutableRefObject<AssistantModelPref | null>
  accountProviders: LocalAccountProvider[]
  setAccountProviders: Dispatch<SetStateAction<LocalAccountProvider[]>>
  accountProvidersRef: MutableRefObject<LocalAccountProvider[]>
  setConversations: Dispatch<SetStateAction<LocalAssistantConversation[]>>
  syncNow: () => Promise<void>
  refreshTokens: () => Promise<void>
  refreshVfs: () => Promise<void>
  setLocalTokensOverrides: (overrides: TokensModelOverrides | null) => void
  resetTokensState: () => void
  t: AssistantTranslate
}

export function useAssistantProvidersAndEncryption({
  activeAccount,
  effectiveAccountId,
  deviceTabId,
  preferences,
  orchesEnabled,
  getFreshAccessToken,
  updatePreferences,
  makeSyncCtx,
  dekRef,
  envelopeRef,
  encryptionEnabledRef,
  activeConvIdRef,
  runsRef,
  assistantModelRef,
  accountProviders,
  setAccountProviders,
  accountProvidersRef,
  setConversations,
  syncNow,
  refreshTokens,
  refreshVfs,
  setLocalTokensOverrides,
  resetTokensState,
  t,
}: UseAssistantProvidersAndEncryptionOptions) {
  const [encryptionEnabled, setEncryptionEnabled] = useState(false)
  const [envelope, setEnvelope] = useState<AssistantKeyEnvelopeView | null>(null)
  const [dekBytes, setDekBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)

  const [providersHydrated, setProvidersHydrated] = useState(false)
  const [lockedCloudProvidersCount, setLockedCloudProvidersCount] = useState(0)
  const [offlineProvidersMergedCount, setOfflineProvidersMergedCount] = useState(0)
  const [providersSyncing, setProvidersSyncing] = useState(false)
  const [providersSyncError, setProvidersSyncError] = useState<string | null>(null)

  useEffect(() => {
    accountProvidersRef.current = accountProviders
  }, [accountProviders, accountProvidersRef])
  useEffect(() => {
    dekRef.current = dekBytes
  }, [dekBytes, dekRef])
  useEffect(() => {
    envelopeRef.current = envelope
  }, [envelope, envelopeRef])
  useEffect(() => {
    encryptionEnabledRef.current = encryptionEnabled
  }, [encryptionEnabled, encryptionEnabledRef])

  const syncProvidersNow = useCallback(async () => {
    const ctx = makeSyncCtx() as ProviderSyncContext | null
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
      // Gracefully keep local-first providers when older control plane does not expose /providers yet.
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
  }, [effectiveAccountId, makeSyncCtx, setAccountProviders, t])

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
        [record, ...prev.filter((p) => p.id !== record.id)].sort((a, b) => b.updatedAt - a.updatedAt)
      )

      const ctx = makeSyncCtx() as ProviderSyncContext | null
      if (ctx && (!encryptionEnabledRef.current || dekRef.current)) {
        void pushProviderToCloud(ctx, record)
          .then((synced) => {
            setProvidersSyncError(null)
            setAccountProviders((prev) =>
              prev.map((p) => (p.id === synced.id && p.hash === synced.hash ? synced : p))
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
    [accountProvidersRef, dekRef, effectiveAccountId, encryptionEnabledRef, makeSyncCtx, setAccountProviders]
  )

  const deleteAccountProvider = useCallback(
    async (id: string): Promise<void> => {
      if (!effectiveAccountId) return
      const existing =
        accountProvidersRef.current.find((p) => p.id === id) ??
        (await vault.getAccountProvider(effectiveAccountId, id))
      setAccountProviders((prev) => prev.filter((p) => p.id !== id))

      const ctx = makeSyncCtx() as ProviderSyncContext | null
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
    [accountProvidersRef, effectiveAccountId, makeSyncCtx, setAccountProviders]
  )

  // Keep latest callbacks in refs so the long-lived SSE subscription effect does not tear down
  // and reconnect whenever unrelated state (e.g. encryption, tokens, conversations) refreshes.
  const activeAccountRef = useRef(activeAccount)
  const getFreshAccessTokenRef = useRef(getFreshAccessToken)
  const makeSyncCtxRef = useRef(makeSyncCtx)
  const refreshTokensRef = useRef(refreshTokens)
  const syncNowRef = useRef(syncNow)
  const syncProvidersNowRef = useRef(syncProvidersNow)
  const orchesEnabledRef = useRef(orchesEnabled)
  const setLocalTokensOverridesRef = useRef(setLocalTokensOverrides)
  const resetTokensStateRef = useRef(resetTokensState)
  useEffect(() => {
    activeAccountRef.current = activeAccount
    getFreshAccessTokenRef.current = getFreshAccessToken
    makeSyncCtxRef.current = makeSyncCtx
    refreshTokensRef.current = refreshTokens
    syncNowRef.current = syncNow
    syncProvidersNowRef.current = syncProvidersNow
    orchesEnabledRef.current = orchesEnabled
    setLocalTokensOverridesRef.current = setLocalTokensOverrides
    resetTokensStateRef.current = resetTokensState
  }, [
    activeAccount,
    getFreshAccessToken,
    makeSyncCtx,
    orchesEnabled,
    refreshTokens,
    resetTokensState,
    setLocalTokensOverrides,
    syncNow,
    syncProvidersNow,
  ])

  // Hydrate shared account encryption, local-first model providers, Tokens Anywhere, and shared SSE stream
  // (always active regardless of whether experimental Orches Assistant is opted in).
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
        resetTokensStateRef.current()
      })
      return () => {
        abort.abort()
      }
    }

    queueMicrotask(() => {
      if (!abort.signal.aborted) setProvidersHydrated(false)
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
      setLocalTokensOverridesRef.current(savedLocalOverrides)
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

      // Hydrate shared account encryption envelope & cached DEK.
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
      if (orchesEnabledRef.current && !abort.signal.aborted) {
        void syncNowRef.current()
      }
      if (isNativeMobileBridgeActive()) {
        return
      }

      // Live SSE stream from server-v3 Redis Pub/Sub (shared for encryption, providers, Tokens, and Orches).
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
              } else if (msg.event === "assistant") {
                if (!orchesEnabledRef.current || msg.data.device === deviceTabId.current) return
                if (msg.data.deleted === true && typeof msg.data.id === "string" && msg.data.id) {
                  const ctx = makeSyncCtxRef.current()
                  if (ctx) {
                    const deletedId = msg.data.id
                    void applyRemoteConversationDeletion(ctx, deletedId, {
                      isOpen: activeConvIdRef.current === deletedId,
                      isRunning: () => Boolean(runsRef.current[deletedId]?.running),
                    }).catch(() => undefined)
                  }
                } else {
                  void syncNowRef.current()
                }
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
                  if (orchesEnabledRef.current) await syncNowRef.current()
                })().catch(() => undefined)
              } else if (msg.event === "assistant_tokens") {
                void refreshTokensRef.current()
              }
            },
            abort.signal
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
          abort.signal
        )
        if (outcome === "aborted") break
        if (outcome === "woken") sseAttempt = 0
      }
    })()

    return () => {
      abort.abort()
    }
  }, [
    effectiveAccountId,
    activeAccountId,
    activeServerUrl,
    activeConvIdRef,
    dekRef,
    deviceTabId,
    encryptionEnabledRef,
    envelopeRef,
    runsRef,
    setAccountProviders,
  ])

  // One-shot silent migration of legacy Orches `assistantByokModels` into unified Model Gateway Profiles.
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
      const legacyIdToProfileId = new Map<string, string>()

      for (const plan of plans) {
        if (cancelled) return
        const created = await saveAccountProvider({
          name: plan.name,
          apiKey: plan.defaultApiKey,
          modelMode: "manual",
          endpoints: plan.endpoints,
          modelEntries: plan.models,
        })
        if (created) {
          for (const oldId of plan.legacyIds) {
            legacyIdToProfileId.set(oldId, created.id)
          }
        }
      }
      if (cancelled) return
      const cur = assistantModelRef.current
      let nextModel: AssistantModelPref | undefined
      if (cur?.source === "byok" && cur.byokId && legacyIdToProfileId.has(cur.byokId)) {
        nextModel = { ...cur, byokId: legacyIdToProfileId.get(cur.byokId) }
      }
      await updatePreferences({
        assistantByokModels: [],
        ...(nextModel ? { assistantModel: nextModel } : {}),
      }).catch(() => undefined)
    })()

    return () => {
      cancelled = true
    }
  }, [
    accountProvidersRef,
    assistantModelRef,
    effectiveAccountId,
    preferences.assistantByokModels,
    providersHydrated,
    saveAccountProvider,
    updatePreferences,
  ])

  // ── KEK/DEK Encryption Actions ──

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
      const pCtx = makeSyncCtx() as ProviderSyncContext | null
      if (pCtx) {
        await pushAllLocalProvidersToCloud(pCtx)
          .then((updated) => {
            setAccountProviders(updated)
            setLockedCloudProvidersCount(0)
          })
          .catch(() => undefined)
      }
      if (orchesEnabledRef.current) await syncNow()
    },
    [
      activeAccount,
      dekRef,
      deviceTabId,
      encryptionEnabledRef,
      envelopeRef,
      getFreshAccessToken,
      makeSyncCtx,
      setAccountProviders,
      syncNow,
    ]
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
      if (orchesEnabledRef.current) await syncNow()
    },
    [activeAccount, dekRef, envelopeRef, syncNow, syncProvidersNow]
  )

  const lockEncryption = useCallback(async () => {
    if (!activeAccount) return
    await vault.clearCachedAssistantDek(activeAccount.accountId)
    setDekBytes(null)
    dekRef.current = null
  }, [activeAccount, dekRef])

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
    [activeAccount, dekRef, deviceTabId, envelopeRef, getFreshAccessToken]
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
      setConversations(await vault.listAssistantConversations(activeAccount.accountId))
      await refreshVfs()
      return {
        wipedConversations: res.wiped_conversations,
        wipedDriveFiles: res.wiped_drive_files,
        wipedProviders: res.wiped_providers ?? 0,
      }
    },
    [
      activeAccount,
      dekRef,
      deviceTabId,
      encryptionEnabledRef,
      envelopeRef,
      getFreshAccessToken,
      refreshVfs,
      setAccountProviders,
      setConversations,
    ]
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
      setConversations(await vault.listAssistantConversations(activeAccount.accountId))
    },
    [
      activeAccount,
      dekRef,
      encryptionEnabledRef,
      envelopeRef,
      getFreshAccessToken,
      setAccountProviders,
      setConversations,
    ]
  )

  const dismissOfflineProvidersMergedNotice = useCallback(() => {
    setOfflineProvidersMergedCount(0)
  }, [])

  return {
    encryptionEnabled,
    envelope,
    dekBytes,
    enableEncryption,
    unlockEncryption,
    lockEncryption,
    changeEncryptionPassword,
    resetEncryption,
    disableEncryption,
    providersHydrated,
    lockedCloudProvidersCount,
    offlineProvidersMergedCount,
    dismissOfflineProvidersMergedNotice,
    providersSyncing,
    providersSyncError,
    saveAccountProvider,
    deleteAccountProvider,
    syncProvidersNow,
  }
}
