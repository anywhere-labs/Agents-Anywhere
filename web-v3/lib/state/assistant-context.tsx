"use client"

/**
 * Account-level Portable Orches Assistant state provider (`AssistantProvider`, aliased as
 * `MobileProvidersScope`) managing draft-first conversations, live tool-calling runs, KEK/DEK
 * E2EE envelope hydration, user model providers, Tokens Anywhere grants, and cross-tab SSE sync.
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
import { toast } from "sonner"

import { SessionExpiredError } from "@/lib/auth/session"
import {
  clearOrchesRunInterrupted,
  markOrchesRunInterrupted,
} from "@/lib/notifications/dispatcher"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { useI18n } from "@/components/i18n-provider"
import {
  ControlApiError,
  deleteAssistantEncryption,
  fetchAssistantEncryption,
  normalizeServerUrl,
  provisionBuiltInAssistantMcpToken,
  putAssistantKeyEnvelope,
  resetAssistantEncryption,
  streamAssistantEvents,
} from "@/lib/api/control-http"
import {
  base64UrlToBytes,
  bytesToBase64Url,
  computeConversationHash,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
} from "@/lib/assistant/crypto"
import type { AssistantApprovalMode, AssistantModelChoice } from "@/lib/assistant/runtime"
import { buildOrchesSystemPrompt } from "@/lib/assistant/system-prompt"
import {
  clearMatchedPendingConfirm,
  commitOrchesTurnResult,
  matchPendingToolConfirm,
  ORCHES_DRAFT_RUN_ID,
  OrchesRunController,
} from "@/lib/assistant/run-lifecycle"
import {
  applyRemoteConversationDeletion,
  newConversationId,
  pushConversationToCloud,
  reconcileAssistantConversations,
  removeConversationEverywhere,
  resolveConversationConflict,
  type AssistantSyncConflict,
  type AssistantSyncContext,
} from "@/lib/assistant/sync"
import {
  classifyAndSanitizeTurn,
  extractAssistantSummary,
  hasMeaningfulTurnOutput,
  removeConversationConnection,
  upsertConversationConnection,
  type OrchesLiveRunView,
  type OrchesPendingToolConfirm,
} from "@/lib/assistant/timeline-adapter"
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
import { AssistantVfsManager, type VfsFileView } from "@/lib/assistant/vfs"
import { isOrchesLocalMcpEnabled, resolveOrchesLocalMcpServer } from "@/lib/assistant/local-mcp"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import {
  buildLegacyByokMigrationPlans,
  deriveOrchesModelsFromProfiles,
  EMPTY_TOKENS_OVERRIDES,
  localAccountProviderToProfile,
  type ModelProviderProfile,
  type OrchesSelectableModel,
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
  type AssistantMcpServerConfig,
  type AssistantModelPref,
  type LocalAccountProvider,
  type LocalAssistantConversation,
  type OrchesConnection,
  type OrchesConversationSettings,
  type SavedByokModel,
  type TokensModelConfig,
} from "@/lib/storage/idb"
import type {
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
} from "@/lib/types/v3"
import { titleFromMessage } from "@/lib/workbench/title"

const OFFLINE_ACCOUNT_ID = "local::offline"
export const DRAFT_RUN_ID = ORCHES_DRAFT_RUN_ID

export interface PendingToolConfirm extends OrchesPendingToolConfirm {
  conversationId: string
  runId?: string
  resolve: (allowed: boolean) => void
}

export interface ConversationRunState extends OrchesLiveRunView {
  runId?: string
  pendingConfirm: PendingToolConfirm | null
}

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

export type SendMessageResult =
  | { outcome: "completed"; conversationId: string }
  | { outcome: "aborted"; conversationId: string | null; restoredInput?: string }
  | { outcome: "error"; conversationId: string | null; error: string; restoredInput?: string }

export interface SendMessageOptions {
  /** Target conversation ID; omit or pass `null` to start a new draft conversation. */
  conversationId?: string | null
  /** Fired synchronously once pre-flight checks pass and the turn is accepted into live state. */
  onAccepted?: () => void
  /** Fired synchronously once a draft conversation produces its first real chunk and gets its permanent ID. */
  onPromoted?: (conversationId: string) => void
}

export interface AssistantChatEntry {
  role: "user" | "assistant" | "tool"
  text: string
  thinking?: string
  toolName?: string
  timestamp: number
}

export interface AssistantContextValue {
  hydrated: boolean
  drawerOpen: boolean
  setDrawerOpen: (open: boolean) => void
  conversations: LocalAssistantConversation[]
  activeConversationId: string | null
  activeConversation: LocalAssistantConversation | null
  selectConversation: (id: string | null) => void
  /** Enters draft mode (`/orches`) without persisting an empty placeholder record. */
  startNewConversation: () => Promise<LocalAssistantConversation | null>
  renameConversation: (id: string, title: string) => Promise<void>
  deleteConversation: (id: string) => Promise<void>
  // Per-conversation run isolation
  runsById: Record<string, ConversationRunState>
  getRunState: (conversationId: string | null | undefined) => ConversationRunState | null
  draftError: string | null
  clearDraftError: () => void
  /** Backward-compatible active-conversation running flag. */
  running: boolean
  sendMessage: (text: string, options?: SendMessageOptions) => Promise<SendMessageResult>
  retryLastTurn: (conversationId: string) => Promise<SendMessageResult>
  rewindBeforeMessage: (conversationId: string, userMessageIndex: number) => Promise<string | null>
  stopRun: (conversationId?: string | null) => void
  // Device session connections (spec §2.3)
  connectDeviceSession: (
    conversationId: string,
    conn: Omit<OrchesConnection, "connected_at">
  ) => Promise<void>
  disconnectDeviceSession: (
    conversationId: string,
    deviceId: string,
    sessionId: string
  ) => Promise<void>
  // Sync & Conflict
  syncing: boolean
  syncError: string | null
  syncNow: () => Promise<void>
  conflict: AssistantSyncConflict | null
  resolveConflictKeepLocal: () => Promise<void>
  resolveConflictUseCloud: () => Promise<void>
  // KEK/DEK Encryption
  encryptionEnabled: boolean
  envelope: AssistantKeyEnvelopeView | null
  encryptionUnlocked: boolean
  enableEncryption: (password: string) => Promise<void>
  unlockEncryption: (password: string) => Promise<void>
  lockEncryption: () => Promise<void>
  changeEncryptionPassword: (newPassword: string) => Promise<void>
  resetEncryption: (
    newPassword?: string
  ) => Promise<{ wipedConversations: number; wipedDriveFiles: number; wipedProviders: number }>
  disableEncryption: (confirmWipe: boolean) => Promise<void>
  // Account-level local-first model providers (shared encryption envelope) & unified Model Gateway
  accountProviders: LocalAccountProvider[]
  modelProfiles: ModelProviderProfile[]
  tokensProfile: ModelProviderProfile | null
  tokensCatalog: TokensCatalogResult | null
  tokensOverrides: TokensModelOverrides
  saveTokensOverrides: (overrides: TokensModelOverrides) => Promise<void>
  orchesSelectableModels: OrchesSelectableModel[]
  providersHydrated: boolean
  lockedCloudProvidersCount: number
  offlineProvidersMergedCount: number
  dismissOfflineProvidersMergedNotice: () => void
  providersSyncing: boolean
  providersSyncError: string | null
  saveAccountProvider: (input: AccountProviderInput) => Promise<LocalAccountProvider | null>
  deleteAccountProvider: (id: string) => Promise<void>
  syncProvidersNow: () => Promise<void>
  // Tokens Anywhere, BYOK & Models
  tokensStatus: AssistantTokensView | null
  tokensSource: TokensConnectionSource
  tokensBalance: AssistantTokensBalanceView | null
  tokensBalanceLoading: boolean
  refreshTokensBalance: () => Promise<void>
  tokensModels: TokensModelItem[]
  enabledTokensModels: TokensModelItem[]
  tokensModelConfigs: Record<string, TokensModelConfig>
  updateTokensModelConfig: (modelId: string, patch: Partial<TokensModelConfig>) => Promise<void>
  tokensLoading: boolean
  tokensError: TokensErrorState | null
  tokensDeviceFlow: TokensDeviceFlowState | null
  canUseDeviceFlow: boolean
  startTokensDeviceConnect: (options: { tokensUrl: string; clientId?: string }) => Promise<void>
  cancelTokensDeviceConnect: () => void
  refreshTokens: () => Promise<void>
  disconnectTokens: () => Promise<void>
  activeModel: AssistantModelPref | null
  setActiveModel: (pref: AssistantModelPref | null) => Promise<void>
  byokModels: SavedByokModel[]
  saveByokModel: (model: SavedByokModel, activate?: boolean) => Promise<void>
  deleteByokModel: (id: string) => Promise<void>
  approvalMode: AssistantApprovalMode
  setApprovalMode: (mode: AssistantApprovalMode) => Promise<void>
  // VFS
  vfsFiles: VfsFileView[]
  vfsSyncing: boolean
  refreshVfs: () => Promise<void>
  writeVfsFile: (path: string, content: string) => Promise<VfsFileView>
  readVfsFile: (path: string) => Promise<string>
  deleteVfsFile: (path: string) => Promise<void>
  syncVfsWithDrive: () => Promise<{ uploaded: number; downloaded: number; enabled: boolean }>
  // Per-conversation tool confirmation (rendered in ApprovalDock)
  answerToolConfirm: (
    allowed: boolean,
    conversationId?: string | null,
    requestId?: string | null,
    runId?: string | null
  ) => void
  /** Backward-compatible accessor for the currently active conversation's confirmation, if any. */
  pendingToolConfirm: PendingToolConfirm | null
}

const AssistantContext = createContext<AssistantContextValue | null>(null)

function extractMessageText(msg: Record<string, unknown>): AssistantChatEntry | null {
  const role = msg.role
  const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.now()
  if (role === "user") {
    const content = msg.content
    if (typeof content === "string") return { role: "user", text: content, timestamp: ts }
    if (Array.isArray(content)) {
      const text = content
        .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
        .filter(Boolean)
        .join("\n")
      return { role: "user", text, timestamp: ts }
    }
  }
  if (role === "assistant") {
    const content = msg.content
    if (typeof content === "string") return { role: "assistant", text: content, timestamp: ts }
    if (Array.isArray(content)) {
      const texts: string[] = []
      const thinkings: string[] = []
      for (const block of content) {
        if (!block || typeof block !== "object") continue
        const b = block as Record<string, unknown>
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text)
        else if (b.type === "thinking" && typeof b.thinking === "string") thinkings.push(b.thinking)
      }
      return {
        role: "assistant",
        text: texts.join("\n"),
        thinking: thinkings.join("\n") || undefined,
        timestamp: ts,
      }
    }
  }
  if (role === "toolResult") {
    const content = msg.content
    const text = Array.isArray(content)
      ? content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
          .filter(Boolean)
          .join("\n")
      : ""
    return {
      role: "tool",
      toolName: typeof msg.toolName === "string" ? msg.toolName : "tool",
      text,
      timestamp: ts,
    }
  }
  return null
}

export function extractChatEntries(messages: Record<string, unknown>[]): AssistantChatEntry[] {
  return messages
    .map(extractMessageText)
    .filter((item): item is NonNullable<typeof item> => item !== null)
}

function readUserMessageText(msg: Record<string, unknown>): string {
  const content = msg.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
    .filter(Boolean)
    .join("\n")
}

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
  const [hydrated, setHydrated] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [conversations, setConversations] = useState<LocalAssistantConversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [runsById, setRunsById] = useState<Record<string, ConversationRunState>>({})
  const [draftError, setDraftError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<AssistantSyncConflict | null>(null)

  const [encryptionEnabled, setEncryptionEnabled] = useState(false)
  const [envelope, setEnvelope] = useState<AssistantKeyEnvelopeView | null>(null)
  const [dekBytes, setDekBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)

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

  const [vfsFiles, setVfsFiles] = useState<VfsFileView[]>([])
  const [vfsSyncing, setVfsSyncing] = useState(false)

  const [accountProviders, setAccountProviders] = useState<LocalAccountProvider[]>([])
  const [providersHydrated, setProvidersHydrated] = useState(false)
  const [lockedCloudProvidersCount, setLockedCloudProvidersCount] = useState(0)
  const [offlineProvidersMergedCount, setOfflineProvidersMergedCount] = useState(0)
  const [providersSyncing, setProvidersSyncing] = useState(false)
  const [providersSyncError, setProvidersSyncError] = useState<string | null>(null)
  const accountProvidersRef = useRef<LocalAccountProvider[]>([])
  useEffect(() => {
    accountProvidersRef.current = accountProviders
  }, [accountProviders])

  const conversationsRef = useRef<LocalAssistantConversation[]>([])
  const runsRef = useRef<Record<string, ConversationRunState>>({})
  const runControllerRef = useRef<OrchesRunController>(new OrchesRunController())
  const titleAbortsRef = useRef<Map<string, AbortController>>(new Map())
  const deviceAbortRef = useRef<AbortController | null>(null)
  const assistantModelRef = useRef<AssistantModelPref | null>(preferences.assistantModel ?? null)
  const tokensModelConfigsRef = useRef<Record<string, TokensModelConfig>>(
    preferences.assistantTokensModelConfigs ?? {}
  )
  const dekRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const envelopeRef = useRef<AssistantKeyEnvelopeView | null>(null)
  const encryptionEnabledRef = useRef(false)
  const activeConvIdRef = useRef<string | null>(null)

  useEffect(() => {
    assistantModelRef.current = preferences.assistantModel ?? null
  }, [preferences.assistantModel])
  useEffect(() => {
    tokensModelConfigsRef.current = preferences.assistantTokensModelConfigs ?? {}
  }, [preferences.assistantTokensModelConfigs])

  useEffect(() => {
    conversationsRef.current = conversations
  }, [conversations])
  useEffect(() => {
    runsRef.current = runsById
  }, [runsById])
  useEffect(() => {
    dekRef.current = dekBytes
  }, [dekBytes])
  useEffect(() => {
    envelopeRef.current = envelope
  }, [envelope])
  useEffect(() => {
    encryptionEnabledRef.current = encryptionEnabled
  }, [encryptionEnabled])
  useEffect(() => {
    activeConvIdRef.current = activeConversationId
  }, [activeConversationId])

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
    deviceAbortRef.current?.abort()
    deviceAbortRef.current = null
    resetMcpSessions()
    setRunsById({})
    setTokensDeviceFlow(null)
  }, [])

  // Abort any in-flight runs when the page unloads or provider unmounts.
  useEffect(() => {
    window.addEventListener("beforeunload", abortAllRunsAndPendingConfirms)
    return () => {
      window.removeEventListener("beforeunload", abortAllRunsAndPendingConfirms)
      abortAllRunsAndPendingConfirms()
    }
  }, [abortAllRunsAndPendingConfirms])

  const desktopMode = isDesktopApp()
  const effectiveAccountId = activeAccount?.accountId ?? (desktopMode ? OFFLINE_ACCOUNT_ID : null)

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

  const approvalMode: AssistantApprovalMode = preferences.assistantApprovalMode ?? "ask"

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
  }, [activeAccount, getFreshAccessToken, t])

  const makeVfs = useCallback((): AssistantVfsManager | null => {
    if (!effectiveAccountId) return null
    return new AssistantVfsManager({
      accountId: effectiveAccountId,
      userId: activeAccount?.user.id ?? "local",
      serverUrl: activeAccount?.serverUrl ?? "",
      getAccessToken: async () => {
        if (!activeAccount) throw new Error("Offline local mode")
        return getFreshAccessToken()
      },
      getEncryptionContext: () => ({
        enabled: Boolean(activeAccount) && encryptionEnabledRef.current,
        dek: activeAccount ? dekRef.current : null,
        keyVersion: activeAccount ? (envelopeRef.current?.key_version ?? null) : null,
      }),
    })
  }, [activeAccount, effectiveAccountId, getFreshAccessToken])

  const refreshVfs = useCallback(async () => {
    const vfs = makeVfs()
    if (!vfs) return
    setVfsFiles(await vfs.listFiles())
  }, [makeVfs])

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
    [makeSyncCtx]
  )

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
  }, [makeSyncCtx])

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
    [effectiveAccountId, makeSyncCtx]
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
    [effectiveAccountId, makeSyncCtx]
  )

  // Keep latest callbacks in refs so the long-lived SSE subscription effect does not tear down
  // and reconnect whenever unrelated state (e.g. encryption, tokens, conversations) refreshes.
  const activeAccountRef = useRef(activeAccount)
  const getFreshAccessTokenRef = useRef(getFreshAccessToken)
  const makeSyncCtxRef = useRef(makeSyncCtx)
  const makeVfsRef = useRef(makeVfs)
  const refreshTokensRef = useRef(refreshTokens)
  const syncNowRef = useRef(syncNow)
  const syncProvidersNowRef = useRef(syncProvidersNow)
  const orchesEnabled = preferences.orchesEnabled !== false && Boolean(preferences.orchesAssistantEnabled)
  const orchesEnabledRef = useRef(orchesEnabled)
  useEffect(() => {
    activeAccountRef.current = activeAccount
    getFreshAccessTokenRef.current = getFreshAccessToken
    makeSyncCtxRef.current = makeSyncCtx
    makeVfsRef.current = makeVfs
    refreshTokensRef.current = refreshTokens
    syncNowRef.current = syncNow
    syncProvidersNowRef.current = syncProvidersNow
    orchesEnabledRef.current = orchesEnabled
  }, [activeAccount, getFreshAccessToken, makeSyncCtx, makeVfs, orchesEnabled, refreshTokens, syncNow, syncProvidersNow])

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
        setTokensStatus(null)
        setTokensSource(null)
        setTokensCatalog(null)
        setLocalTokensOverrides(null)
        setTokensModels([])
        setTokensError(null)
        setTokensDeviceFlow(null)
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
      setLocalTokensOverrides(savedLocalOverrides)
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
  }, [effectiveAccountId, activeAccountId, activeServerUrl])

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
  }, [effectiveAccountId, preferences.assistantByokModels, providersHydrated, saveAccountProvider, updatePreferences])

  // Hydrate Orches Assistant conversations & VFS only when opted in.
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
  }, [effectiveAccountId, activeAccountId, activeServerUrl, orchesEnabled, abortAllRunsAndPendingConfirms])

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

  const selectConversation = useCallback((id: string | null) => {
    setActiveConversationId(id)
  }, [])

  // Draft-first: never persists an empty placeholder to IndexedDB or sidebar.
  const startNewConversation = useCallback(async () => {
    setActiveConversationId(null)
    setDraftError(null)
    return null
  }, [])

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
    [pushNonBlocking]
  )

  const stopRun = useCallback((conversationId?: string | null) => {
    const key = conversationId === undefined ? (activeConvIdRef.current ?? DRAFT_RUN_ID) : (conversationId ?? DRAFT_RUN_ID)
    markOrchesRunInterrupted(key)
    const pending = runsRef.current[key]?.pendingConfirm
    if (pending) {
      pending.resolve(false)
    }
    runControllerRef.current.stopRun(key)
  }, [])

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
    [effectiveAccountId, makeSyncCtx]
  )

  const answerToolConfirm = useCallback(
    (
      allowed: boolean,
      conversationId?: string | null,
      requestId?: string | null,
      runId?: string | null
    ) => {
      const targetConvId = conversationId !== undefined ? conversationId : activeConvIdRef.current
      const confirm = matchPendingToolConfirm(runsRef.current, {
        conversationId: targetConvId,
        requestId,
        runId,
      })
      if (!confirm) return
      confirm.resolve(allowed)
      setRunsById((prev) => clearMatchedPendingConfirm(prev, confirm))
    },
    []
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
    [pushNonBlocking]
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
    [pushNonBlocking]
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
    [pushNonBlocking]
  )

  const sendMessage = useCallback(
    async (text: string, options?: SendMessageOptions): Promise<SendMessageResult> => {
      const trimmed = text.trim()
      if (!trimmed || !effectiveAccountId) {
        return { outcome: "aborted", conversationId: options?.conversationId ?? null }
      }

      const modelPref = preferences.assistantModel
      const liveProfileMatch =
        modelPref?.source === "byok"
          ? (orchesSelectableModels.find(
              (m) =>
                (modelPref.byokId && m.profileId === modelPref.byokId && m.id === modelPref.model) ||
                (m.baseUrl === modelPref.baseUrl.replace(/\/+$/, "") && m.id === modelPref.model)
            ) ?? null)
          : null
      const effectiveFormat = liveProfileMatch?.format ?? modelPref?.format
      const effectiveBaseUrl = liveProfileMatch?.baseUrl ?? modelPref?.baseUrl
      const apiKey =
        modelPref?.source === "tokens"
          ? (tokensStatus?.key ?? "")
          : (liveProfileMatch?.apiKey || modelPref?.apiKey || "")
      if (!modelPref || !effectiveFormat || !effectiveBaseUrl || !apiKey) {
        const msg = t("assistant.noModelTitle")
        return { outcome: "error", conversationId: options?.conversationId ?? null, error: msg, restoredInput: trimmed }
      }

      const explicitId = options && "conversationId" in options ? (options.conversationId ?? null) : activeConvIdRef.current
      const existingConv = explicitId ? conversationsRef.current.find((c) => c.id === explicitId) ?? null : null
      const initialRunKey = existingConv ? existingConv.id : DRAFT_RUN_ID
      if (runsRef.current[initialRunKey]?.running) {
        return { outcome: "aborted", conversationId: existingConv?.id ?? null }
      }

      if (!existingConv) setDraftError(null)

      const priorMessages = existingConv ? existingConv.messages.filter((m) => m && m.role !== "system") : []
      const priorCount = priorMessages.length
      const isFirstTurn = priorCount === 0
      const userMsg: Record<string, unknown> = {
        role: "user",
        content: [{ type: "text", text: trimmed }],
        timestamp: Date.now(),
      }
      const initialLiveMessages = [...priorMessages, userMsg]
      let activeTitle = existingConv
        ? existingConv.title
        : (titleFromMessage(trimmed) ?? t("wb.untitled"))
      let toolSetTitle = false

      const runHandle = runControllerRef.current.beginRun(effectiveAccountId, initialRunKey)
      const abort = runHandle.abort
      let currentKey = initialRunKey
      const promo: {
        conv: LocalAssistantConversation | null
        promise: Promise<void> | null
      } = { conv: existingConv, promise: null }
      let pendingSettings: Record<string, unknown> = {
        ...(existingConv?.settings ?? {}),
        model: modelPref.model,
        format: modelPref.format,
        thinking: modelPref.thinking,
        ...(!existingConv ? { titleSource: "placeholder" as const } : {}),
      }

      const clearOwnRunSlot = (key: string) => {
        if (!runControllerRef.current.isCurrentAccountEpoch(runHandle.accountId, runHandle.accountEpoch)) {
          return
        }
        setRunsById((prev) => {
          if (prev[key]?.runId !== runHandle.runId) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }

      clearOrchesRunInterrupted(currentKey)
      options?.onAccepted?.()
      setRunsById((prev) => ({
        ...prev,
        [currentKey]: {
          runId: runHandle.runId,
          running: true,
          liveMessages: initialLiveMessages,
          streamingMessage: null,
          pendingToolCalls: new Set(),
          pendingConfirm: null,
          error: null,
        },
      }))

      const promoteDraftIfNeeded = (snapshotMessages: Record<string, unknown>[]) => {
        if (promo.conv) return
        if (!runControllerRef.current.canCommitRun(runHandle)) return
        const newId = newConversationId()
        if (!runControllerRef.current.promoteRun(runHandle, newId)) return
        const created: LocalAssistantConversation = {
          key: `${effectiveAccountId}::${newId}`,
          accountId: effectiveAccountId,
          id: newId,
          title: activeTitle,
          updatedAt: Date.now(),
          hash: `pending_${newId}`,
          syncedHash: null,
          encrypted: Boolean(activeAccount) && encryptionEnabledRef.current,
          messages: snapshotMessages,
          settings: pendingSettings,
        }
        promo.conv = created
        const oldKey = currentKey
        currentKey = newId
        clearOrchesRunInterrupted(newId)

        setConversations((prev) => [created, ...prev.filter((c) => c.id !== newId)])
        setActiveConversationId(newId)
        setRunsById((prev) => {
          const next = { ...prev }
          const existingRun = next[oldKey]
          delete next[oldKey]
          if (existingRun && existingRun.runId === runHandle.runId) {
            next[newId] = {
              ...existingRun,
              pendingConfirm: existingRun.pendingConfirm
                ? { ...existingRun.pendingConfirm, conversationId: newId }
                : null,
            }
          }
          return next
        })
        options?.onPromoted?.(newId)

        promo.promise = (async () => {
          if (!runControllerRef.current.canCommitRun(runHandle, newId)) return
          const hash = await computeConversationHash(created.title, created.messages, created.settings)
          if (!runControllerRef.current.canCommitRun(runHandle, newId)) return
          const withHash: LocalAssistantConversation = { ...created, hash }
          promo.conv = withHash
          await vault.saveAssistantConversation(withHash, {
            shouldWrite: () => runControllerRef.current.canCommitRun(runHandle, newId),
          })
        })()
      }

      const choice: AssistantModelChoice = {
        format: effectiveFormat,
        baseUrl: effectiveBaseUrl,
        model: modelPref.model,
        apiKey,
        name: liveProfileMatch?.name ?? modelPref.modelName,
        thinking: modelPref.thinking,
        webSearch: modelPref.webSearch,
      }

      let rawMessages: Record<string, unknown>[] = initialLiveMessages
      let agentErrorMessage: string | null = null
      let thrownError: string | null = null

      try {
        // Dynamically lazy-load Pi Lite runtime only when actually chatting!
        const { createPiLiteAgent } = await import("@/lib/assistant/runtime")
        const vfs = makeVfs() ?? undefined
        const isSignedIn = Boolean(activeAccount || desktopState?.status?.logged_in)
        let effectiveMcpServers = [...preferences.assistantMcpServers]
        let localDeviceName: string | null = null
        if (isSignedIn) {
          effectiveMcpServers = await ensureBuiltInCloudMcp(effectiveMcpServers)
        } else if (isOrchesLocalMcpEnabled(preferences, desktopState?.status, false)) {
          localDeviceName = desktopState?.status?.device_name || t("desktop.thisComputer")
          const localSrv = await resolveOrchesLocalMcpServer(getDesktopBridge(), localDeviceName)
          if (localSrv) {
            effectiveMcpServers.unshift(localSrv)
          }
        }
        const systemPrompt = buildOrchesSystemPrompt({
          mcpServers: effectiveMcpServers,
          hasVfs: Boolean(vfs),
          hasJsRun: Boolean(vfs && preferences.assistantExperimental.jsExecution),
          approvalMode,
          localDeviceName,
        })
        const { agent, mcpErrors } = await createPiLiteAgent({
          choice,
          systemPrompt,
          messages: priorMessages as never,
          vfs,
          mcpServers: effectiveMcpServers,
          approvalMode,
          experimental: { jsExecution: preferences.assistantExperimental.jsExecution },
          onWorkspaceChanged: () => void refreshVfs(),
          onSetTitle: isFirstTurn
            ? (nextTitle) => {
                if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
                // Respect manual rename if the user already edited the title mid-turn.
                const curInState = promo.conv
                  ? conversationsRef.current.find((c) => c.id === promo.conv!.id)
                  : null
                if (
                  curInState?.settings &&
                  (curInState.settings as OrchesConversationSettings).titleSource === "user"
                ) {
                  return
                }
                activeTitle = nextTitle
                toolSetTitle = true
                pendingSettings = { ...pendingSettings, titleSource: "auto" }
                if (promo.conv) {
                  const targetId = promo.conv.id
                  promo.conv = { ...promo.conv, title: nextTitle, settings: pendingSettings }
                  setConversations((prev) =>
                    prev.map((c) => (c.id === targetId ? { ...c, title: nextTitle, settings: pendingSettings } : c))
                  )
                }
              }
            : undefined,
          onAaDeviceSession: (hit) => {
            if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
            pendingSettings = upsertConversationConnection(pendingSettings, {
              device_id: hit.deviceId,
              session_id: hit.sessionId,
              title: hit.title,
              created_by: "auto",
            })
            if (promo.conv) {
              const targetId = promo.conv.id
              setConversations((prev) =>
                prev.map((c) => (c.id === targetId ? { ...c, settings: pendingSettings } : c))
              )
            }
          },
          confirm: (call) =>
            new Promise<boolean>((resolve) => {
              if (abort.signal.aborted || !runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) {
                resolve(false)
                return
              }
              let settled = false
              const settle = (allowed: boolean) => {
                if (settled) return
                settled = true
                abort.signal.removeEventListener("abort", onAbort)
                resolve(allowed)
              }
              const onAbort = () => settle(false)
              abort.signal.addEventListener("abort", onAbort, { once: true })
              const keyAtConfirm = currentKey
              setRunsById((prev) => {
                const cur = prev[keyAtConfirm]
                if (!cur || cur.runId !== runHandle.runId) {
                  settle(false)
                  return prev
                }
                return {
                  ...prev,
                  [keyAtConfirm]: {
                    ...cur,
                    pendingConfirm: {
                      ...call,
                      conversationId: keyAtConfirm,
                      runId: runHandle.runId,
                      resolve: settle,
                    },
                  },
                }
              })
            }),
        })
        for (const failure of mcpErrors) {
          toast.warning(t("assistant.mcpUnavailable", { name: failure.server, message: failure.message }))
        }

        const syncLiveSnapshot = () => {
          if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
          const nonSystem = (agent.state.messages as unknown as Record<string, unknown>[]).filter(
            (m) => m && m.role !== "system"
          )
          const streaming = (agent.state.streamingMessage as unknown as Record<string, unknown> | undefined) ?? null
          const pendingTools = new Set(agent.state.pendingToolCalls)

          // Promote draft conversation on first meaningful assistant output (text, thinking, or tool call).
          if (!promo.conv && hasMeaningfulTurnOutput(nonSystem, priorCount, streaming)) {
            promoteDraftIfNeeded(nonSystem)
          }

          if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) return
          const liveKey = currentKey
          setRunsById((prev) => {
            const cur = prev[liveKey]
            if (!cur || cur.runId !== runHandle.runId) return prev
            return {
              ...prev,
              [liveKey]: {
                ...cur,
                running: true,
                liveMessages: nonSystem,
                streamingMessage: streaming,
                pendingToolCalls: pendingTools,
              },
            }
          })
        }

        agent.subscribe(() => {
          syncLiveSnapshot()
        })

        if (abort.signal.aborted) {
          agent.abort()
        } else {
          abort.signal.addEventListener("abort", () => agent.abort(), { once: true })
          await agent.prompt(trimmed)
        }

        rawMessages = (agent.state.messages as unknown as Record<string, unknown>[]) ?? initialLiveMessages
        agentErrorMessage = agent.state.errorMessage ?? null
      } catch (err) {
        if (!abort.signal.aborted) {
          thrownError = err instanceof Error ? err.message : String(err)
        }
      } finally {
        runControllerRef.current.finishRun(runHandle)
        if (promo.promise) await promo.promise.catch(() => undefined)
      }

      // If the conversation was deleted OR the user left/switched accounts during this run,
      // forbid ALL commits: never persist to IDB, never re-insert into React state, never cloud-sync.
      if (!runControllerRef.current.canCommitRun(runHandle, promo.conv?.id)) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const outcome = classifyAndSanitizeTurn(
        rawMessages,
        priorCount,
        thrownError ?? agentErrorMessage,
        abort.signal.aborted
      )

      // Auto-refresh Tokens status when a Tokens-backed request hits 401/403.
      if (
        outcome.status === "error" &&
        modelPref.source === "tokens" &&
        outcome.errorMessage &&
        /\b401\b|\b403\b|unauthoriz|invalid.*key|revoked/i.test(outcome.errorMessage)
      ) {
        void refreshTokens()
      }

      // Case 1: Brand-new draft never produced any real output (failed or aborted early) -> zero DB/sidebar pollution!
      if (!promo.conv && !outcome.hasOutput) {
        clearOwnRunSlot(currentKey)
        if (outcome.status === "error") {
          const errMsg = outcome.errorMessage ?? t("conv.turnFailed")
          setDraftError(errMsg)
          return { outcome: "error", conversationId: null, error: errMsg, restoredInput: trimmed }
        }
        return { outcome: "aborted", conversationId: null, restoredInput: trimmed }
      }

      // Case 2: Existing conversation aborted before producing any output -> cleanly restore input without dangling user message.
      if (existingConv && outcome.status === "aborted" && !outcome.hasOutput) {
        clearOwnRunSlot(existingConv.id)
        return { outcome: "aborted", conversationId: existingConv.id, restoredInput: trimmed }
      }

      // Case 3: Ensure draft with output is promoted (e.g., instant non-streaming response).
      if (!promo.conv) {
        promoteDraftIfNeeded(outcome.persistedMessages)
        if (promo.promise) await promo.promise.catch(() => undefined)
      }

      if (!promo.conv || !runControllerRef.current.canCommitRun(runHandle, promo.conv.id)) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const targetConv = promo.conv
      let finalMergedSettings: Record<string, unknown> = pendingSettings

      const commitResult = await commitOrchesTurnResult({
        controller: runControllerRef.current,
        handle: runHandle,
        conversationId: targetConv.id,
        buildConversation: async () => {
          const latestInState = conversationsRef.current.find((c) => c.id === targetConv.id) ?? targetConv
          const userRenamed =
            latestInState.settings &&
            (latestInState.settings as OrchesConversationSettings).titleSource === "user"
          const finalTitle = userRenamed
            ? latestInState.title
            : toolSetTitle
              ? activeTitle
              : latestInState.title || activeTitle
          const mergedSettings: Record<string, unknown> = {
            ...(latestInState.settings ?? {}),
            ...pendingSettings,
            // Keep manual rename titleSource if the user renamed mid-turn!
            ...(userRenamed ? { titleSource: "user" } : {}),
          }
          finalMergedSettings = mergedSettings
          const finalHash = await computeConversationHash(finalTitle, outcome.persistedMessages, mergedSettings)
          return {
            ...latestInState,
            title: finalTitle,
            updatedAt: Date.now(),
            hash: finalHash,
            messages: outcome.persistedMessages,
            settings: mergedSettings,
          }
        },
        saveConversation: (conv, opts) => vault.saveAssistantConversation(conv, opts),
        commitToState: (completed) => {
          setConversations((prev) => [completed, ...prev.filter((c) => c.id !== completed.id)])
        },
        onAfterSave: async (completed) => {
          await refreshVfs()
          if (!runControllerRef.current.canCommitRun(runHandle, completed.id)) return
          setRunsById((prev) => {
            if (prev[completed.id] && prev[completed.id]!.runId !== runHandle.runId) return prev
            if (outcome.status === "error") {
              return {
                ...prev,
                [completed.id]: {
                  runId: runHandle.runId,
                  running: false,
                  liveMessages: undefined,
                  streamingMessage: null,
                  pendingToolCalls: new Set(),
                  pendingConfirm: null,
                  error: outcome.errorMessage ?? t("conv.turnFailed"),
                },
              }
            }
            const next = { ...prev }
            delete next[completed.id]
            return next
          })
        },
        // Decoupled non-blocking cloud sync — never turns a completed local turn into a send failure.
        pushCloud: (completed) => {
          pushNonBlocking(completed)
        },
      })

      if (!commitResult.committed) {
        clearOwnRunSlot(currentKey)
        return { outcome: "aborted", conversationId: null }
      }

      const completed = commitResult.conversation

      // Stage 2 async LLM auto-title after first successful turn.
      if (
        outcome.status === "ok" &&
        isFirstTurn &&
        (finalMergedSettings as OrchesConversationSettings).titleSource === "placeholder" &&
        runControllerRef.current.canCommitRun(runHandle, completed.id)
      ) {
        const assistantSummary = extractAssistantSummary(outcome.persistedMessages, priorCount)
        maybeGenerateAutoTitle(completed.id, choice, trimmed, assistantSummary)
      }

      if (outcome.status === "error") {
        return {
          outcome: "error",
          conversationId: completed.id,
          error: outcome.errorMessage ?? t("conv.turnFailed"),
        }
      }
      if (outcome.status === "aborted") {
        return { outcome: "aborted", conversationId: completed.id }
      }
      return { outcome: "completed", conversationId: completed.id }
    },
    [
      activeAccount,
      approvalMode,
      desktopState?.status,
      effectiveAccountId,
      ensureBuiltInCloudMcp,
      makeVfs,
      maybeGenerateAutoTitle,
      orchesSelectableModels,
      preferences,
      preferences.assistantExperimental.jsExecution,
      preferences.assistantLocalMcpEnabled,
      preferences.assistantMcpServers,
      preferences.assistantModel,
      pushNonBlocking,
      refreshTokens,
      refreshVfs,
      t,
      tokensStatus?.key,
    ]
  )

  const retryLastTurn = useCallback(
    async (conversationId: string): Promise<SendMessageResult> => {
      const conv = conversationsRef.current.find((c) => c.id === conversationId)
      if (!conv || runsRef.current[conversationId]?.running) {
        return { outcome: "aborted", conversationId }
      }
      const msgs = conv.messages.filter((m) => m && m.role !== "system")
      let lastUserIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i
          break
        }
      }
      if (lastUserIdx < 0) return { outcome: "aborted", conversationId }
      const promptText = readUserMessageText(msgs[lastUserIdx]!)
      if (!promptText.trim()) return { outcome: "aborted", conversationId }

      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const truncated = msgs.slice(0, lastUserIdx)
      const nextHash = await computeConversationHash(conv.title, truncated, conv.settings)
      if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)) {
        return { outcome: "aborted", conversationId: null }
      }
      const updated: LocalAssistantConversation = {
        ...conv,
        messages: truncated,
        updatedAt: Date.now(),
        hash: nextHash,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)
      ) {
        return { outcome: "aborted", conversationId: null }
      }
      conversationsRef.current = conversationsRef.current.map((c) => (c.id === conversationId ? updated : c))
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))

      return sendMessage(promptText, { conversationId })
    },
    [sendMessage]
  )

  const rewindBeforeMessage = useCallback(
    async (conversationId: string, userMessageIndex: number): Promise<string | null> => {
      const conv = conversationsRef.current.find((c) => c.id === conversationId)
      if (!conv || runsRef.current[conversationId]?.running) return null
      const msgs = conv.messages.filter((m) => m && m.role !== "system")
      const target = msgs[userMessageIndex]
      if (!target || target.role !== "user") return null
      const restored = readUserMessageText(target)
      const truncated = msgs.slice(0, userMessageIndex)
      if (truncated.length === 0) {
        // Rewinding before the very first message returns to clean draft state with no empty shell!
        await deleteConversation(conversationId)
        return restored
      }
      const { accountEpoch } = runControllerRef.current.getAccountScope()
      const nextHash = await computeConversationHash(conv.title, truncated, conv.settings)
      if (!runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)) {
        return null
      }
      const updated: LocalAssistantConversation = {
        ...conv,
        messages: truncated,
        updatedAt: Date.now(),
        hash: nextHash,
      }
      const written = await vault.saveAssistantConversation(updated, {
        shouldWrite: () =>
          runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId),
      })
      if (
        !written ||
        !runControllerRef.current.canCommitConversation(conv.accountId, accountEpoch, conversationId)
      ) {
        return null
      }
      setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)))
      setRunsById((prev) => {
        if (!(conversationId in prev)) return prev
        const next = { ...prev }
        delete next[conversationId]
        return next
      })
      pushNonBlocking(updated)
      return restored
    },
    [deleteConversation, pushNonBlocking]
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
    [conflict, makeSyncCtx, t]
  )

  const resolveConflictKeepLocal = useCallback(
    () => applyConflictResolution("keep_local"),
    [applyConflictResolution]
  )

  const resolveConflictUseCloud = useCallback(
    () => applyConflictResolution("use_cloud"),
    [applyConflictResolution]
  )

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
    [activeAccount, getFreshAccessToken, makeSyncCtx, syncNow]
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
    [activeAccount, syncNow, syncProvidersNow]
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
    [activeAccount, getFreshAccessToken]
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
    [activeAccount, getFreshAccessToken, refreshVfs]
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
    [activeAccount, getFreshAccessToken]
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
      const patch: Partial<typeof preferences> = { assistantByokModels: nextList }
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
    [byokModels, preferences, updatePreferences]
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

  const setApprovalMode = useCallback(
    async (mode: AssistantApprovalMode) => {
      await updatePreferences({ assistantApprovalMode: mode })
    },
    [updatePreferences]
  )

  const writeVfsFile = useCallback(
    async (path: string, content: string) => {
      const vfs = makeVfs()
      if (!vfs) throw new Error("Not signed in")
      const saved = await vfs.writeText(path, content)
      await refreshVfs()
      return saved
    },
    [makeVfs, refreshVfs]
  )

  const readVfsFile = useCallback(
    async (path: string) => {
      const vfs = makeVfs()
      if (!vfs) throw new Error("Not signed in")
      return vfs.readText(path)
    },
    [makeVfs]
  )

  const deleteVfsFile = useCallback(
    async (path: string) => {
      const vfs = makeVfs()
      if (!vfs) return
      await vfs.deleteFile(path)
      await refreshVfs()
    },
    [makeVfs, refreshVfs]
  )

  const syncVfsWithDrive = useCallback(async () => {
    if (!activeAccount) return { uploaded: 0, downloaded: 0, enabled: false }
    const vfs = makeVfs()
    if (!vfs) return { uploaded: 0, downloaded: 0, enabled: false }
    setVfsSyncing(true)
    try {
      const res = await vfs.syncWithCloudDrive()
      await refreshVfs()
      return res
    } finally {
      setVfsSyncing(false)
    }
  }, [activeAccount, makeVfs, refreshVfs])

  const getRunState = useCallback(
    (conversationId: string | null | undefined): ConversationRunState | null => {
      const key = conversationId ?? DRAFT_RUN_ID
      return runsById[key] ?? null
    },
    [runsById]
  )

  const activeRun = runsById[activeConversationId ?? DRAFT_RUN_ID] ?? null
  const running = Boolean(activeRun?.running)
  const pendingToolConfirm = activeRun?.pendingConfirm ?? null
  const clearDraftError = useCallback(() => setDraftError(null), [])

  const dismissOfflineProvidersMergedNotice = useCallback(() => {
    setOfflineProvidersMergedCount(0)
  }, [])

  const value = useMemo<AssistantContextValue>(
    () => ({
      hydrated,
      drawerOpen,
      setDrawerOpen,
      conversations,
      activeConversationId,
      activeConversation,
      selectConversation,
      startNewConversation,
      renameConversation,
      deleteConversation,
      runsById,
      getRunState,
      draftError,
      clearDraftError,
      running,
      sendMessage,
      retryLastTurn,
      rewindBeforeMessage,
      stopRun,
      connectDeviceSession,
      disconnectDeviceSession,
      syncing,
      syncError,
      syncNow,
      conflict,
      resolveConflictKeepLocal,
      resolveConflictUseCloud,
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
      tokensProfile,
      tokensCatalog,
      tokensOverrides,
      saveTokensOverrides,
      orchesSelectableModels,
      providersHydrated,
      lockedCloudProvidersCount,
      offlineProvidersMergedCount,
      dismissOfflineProvidersMergedNotice,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      tokensStatus,
      tokensSource,
      tokensBalance,
      tokensBalanceLoading,
      refreshTokensBalance,
      tokensModels,
      enabledTokensModels,
      tokensModelConfigs,
      updateTokensModelConfig,
      tokensLoading,
      tokensError,
      tokensDeviceFlow,
      canUseDeviceFlow: desktopMode,
      startTokensDeviceConnect,
      cancelTokensDeviceConnect,
      refreshTokens,
      disconnectTokens,
      activeModel: preferences.assistantModel ?? null,
      setActiveModel,
      byokModels,
      saveByokModel,
      deleteByokModel,
      approvalMode,
      setApprovalMode,
      vfsFiles,
      vfsSyncing,
      refreshVfs,
      writeVfsFile,
      readVfsFile,
      deleteVfsFile,
      syncVfsWithDrive,
      pendingToolConfirm,
      answerToolConfirm,
    }),
    [
      hydrated,
      drawerOpen,
      conversations,
      activeConversationId,
      activeConversation,
      selectConversation,
      startNewConversation,
      renameConversation,
      deleteConversation,
      runsById,
      getRunState,
      draftError,
      clearDraftError,
      running,
      sendMessage,
      retryLastTurn,
      rewindBeforeMessage,
      stopRun,
      connectDeviceSession,
      disconnectDeviceSession,
      syncing,
      syncError,
      syncNow,
      conflict,
      resolveConflictKeepLocal,
      resolveConflictUseCloud,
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
      tokensProfile,
      tokensCatalog,
      tokensOverrides,
      saveTokensOverrides,
      orchesSelectableModels,
      providersHydrated,
      lockedCloudProvidersCount,
      offlineProvidersMergedCount,
      dismissOfflineProvidersMergedNotice,
      providersSyncing,
      providersSyncError,
      saveAccountProvider,
      deleteAccountProvider,
      syncProvidersNow,
      tokensStatus,
      tokensSource,
      tokensBalance,
      tokensBalanceLoading,
      refreshTokensBalance,
      tokensModels,
      enabledTokensModels,
      tokensModelConfigs,
      updateTokensModelConfig,
      tokensLoading,
      tokensError,
      tokensDeviceFlow,
      desktopMode,
      startTokensDeviceConnect,
      cancelTokensDeviceConnect,
      refreshTokens,
      disconnectTokens,
      preferences.assistantModel,
      setActiveModel,
      byokModels,
      saveByokModel,
      deleteByokModel,
      approvalMode,
      setApprovalMode,
      vfsFiles,
      vfsSyncing,
      refreshVfs,
      writeVfsFile,
      readVfsFile,
      deleteVfsFile,
      syncVfsWithDrive,
      pendingToolConfirm,
      answerToolConfirm,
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
