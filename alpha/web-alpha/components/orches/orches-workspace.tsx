"use client"

// Unified Orches conversation & launcher workspace:
//   - Reuses mature conversation primitives 1:1 (`Thread`, `Composer` + `ConfigPickers`, `ApprovalDock`, `Dock`, `MessageScroller`)
//   - Draft mode (`/orches`): centered launcher matching `NewConversation` with quick model/Tokens setup & MCP/workspace chips
//   - Conversation mode (`/orches/[id]`): borderless `h-14` header (inline rename, sync/E2EE status, panel toggle, menu),
//     full `Thread` with collapsible `StepGroup`s, non-blocking `ApprovalDock`, frosted floating `Composer`, and Chrome-tabbed `OrchesSidePanel`.

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircleIcon,
  ChevronDownIcon,
  DownloadIcon,
  EllipsisIcon,
  FilesIcon,
  KeyRoundIcon,
  Link2Icon,
  LoaderCircleIcon,
  LockIcon,
  Maximize2Icon,
  PanelBottomIcon,
  PanelRightIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { ApprovalDock } from "@/components/conversation/approval-dock"
import { Composer, writeDraft, type ComposerCommand } from "@/components/conversation/composer"
import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { ScrollRootContext } from "@/components/conversation/virtual"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { OrchesSidePanel, type OrchesPanelTab } from "@/components/orches/orches-side-panel"
import { TokensConnectDialog } from "@/components/orches/tokens-connect-controls"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { GlassPillGroup } from "@/components/ui/glass-pill"
import { isImeComposing } from "@/lib/ui/ime"
import { Input } from "@/components/ui/input"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useSidebar } from "@/components/ui/sidebar"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Dock } from "@/components/workbench/dock"
import { MobilePanelSheet } from "@/components/workbench/mobile-panel-sheet"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useIsMobile } from "@/hooks/use-mobile"
import { readStoredPanelOpen, usePanelOpen, writeStoredPanelOpen } from "@/hooks/use-panel-open"
import { readStoredPanelWidth, writeStoredPanelWidth, type PanelWidthSpec } from "@/hooks/use-panel-width"
import type { SelectionValue } from "@/lib/aap/web-client"
import type { AssistantApprovalMode } from "@/lib/assistant/runtime"
import {
  buildOrchesTimelineState,
  readConversationConnections,
} from "@/lib/assistant/timeline-adapter"
import {
  defaultThinkingForModel,
  launchTokensAuthorize,
  resolveAvailableTokensSites,
  startTokensConnect,
  type ModelFormat,
} from "@/lib/assistant/tokens"
import { isLocalMcpAvailable, isOrchesLocalMcpEnabled } from "@/lib/assistant/local-mcp"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import { driveRefHref } from "@/lib/drive/refs"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { DRAFT_RUN_ID, useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AssistantModelPref } from "@/lib/storage/idb"
import type { ConfigOption } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"

const CHIP =
  "h-9 max-w-full min-w-0 gap-2 rounded-full border-border-strong bg-transparent px-3.5 text-sm font-normal"

const PANEL_WIDTH_KEY_PREFIX = "aa.orches.panel.width"
const PANEL_WIDTH: PanelWidthSpec = {
  key: PANEL_WIDTH_KEY_PREFIX,
  initial: 420,
  min: 300,
  max: () => 820,
}
const MIN_THREAD = 500
const PANEL_OPEN_KEY_PREFIX = "aa.orches.panel.open"

const FORMAT_OPTIONS: readonly { value: ModelFormat; label: string }[] = [
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "openai-completions", label: "OpenAI Chat Completions" },
]

const newTabId = () => `otab:${randomUuid()}`

const WebThreadItem: ThreadItem = ({ id, anchor, children }) => (
  <MessageScrollerItem data-turn-id={id} scrollAnchor={anchor}>
    {children}
  </MessageScrollerItem>
)

export function OrchesWorkspace({
  mode = "draft",
  conversationId,
  surface = "page",
  onClose,
}: {
  mode?: "draft" | "conversation"
  conversationId?: string
  /** `"page"` renders the full workbench route; `"sheet"` embeds cleanly inside `OrchesSheet`. */
  surface?: "page" | "sheet"
  onClose?: () => void
}) {
  const isSheet = surface === "sheet"
  const { t } = useI18n()
  const router = useRouter()
  const isMobile = useIsMobile()
  const { state: sidebarState } = useSidebar()
  const { navigateAppRoute, openSettings } = useWorkbenchUi()
  const { activeAccount, desktopState, preferences, refreshDesktopState, updatePreferences } = useWorkbench()
  const [prefs] = useLocalPrefs(activeAccount?.accountId)

  const {
    conversations,
    activeConversationId,
    selectConversation,
    startNewConversation,
    renameConversation,
    deleteConversation,
    getRunState,
    draftError,
    clearDraftError,
    sendMessage,
    retryLastTurn,
    rewindBeforeMessage,
    stopRun,
    syncing,
    syncError,
    syncNow,
    encryptionEnabled,
    encryptionUnlocked,
    unlockEncryption,
    tokensStatus,
    tokensModelConfigs,
    updateTokensModelConfig,
    tokensError,
    tokensDeviceFlow,
    canUseDeviceFlow,
    startTokensDeviceConnect,
    refreshTokens,
    hydrated: assistantHydrated,
    activeModel,
    setActiveModel,
    orchesSelectableModels,
    saveAccountProvider,
    approvalMode,
    setApprovalMode,
    vfsFiles,
    answerToolConfirm,
  } = useAssistant()

  // Sync route selection cleanly: draft clears selection, conversation selects its id.
  useEffect(() => {
    if (mode === "conversation" && conversationId) {
      if (activeConversationId !== conversationId) selectConversation(conversationId)
    } else if (mode === "draft") {
      if (activeConversationId !== null) selectConversation(null)
    }
  }, [activeConversationId, conversationId, mode, selectConversation])

  const conversation = useMemo(
    () => (mode === "conversation" && conversationId ? conversations.find((c) => c.id === conversationId) ?? null : null),
    [conversationId, conversations, mode]
  )
  const effectiveId = mode === "conversation" ? (conversationId ?? null) : null
  const run = getRunState(effectiveId ?? DRAFT_RUN_ID)
  const isRunning = Boolean(run?.running)
  const isDraftActiveRun = mode === "draft" && isRunning
  const showThread = mode === "conversation" ? Boolean(conversation) : isDraftActiveRun

  // Side panel state (per-conversation open state & width, tabs, responsive dock width, empty-tabs support)
  const panelOpenKey = effectiveId ? `${PANEL_OPEN_KEY_PREFIX}:${effectiveId}` : PANEL_OPEN_KEY_PREFIX
  const [desktopPanelOpen, setDesktopPanelOpen] = usePanelOpen(panelOpenKey)
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false)
  const panelOpen = isMobile ? mobilePanelOpen : desktopPanelOpen
  const setPanelOpen = useCallback(
    (next: boolean) => {
      if (isMobile) setMobilePanelOpen(next)
      else setDesktopPanelOpen(next)
    },
    [isMobile, setDesktopPanelOpen]
  )
  const [panelTabs, setPanelTabs] = useState<OrchesPanelTab[]>(() => [{ id: "otab:init", kind: "blank" }])
  const [panelActiveId, setPanelActiveId] = useState<string | null>("otab:init")
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [rowWidth, setRowWidth] = useState(0)

  useEffect(() => {
    const el = rowRef.current
    if (!el) return
    const update = () => setRowWidth(el.clientWidth)
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const panelDocked = rowWidth >= MIN_THREAD + PANEL_WIDTH.min
  const panelCap = panelDocked ? Math.max(PANEL_WIDTH.min, rowWidth - MIN_THREAD) : Math.max(PANEL_WIDTH.min, rowWidth - 48)
  const panelWidthSpec = useMemo<PanelWidthSpec>(
    () => ({
      ...PANEL_WIDTH,
      key: effectiveId ? `${PANEL_WIDTH_KEY_PREFIX}:${effectiveId}` : PANEL_WIDTH_KEY_PREFIX,
    }),
    [effectiveId]
  )

  const openPanelView = useCallback(
    (kind: "connections" | "files") => {
      setPanelTabs((prev) => {
        const existing = prev.find((tab) => tab.kind === kind)
        if (existing) {
          setPanelActiveId(existing.id)
          return prev
        }
        const activeTab = prev.find((tab) => tab.id === panelActiveId)
        if (activeTab?.kind === "blank") {
          return prev.map((tab) => (tab.id === activeTab.id ? { ...tab, kind } : tab))
        }
        const id = newTabId()
        setPanelActiveId(id)
        return [...prev, { id, kind }]
      })
      setPanelOpen(true)
    },
    [panelActiveId, setPanelOpen]
  )

  const openPanelFile = useCallback(
    (path: string) => {
      setPanelTabs((prev) => {
        const existing = prev.find((tab) => tab.kind === "file" && tab.path === path)
        if (existing) {
          setPanelActiveId(existing.id)
          return prev
        }
        const activeTab = prev.find((tab) => tab.id === panelActiveId)
        if (activeTab?.kind === "blank") {
          return prev.map((tab) => (tab.id === activeTab.id ? { ...tab, kind: "file", path } : tab))
        }
        const id = newTabId()
        setPanelActiveId(id)
        return [...prev, { id, kind: "file", path }]
      })
      setPanelOpen(true)
    },
    [panelActiveId, setPanelOpen]
  )

  const addBlankPanelTab = useCallback(() => {
    const id = newTabId()
    setPanelTabs((prev) => [...prev, { id, kind: "blank" }])
    setPanelActiveId(id)
  }, [])

  const closePanelTab = useCallback((id: string) => {
    setPanelTabs((prev) => {
      const idx = prev.findIndex((tab) => tab.id === id)
      if (idx < 0) return prev
      const next = prev.filter((tab) => tab.id !== id)
      setPanelActiveId((cur) => {
        if (cur !== id) return cur
        if (next.length === 0) return null
        return (next[Math.min(idx, next.length - 1)] ?? next[0])!.id
      })
      return next
    })
  }, [])

  const closePanelTabs = useCallback((ids: readonly string[]) => {
    const idSet = new Set(ids)
    if (idSet.size === 0) return
    setPanelTabs((prev) => {
      const next = prev.filter((tab) => !idSet.has(tab.id))
      setPanelActiveId((cur) => {
        if (cur && !idSet.has(cur)) return cur
        return next[0]?.id ?? null
      })
      return next
    })
  }, [])

  // Measure floating composer height so MessageScroller reserves exact bottom clearance
  const composerRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const getScrollRoot = useCallback(() => viewportRef.current, [])
  useEffect(() => {
    const box = composerRef.current
    const host = rowRef.current
    if (!box || !host) return
    const sync = () => host.style.setProperty("--composer-h", `${box.offsetHeight}px`)
    sync()
    const obs = new ResizeObserver(sync)
    obs.observe(box)
    return () => obs.disconnect()
  }, [showThread])

  // Inline header rename (IME-safe, matching `ConversationHeader`)
  const [editingTitle, setEditingTitle] = useState<string | null>(null)
  const renameDoneRef = useRef(false)
  const startRename = useCallback(() => {
    if (!conversation) return
    setEditingTitle(conversation.title)
  }, [conversation])
  const cancelRename = () => {
    renameDoneRef.current = true
    setEditingTitle(null)
  }
  const commitRename = async () => {
    if (renameDoneRef.current || !conversation) return
    renameDoneRef.current = true
    const next = editingTitle?.trim()
    setEditingTitle(null)
    if (next && next !== conversation.title) {
      await renameConversation(conversation.id, next)
    }
  }

  // Delete conversation confirmation
  const [deleteOpen, setDeleteOpen] = useState(false)

  // E2EE unlock state
  const [unlockPass, setUnlockPass] = useState("")
  const [unlocking, setUnlocking] = useState(false)
  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!unlockPass) return
    setUnlocking(true)
    try {
      await unlockEncryption(unlockPass)
      setUnlockPass("")
      toast.success(t("assistant.e2eeUnlock"))
    } catch {
      toast.error(t("assistant.wrongPassword"))
    } finally {
      setUnlocking(false)
    }
  }

  // Inline Quick BYOK setup on draft launcher when no model is configured yet
  const [showQuickByok, setShowQuickByok] = useState(false)
  const [quickFormat, setQuickFormat] = useState<ModelFormat>("openai-completions")
  const [quickName, setQuickName] = useState("")
  const [quickModel, setQuickModel] = useState("")
  const [quickBaseUrl, setQuickBaseUrl] = useState("")
  const [quickApiKey, setQuickApiKey] = useState("")

  const handleQuickSaveByok = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!quickBaseUrl.trim() || !quickModel.trim() || !quickApiKey.trim()) {
      toast.error(t("assistant.byokFillRequired"))
      return
    }
    const created = await saveAccountProvider({
      name: quickName.trim() || quickModel.trim(),
      apiKey: quickApiKey.trim(),
      modelMode: "manual",
      endpoints: [
        {
          format: quickFormat,
          baseUrl: quickBaseUrl.trim().replace(/\/+$/, ""),
          enabled: true,
        },
      ],
      modelEntries: [
        {
          id: quickModel.trim(),
          ...(quickName.trim() && quickName.trim() !== quickModel.trim()
            ? { name: quickName.trim() }
            : {}),
          formats: [quickFormat],
          enabled: true,
          source: "manual",
        },
      ],
    })
    await setActiveModel({
      source: "byok",
      byokId: created?.id ?? `byok_${Date.now().toString(36)}`,
      format: quickFormat,
      baseUrl: quickBaseUrl.trim().replace(/\/+$/, ""),
      model: quickModel.trim(),
      modelName: quickName.trim() || quickModel.trim(),
      apiKey: quickApiKey.trim(),
      thinking: activeModel?.thinking ?? "medium",
      webSearch: activeModel?.webSearch ?? false,
    })
    setShowQuickByok(false)
    setQuickName("")
    setQuickModel("")
    setQuickBaseUrl("")
    setQuickApiKey("")
    clearDraftError()
    toast.success(t("common.saved"))
  }

  const [connectTokensOpen, setConnectTokensOpen] = useState(false)

  const serverTokensSites = useMemo(() => resolveAvailableTokensSites(tokensStatus), [tokensStatus])
  const tokensClientId = tokensStatus?.client_id ?? null
  const hasServerTokensConfig = Boolean(activeAccount && serverTokensSites.length > 0 && tokensClientId)
  const canConnectTokens = canUseDeviceFlow || hasServerTokensConfig

  const handleConnectTokens = useCallback(
    async (overrideUrl?: string) => {
      if (canUseDeviceFlow) {
        setShowQuickByok(false)
        setConnectTokensOpen(true)
        if (overrideUrl) {
          await startTokensDeviceConnect({ tokensUrl: overrideUrl })
        }
        return
      }
      if (serverTokensSites.length === 0 || !tokensClientId) {
        toast.error(t("assistant.tokensNotConfigured"))
        return
      }
      if (!overrideUrl && serverTokensSites.length > 1) {
        setShowQuickByok(false)
        setConnectTokensOpen(true)
        return
      }
      try {
        const url = await startTokensConnect({
          tokensUrl: overrideUrl || serverTokensSites[0],
          clientId: tokensClientId,
          returnTo: "/orches",
        })
        await launchTokensAuthorize(url)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [canUseDeviceFlow, serverTokensSites, startTokensDeviceConnect, t, tokensClientId]
  )

  const hasModel =
    Boolean(activeModel) &&
    Boolean(
      activeModel?.source === "tokens"
        ? tokensStatus?.key
        : activeModel?.apiKey ||
            orchesSelectableModels.some(
              (m) =>
                (activeModel?.byokId && m.profileId === activeModel.byokId && m.id === activeModel.model) ||
                (m.baseUrl === activeModel?.baseUrl?.replace(/\/+$/, "") && m.id === activeModel?.model)
            )
    )

  // Map unified Model Gateway models + thinking effort + web search + approval mode into `<Composer>` ConfigOptions.
  const orchesConfig = useMemo<ConfigOption[]>(() => {
    const opts: ConfigOption[] = []

    const modelChoices: ConfigOption["options"] = orchesSelectableModels.map((m) => ({
      value: m.key,
      name: m.name,
      description: m.profileKind === "custom" ? m.baseUrl : undefined,
      group: m.profileName,
    }))

    let currentModelVal = ""
    if (activeModel) {
      const matched = orchesSelectableModels.find((m) => {
        if (activeModel.source === "tokens") {
          return m.profileKind === "tokens-anywhere" && m.id === activeModel.model
        }
        return (
          m.profileKind === "custom" &&
          ((activeModel.byokId && m.profileId === activeModel.byokId && m.id === activeModel.model) ||
            (m.baseUrl === activeModel.baseUrl.replace(/\/+$/, "") && m.id === activeModel.model))
        )
      })
      currentModelVal = matched?.key ?? ""
    }

    if (modelChoices.length > 0) {
      opts.push({
        id: "model",
        name: t("assistant.model"),
        category: "model",
        kind: "single",
        current: currentModelVal,
        options: modelChoices,
      })
    }

    // 2. Thinking effort slider (reuses `EffortSlider` inside `ConfigPickers`)
    if (activeModel) {
      opts.push({
        id: "effort",
        name: t("assistant.thinkingEffort"),
        category: "thought_level",
        kind: "single",
        current: activeModel.thinking ?? "medium",
        options: [
          { value: "off", name: t("assistant.thinkingOff") },
          { value: "minimal", name: t("assistant.thinkingMinimal") },
          { value: "low", name: t("assistant.thinkingLow") },
          { value: "medium", name: t("assistant.thinkingMedium") },
          { value: "high", name: t("assistant.thinkingHigh") },
        ],
      })

      // 3. Web search toggle
      opts.push({
        id: "web_search",
        name: t("assistant.webSearch"),
        kind: "toggle",
        current: activeModel.webSearch ? "true" : "false",
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
      })
    }

    // 4. Tool approval mode chip (reuses `ModePicker` on the right of Composer)
    opts.push({
      id: "mode",
      name: t("assistant.approvalMode"),
      category: "mode",
      kind: "single",
      current: approvalMode === "auto" ? "bypass" : approvalMode === "read_only" ? "read" : "ask",
      options: [
        { value: "ask", name: t("assistant.modeAsk"), description: t("assistant.modeAskDesc") },
        { value: "read", name: t("assistant.modeReadOnly"), description: t("assistant.modeReadOnlyDesc") },
        { value: "bypass", name: t("assistant.modeAuto"), description: t("assistant.modeAutoDesc") },
      ],
    })

    return opts
  }, [activeModel, approvalMode, orchesSelectableModels, t])

  const handleOrchesConfig = useCallback(
    (configId: string, value: SelectionValue) => {
      const clampOrchesThinking = (
        reasoning?: string | null
      ): AssistantModelPref["thinking"] | undefined => {
        if (!reasoning) return undefined
        if (reasoning === "xhigh" || reasoning === "max") return "high"
        if (
          reasoning === "off" ||
          reasoning === "minimal" ||
          reasoning === "low" ||
          reasoning === "medium" ||
          reasoning === "high"
        ) {
          return reasoning
        }
        return undefined
      }
      if (configId === "model" && typeof value === "string") {
        const picked = orchesSelectableModels.find((m) => m.key === value)
        if (!picked) return
        const mappedReasoning = clampOrchesThinking(picked.reasoning)
        if (picked.profileKind === "tokens-anywhere") {
          void setActiveModel({
            source: "tokens",
            format: picked.format,
            baseUrl: picked.baseUrl,
            model: picked.id,
            modelName: picked.name,
            thinking:
              mappedReasoning ??
              tokensModelConfigs[picked.id]?.thinking ??
              defaultThinkingForModel(picked.id),
            webSearch: activeModel?.webSearch ?? false,
          })
        } else {
          void setActiveModel({
            source: "byok",
            byokId: picked.profileId,
            format: picked.format,
            baseUrl: picked.baseUrl,
            model: picked.id,
            modelName: picked.name,
            apiKey: picked.apiKey,
            thinking: mappedReasoning ?? activeModel?.thinking ?? "medium",
            webSearch: activeModel?.webSearch ?? false,
          })
        }
        clearDraftError()
        return
      }
      if (configId === "effort" && typeof value === "string" && activeModel) {
        const nextThinking = value as AssistantModelPref["thinking"]
        if (activeModel.source === "tokens") {
          void updateTokensModelConfig(activeModel.model, { thinking: nextThinking })
        } else {
          void setActiveModel({
            ...activeModel,
            thinking: nextThinking,
          })
        }
        return
      }
      if (configId === "web_search" && activeModel) {
        const on = value === true || value === "true"
        void setActiveModel({ ...activeModel, webSearch: on })
        return
      }
      if (configId === "mode" && typeof value === "string") {
        const next: AssistantApprovalMode =
          value === "bypass" ? "auto" : value === "read" ? "read_only" : "ask"
        void setApprovalMode(next)
      }
    },
    [
      activeModel,
      clearDraftError,
      orchesSelectableModels,
      setActiveModel,
      setApprovalMode,
      tokensModelConfigs,
      updateTokensModelConfig,
    ]
  )

  // Composer draft restoration on failed/aborted draft turn or rewind
  const [inject, setInject] = useState<{ text: string; nonce: number } | null>(null)
  const injectInput = useCallback((text: string) => {
    setInject((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])

  const handleSubmit = useCallback(
    (text: string): boolean | Promise<boolean> => {
      const trimmed = text.trim()
      if (!trimmed) return false
      const currentDraftKey = effectiveId ? `orches:${effectiveId}` : "orches:new"
      let accepted = false
      const turnPromise = sendMessage(trimmed, {
        conversationId: effectiveId,
        onAccepted: () => {
          accepted = true
          // Clear draft storage synchronously before switching from empty state to active thread so
          // a newly mounted `<Composer>` never reads the just-sent prompt back out of localStorage.
          writeDraft(currentDraftKey, "")
        },
        onPromoted: (promotedId) => {
          // Carry any panel open/width adjustments made on the new draft over to the promoted conversation.
          const draftOpen = readStoredPanelOpen(PANEL_OPEN_KEY_PREFIX)
          if (draftOpen !== null) {
            writeStoredPanelOpen(`${PANEL_OPEN_KEY_PREFIX}:${promotedId}`, draftOpen)
            writeStoredPanelOpen(PANEL_OPEN_KEY_PREFIX, null)
          }
          const draftWidth = readStoredPanelWidth(PANEL_WIDTH_KEY_PREFIX)
          if (draftWidth !== null) {
            writeStoredPanelWidth(`${PANEL_WIDTH_KEY_PREFIX}:${promotedId}`, draftWidth)
            writeStoredPanelWidth(PANEL_WIDTH_KEY_PREFIX, null)
          }
          const href = `/orches/${encodeURIComponent(promotedId)}`
          if (isSheet) {
            onClose?.()
            router.push(href)
          } else {
            router.replace(href)
          }
        },
      })

      if (accepted) {
        void turnPromise
          .then((res) => {
            if ("restoredInput" in res && res.restoredInput) {
              injectInput(res.restoredInput)
            }
          })
          .catch((err) => {
            toast.error(err instanceof Error ? err.message : String(err))
          })
        return true
      }

      return turnPromise
        .then((res) => {
          if (res.outcome === "error" && "error" in res && res.error) {
            toast.error(res.error)
          }
          return false
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err))
          return false
        })
    },
    [effectiveId, injectInput, isSheet, onClose, router, sendMessage]
  )

  const handleStop = useCallback(() => {
    stopRun(effectiveId)
  }, [effectiveId, stopRun])

  // Standard `TimelineState` for mature `<Thread>` & `<ApprovalDock>`
  const timelineState = useMemo(
    () =>
      buildOrchesTimelineState({
        messages: conversation?.messages ?? [],
        run,
        labels: {
          allow: t("assistant.toolApprove"),
          deny: t("assistant.toolDeny"),
        },
      }),
    [conversation?.messages, run, t]
  )

  const connections = useMemo(
    () => readConversationConnections(conversation?.settings),
    [conversation?.settings]
  )

  const copyText = useCallback(
    (text: string) => {
      void navigator.clipboard.writeText(text).then(
        () => toast.success(t("common.copied")),
        () => toast.error(t("common.copyFailed"))
      )
    },
    [t]
  )

  const threadEnv = useMemo<ThreadEnv>(
    () => ({
      me: activeAccount?.user.display_name ?? "",
      approvals: "host",
      reduceMotion: false,
      imageSrc: () => "",
      answer: (requestId, optionId) => {
        answerToolConfirm(optionId === "allow", effectiveId, requestId, run?.runId)
      },
      copy: copyText,
      open: (target) => {
        if (target.kind === "app_route") {
          onClose?.()
          navigateAppRoute(target.route)
        } else if (target.kind === "drive") {
          onClose?.()
          router.push(driveRefHref(target.ref))
        } else if (target.kind === "file") {
          openPanelFile(target.path)
        } else if (target.kind === "url" && /^https?:/i.test(target.url)) {
          const bridge = getDesktopBridge()
          if (bridge) void bridge.openExternal(target.url)
          else window.open(target.url, "_blank", "noopener,noreferrer")
        }
      },
      canOpenMention: (mention) => mention.kind === "session" || mention.kind === "device",
      openMention: (mention) => {
        if (mention.kind === "session") {
          router.push(`/sessions/${encodeURIComponent(mention.deviceId)}/${encodeURIComponent(mention.sessionId)}`)
        } else if (mention.kind === "device") {
          router.push(`/devices/${encodeURIComponent(mention.deviceId)}`)
        }
      },
      regenerate:
        conversation && !isRunning
          ? () => {
              void retryLastTurn(conversation.id)
            }
          : undefined,
      rewind:
        conversation && !isRunning
          ? (messageId) => {
              const m = /^u-(\d+)$/.exec(messageId)
              if (!m) return
              const idx = Number(m[1])
              void rewindBeforeMessage(conversation.id, idx).then((restored) => {
                if (restored === null) return
                if (!conversations.some((c) => c.id === conversation.id) || idx === 0) {
                  if (restored) writeDraft("orches:new", restored)
                  router.push("/orches")
                  return
                }
                if (restored) injectInput(restored)
              })
            }
          : undefined,
    }),
    [
      activeAccount?.user.display_name,
      answerToolConfirm,
      conversation,
      conversations,
      copyText,
      effectiveId,
      injectInput,
      isRunning,
      navigateAppRoute,
      onClose,
      openPanelFile,
      retryLastTurn,
      rewindBeforeMessage,
      router,
      run?.runId,
    ]
  )

  // Slash commands inside `<Composer>`
  const commands = useMemo<ComposerCommand[]>(() => {
    const list: ComposerCommand[] = [
      {
        name: "new",
        description: t("assistant.cmdNew"),
        run: async () => {
          await startNewConversation()
          router.push("/orches")
        },
      },
      {
        name: "settings",
        description: t("assistant.cmdSettings"),
        run: () => openSettings("orches"),
      },
    ]
    if (conversation) {
      list.push({
        name: "rename",
        description: t("composer.cmdRename"),
        run: async (arg) => {
          if (arg) await renameConversation(conversation.id, arg)
          else startRename()
        },
      })
    }
    if (activeAccount) {
      list.push({
        name: "sync",
        description: t("assistant.cmdSync"),
        run: () => syncNow(),
      })
    }
    if (isRunning) {
      list.push({
        name: "stop",
        description: t("composer.cmdStop"),
        run: handleStop,
      })
    }
    return list
  }, [activeAccount, conversation, handleStop, isRunning, openSettings, renameConversation, router, startNewConversation, startRename, syncNow, t])

  const exportJson = useCallback(() => {
    if (!conversation) return
    const blob = new Blob([JSON.stringify(conversation, null, 2)], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${conversation.id}.json`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [conversation])

  const desktopBridge = getDesktopBridge()
  const desktopStatus = desktopState?.status ?? null
  const isSignedIn = Boolean(activeAccount || desktopStatus?.logged_in)
  const showLocalMcpRow = Boolean(!isSignedIn && desktopBridge && desktopStatus)
  const localMcpDeviceEnabled = isLocalMcpAvailable(desktopStatus)
  const localMcpOrchesEnabled = isOrchesLocalMcpEnabled(preferences, desktopStatus, isSignedIn)
  const localMcpDeviceName = desktopStatus?.device_name || t("desktop.thisComputer")

  const enabledMcps = useMemo(
    () => preferences.assistantMcpServers.filter((s) => s.enabled),
    [preferences.assistantMcpServers]
  )
  const enabledMcpCount = enabledMcps.length + (localMcpOrchesEnabled ? 1 : 0)

  const toggleLocalMcp = useCallback(
    async (enabled: boolean) => {
      try {
        if (enabled && desktopBridge && !localMcpDeviceEnabled) {
          if (desktopBridge.auth.setMcpPolicy) {
            await desktopBridge.auth.setMcpPolicy({ allowLocalMcp: true })
          } else {
            await desktopBridge.auth.setMcp(true)
          }
          await refreshDesktopState()
        }
        await updatePreferences({ assistantLocalMcpEnabled: enabled })
        resetMcpSessions()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [desktopBridge, localMcpDeviceEnabled, refreshDesktopState, updatePreferences]
  )

  const toggleMcp = useCallback(
    (id: string, enabled: boolean) => {
      void updatePreferences({
        assistantMcpServers: preferences.assistantMcpServers.map((s) =>
          s.id === id ? { ...s, enabled } : s
        ),
      })
    },
    [preferences.assistantMcpServers, updatePreferences]
  )

  const pendingApprovals = timelineState.control?.pending ?? []
  const isErrorState = !isRunning && timelineState.control?.state === "error"
  const offlineLocal = !activeAccount

  const orchesCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    const list: StatusCapsuleItem[] = []
    if (tokensError && !tokensDeviceFlow) {
      list.push({
        id: "orches-tokens-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.tokensError"),
        technicalDetail: tokensError.message,
        action:
          tokensError.isAuthError && canConnectTokens
            ? {
                label: t("assistant.tokensReconnect"),
                onClick: () => void handleConnectTokens(tokensStatus?.tokens_url || undefined),
              }
            : {
                label: t("wb.retry"),
                onClick: () => void refreshTokens(),
              },
      })
    }
    if (draftError) {
      list.push({
        id: "orches-draft-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.sendFailed"),
        technicalDetail: draftError,
        action: {
          label: t("assistant.configureModel"),
          onClick: () => openSettings("orches"),
        },
        secondaryAction: {
          label: t("statusCapsule.dismiss"),
          onClick: clearDraftError,
        },
      })
    }
    return list
  }, [
    canConnectTokens,
    clearDraftError,
    draftError,
    handleConnectTokens,
    openSettings,
    refreshTokens,
    t,
    tokensDeviceFlow,
    tokensError,
    tokensStatus?.tokens_url,
  ])

  const hasOuterStatusScope = useStatusCapsuleNotice(
    isSheet ? "orches-sheet-noop" : "orches-workspace",
    isSheet ? [] : orchesCapsuleItems,
    75
  )
  const showFloatingOrchesErrors = isSheet || hasOuterStatusScope

  const sidePanelEl = (
    <OrchesSidePanel
      conversationId={conversation?.id ?? null}
      connections={connections}
      tabs={panelTabs}
      activeId={panelActiveId}
      onActivate={setPanelActiveId}
      onCloseTab={closePanelTab}
      onCloseTabs={closePanelTabs}
      onNewTab={addBlankPanelTab}
      onOpenView={openPanelView}
      onOpenFile={openPanelFile}
      onClose={() => setPanelOpen(false)}
      clearWinTitlebar={!isMobile}
      className="h-full"
    />
  )

  return (
    <>
      <div ref={rowRef} className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          data-soft-edge-scroll-scope=""
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {/* Locked E2EE banner in normal flow below the overlay header so it never overlaps messages or heading */}
          {encryptionEnabled && !encryptionUnlocked && (
            <div
              className={cn(
                "z-10 mx-auto w-full max-w-3xl shrink-0 px-4 pb-2 sm:px-6",
                isSheet ? "pt-14" : "pt-[calc(3.75rem+env(safe-area-inset-top,0px))]"
              )}
            >
              <form
                onSubmit={handleUnlock}
                className="flex flex-wrap items-center gap-2 rounded-2xl bg-card px-4 py-2.5"
              >
                <LockIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                  {t("assistant.e2eeLockedBanner")}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-48">
                    <PasswordInput
                      autoComplete="current-password"
                      value={unlockPass}
                      onChange={(e) => setUnlockPass(e.target.value)}
                      placeholder={t("signIn.passwordPlaceholder")}
                      showLabel={t("common.showPassword")}
                      hideLabel={t("common.hidePassword")}
                      className="h-8 text-sm"
                    />
                  </div>
                  <Button type="submit" size="sm" disabled={!unlockPass || unlocking}>
                    {unlocking ? t("common.loading") : t("assistant.e2eeUnlock")}
                  </Button>
                </div>
              </form>
            </div>
          )}

          {/* Missing conversation route fallback (wait for initial IndexedDB hydration first) */}
          {mode === "conversation" && !conversation && !assistantHydrated ? (
            <div className="flex flex-1 items-center justify-center gap-2 pt-14 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          ) : mode === "conversation" && !conversation ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 pt-14 pb-14 text-center">
              <OrchesIcon className="size-8 stroke-[1.5] text-muted-foreground" />
              <h2 className="mt-4 text-base font-semibold text-foreground">{t("assistant.notFoundTitle")}</h2>
              <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
                {t("assistant.notFoundDesc")}
              </p>
              <Button size="sm" className="mt-5" onClick={() => router.push("/orches")}>
                {t("assistant.backToOrches")}
              </Button>
            </div>
          ) : !showThread ? (
            /* ── Centered Draft Launcher (`/orches`), aligned with `NewConversation` ── */
            <div
              data-soft-edge-scroller=""
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges]",
                encryptionEnabled && !encryptionUnlocked
                  ? "pt-2"
                  : isSheet
                    ? "pt-12 md:pt-14"
                    : "pt-[calc(3.5rem+env(safe-area-inset-top,0px))]"
              )}
            >
              <div
                className={cn(
                  "mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-4 sm:px-6",
                  isSheet ? "gap-4 py-4" : "gap-6 py-10"
                )}
              >
                <div className="space-y-1.5 text-center">
                  <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">
                    {t("assistant.launcherTitle")}
                  </h1>
                  <p className="text-sm text-muted-foreground">{t("assistant.launcherSubtitle")}</p>
                </div>

                {/* Context chips: MCP tools & Workspace files */}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Popover>
                    <PopoverTrigger render={<Button variant="outline" className={CHIP} />}>
                      <PlugIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {enabledMcpCount > 0
                          ? t("assistant.toolsChipCount", { count: enabledMcpCount })
                          : t("assistant.toolsChipNone")}
                      </span>
                      <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
                    </PopoverTrigger>
                    <PopoverContent align="center" className="w-80 space-y-3 p-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-muted-foreground">{t("assistant.mcpTitle")}</span>
                        <button
                          type="button"
                          onClick={() => openSettings(activeAccount ? "providers" : "orches")}
                          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                        >
                          {t("assistant.toolsManage")}
                        </button>
                      </div>
                      {!showLocalMcpRow && preferences.assistantMcpServers.length === 0 ? (
                        <p className="py-2 text-xs leading-relaxed text-muted-foreground">
                          {t("assistant.mcpDesc")}
                        </p>
                      ) : (
                        <ul className="divide-y divide-border/60">
                          {showLocalMcpRow && (
                            <li className="flex items-center justify-between gap-2 py-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <p className="truncate text-sm text-foreground">{localMcpDeviceName}</p>
                                  <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                    {t("assistant.localMcpBadge")}
                                  </span>
                                </div>
                                <p className="truncate font-mono text-xs text-muted-foreground">
                                  {localMcpDeviceEnabled && desktopStatus?.mcp_url
                                    ? desktopStatus.mcp_url
                                    : t("assistant.localMcpDeviceDisabled")}
                                </p>
                              </div>
                              <Switch
                                checked={localMcpOrchesEnabled}
                                onCheckedChange={(checked) => void toggleLocalMcp(Boolean(checked))}
                              />
                            </li>
                          )}
                          {preferences.assistantMcpServers.map((srv) => (
                            <li key={srv.id} className="flex items-center justify-between gap-2 py-2">
                              <div className="min-w-0">
                                <p className="truncate text-sm text-foreground">{srv.name}</p>
                                <p className="truncate font-mono text-xs text-muted-foreground">{srv.url}</p>
                              </div>
                              <Switch
                                checked={srv.enabled}
                                onCheckedChange={(checked) => toggleMcp(srv.id, Boolean(checked))}
                              />
                            </li>
                          ))}
                        </ul>
                      )}
                    </PopoverContent>
                  </Popover>

                  {isSheet ? (
                    <Popover>
                      <PopoverTrigger render={<Button variant="outline" className={CHIP} />}>
                        <FilesIcon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="truncate">{t("assistant.workspaceChip", { count: vfsFiles.length })}</span>
                        <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
                      </PopoverTrigger>
                      <PopoverContent align="center" className="w-72 space-y-2.5 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-muted-foreground">{t("assistant.panelFiles")}</span>
                          <button
                            type="button"
                            onClick={() => {
                              onClose?.()
                              router.push("/orches")
                            }}
                            className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                          >
                            {t("shell.openOrchesFullPage")}
                          </button>
                        </div>
                        {vfsFiles.length === 0 ? (
                          <p className="py-1.5 text-xs text-muted-foreground">{t("assistant.vfsEmpty")}</p>
                        ) : (
                          <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto">
                            {vfsFiles.slice(0, 20).map((f) => (
                              <li key={f.path} className="truncate py-1.5 font-mono text-xs text-foreground">
                                {f.path}
                              </li>
                            ))}
                          </ul>
                        )}
                      </PopoverContent>
                    </Popover>
                  ) : (
                    <Button variant="outline" className={CHIP} onClick={() => openPanelView("files")}>
                      <FilesIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{t("assistant.workspaceChip", { count: vfsFiles.length })}</span>
                    </Button>
                  )}

                  {!isSheet && connections.length > 0 && (
                    <Button variant="outline" className={CHIP} onClick={() => openPanelView("connections")}>
                      <Link2Icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate tabular-nums">
                        {t("assistant.panelConnections")} · {connections.length}
                      </span>
                    </Button>
                  )}
                </div>

                {/* Tokens auth error banner (fallback only when no floating capsule host is mounted) */}
                {!showFloatingOrchesErrors && tokensError && !tokensDeviceFlow && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-card px-4 py-3 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2 text-destructive">
                      <AlertCircleIcon className="size-4 shrink-0" />
                      <span className="break-words">
                        {t("assistant.tokensErrorBanner", { message: tokensError.message })}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {tokensError.isAuthError && canConnectTokens ? (
                        <Button
                          size="xs"
                          onClick={() => void handleConnectTokens(tokensStatus?.tokens_url || undefined)}
                        >
                          {t("assistant.tokensReconnect")}
                        </Button>
                      ) : (
                        <Button variant="outline" size="xs" onClick={() => void refreshTokens()}>
                          {t("wb.retry")}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Inline quick-connect card when no model is configured yet */}
                {!hasModel && (
                  <div className="space-y-4 rounded-card bg-card p-5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-medium text-foreground">{t("assistant.noModelTitle")}</p>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {canConnectTokens ? t("assistant.noModelDesc") : t("assistant.byokDesc")}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {canConnectTokens && (
                          <Button size="sm" onClick={() => void handleConnectTokens()}>
                            <KeyRoundIcon className="size-3.5" />
                            {t("assistant.connectTokens")}
                          </Button>
                        )}
                        <Button
                          variant={showQuickByok ? "ghost" : canConnectTokens ? "outline" : "default"}
                          size="sm"
                          onClick={() => setShowQuickByok((v) => !v)}
                        >
                          {showQuickByok ? t("assistant.quickSetupCancel") : t("assistant.quickSetupByok")}
                        </Button>
                      </div>
                    </div>

                    {showQuickByok && (
                      <form onSubmit={handleQuickSaveByok} className="space-y-3 border-t border-border/60 pt-4">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Field label={t("assistant.protocol")}>
                            <DropdownSelect
                              value={quickFormat}
                              options={FORMAT_OPTIONS}
                              onChange={setQuickFormat}
                              label={t("assistant.protocol")}
                            />
                          </Field>
                          <Field label={t("assistant.byokName")}>
                            <Input
                              value={quickName}
                              onChange={(e) => setQuickName(e.target.value)}
                              placeholder={t("assistant.byokNamePlaceholder")}
                            />
                          </Field>
                          <Field label={t("assistant.modelId")}>
                            <Input
                              value={quickModel}
                              onChange={(e) => setQuickModel(e.target.value)}
                              placeholder="claude-sonnet-4-5 / gpt-4.1"
                            />
                          </Field>
                          <Field label={t("assistant.baseUrl")}>
                            <Input
                              value={quickBaseUrl}
                              onChange={(e) => setQuickBaseUrl(e.target.value)}
                              placeholder="https://api.example.com/v1"
                            />
                          </Field>
                        </div>
                        <Field label={t("assistant.apiKey")}>
                          <PasswordInput
                            value={quickApiKey}
                            onChange={(e) => setQuickApiKey(e.target.value)}
                            placeholder="sk-..."
                            showLabel={t("common.showPassword")}
                            hideLabel={t("common.hidePassword")}
                          />
                        </Field>
                        <div className="flex justify-end gap-2">
                          <Button type="button" variant="ghost" size="sm" onClick={() => setShowQuickByok(false)}>
                            {t("common.cancel")}
                          </Button>
                          <Button type="submit" size="sm">
                            {t("common.save")}
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                )}

                {/* Draft first-turn failure notice (fallback only when no floating capsule host is mounted) */}
                {!showFloatingOrchesErrors && draftError && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center gap-2 rounded-2xl bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
                  >
                    <AlertCircleIcon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 break-words">{draftError}</span>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-destructive hover:text-destructive"
                      onClick={() => openSettings(activeAccount ? "providers" : "orches")}
                    >
                      {t("assistant.configureModel")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("common.close")}
                      onClick={clearDraftError}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  </div>
                )}

                {/* Centered mature `<Composer>` */}
                <Composer
                  agent="Orches"
                  config={orchesConfig}
                  onConfig={handleOrchesConfig}
                  running={false}
                  steer="none"
                  disabled={!hasModel}
                  placeholder={t("assistant.placeholder")}
                  draftKey="orches:new"
                  inject={inject}
                  commands={commands}
                  canAttachImage={false}
                  canAttachFile={false}
                  canQueue={false}
                  autoFocus={hasModel}
                  mentionContext={{ isOrchesAssistant: true }}
                  onSubmit={(text) => handleSubmit(text)}
                />
              </div>
            </div>
          ) : (
            /* ── Active Conversation Thread (`/orches/[id]` or live draft first turn) ── */
            <>
              <ScrollRootContext.Provider value={getScrollRoot}>
                <ThreadEnvContext.Provider value={threadEnv}>
                  <MessageScroller className="min-h-0 flex-1">
                    <MessageScrollerViewport
                      ref={viewportRef}
                      data-soft-edge-scroller=""
                      className={cn(
                        "px-4 sm:px-6",
                        isSheet
                          ? "scroll-pt-18 pt-18"
                          : "scroll-pt-[calc(4.5rem+env(safe-area-inset-top,0px))] pt-[calc(4.5rem+env(safe-area-inset-top,0px))]"
                      )}
                    >
                      <MessageScrollerContent className="mx-auto w-full max-w-3xl pb-[calc(var(--composer-h,0px)+4.5rem)]">
                        <Thread
                          state={timelineState}
                          Item={WebThreadItem}
                          showQueued={false}
                          detail={prefs.detail ?? "normal"}
                        />
                      </MessageScrollerContent>
                    </MessageScrollerViewport>
                    <MessageScrollerButton direction="end" className="bottom-[calc(var(--composer-h,0px)+1rem)]" />
                  </MessageScroller>
                </ThreadEnvContext.Provider>
              </ScrollRootContext.Provider>

              {/* Floating frosted bottom dock matching `sessions/[deviceId]/[sessionId]` */}
              <div
                ref={composerRef}
                className="pointer-events-none absolute inset-x-0 bottom-0 z-10 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-6 sm:pb-[max(1rem,env(safe-area-inset-bottom,0px))]"
              >
                <ProgressiveBlur direction="bottom" />
                <div className="pointer-events-auto relative mx-auto w-full max-w-3xl">
                  {syncError && !offlineLocal && (
                    <div className="mb-2 flex items-center gap-2 rounded-xl bg-surface-raised py-1 pr-1 pl-3.5 text-xs">
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">
                        {t("assistant.syncErrorHint", { message: syncError })}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 rounded-full px-2.5 text-xs"
                        disabled={syncing}
                        onClick={() => void syncNow()}
                      >
                        <RefreshCwIcon className={cn("size-3.5", syncing && "animate-spin")} />
                        {t("wb.retry")}
                      </Button>
                    </div>
                  )}

                  {isErrorState && conversation && (
                    <div className="mb-2 flex items-center justify-end gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="bg-card"
                        onClick={() => void retryLastTurn(conversation.id)}
                      >
                        <RefreshCwIcon className="size-3.5" />
                        {t("assistant.retryLast")}
                      </Button>
                    </div>
                  )}

                  {pendingApprovals.some((p) => p.blocking !== false) ? (
                    <ApprovalDock
                      pending={pendingApprovals}
                      messages={timelineState.messages}
                      agent="Orches"
                      onAnswer={async (requestId, optionId) => {
                        answerToolConfirm(optionId === "allow", effectiveId, requestId, run?.runId)
                      }}
                    />
                  ) : (
                    <>
                      <ApprovalDock
                        pending={pendingApprovals}
                        messages={timelineState.messages}
                        agent="Orches"
                        className="mb-2"
                        onAnswer={async (requestId, optionId) => {
                          answerToolConfirm(optionId === "allow", effectiveId, requestId, run?.runId)
                        }}
                      />
                      <Composer
                        agent="Orches"
                        config={orchesConfig}
                        onConfig={handleOrchesConfig}
                        running={isRunning}
                        steer="none"
                        disabled={!hasModel}
                        placeholder={t("assistant.placeholder")}
                        draftKey={effectiveId ? `orches:${effectiveId}` : "orches:new"}
                        inject={inject}
                        commands={commands}
                        canAttachImage={false}
                        canAttachFile={false}
                        canQueue={false}
                        mentionContext={{ isOrchesAssistant: true }}
                        onSubmit={(text) => handleSubmit(text)}
                        onStop={handleStop}
                      />
                    </>
                  )}
                </div>
              </div>
            </>
          )}

          {/* Render the overlaid drag header after MessageScroller so scrolled content never masks -webkit-app-region: drag in Electron. */}
          <header
            data-slot="orches-header"
            className={cn(
              "absolute inset-x-0 top-0 z-20",
              !isSheet && "pt-[env(safe-area-inset-top,0px)] max-md:touch-none"
            )}
          >
            <ProgressiveBlur
              direction="top"
              barHeight={isSheet && isMobile ? 48 : 56}
              variant={isSheet ? "compact" : "regular"}
              layers={isSheet ? 2 : 3}
              safeArea={!isSheet}
            />
            <div
              className={cn(
                "relative flex items-center gap-2 px-3 sm:px-4",
                isSheet ? "h-12 md:h-14" : "desktop-drag h-14",
                !isSheet && !(panelOpen && panelDocked && !isMobile) && "desktop-win-header-end",
                !isSheet && (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
              )}
            >
              {!isSheet && <SidebarReopen />}
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <OrchesIcon className="ml-1 size-4 shrink-0 text-foreground" />
                {conversation ? (
                  editingTitle !== null ? (
                    <input
                      autoFocus
                      value={editingTitle}
                      aria-label={t("conv.renameTitle")}
                      placeholder={t("conv.renamePlaceholder")}
                      onFocus={() => {
                        renameDoneRef.current = false
                      }}
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === "Enter") {
                          e.preventDefault()
                          void commitRename()
                        } else if (e.key === "Escape") {
                          e.preventDefault()
                          cancelRename()
                        }
                      }}
                      className="h-8 max-w-md min-w-0 flex-1 rounded-full border border-input bg-popover/85 px-3 text-sm font-medium text-foreground shadow-xs backdrop-blur-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                    />
                  ) : (
                    <span
                      onContextMenu={(e) =>
                        openContextMenu(e, [
                          {
                            id: "rename",
                            label: t("conv.rename"),
                            icon: "pencil",
                            onSelect: startRename,
                          },
                          !offlineLocal
                            ? {
                                id: "sync",
                                label: t("assistant.syncNow"),
                                icon: "refresh",
                                disabled: syncing,
                                onSelect: () => void syncNow(),
                              }
                            : null,
                          {
                            id: "copy-id",
                            label: t("conv.copyId"),
                            icon: "copy",
                            onSelect: () =>
                              void navigator.clipboard
                                ?.writeText(conversation.id)
                                .then(() => toast.success(t("common.copied")))
                                .catch(() => toast.error(t("common.copyFailed"))),
                          },
                          {
                            id: "export-json",
                            label: t("conv.exportJson"),
                            icon: "download",
                            onSelect: exportJson,
                          },
                          {
                            id: "configure-model",
                            label: t("assistant.configureModel"),
                            icon: "settings",
                            onSelect: () => openSettings("orches"),
                          },
                          { type: "separator" },
                          {
                            id: "delete",
                            label: t("conv.delete"),
                            icon: "trash",
                            destructive: true,
                            onSelect: () => setDeleteOpen(true),
                          },
                        ])
                      }
                      className="max-w-md min-w-0 shrink truncate pl-0.5 text-sm font-medium text-foreground select-none"
                    >
                      {conversation.title || t("wb.untitled")}
                    </span>
                  )
                ) : (
                  <span className="truncate px-1 text-sm font-medium text-foreground">{t("assistant.title")}</span>
                )}

                {isRunning && <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
                {isErrorState && (
                  <Badge variant="destructive" className="shrink-0">
                    {t("sessions.stateError")}
                  </Badge>
                )}
                {pendingApprovals.length > 0 && (
                  <Badge variant="warning" className="shrink-0">
                    {t("conv.pendingCount", { count: pendingApprovals.length })}
                  </Badge>
                )}
                {encryptionEnabled && (
                  <Badge variant="secondary" className="shrink-0 gap-1 text-xs text-muted-foreground">
                    <LockIcon className="size-3" />
                    {encryptionUnlocked ? t("assistant.vfsEncrypted") : t("assistant.e2eeLockedBadge")}
                  </Badge>
                )}
                {offlineLocal && (
                  <span className="hidden truncate text-xs text-muted-foreground md:inline">
                    {t("assistant.offlineLocalOnly")}
                  </span>
                )}
              </div>

              <GlassPillGroup aria-label={t("conv.more")}>
                {!isSheet && conversation && (
                  <Tooltip hideOnWindowsDesktop>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("assistant.newChat")}
                          onClick={async () => {
                            await startNewConversation()
                            router.push("/orches")
                          }}
                        />
                      }
                    >
                      <PlusIcon className="size-4" />
                    </TooltipTrigger>
                    <TooltipContent>{t("assistant.newChat")}</TooltipContent>
                  </Tooltip>
                )}

                {isSheet ? (
                  <Tooltip hideOnWindowsDesktop>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("shell.openOrchesFullPage")}
                          onClick={() => {
                            onClose?.()
                            router.push(conversation ? `/orches/${encodeURIComponent(conversation.id)}` : "/orches")
                          }}
                        />
                      }
                    >
                      <Maximize2Icon className="size-4" />
                    </TooltipTrigger>
                    <TooltipContent>{t("shell.openOrchesFullPage")}</TooltipContent>
                  </Tooltip>
                ) : (
                  <Tooltip hideOnWindowsDesktop>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("conv.togglePanel")}
                          aria-pressed={panelOpen}
                          onClick={() => setPanelOpen(!panelOpen)}
                        />
                      }
                    >
                      {isMobile ? <PanelBottomIcon className="size-4" /> : <PanelRightIcon className="size-4" />}
                    </TooltipTrigger>
                    <TooltipContent>{t("conv.togglePanel")}</TooltipContent>
                  </Tooltip>
                )}

                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={<Button variant="ghost" size="icon-sm" aria-label={t("conv.more")} />}
                  >
                    <EllipsisIcon className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-auto min-w-56">
                    {conversation && (
                      <DropdownMenuItem onClick={startRename}>
                        <PencilIcon />
                        {t("conv.rename")}
                      </DropdownMenuItem>
                    )}
                    {!offlineLocal && (
                      <DropdownMenuItem disabled={syncing} onClick={() => void syncNow()}>
                        <RefreshCwIcon className={cn(syncing && "animate-spin")} />
                        {t("assistant.syncNow")}
                      </DropdownMenuItem>
                    )}
                    {conversation && (
                      <DropdownMenuItem onClick={exportJson}>
                        <DownloadIcon />
                        {t("conv.exportJson")}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={() => openSettings("orches")}>
                      <SlidersHorizontalIcon />
                      {t("assistant.configureModel")}
                    </DropdownMenuItem>
                    {conversation && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => setDeleteOpen(true)}>
                          <Trash2Icon />
                          {t("conv.delete")}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>

                {isSheet && onClose && (
                  <Tooltip hideOnWindowsDesktop>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("common.close")}
                          onClick={onClose}
                        />
                      }
                    >
                      <XIcon className="size-4" />
                    </TooltipTrigger>
                    <TooltipContent>{t("common.close")}</TooltipContent>
                  </Tooltip>
                )}
              </GlassPillGroup>
            </div>
          </header>

          {isSheet && orchesCapsuleItems.length > 0 && (
            <StatusCapsule items={orchesCapsuleItems} className="top-14" />
          )}
        </div>

        {/* Right Side Panel (full page only; docked beside thread when space allows, overlay when narrower, Sheet on phones) */}
        {!isSheet && !isMobile && rowWidth > 0 && (
          <Dock
            open={panelOpen}
            spec={panelWidthSpec}
            cap={panelCap}
            overlay={!panelDocked}
            resizeLabel={t("shell.resizePanel")}
            resizeTitle={t("shell.resizeHint")}
          >
            {sidePanelEl}
          </Dock>
        )}
      </div>

      {!isSheet && isMobile && (
        <MobilePanelSheet open={panelOpen} onOpenChange={setPanelOpen} title={t("conv.togglePanel")}>
          {sidePanelEl}
        </MobilePanelSheet>
      )}

      <TokensConnectDialog open={connectTokensOpen} onOpenChange={setConnectTokensOpen} returnTo="/orches" />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t("assistant.deleteConfirmTitle")}
        description={t("assistant.deleteConfirmDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          if (!conversation) return
          const id = conversation.id
          setDeleteOpen(false)
          await deleteConversation(id)
          router.push("/orches")
        }}
      />
    </>
  )
}
