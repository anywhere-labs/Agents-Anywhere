import type { useI18n } from "@/components/i18n-provider"
import { ORCHES_DRAFT_RUN_ID } from "@/lib/assistant/run-lifecycle"
import type { AssistantApprovalMode } from "@/lib/assistant/runtime"
import type { AssistantSyncConflict } from "@/lib/assistant/sync"
import type {
  OrchesLiveRunView,
  OrchesPendingToolConfirm,
} from "@/lib/assistant/timeline-adapter"
import type {
  TokensCatalogResult,
  TokensModelItem,
} from "@/lib/assistant/tokens"
import type { VfsFileView } from "@/lib/assistant/vfs"
import type {
  ModelProviderProfile,
  OrchesSelectableModel,
} from "@/lib/providers/gateway"
import type { AccountProviderInput } from "@/lib/providers/sync"
import type {
  AssistantModelPref,
  LocalAccountProvider,
  LocalAssistantConversation,
  OrchesConnection,
  SavedByokModel,
  StoredAccountSession,
  TokensModelConfig,
  UserPreferences,
} from "@/lib/storage/idb"

export type AssistantTranslate = ReturnType<typeof useI18n>["t"]
export type AssistantUpdatePreferences = (patch: Partial<UserPreferences>) => Promise<UserPreferences>
export type AssistantStoredAccount = StoredAccountSession
import type {
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensView,
  TokensModelOverrides,
} from "@/lib/types/v3"

export const OFFLINE_ACCOUNT_ID = "local::offline"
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

export function readUserMessageText(msg: Record<string, unknown>): string {
  const content = msg.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
    .filter(Boolean)
    .join("\n")
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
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

export function localConnectionToView(conn: {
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
