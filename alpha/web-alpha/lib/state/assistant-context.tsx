"use client"

/**
 * Account-level Portable Orches Assistant state provider (`AssistantProvider`, aliased as
 * `MobileProvidersScope`) composing modular domain hooks under `lib/state/assistant/`:
 * - `useAssistantVfs`: Cloud VFS workspace files and Drive sync
 * - `useAssistantTokens`: Tokens Anywhere (server + RFC 8628 local), BYOK, and Model Gateway profiles
 * - `useAssistantConversations`: conversation CRUD, device session links, Cloud MCP & sync/conflict
 * - `useAssistantProvidersAndEncryption`: KEK/DEK encryption, local-first providers & account SSE
 * - `useAssistantRunner`: draft-first run lifecycle, Pi Lite tool calls, retry/rewind & approvals
 *
 * Invariants:
 * - Draft-first (`DRAFT_RUN_ID = "__draft__"`): empty or failed brand-new drafts are never
 *   persisted to IndexedDB or shown in the sidebar.
 * - Cloud sync is decoupled and non-blocking so sync failures never turn a completed local turn
 *   into a user-facing send error; replacing a Tokens Anywhere grant revokes the prior grant.
 *
 * Gotchas:
 * - Must tolerate older control planes lacking `/providers` endpoints (keep local-first providers).
 * - Keep the SSE subscription effect free of rapidly changing encryption/token/conversation deps
 *   or it will thrash reconnects.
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
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import { OrchesRunController } from "@/lib/assistant/run-lifecycle"
import type { AssistantApprovalMode } from "@/lib/assistant/runtime"
import type { AssistantSyncConflict } from "@/lib/assistant/sync"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type {
  LocalAccountProvider,
  LocalAssistantConversation,
} from "@/lib/storage/idb"
import type { AssistantKeyEnvelopeView } from "@/lib/types/v3"

import {
  DRAFT_RUN_ID,
  OFFLINE_ACCOUNT_ID,
  extractChatEntries,
  type AssistantChatEntry,
  type AssistantContextValue,
  type ConversationRunState,
  type PendingToolConfirm,
  type SendMessageOptions,
  type SendMessageResult,
  type TokensConnectionSource,
  type TokensDeviceFlowState,
  type TokensErrorState,
} from "./assistant/types"
import { useAssistantConversations } from "./assistant/use-assistant-conversations"
import { useAssistantProvidersAndEncryption } from "./assistant/use-assistant-providers-and-encryption"
import { useAssistantRunner } from "./assistant/use-assistant-runner"
import { useAssistantTokens } from "./assistant/use-assistant-tokens"
import { useAssistantVfs } from "./assistant/use-assistant-vfs"

export {
  DRAFT_RUN_ID,
  extractChatEntries,
  type AssistantChatEntry,
  type AssistantContextValue,
  type ConversationRunState,
  type PendingToolConfirm,
  type SendMessageOptions,
  type SendMessageResult,
  type TokensConnectionSource,
  type TokensDeviceFlowState,
  type TokensErrorState,
}

const AssistantContext = createContext<AssistantContextValue | null>(null)

export function AssistantProvider({ children }: { children: ReactNode }) {
  const {
    activeAccount,
    desktopState,
    preferences,
    getFreshAccessToken,
    updatePreferences,
  } = useWorkbench()
  const { t } = useI18n()

  const [deviceTabIdValue] = useState(() => `tab_${Math.random().toString(36).slice(2, 10)}`)
  const deviceTabId = useRef(deviceTabIdValue)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [conversations, setConversations] = useState<LocalAssistantConversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [runsById, setRunsById] = useState<Record<string, ConversationRunState>>({})
  const [draftError, setDraftError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<AssistantSyncConflict | null>(null)
  const [accountProviders, setAccountProviders] = useState<LocalAccountProvider[]>([])

  const conversationsRef = useRef<LocalAssistantConversation[]>([])
  const runsRef = useRef<Record<string, ConversationRunState>>({})
  const activeConvIdRef = useRef<string | null>(null)
  const accountProvidersRef = useRef<LocalAccountProvider[]>([])
  const runControllerRef = useRef<OrchesRunController>(new OrchesRunController())
  const titleAbortsRef = useRef<Map<string, AbortController>>(new Map())
  const dekRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const envelopeRef = useRef<AssistantKeyEnvelopeView | null>(null)
  const encryptionEnabledRef = useRef(false)

  useEffect(() => {
    conversationsRef.current = conversations
  }, [conversations])
  useEffect(() => {
    runsRef.current = runsById
  }, [runsById])
  useEffect(() => {
    activeConvIdRef.current = activeConversationId
  }, [activeConversationId])

  const desktopMode = isDesktopApp()
  const effectiveAccountId = activeAccount?.accountId ?? (desktopMode ? OFFLINE_ACCOUNT_ID : null)
  const orchesEnabled = preferences.orchesEnabled !== false && Boolean(preferences.orchesAssistantEnabled)
  const approvalMode: AssistantApprovalMode = preferences.assistantApprovalMode ?? "ask"

  const setApprovalMode = useCallback(
    async (mode: AssistantApprovalMode) => {
      await updatePreferences({ assistantApprovalMode: mode })
    },
    [updatePreferences]
  )

  const vfs = useAssistantVfs({
    activeAccount,
    effectiveAccountId,
    getFreshAccessToken,
    encryptionEnabledRef,
    dekRef,
    envelopeRef,
  })

  const tokens = useAssistantTokens({
    activeAccount,
    effectiveAccountId,
    desktopMode,
    preferences,
    getFreshAccessToken,
    updatePreferences,
    accountProviders,
    t,
  })

  const { cancelTokensDeviceConnect } = tokens

  const abortAllRunsAndPendingConfirms = useCallback(() => {
    for (const run of Object.values(runsRef.current)) {
      if (run.pendingConfirm) {
        try {
          run.pendingConfirm.resolve(false)
        } catch {
          // Ignore already settled confirm promises.
        }
      }
    }
    runControllerRef.current.invalidateAllRuns("account_changed")
    for (const ctrl of titleAbortsRef.current.values()) ctrl.abort()
    titleAbortsRef.current.clear()
    cancelTokensDeviceConnect()
    resetMcpSessions()
    setRunsById({})
  }, [cancelTokensDeviceConnect])

  // Abort any in-flight runs when the page unloads or provider unmounts.
  useEffect(() => {
    window.addEventListener("beforeunload", abortAllRunsAndPendingConfirms)
    return () => {
      window.removeEventListener("beforeunload", abortAllRunsAndPendingConfirms)
      abortAllRunsAndPendingConfirms()
    }
  }, [abortAllRunsAndPendingConfirms])

  const conv = useAssistantConversations({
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
    makeVfs: vfs.makeVfs,
    setVfsFiles: vfs.setVfsFiles,
    abortAllRunsAndPendingConfirms,
    t,
  })

  const provEnc = useAssistantProvidersAndEncryption({
    activeAccount,
    effectiveAccountId,
    deviceTabId,
    preferences,
    orchesEnabled,
    getFreshAccessToken,
    updatePreferences,
    makeSyncCtx: conv.makeSyncCtx,
    dekRef,
    envelopeRef,
    encryptionEnabledRef,
    activeConvIdRef,
    runsRef,
    assistantModelRef: tokens.assistantModelRef,
    accountProviders,
    setAccountProviders,
    accountProvidersRef,
    setConversations,
    syncNow: conv.syncNow,
    refreshTokens: tokens.refreshTokens,
    refreshVfs: vfs.refreshVfs,
    setLocalTokensOverrides: tokens.setLocalTokensOverrides,
    resetTokensState: tokens.resetTokensState,
    t,
  })

  const runner = useAssistantRunner({
    activeAccount,
    effectiveAccountId,
    desktopState,
    preferences,
    approvalMode,
    tokensStatus: tokens.tokensStatus,
    orchesSelectableModels: tokens.orchesSelectableModels,
    conversationsRef,
    setConversations,
    activeConvIdRef,
    setActiveConversationId,
    runsById,
    setRunsById,
    runsRef,
    runControllerRef,
    setDraftError,
    encryptionEnabledRef,
    makeVfs: vfs.makeVfs,
    refreshVfs: vfs.refreshVfs,
    ensureBuiltInCloudMcp: conv.ensureBuiltInCloudMcp,
    pushNonBlocking: conv.pushNonBlocking,
    maybeGenerateAutoTitle: conv.maybeGenerateAutoTitle,
    deleteConversation: conv.deleteConversation,
    refreshTokens: tokens.refreshTokens,
    t,
  })

  const activeRun = runsById[activeConversationId ?? DRAFT_RUN_ID] ?? null
  const running = Boolean(activeRun?.running)
  const pendingToolConfirm = activeRun?.pendingConfirm ?? null

  const value = useMemo<AssistantContextValue>(
    () => ({
      hydrated: conv.hydrated,
      drawerOpen,
      setDrawerOpen,
      conversations,
      activeConversationId,
      activeConversation: conv.activeConversation,
      selectConversation: conv.selectConversation,
      startNewConversation: conv.startNewConversation,
      renameConversation: conv.renameConversation,
      deleteConversation: conv.deleteConversation,
      runsById,
      getRunState: runner.getRunState,
      draftError,
      clearDraftError: runner.clearDraftError,
      running,
      sendMessage: runner.sendMessage,
      retryLastTurn: runner.retryLastTurn,
      rewindBeforeMessage: runner.rewindBeforeMessage,
      stopRun: runner.stopRun,
      connectDeviceSession: conv.connectDeviceSession,
      disconnectDeviceSession: conv.disconnectDeviceSession,
      syncing: conv.syncing,
      syncError: conv.syncError,
      syncNow: conv.syncNow,
      conflict,
      resolveConflictKeepLocal: conv.resolveConflictKeepLocal,
      resolveConflictUseCloud: conv.resolveConflictUseCloud,
      encryptionEnabled: provEnc.encryptionEnabled,
      envelope: provEnc.envelope,
      encryptionUnlocked: !provEnc.encryptionEnabled || provEnc.dekBytes !== null,
      enableEncryption: provEnc.enableEncryption,
      unlockEncryption: provEnc.unlockEncryption,
      lockEncryption: provEnc.lockEncryption,
      changeEncryptionPassword: provEnc.changeEncryptionPassword,
      resetEncryption: provEnc.resetEncryption,
      disableEncryption: provEnc.disableEncryption,
      accountProviders,
      modelProfiles: tokens.modelProfiles,
      tokensProfile: tokens.tokensProfile,
      tokensCatalog: tokens.tokensCatalog,
      tokensOverrides: tokens.tokensOverrides,
      saveTokensOverrides: tokens.saveTokensOverrides,
      orchesSelectableModels: tokens.orchesSelectableModels,
      providersHydrated: provEnc.providersHydrated,
      lockedCloudProvidersCount: provEnc.lockedCloudProvidersCount,
      offlineProvidersMergedCount: provEnc.offlineProvidersMergedCount,
      dismissOfflineProvidersMergedNotice: provEnc.dismissOfflineProvidersMergedNotice,
      providersSyncing: provEnc.providersSyncing,
      providersSyncError: provEnc.providersSyncError,
      saveAccountProvider: provEnc.saveAccountProvider,
      deleteAccountProvider: provEnc.deleteAccountProvider,
      syncProvidersNow: provEnc.syncProvidersNow,
      tokensStatus: tokens.tokensStatus,
      tokensSource: tokens.tokensSource,
      tokensBalance: tokens.tokensBalance,
      tokensBalanceLoading: tokens.tokensBalanceLoading,
      refreshTokensBalance: tokens.refreshTokensBalance,
      tokensModels: tokens.tokensModels,
      enabledTokensModels: tokens.enabledTokensModels,
      tokensModelConfigs: tokens.tokensModelConfigs,
      updateTokensModelConfig: tokens.updateTokensModelConfig,
      tokensLoading: tokens.tokensLoading,
      tokensError: tokens.tokensError,
      tokensDeviceFlow: tokens.tokensDeviceFlow,
      canUseDeviceFlow: desktopMode,
      startTokensDeviceConnect: tokens.startTokensDeviceConnect,
      cancelTokensDeviceConnect: tokens.cancelTokensDeviceConnect,
      refreshTokens: tokens.refreshTokens,
      disconnectTokens: tokens.disconnectTokens,
      activeModel: preferences.assistantModel ?? null,
      setActiveModel: tokens.setActiveModel,
      byokModels: tokens.byokModels,
      saveByokModel: tokens.saveByokModel,
      deleteByokModel: tokens.deleteByokModel,
      approvalMode,
      setApprovalMode,
      vfsFiles: vfs.vfsFiles,
      vfsSyncing: vfs.vfsSyncing,
      refreshVfs: vfs.refreshVfs,
      writeVfsFile: vfs.writeVfsFile,
      readVfsFile: vfs.readVfsFile,
      deleteVfsFile: vfs.deleteVfsFile,
      syncVfsWithDrive: vfs.syncVfsWithDrive,
      pendingToolConfirm,
      answerToolConfirm: runner.answerToolConfirm,
    }),
    [
      conv.hydrated,
      drawerOpen,
      conversations,
      activeConversationId,
      conv.activeConversation,
      conv.selectConversation,
      conv.startNewConversation,
      conv.renameConversation,
      conv.deleteConversation,
      runsById,
      runner.getRunState,
      draftError,
      runner.clearDraftError,
      running,
      runner.sendMessage,
      runner.retryLastTurn,
      runner.rewindBeforeMessage,
      runner.stopRun,
      conv.connectDeviceSession,
      conv.disconnectDeviceSession,
      conv.syncing,
      conv.syncError,
      conv.syncNow,
      conflict,
      conv.resolveConflictKeepLocal,
      conv.resolveConflictUseCloud,
      provEnc.encryptionEnabled,
      provEnc.envelope,
      provEnc.dekBytes,
      provEnc.enableEncryption,
      provEnc.unlockEncryption,
      provEnc.lockEncryption,
      provEnc.changeEncryptionPassword,
      provEnc.resetEncryption,
      provEnc.disableEncryption,
      accountProviders,
      tokens.modelProfiles,
      tokens.tokensProfile,
      tokens.tokensCatalog,
      tokens.tokensOverrides,
      tokens.saveTokensOverrides,
      tokens.orchesSelectableModels,
      provEnc.providersHydrated,
      provEnc.lockedCloudProvidersCount,
      provEnc.offlineProvidersMergedCount,
      provEnc.dismissOfflineProvidersMergedNotice,
      provEnc.providersSyncing,
      provEnc.providersSyncError,
      provEnc.saveAccountProvider,
      provEnc.deleteAccountProvider,
      provEnc.syncProvidersNow,
      tokens.tokensStatus,
      tokens.tokensSource,
      tokens.tokensBalance,
      tokens.tokensBalanceLoading,
      tokens.refreshTokensBalance,
      tokens.tokensModels,
      tokens.enabledTokensModels,
      tokens.tokensModelConfigs,
      tokens.updateTokensModelConfig,
      tokens.tokensLoading,
      tokens.tokensError,
      tokens.tokensDeviceFlow,
      desktopMode,
      tokens.startTokensDeviceConnect,
      tokens.cancelTokensDeviceConnect,
      tokens.refreshTokens,
      tokens.disconnectTokens,
      preferences.assistantModel,
      tokens.setActiveModel,
      tokens.byokModels,
      tokens.saveByokModel,
      tokens.deleteByokModel,
      approvalMode,
      setApprovalMode,
      vfs.vfsFiles,
      vfs.vfsSyncing,
      vfs.refreshVfs,
      vfs.writeVfsFile,
      vfs.readVfsFile,
      vfs.deleteVfsFile,
      vfs.syncVfsWithDrive,
      pendingToolConfirm,
      runner.answerToolConfirm,
    ]
  )

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>
}

export function useAssistant(): AssistantContextValue {
  const ctx = useContext(AssistantContext)
  if (!ctx) throw new Error("useAssistant must be used inside AssistantProvider")
  return ctx
}

export function useOptionalAssistant(): AssistantContextValue | null {
  return useContext(AssistantContext)
}

export const MobileProvidersScope = AssistantProvider
