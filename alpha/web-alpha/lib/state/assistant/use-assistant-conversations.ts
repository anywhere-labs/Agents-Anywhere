"use client"

/**
 * Orches conversation CRUD, device session connections, built-in Cloud MCP token provisioning,
 * non-blocking cloud push, reconciliation/conflict resolution, and Orches hydration.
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
  normalizeServerUrl,
  provisionBuiltInAssistantMcpToken,
} from "@/lib/api/control-http"
import { computeConversationHash } from "@/lib/assistant/crypto"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import type { OrchesRunController } from "@/lib/assistant/run-lifecycle"
import type { AssistantModelChoice } from "@/lib/assistant/runtime"
import {
  pushConversationToCloud,
  reconcileAssistantConversations,
  removeConversationEverywhere,
  resolveConversationConflict,
  type AssistantSyncConflict,
  type AssistantSyncContext,
} from "@/lib/assistant/sync"
import {
  removeConversationConnection,
  upsertConversationConnection,
} from "@/lib/assistant/timeline-adapter"
import type { AssistantVfsManager, VfsFileView } from "@/lib/assistant/vfs"
import { markOrchesRunInterrupted } from "@/lib/notifications/dispatcher"
import {
  vault,
  type AssistantMcpServerConfig,
  type LocalAssistantConversation,
  type OrchesConnection,
  type OrchesConversationSettings,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type { AssistantKeyEnvelopeView } from "@/lib/types/v3"

import type {
  AssistantTranslate,
  AssistantUpdatePreferences,
  ConversationRunState,
} from "./types"

export interface UseAssistantConversationsOptions {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  orchesEnabled: boolean
  deviceTabId: MutableRefObject<string>
  preferences: UserPreferences
  getFreshAccessToken: () => Promise<string>
  updatePreferences: AssistantUpdatePreferences
  conversations: LocalAssistantConversation[]
  setConversations: Dispatch<SetStateAction<LocalAssistantConversation[]>>
  conversationsRef: MutableRefObject<LocalAssistantConversation[]>
  activeConversationId: string | null
  setActiveConversationId: Dispatch<SetStateAction<string | null>>
  activeConvIdRef: MutableRefObject<string | null>
  setRunsById: Dispatch<SetStateAction<Record<string, ConversationRunState>>>
  runsRef: MutableRefObject<Record<string, ConversationRunState>>
  runControllerRef: MutableRefObject<OrchesRunController>
  titleAbortsRef: MutableRefObject<Map<string, AbortController>>
  setDraftError: Dispatch<SetStateAction<string | null>>
  conflict: AssistantSyncConflict | null
  setConflict: Dispatch<SetStateAction<AssistantSyncConflict | null>>
  dekRef: MutableRefObject<Uint8Array<ArrayBuffer> | null>
  envelopeRef: MutableRefObject<AssistantKeyEnvelopeView | null>
  encryptionEnabledRef: MutableRefObject<boolean>
  makeVfs: () => AssistantVfsManager | null
  setVfsFiles: Dispatch<SetStateAction<VfsFileView[]>>
  abortAllRunsAndPendingConfirms: () => void
  t: AssistantTranslate
}

export function useAssistantConversations({
  activeAccount,
  effectiveAccountId,
  orchesEnabled,
  deviceTabId,
  preferences,
  getFreshAccessToken,
  updatePreferences,
  conversations,
  setConversations,
  conversationsRef,
  activeConversationId,
  setActiveConversationId,
  activeConvIdRef,
  setRunsById,
  runsRef,
  runControllerRef,
  titleAbortsRef,
  setDraftError,
  conflict,
  setConflict,
  dekRef,
  envelopeRef,
  encryptionEnabledRef,
  makeVfs,
  setVfsFiles,
  abortAllRunsAndPendingConfirms,
  t,
}: UseAssistantConversationsOptions) {
  const [hydrated, setHydrated] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)

  const makeSyncCtx = useCallback((): AssistantSyncContext | null => {
    if (!activeAccount) return null
    const acctId = activeAccount.accountId
    const { accountEpoch } = runControllerRef.current.getAccountScope()
    return {
      accountId: acctId,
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
      isConversationWritable: (conversationId) =>
        runControllerRef.current.canCommitConversation(acctId, accountEpoch, conversationId),
      localCopySuffix: t("assistant.localCopySuffix"),
      onRemoteConversationDeleted: (conversationId) => {
        if (!runControllerRef.current.isCurrentAccountEpoch(acctId, accountEpoch)) return
        setConversations((prev) =>
          prev.some((c) => c.id === conversationId)
            ? prev.filter((c) => c.id !== conversationId)
            : prev
        )
        setRunsById((prev) => {
          const entry = prev[conversationId]
          if (!entry || entry.running) return prev
          const next = { ...prev }
          delete next[conversationId]
          return next
        })
        setActiveConversationId((prev) => (prev === conversationId ? null : prev))
        setConflict((prev) => (prev?.id === conversationId ? null : prev))
      },
      onRemoteConversationForked: (fromId, forked) => {
        if (!runControllerRef.current.isCurrentAccountEpoch(acctId, accountEpoch)) return
        setConversations((prev) =>
          [forked, ...prev.filter((c) => c.id !== fromId && c.id !== forked.id)].sort(
            (a, b) => b.updatedAt - a.updatedAt
          )
        )
        setActiveConversationId((prev) => (prev === fromId ? forked.id : prev))
        setConflict((prev) => (prev?.id === fromId ? null : prev))
      },
    }
  }, [
    activeAccount,
    dekRef,
    deviceTabId,
    encryptionEnabledRef,
    envelopeRef,
    getFreshAccessToken,
    runControllerRef,
    setActiveConversationId,
    setConflict,
    setConversations,
    setRunsById,
    t,
  ])

  const pushNonBlocking = useCallback(
    (conv: LocalAssistantConversation) => {
      const ctx = makeSyncCtx()
      if (!ctx || conv.messages.length === 0) return
      if (conv.accountId !== ctx.accountId) return
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conv.id)) return
      if (encryptionEnabledRef.current && !dekRef.current) return
      void pushConversationToCloud(ctx, conv)
        .then((synced) => {
          if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conv.id)) {
            return
          }
          setSyncError(null)
          if (!synced || synced.id !== conv.id) return
          setConversations((prev) =>
            prev.map((c) => (c.id === synced.id && c.hash === synced.hash ? synced : c))
          )
        })
        .catch((err) => {
          if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conv.id)) {
            return
          }
          setSyncError(err instanceof Error ? err.message : String(err))
        })
    },
    [dekRef, encryptionEnabledRef, makeSyncCtx, runControllerRef, setConversations]
  )

  const syncNow = useCallback(async () => {
    const ctx = makeSyncCtx()
    if (!ctx) return
    const { accountEpoch } = runControllerRef.current.getAccountScope()
    setSyncing(true)
    try {
      const openId = activeConvIdRef.current
      const runningConversationIds = new Set(
        Object.entries(runsRef.current)
          .filter(([, run]) => run.running)
          .map(([id]) => id)
      )
      const isOpenRunning = Boolean(openId && runningConversationIds.has(openId))
      const res = await reconcileAssistantConversations(ctx, {
        openConversationId: openId,
        isOpenRunning,
        runningConversationIds,
      })
      if (!runControllerRef.current.isCurrentAccountEpoch(ctx.accountId, accountEpoch)) return
      setConversations(
        res.conversations.filter(
          (c) =>
            !runControllerRef.current.isDeleted(ctx.accountId, c.id) &&
            (c.messages.length > 0 || Boolean(c.syncedHash))
        )
      )
      if (res.deletedIds.length > 0 || Object.keys(res.forkedFromDeleted).length > 0) {
        setActiveConversationId((prev) => {
          if (!prev) return prev
          if (res.forkedFromDeleted[prev]) return res.forkedFromDeleted[prev]
          if (res.deletedIds.includes(prev)) return null
          return prev
        })
        setConflict((prev) =>
          prev && (res.deletedIds.includes(prev.id) || Boolean(res.forkedFromDeleted[prev.id]))
            ? null
            : prev
        )
      }
      setSyncError(null)
      if (res.conflict && !runControllerRef.current.isDeleted(ctx.accountId, res.conflict.id)) {
        setConflict(res.conflict)
      }
    } catch (err) {
      if (!runControllerRef.current.isCurrentAccountEpoch(ctx.accountId, accountEpoch)) return
      setSyncError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncing(false)
    }
  }, [
    activeConvIdRef,
    makeSyncCtx,
    runControllerRef,
    runsRef,
    setActiveConversationId,
    setConflict,
    setConversations,
  ])

  const activeAccountRef = useRef(activeAccount)
  const makeVfsRef = useRef(makeVfs)
  const syncNowRef = useRef(syncNow)
  useEffect(() => {
    activeAccountRef.current = activeAccount
    makeVfsRef.current = makeVfs
    syncNowRef.current = syncNow
  }, [activeAccount, makeVfs, syncNow])

  // Hydrate Orches Assistant conversations & VFS only when opted in.
  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null
  useEffect(() => {
    const abort = new AbortController()
    const acct = activeAccountRef.current
    abortAllRunsAndPendingConfirms()
    runControllerRef.current.setAccountScope(effectiveAccountId)
    if (!effectiveAccountId) {
      queueMicrotask(() => {
        if (abort.signal.aborted) return
        setHydrated(true)
        setConversations([])
        setActiveConversationId(null)
        setRunsById({})
        setDraftError(null)
        setVfsFiles([])
      })
      return () => {
        abort.abort()
      }
    }
    if (!orchesEnabled) {
      queueMicrotask(() => {
        if (!abort.signal.aborted) setHydrated(true)
      })
      return () => {
        abort.abort()
      }
    }

    queueMicrotask(() => {
      if (!abort.signal.aborted) setHydrated(false)
    })

    ;(async () => {
      const localConvs = await vault.listAssistantConversations(effectiveAccountId)
      if (abort.signal.aborted) return

      // Prune legacy empty never-synced placeholder conversations ("New chat") cleanly on startup.
      const staleEmpty = localConvs.filter((c) => c.messages.length === 0 && !c.syncedHash)
      if (staleEmpty.length > 0) {
        void Promise.all(
          staleEmpty.map((c) => vault.deleteAssistantConversation(effectiveAccountId, c.id).catch(() => undefined))
        )
      }
      const validConvs = localConvs.filter((c) => c.messages.length > 0 || Boolean(c.syncedHash))
      setConversations(validConvs)
      setHydrated(true)

      const vfs = makeVfsRef.current()
      if (vfs) setVfsFiles(await vfs.listFiles())

      if (!acct) return
      if (abort.signal.aborted) return
      await syncNowRef.current().catch(() => undefined)
    })()

    return () => {
      abort.abort()
    }
  }, [
    effectiveAccountId,
    activeAccountId,
    activeServerUrl,
    orchesEnabled,
    abortAllRunsAndPendingConfirms,
    runControllerRef,
    setActiveConversationId,
    setConversations,
    setDraftError,
    setRunsById,
    setVfsFiles,
  ])

  const builtInMcpProvisionRef = useRef<{ key: string; promise: Promise<AssistantMcpServerConfig[]> } | null>(null)
  const builtInMcpAutoCheckedKeyRef = useRef<string | null>(null)

  const ensureBuiltInCloudMcp = useCallback(
    async (servers: AssistantMcpServerConfig[]): Promise<AssistantMcpServerConfig[]> => {
      if (!activeAccount) return servers
      const expectedUrl = `${normalizeServerUrl(activeAccount.serverUrl)}/mcp`
      const existingAa = servers.find((s) => s.isBuiltInAA)
      const urlMismatch = Boolean(
        existingAa && normalizeServerUrl(existingAa.url) !== normalizeServerUrl(expectedUrl)
      )
      const needsProvision = !existingAa || urlMismatch
      const needsRefresh =
        Boolean(existingAa && existingAa.enabled) &&
        (!existingAa!.token ||
          !existingAa!.tokenExpiresAt ||
          Date.now() >= existingAa!.tokenExpiresAt - 5 * 60_000)

      if (!needsProvision && !needsRefresh) return servers

      const key = `${activeAccount.accountId}:${expectedUrl}`
      if (builtInMcpProvisionRef.current?.key === key) {
        return builtInMcpProvisionRef.current.promise
      }

      const work = (async () => {
        try {
          const userToken = await getFreshAccessToken()
          const provisioned = await provisionBuiltInAssistantMcpToken(activeAccount.serverUrl, userToken, {
            scopes: ["devices:read", "sessions:read", "sessions:write"],
            deviceIds: [],
          })
          const nextAa: AssistantMcpServerConfig = {
            id: existingAa?.id ?? `aa-mcp-${Date.now()}`,
            name: existingAa?.name || "Agents Anywhere /mcp",
            url: provisioned.mcpUrl,
            token: provisioned.accessToken,
            tokenExpiresAt: Date.now() + provisioned.expiresIn * 1000,
            enabled: existingAa ? existingAa.enabled : true,
            isBuiltInAA: true,
          }
          const rest = servers.filter((s) => !s.isBuiltInAA)
          const nextServers = [nextAa, ...rest]
          await updatePreferences({ assistantMcpServers: nextServers }).catch(() => undefined)
          resetMcpSessions()
          return nextServers
        } catch {
          return servers
        } finally {
          if (builtInMcpProvisionRef.current?.key === key) {
            builtInMcpProvisionRef.current = null
          }
        }
      })()

      builtInMcpProvisionRef.current = { key, promise: work }
      return work
    },
    [activeAccount, getFreshAccessToken, updatePreferences]
  )

  useEffect(() => {
    if (!orchesEnabled || !activeAccount) return
    const key = `${activeAccount.accountId}:${normalizeServerUrl(activeAccount.serverUrl)}`
    if (builtInMcpAutoCheckedKeyRef.current === key) return
    builtInMcpAutoCheckedKeyRef.current = key
    void ensureBuiltInCloudMcp(preferences.assistantMcpServers)
  }, [activeAccount, ensureBuiltInCloudMcp, orchesEnabled, preferences.assistantMcpServers])

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId]
  )

  const selectConversation = useCallback(
    (id: string | null) => {
      setActiveConversationId(id)
    },
    [setActiveConversationId]
  )

  // Draft-first: never persists an empty placeholder to IndexedDB or sidebar.
  const startNewConversation = useCallback(async () => {
    setActiveConversationId(null)
    setDraftError(null)
    return null
  }, [setActiveConversationId, setDraftError])

  const renameConversation = useCallback(
    async (id: string, rawTitle: string) => {
      const nextTitle = rawTitle.trim()
      if (!nextTitle) return
      const existing = conversationsRef.current.find((c) => c.id === id)
      if (!existing) return
      // Cancel any in-flight auto-title generation for this conversation.
      titleAbortsRef.current.get(id)?.abort()
      titleAbortsRef.current.delete(id)

      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const nextSettings: OrchesConversationSettings = {
        ...(existing.settings ?? {}),
        titleSource: "user",
      }
      const nextHash = await computeConversationHash(nextTitle, existing.messages, nextSettings)
      if (!runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, id)) return
      const updated: LocalAssistantConversation = {
        ...existing,
        title: nextTitle,
        updatedAt: Date.now(),
        hash: nextHash,
        settings: nextSettings,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, id),
      })
      if (!written || !runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, id)) {
        return
      }
      setConversations((prev) => prev.map((c) => (c.id === id ? updated : c)))
      pushNonBlocking(updated)
    },
    [conversationsRef, pushNonBlocking, runControllerRef, setConversations, titleAbortsRef]
  )

  const deleteConversation = useCallback(
    async (id: string) => {
      if (!effectiveAccountId) return
      // Tombstone & abort any active run with `abortReason = "deleted"` BEFORE clearing state/IDB so
      // a late-completing run can NEVER resurrect the deleted conversation or trigger cloud sync.
      markOrchesRunInterrupted(id)
      const pending = runsRef.current[id]?.pendingConfirm
      if (pending) {
        pending.resolve(false)
      }
      runControllerRef.current.markDeleted(effectiveAccountId, id)
      titleAbortsRef.current.get(id)?.abort()
      titleAbortsRef.current.delete(id)

      setConversations((prev) => prev.filter((c) => c.id !== id))
      setRunsById((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      setActiveConversationId((prev) => (prev === id ? null : prev))
      setConflict((prev) => (prev?.id === id ? null : prev))

      const ctx = makeSyncCtx()
      if (ctx) {
        await removeConversationEverywhere(ctx, id).catch(() =>
          vault.deleteAssistantConversation(ctx.accountId, id)
        )
      } else {
        await vault.deleteAssistantConversation(effectiveAccountId, id)
      }
    },
    [
      effectiveAccountId,
      makeSyncCtx,
      runControllerRef,
      runsRef,
      setActiveConversationId,
      setConflict,
      setConversations,
      setRunsById,
      titleAbortsRef,
    ]
  )

  const connectDeviceSession = useCallback(
    async (conversationId: string, conn: Omit<OrchesConnection, "connected_at">) => {
      const existing = conversationsRef.current.find((c) => c.id === conversationId)
      if (!existing) return
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const nextSettings = upsertConversationConnection(existing.settings, conn)
      const nextHash = await computeConversationHash(existing.title, existing.messages, nextSettings)
      if (!runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId)) {
        return
      }
      const updated: LocalAssistantConversation = {
        ...existing,
        updatedAt: Date.now(),
        hash: nextHash,
        settings: nextSettings,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId)
      ) {
        return
      }
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))
      pushNonBlocking(updated)
    },
    [conversationsRef, pushNonBlocking, runControllerRef, setConversations]
  )

  const disconnectDeviceSession = useCallback(
    async (conversationId: string, deviceId: string, sessionId: string) => {
      const existing = conversationsRef.current.find((c) => c.id === conversationId)
      if (!existing) return
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const nextSettings = removeConversationConnection(existing.settings, deviceId, sessionId)
      const nextHash = await computeConversationHash(existing.title, existing.messages, nextSettings)
      if (!runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId)) {
        return
      }
      const updated: LocalAssistantConversation = {
        ...existing,
        updatedAt: Date.now(),
        hash: nextHash,
        settings: nextSettings,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(existing.accountId, accountEpoch, conversationId)
      ) {
        return
      }
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))
      pushNonBlocking(updated)
    },
    [conversationsRef, pushNonBlocking, runControllerRef, setConversations]
  )

  const maybeGenerateAutoTitle = useCallback(
    (conversationId: string, choice: AssistantModelChoice, userMessage: string, assistantSummary: string) => {
      const { accountId: scopeAccountId, accountEpoch } = runControllerRef.current.getAccountScope()
      if (!scopeAccountId) return
      titleAbortsRef.current.get(conversationId)?.abort()
      const ctrl = new AbortController()
      titleAbortsRef.current.set(conversationId, ctrl)

      void (async () => {
        try {
          const { generateConversationTitle } = await import("@/lib/assistant/runtime")
          const generated = await generateConversationTitle({
            choice,
            userMessage,
            assistantSummary,
            signal: ctrl.signal,
          })
          if (!generated || ctrl.signal.aborted) return
          if (!runControllerRef.current.canCommitConversation(scopeAccountId, accountEpoch, conversationId)) {
            return
          }
          const latest = conversationsRef.current.find((c) => c.id === conversationId)
          if (!latest || latest.accountId !== scopeAccountId) return
          const latestSettings = (latest.settings ?? {}) as OrchesConversationSettings
          // Respect manual renames or already-upgraded titles.
          if (latestSettings.titleSource && latestSettings.titleSource !== "placeholder") return
          const nextSettings: OrchesConversationSettings = {
            ...latestSettings,
            titleSource: "auto",
          }
          const nextHash = await computeConversationHash(generated, latest.messages, nextSettings)
          if (!runControllerRef.current.canCommitConversation(scopeAccountId, accountEpoch, conversationId)) {
            return
          }
          const updated: LocalAssistantConversation = {
            ...latest,
            title: generated,
            hash: nextHash,
            settings: nextSettings,
          }
          const written = await vault.saveAssistantConversation(updated, {
            shouldWrite: () =>
              runControllerRef.current.canCommitConversation(scopeAccountId, accountEpoch, conversationId),
          })
          if (
            !written ||
            !runControllerRef.current.canCommitConversation(scopeAccountId, accountEpoch, conversationId)
          ) {
            return
          }
          setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))
          pushNonBlocking(updated)
        } catch {
          // Silent fallback: keep the immediate placeholder title without bothering the user.
        } finally {
          if (titleAbortsRef.current.get(conversationId) === ctrl) {
            titleAbortsRef.current.delete(conversationId)
          }
        }
      })()
    },
    [conversationsRef, pushNonBlocking, runControllerRef, setConversations, titleAbortsRef]
  )

  const applyConflictResolution = useCallback(
    async (mode: "keep_local" | "use_cloud") => {
      const ctx = makeSyncCtx()
      if (!ctx || !conflict) return
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const targetId = conflict.id
      try {
        const res = await resolveConversationConflict(ctx, {
          conversationId: targetId,
          mode,
          expectedLocalHash: conflict.localHash,
          localCopySuffix: t("assistant.localCopySuffix"),
        })
        if (!runControllerRef.current.isCurrentAccountEpoch(ctx.accountId, accountEpoch)) return
        setConflict((prev) => (prev?.id === targetId ? null : prev))
        setConversations(
          res.conversations.filter(
            (c) =>
              !runControllerRef.current.isDeleted(ctx.accountId, c.id) &&
              (c.messages.length > 0 || Boolean(c.syncedHash))
          )
        )
        if (!res.applied) {
          if (res.currentLocalHash === null) {
            setActiveConversationId((prev) => (prev === targetId ? null : prev))
          } else {
            void syncNowRef.current()
          }
        }
      } catch (err) {
        if (!runControllerRef.current.isCurrentAccountEpoch(ctx.accountId, accountEpoch)) return
        if (err instanceof ControlApiError && err.status === 404) {
          setConflict((prev) => (prev?.id === targetId ? null : prev))
          void syncNowRef.current()
          return
        }
        setSyncError(err instanceof Error ? err.message : String(err))
      }
    },
    [conflict, makeSyncCtx, runControllerRef, setActiveConversationId, setConflict, setConversations, t]
  )

  const resolveConflictKeepLocal = useCallback(
    () => applyConflictResolution("keep_local"),
    [applyConflictResolution]
  )

  const resolveConflictUseCloud = useCallback(
    () => applyConflictResolution("use_cloud"),
    [applyConflictResolution]
  )

  return {
    hydrated,
    syncing,
    syncError,
    activeConversation,
    makeSyncCtx,
    pushNonBlocking,
    syncNow,
    ensureBuiltInCloudMcp,
    selectConversation,
    startNewConversation,
    renameConversation,
    deleteConversation,
    connectDeviceSession,
    disconnectDeviceSession,
    maybeGenerateAutoTitle,
    resolveConflictKeepLocal,
    resolveConflictUseCloud,
  }
}
