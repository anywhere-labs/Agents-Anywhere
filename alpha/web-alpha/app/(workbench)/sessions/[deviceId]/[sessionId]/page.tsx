"use client"

// A conversation (client-experience-proposal §2.4). Thread in the middle (Effi Cloud's turn rendering; a tool call that
// waits for approval is only marked there), the waiting approvals stacked as cards and the queued messages above the
// input, the composer at the bottom — centred under a greeting while the conversation is empty, as in ChatGPT / Claude.ai — and the side panel
// (files, changes, terminal, plan): beside the thread when there is room for both, over it when there is not, in a
// bottom sheet on phones; it slides in and out and its left edge is dragged to resize it. Files dropped anywhere on the
// conversation are attached.
// Behaviour follows AA v2 web-next mapped to aa.v3.Sessions: watch (snapshot then live), send with
// delivery auto / queue / steer, answer, set_config, stop, rename, fork, compact, delete, unqueue, steer_queued.
import { useRouter } from "next/navigation"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import type * as React from "react"
import { LaptopIcon, LoaderCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { ApprovalDock } from "@/components/conversation/approval-dock"
import { DropOverlay, useDraftAttachments, useDropZone, useTransferPorts } from "@/components/conversation/attachments"
import { Composer, type ComposerCommand, type Delivery } from "@/components/conversation/composer"
import { ContextMeter } from "@/components/conversation/context-meter"
import { ConversationHeader } from "@/components/conversation/conversation-header"
import { ConversationSkeleton } from "@/components/conversation/conversation-skeleton"
import { ExportContextDialog } from "@/components/conversation/export-context-dialog"
import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { LockedSessionBar, ProviderLockedSessionBar } from "@/components/conversation/locked-session-bar"
import { QueueRows } from "@/components/conversation/queue-rows"
import { RemoteLoopbackDialog, useRemoteLoopbackLink } from "@/components/conversation/remote-loopback-dialog"
import { SidePanel, type PanelTabSpec, type PanelViewKind } from "@/components/conversation/side-panel"
import { ConversationFloatingBottomRow } from "@/components/conversation/todo-pill"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import type { DetailMode } from "@/components/conversation/steps"
import { ScrollRootContext, threadMemory, useWindowTrimmer } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { getDesktopBridge, isDesktopApp, openExternalUrl } from "@/lib/platform/desktop"
import { detectClientAuthorPlatform, isOtherUserMessage, resolveMessageAuthorLabel } from "@/lib/workbench/authors"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import type { SessionLayout, WorkbenchSessionMeta } from "@/lib/generated/device"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  type MessageScrollerHandle,
} from "@/components/ui/message-scroller"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useSidebar } from "@/components/ui/sidebar"
import { DeviceFilePickerDialog } from "@/components/workbench/device-file-picker"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import { MobilePanelSheet } from "@/components/workbench/mobile-panel-sheet"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useBrowserOnline, useForegroundWake } from "@/hooks/use-browser-online"
import { useIsMobile } from "@/hooks/use-mobile"
import { Dock } from "@/components/workbench/dock"
import { useElementWidth } from "@/hooks/use-element-width"
import { usePanelOpen } from "@/hooks/use-panel-open"
import type { PanelWidthSpec } from "@/hooks/use-panel-width"
import { formatCommandInvocationText } from "@/lib/aap/parts"
import {
  isLockedByOtherWriterError,
  isProviderUnavailableError,
  isSessionLockedByOtherWriter,
  isSessionProviderUnavailable,
  LOCKED_SESSION_POLL_INTERVAL_MS,
} from "@/lib/aap/session-lock"
import {
  AapClientError,
  type CommandDescriptor,
  type CommandInvocation,
  type SelectionValue,
} from "@/lib/aap/web-client"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { invalidateDeviceImages, loadDeviceImage, sentPreview } from "@/lib/attachments/previews"
import { withPicks } from "@/lib/workbench/prepared-agent"
import { driveRefHref } from "@/lib/drive/refs"
import { inspectRpcError, isMissingCwdRpcError } from "@/lib/errors/rpc-error"
import { resolveOpenTarget } from "@/lib/file-refs"
import { PairingError } from "@/lib/mesh/pairing"
import { isDesktopLocalTarget } from "@/lib/platform/local-file-actions"
import { jitteredBackoffMs, sleepAbortableWithWake } from "@/lib/platform/network-wake"
import { useRouteParams } from "@/lib/platform/route-params"
import { useWorkbench } from "@/lib/state/workbench-context"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { pushRecentFile } from "@/lib/workbench/recent-files"
import { stashContextHandoff } from "@/lib/workbench/context-handoff"
import { didOlderHistoryAdvance, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { createScrollRestMonitor, type ScrollRestMonitor, type ScrollRestState } from "@/lib/timeline/scroll-settle"
import { TimelineStore, type TimelineState } from "@/lib/timeline/store"
import {
  isSharedDevice,
  type CommandDescriptorView,
  type Control,
  type FilePart,
  type ImagePart,
  type Message,
  type QueuedMessage,
  type Session,
  type ToolPart,
} from "@/lib/types/v3"
import { applyAutoReorderOnSend } from "@/lib/workbench/auto-reorder"
import { conversationTitle } from "@/lib/workbench/title"
import { useDevice, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { useSideQuestionTab } from "@/lib/workbench/use-side-questions"
import { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL, toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  addBrowserTab,
  addFileTab,
  addPanelTab,
  addSubagentTab,
  closePanelTab,
  fromSessionLayout,
  isLocalOnlyPanelKind,
  mergeSessionPanelTabs,
  navigatePanelTab,
  openLocalOnlyTab,
  readCachedSessionPanel,
  resolveActiveAfterRemoteTabs,
  setPanelTabBrowserMeta,
  setPanelTabTerminalId,
  syncedPanelTabs,
  toSessionLayoutTab,
  withLocalOnlyTabs,
  writeCachedSessionPanel,
} from "@/lib/workbench/panel-tabs"
import { canonicalFileTabPathKey, resolveDevicePath } from "@/lib/workbench/tree"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { cn } from "@/lib/utils"
import { signInNeeded, signInText } from "@/lib/workbench/sign-in"
import { agentLabel, deviceHref, isWorktreePath, sessionHref, sessionKey, tildePath } from "@/lib/workbench/tree"

/** A fresh panel tab id: blank tabs and terminal tabs may be opened again and again. */
const newPanelTabId = () => `tab:${randomUuid()}`

const WebThreadItem: ThreadItem = ({ id, anchor, children }) => (
  <MessageScrollerItem data-turn-id={id} scrollAnchor={anchor}>
    {children}
  </MessageScrollerItem>
)

const EMPTY_MESSAGES: Message[] = []
const noopSubscribe = () => () => {}

interface TimelineMeta {
  session: Session | null
  control: Control | null
  has_more: boolean
  loadingOlder: boolean
  noMessages: boolean
  hasMessages: boolean
  lastAssistantId: string | null
}

const EMPTY_TIMELINE_META: TimelineMeta = {
  session: null,
  control: null,
  has_more: false,
  loadingOlder: false,
  noMessages: true,
  hasMessages: false,
  lastAssistantId: null,
}

/**
 * Subscribe only to coarse timeline metadata so `SessionWorkspacePage` (and its Composer, Header, and idle SidePanel)
 * skips re-rendering on every in-flight streaming text/tool chunk.
 */
function useTimelineMeta(store: TimelineStore): TimelineMeta {
  const cacheRef = useRef<{ source: TimelineState | null; meta: TimelineMeta }>({
    source: null,
    meta: EMPTY_TIMELINE_META,
  })
  const getSnapshot = useCallback((): TimelineMeta => {
    const s = store.snapshot()
    if (cacheRef.current.source === s) return cacheRef.current.meta
    let lastAssistantId: string | null = null
    for (let i = s.messages.length - 1; i >= 0; i--) {
      if (s.messages[i].role === "assistant") {
        lastAssistantId = s.messages[i].id
        break
      }
    }
    const prev = cacheRef.current.meta
    const noMessages = s.messages.length === 0 && s.outgoing.length === 0
    const hasMessages = s.messages.length > 0
    const next: TimelineMeta =
      prev.session === s.session &&
      prev.control === s.control &&
      prev.has_more === s.has_more &&
      prev.loadingOlder === s.loadingOlder &&
      prev.noMessages === noMessages &&
      prev.hasMessages === hasMessages &&
      prev.lastAssistantId === lastAssistantId
        ? prev
        : {
            session: s.session,
            control: s.control,
            has_more: s.has_more,
            loadingOlder: s.loadingOlder,
            noMessages,
            hasMessages,
            lastAssistantId,
          }
    cacheRef.current = { source: s, meta: next }
    return next
  }, [store])

  return useSyncExternalStore(store.subscribe, getSnapshot, () => EMPTY_TIMELINE_META)
}

function ConnectedThread({ store, detail }: { store: TimelineStore; detail: DetailMode }) {
  const timeline = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  return <Thread state={timeline} Item={WebThreadItem} showQueued={false} detail={detail} />
}

function ConnectedApprovalDock({
  store,
  ...props
}: Omit<React.ComponentProps<typeof ApprovalDock>, "messages"> & { store: TimelineStore }) {
  const hasPending = props.pending.length > 0
  const messages = useSyncExternalStore(
    hasPending ? store.subscribe : noopSubscribe,
    () => (hasPending ? store.snapshot().messages : EMPTY_MESSAGES),
    () => EMPTY_MESSAGES
  )
  if (!hasPending) return null
  return <ApprovalDock {...props} messages={messages} />
}

function countCompletedFileEdits(messages: readonly Message[], targetPath: string, cwd?: string): number {
  const targetKey = canonicalFileTabPathKey(resolveDevicePath(targetPath, cwd))
  if (!targetKey) return 0
  let count = 0
  for (const m of messages) {
    if (m.role !== "assistant" || !m.done) continue
    const part = m.parts[0]
    if (!part || part.type !== "tool") continue
    const diffs = (part as ToolPart).diffs
    if (!diffs || diffs.length === 0) continue
    for (const d of diffs) {
      if (canonicalFileTabPathKey(resolveDevicePath(d.path, cwd)) === targetKey) {
        count += 1
      }
    }
  }
  return count
}

function ConnectedSidePanel({
  store,
  open,
  ...props
}: Omit<React.ComponentProps<typeof SidePanel>, "messages" | "activeFileEditVersion"> & {
  store: TimelineStore
  open: boolean
}) {
  const activeTab = props.tabs.find((t) => t.id === props.activeId)
  const activeKind = activeTab?.kind
  const activeFilePath = activeKind === "file" ? activeTab?.path : undefined
  const needsMessages = open && (activeKind === "blank" || activeKind === "diff" || activeKind === "subagent")
  const messages = useSyncExternalStore(
    needsMessages ? store.subscribe : noopSubscribe,
    () => (needsMessages ? store.snapshot().messages : EMPTY_MESSAGES),
    () => EMPTY_MESSAGES
  )
  // Primitive counter selector: only triggers a SidePanel re-render when a tool edit touching the active file completes,
  // avoiding re-renders on streaming text deltas.
  const activeFileEditVersion = useSyncExternalStore(
    open && activeFilePath ? store.subscribe : noopSubscribe,
    () => (open && activeFilePath ? countCompletedFileEdits(store.snapshot().messages, activeFilePath, props.cwd) : 0),
    () => 0
  )
  return <SidePanel {...props} messages={messages} activeFileEditVersion={activeFileEditVersion} />
}

function DetailsMessageCount({ store, sessionCount }: { store: TimelineStore; sessionCount?: number }) {
  const count = useSyncExternalStore(
    sessionCount === undefined ? store.subscribe : noopSubscribe,
    () => (sessionCount !== undefined ? sessionCount : store.snapshot().messages.length),
    () => sessionCount ?? 0
  )
  return <>{String(count)}</>
}

const RECONNECT_PILL_DEBOUNCE_MS = 350
const RECONNECTED_FLASH_MS = 1600

function SessionStatusCapsule({
  hasMessages,
  offline,
  reconnecting,
  reconnectAttempt,
  connectError,
  meshConnected,
  meshReconnecting,
  meshReconnectAttempt,
  meshError,
  canNormalFallback,
  loadFailed,
  loadError,
  missingCwd,
  blockingPendingCount,
  onRetry,
  onNormalFallback,
}: {
  hasMessages: boolean
  offline: boolean
  reconnecting: boolean
  reconnectAttempt: number
  connectError: { code: string; message: string; terminal?: boolean } | null
  meshConnected: boolean
  meshReconnecting: boolean
  meshReconnectAttempt: number
  meshError: string | null
  canNormalFallback: boolean
  loadFailed: boolean
  loadError?: string
  missingCwd: string | null
  blockingPendingCount: number
  onRetry: () => void
  onNormalFallback: () => void
}) {
  const { t } = useI18n()
  const browserOnline = useBrowserOnline()
  const { atEnd, scrollToEnd } = useMessageScroller()

  const activeReconnecting = browserOnline && !offline && (reconnecting || meshReconnecting)
  const [showReconnecting, setShowReconnecting] = useState(false)
  useEffect(() => {
    if (!activeReconnecting) {
      const id = window.setTimeout(() => setShowReconnecting(false), 0)
      return () => window.clearTimeout(id)
    }
    const id = window.setTimeout(() => setShowReconnecting(true), RECONNECT_PILL_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [activeReconnecting])

  const wasInterruptedRef = useRef(false)
  const [reconnectedFlash, setReconnectedFlash] = useState(false)
  useEffect(() => {
    const interrupted =
      !browserOnline ||
      reconnecting ||
      meshReconnecting ||
      Boolean(connectError) ||
      Boolean(meshError && !meshConnected)
    if (interrupted) {
      wasInterruptedRef.current = true
      return
    }
    if (wasInterruptedRef.current && !offline) {
      wasInterruptedRef.current = false
      const showTimer = window.setTimeout(() => setReconnectedFlash(true), 0)
      const hideTimer = window.setTimeout(() => setReconnectedFlash(false), RECONNECTED_FLASH_MS)
      return () => {
        window.clearTimeout(showTimer)
        window.clearTimeout(hideTimer)
      }
    }
  }, [browserOnline, connectError, meshConnected, meshError, meshReconnecting, offline, reconnecting])

  const items = useMemo<StatusCapsuleItem[]>(() => {
    const list: StatusCapsuleItem[] = []

    if (!browserOnline) {
      list.push({
        id: "browser-offline",
        tone: "neutral",
        icon: "offline",
        label: t("statusCapsule.networkOffline"),
        detail: t("statusCapsule.networkOfflineDetail"),
      })
    } else if (showReconnecting) {
      const attempt = Math.max(reconnectAttempt, meshReconnectAttempt)
      list.push({
        id: "session-reconnecting",
        tone: "info",
        icon: "reconnecting",
        label: t("statusCapsule.reconnecting"),
        detail:
          attempt > 0
            ? t("statusCapsule.reconnectingAttempt", { attempt })
            : undefined,
        technicalDetail: connectError?.message ?? meshError ?? undefined,
        action: {
          label: t("statusCapsule.retryNow"),
          onClick: onRetry,
        },
      })
    } else if (
      connectError &&
      hasMessages &&
      connectError.code !== "e2e_not_paired" &&
      connectError.code !== "tunnel_revoked"
    ) {
      const isLocallyLocked = connectError.code === "e2e_required_locally"
      list.push({
        id: "session-connect-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.connectionLost"),
        detail: isLocallyLocked
          ? t(isDesktopApp() ? "devices.locallyLockedErrorDesktop" : "devices.locallyLockedError")
          : undefined,
        technicalDetail: isLocallyLocked ? undefined : connectError.message,
        action:
          isLocallyLocked && canNormalFallback
            ? { label: t("devices.normalFallbackAction"), onClick: onNormalFallback }
            : { label: t("statusCapsule.retryNow"), onClick: onRetry },
      })
    } else if (meshError && !meshConnected && !meshReconnecting && hasMessages) {
      list.push({
        id: "session-mesh-error",
        tone: "danger",
        icon: "danger",
        label: t("statusCapsule.serverDisconnected"),
        technicalDetail: meshError,
        action: { label: t("statusCapsule.retryNow"), onClick: onRetry },
      })
    } else if (reconnectedFlash) {
      list.push({
        id: "session-reconnected",
        tone: "success",
        icon: "reconnected",
        label: t("statusCapsule.reconnected"),
      })
    }

    if (!atEnd && blockingPendingCount > 0) {
      list.push({
        id: "pending-approvals",
        tone: "warning",
        icon: "approval",
        label: t("statusCapsule.pendingApprovals", { count: blockingPendingCount }),
        badge: t("statusCapsule.jump"),
        directAction: () => scrollToEnd(true),
      })
    }

    if (loadFailed && hasMessages) {
      list.push({
        id: "load-partial-failed",
        tone: "warning",
        icon: "warning",
        label: t("statusCapsule.loadPartialFailed"),
        detail: t("conv.loadFailedPartial", { error: loadError ?? t("conv.loadFailedUnknown") }),
        action: { label: t("wb.retry"), onClick: onRetry },
      })
    }

    if (offline && hasMessages) {
      list.push({
        id: "device-offline",
        tone: "neutral",
        icon: "offline",
        label: t("statusCapsule.offlineReadOnly"),
        detail: t("conv.offlineReadOnly"),
      })
    }

    if (!offline && missingCwd) {
      const worktree = isWorktreePath(missingCwd)
      list.push({
        id: "missing-cwd",
        tone: "warning",
        icon: "warning",
        label: worktree ? t("statusCapsule.worktreeMissing") : t("statusCapsule.cwdMissing"),
        detail: worktree
          ? t("conv.worktreeMissing", { cwd: tildePath(missingCwd) })
          : t("conv.cwdMissing", { cwd: tildePath(missingCwd) }),
      })
    }

    return list
  }, [
    atEnd,
    blockingPendingCount,
    browserOnline,
    canNormalFallback,
    connectError,
    hasMessages,
    loadError,
    loadFailed,
    meshConnected,
    meshError,
    meshReconnectAttempt,
    meshReconnecting,
    missingCwd,
    offline,
    onNormalFallback,
    onRetry,
    reconnectAttempt,
    reconnectedFlash,
    scrollToEnd,
    showReconnecting,
    t,
  ])

  if (items.length === 0) return null
  return <StatusCapsule items={items} />
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** The side panel's storage prefixes & bounds; both open state and width are remembered per session. */
const PANEL_OPEN_KEY_PREFIX = "aa.conversation.panel.open"
const PANEL_WIDTH_KEY_PREFIX = "aa.conversation.panel.width"
const PANEL_WIDTH_INITIAL = 480
const PANEL_WIDTH_MIN = 320
const PANEL_WIDTH_MAX_FLOOR = 900
const MIN_THREAD = 520

export default function SessionWorkspacePage() {
  const params = useRouteParams<{ deviceId: string; sessionId: string }>("/sessions/[deviceId]/[sessionId]")
  const router = useRouter()
  const { t, locale } = useI18n()
  const { state: sidebarState } = useSidebar()
  const { navigateAppRoute, requestNormalFallbackConfirm } = useWorkbenchUi()
  const {
    ready: workbenchReady,
    devicesLoaded,
    meshConnected,
    meshReconnecting,
    meshReconnectAttempt,
    meshError,
    retryMesh,
    activeAccount,
    clientIdentity,
    sessions,
    deviceProjectsMap,
    ensureDeviceProject,
    reorderDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    isLocalDevice,
    refreshSessions,
    prependLocalSession,
    patchLocalSessionMeta,
  } = useWorkbench()

  const deviceId = params.deviceId ?? ""
  const sessionId = params.sessionId ?? ""
  const { device, tunnelDevice, trust, encrypted, info, tunnelManager } = useDevice(deviceId)
  const activeDeviceIds = useMemo(() => (deviceId ? [deviceId] : []), [deviceId])
  const tempContext = useTemporarySessionContext(activeDeviceIds)
  const paired = Boolean(trust)
  const quota = useDriveQuota()
  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId)

  const summary = useMemo(
    () => sessions.find((s) => s.device_id === deviceId && s.id === sessionId) ?? null,
    [sessions, deviceId, sessionId]
  )

  const [store] = useState(() => new TimelineStore())
  const timelineMeta = useTimelineMeta(store)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null)
  const scrollerActionsRef = useRef<MessageScrollerHandle | null>(null)
  const viewportWidthRoRef = useRef<ResizeObserver | null>(null)
  const setViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node
    setViewportEl((prev) => (prev === node ? prev : node))
    viewportWidthRoRef.current?.disconnect()
    viewportWidthRoRef.current = null
    if (node && typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width
        if (w && w > 0) threadMemory.syncContainerWidth(w)
      })
      ro.observe(node)
      viewportWidthRoRef.current = ro
    }
  }, [])
  useEffect(() => () => {
    viewportWidthRoRef.current?.disconnect()
    viewportWidthRoRef.current = null
  }, [])
  const [connectError, setConnectError] = useState<{ code: string; message: string; terminal?: boolean } | null>(null)
  const [connecting, setConnecting] = useState(true)
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectAttempt, setReconnectAttempt] = useState(0)
  const [retryNonce, setRetryNonce] = useState(0)
  const [imageRefreshEpoch, setImageRefreshEpoch] = useState(0)
  useForegroundWake()
  const [pairOpen, setPairOpen] = useState(false)
  const [reloadingSessionId, setReloadingSessionId] = useState<string | null>(null)
  const reloading = reloadingSessionId === sessionId
  const activeSessionRef = useRef(sessionId)
  const configSeqRef = useRef(0)
  useEffect(() => {
    activeSessionRef.current = sessionId
    configSeqRef.current += 1
  }, [sessionId])
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [exportContextOpen, setExportContextOpen] = useState(false)
  const [deviceFileOpen, setDeviceFileOpen] = useState(false)
  const [inject, setInject] = useState<{ text: string; nonce: number } | null>(null)
  // Rewinding drops a message and everything after it (and the agent's context): asked first. With `content`, the
  // prompt is sent again (regenerate).
  const [rewindTarget, setRewindTarget] = useState<{ id: string; content?: string; filesRestorable?: boolean } | null>(null)
  const [rewindFiles, setRewindFiles] = useState(false)
  const [missingCwdNotice, setMissingCwdNotice] = useState<{ sessionId: string; cwd: string } | null>(null)
  const reportMissingCwd = useCallback(
    (path: string) => {
      if (!path) return
      setMissingCwdNotice((prev) => (prev?.sessionId === sessionId && prev.cwd === path ? prev : { sessionId, cwd: path }))
    },
    [sessionId]
  )

  const getScrollRoot = useCallback(() => viewportRef.current, [])
  useWindowTrimmer(store, getScrollRoot)

  // Live watch over the device tunnel (normal or Noise_IK E2EE). A dropped stream is watched again with backoff (the
  // protocol is snapshot-then-replace, so a re-watch is the whole reconnect); pairing problems stop it.
  // A new conversation starts empty; the device going offline or coming back keeps what is shown (a re-watch is
  // snapshot-then-replace anyway).
  // Reset remembered turn/block heights synchronously in `useLayoutEffect` scoped to the new
  // session so departing turns' unmount snapshots can never pollute the incoming session.
  // Passive cleanup releases memory ONLY if this session still owns `activeScope` (PathKeyed-safe).
  useLayoutEffect(() => {
    threadMemory.reset(`${deviceId}:${sessionId}`)
    return () => {
      store.reset()
    }
  }, [deviceId, sessionId, store])

  useEffect(() => {
    const scope = `${deviceId}:${sessionId}`
    return () => {
      threadMemory.releaseScope(scope)
    }
  }, [deviceId, sessionId])

  useEffect(() => {
    const abort = new AbortController()
    ;(async () => {
      await Promise.resolve()
      if (abort.signal.aborted) return
      setConnectError(null)
      setReconnecting(false)
      setReconnectAttempt(0)
      if (!tunnelManager) {
        setConnecting(true)
        return
      }
      if (!tunnelDevice || tunnelDevice.presence === "offline") {
        setConnecting(false)
        return
      }
      setConnecting(true)
      const HEALTHY_WATCH_RESET_MS = 10_000
      let attempt = 0
      let everConnected = false
      while (!abort.signal.aborted) {
        const streamStartedAt = Date.now()
        try {
          if (attempt > 0 || everConnected) {
            setReconnecting(true)
          }
          let connected = false
          for await (const ev of tunnelManager.watchSession(tunnelDevice, sessionId, abort.signal)) {
            if (abort.signal.aborted) break
            everConnected = true
            if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
              attempt = 0
            }
            if (!connected) {
              connected = true
              setConnecting(false)
              setReconnecting(false)
              setReconnectAttempt(0)
              setConnectError(null)
            }
            store.applyBatched(ev)
          }
          store.flush()
        } catch (err) {
          store.flush()
          if (abort.signal.aborted) return
          setConnecting(false)
          // Pairing, auth, or terminal not-found errors need user action; do not retry forever.
          if (err instanceof PairingError && err.code !== "e2e_handshake_failed") {
            setReconnecting(false)
            setReconnectAttempt(0)
            setConnectError({ code: err.code, message: err.message, terminal: true })
            return
          }
          const rpcInfo = inspectRpcError(err)
          if (
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403 || err.status === 404)) ||
            rpcInfo.code === "not_found" ||
            rpcInfo.code === "permission_denied"
          ) {
            setReconnecting(false)
            setReconnectAttempt(0)
            setConnectError({ code: rpcInfo.code ?? "watch_error", message: errorText(err), terminal: true })
            return
          }
          setConnectError(
            err instanceof PairingError
              ? { code: err.code, message: err.message, terminal: false }
              : { code: "watch_error", message: errorText(err), terminal: false }
          )
        }
        if (abort.signal.aborted) return
        setReconnecting(true)
        if (Date.now() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
          attempt = 0
        }
        attempt++
        setReconnectAttempt(attempt)
        const outcome = await sleepAbortableWithWake(
          jitteredBackoffMs(attempt, 1000, 30_000),
          abort.signal
        )
        if (outcome === "aborted") return
        if (outcome === "woken") {
          attempt = 0
          setReconnectAttempt(0)
        }
      }
    })()
    return () => {
      abort.abort()
      store.cancelBatch()
    }
  }, [paired, retryNonce, sessionId, store, tunnelDevice, tunnelManager])

  const scrollRestMonitorRef = useRef<ScrollRestMonitor | null>(null)
  const [scrollRestState, setScrollRestState] = useState<ScrollRestState>({
    movingOrHeld: false,
    holdingTop: false,
    pointerHeld: false,
  })
  const [revealedFillKey, setRevealedFillKey] = useState<string | null>(null)

  const loadOlder = useCallback(
    async (opts?: { deferUntilRest?: boolean }): Promise<{ ok: boolean; advanced: boolean }> => {
      if (!tunnelManager || !tunnelDevice) return { ok: false, advanced: false }
      const before = store.get()
      if (before.loadingOlder || !before.has_more) return { ok: true, advanced: false }
      try {
        await store.loadOlder(
          (beforeSeq) =>
            tunnelManager.listMessages(tunnelDevice, {
              id: sessionId,
              before_seq: beforeSeq,
              limit: 10,
            }),
          {
            waitBeforeCommit: opts?.deferUntilRest
              ? () => scrollRestMonitorRef.current?.waitUntilRest() ?? Promise.resolve()
              : undefined,
            onBeforeCommit: () => scrollerActionsRef.current?.beginPrepend(),
          }
        )
        const after = store.get()
        return {
          ok: true,
          advanced: didOlderHistoryAdvance(
            { messageCount: before.messages.length, floorSeq: before.floorSeq },
            { messageCount: after.messages.length, floorSeq: after.floorSeq }
          ),
        }
      } catch (err) {
        toast.error(errorText(err))
        return { ok: false, advanced: false }
      } finally {
        scrollerActionsRef.current?.endPrepend()
      }
    },
    [sessionId, store, tunnelDevice, tunnelManager]
  )

  const session = timelineMeta.session
  const control = timelineMeta.control
  const agentId = session?.agent || summary?.agent || ""
  const agentName = agentLabel(agentId, info.status?.runtimes)
  const cwd = session?.cwd || summary?.cwd
  const title = conversationTitle(session?.title, summary?.title) || t("wb.untitled")
  const running = control?.state === "running"
  const offline = device?.presence === "offline"
  const transportReadOnly = !device || offline || Boolean(connectError)
  const lockedByOtherWriter = isSessionLockedByOtherWriter(session?.capabilities)
  const providerUnavailable = isSessionProviderUnavailable(session?.capabilities)
  const readOnly = transportReadOnly || lockedByOtherWriter || providerUnavailable
  const pinned = Boolean(summary?.pinned) || prefs.pins.includes(`${deviceId}:${sessionId}`)

  // Auto-fill the first viewport whenever earlier history exists (`has_more`) but the initial messages do not yet
  // fill > 1 viewport, holding the conversation skeleton until pre-fill settles so the first reveal is full & scrollable.
  const autoFillStateRef = useRef<{ key: string; attempts: number; stopped: boolean; inFlight: boolean }>({
    key: "",
    attempts: 0,
    stopped: false,
    inFlight: false,
  })
  const scheduleAutoFillRef = useRef<(() => void) | null>(null)
  const autoFillKey = `${deviceId}:${sessionId}:${retryNonce}`
  const historyLoading = control?.load?.state === "loading"
  const hasConnectError = Boolean(connectError)
  const preFillingFirstScreen =
    revealedFillKey !== autoFillKey &&
    timelineMeta.hasMessages &&
    timelineMeta.has_more &&
    !connecting &&
    !historyLoading &&
    !offline &&
    !hasConnectError &&
    Boolean(tunnelManager && tunnelDevice)

  // Older pages fetch early as the reader nears the top (180 px), then wait until scroll velocity reaches 0
  // (`scrollend` + release + out of top overscroll) before committing into DOM to prevent bounce/momentum jumps.
  // Lifecycle is bound strictly to `viewportEl` (never recreated on `connecting` / `has_more` / `loadOlder`
  // changes) so mid-scroll state updates never tear down the monitor or emit false idle events.
  const loadOlderRef = useRef(loadOlder)
  loadOlderRef.current = loadOlder
  const preFillingFirstScreenRef = useRef(preFillingFirstScreen)
  preFillingFirstScreenRef.current = preFillingFirstScreen

  useEffect(() => {
    const el = viewportEl
    if (!el) return
    let wasMoving = false
    const syncScrollActive = (next: ScrollRestState) => {
      el.dataset.scrollActive = next.movingOrHeld ? "true" : "false"
      el.dataset.scrollHeld = next.pointerHeld ? "true" : "false"
      if (wasMoving && !next.movingOrHeld) {
        el.dispatchEvent(new Event("aa:scroll-idle"))
      }
      wasMoving = next.movingOrHeld
    }
    const monitor = createScrollRestMonitor(el, {
      onStateChange: (next) => {
        setScrollRestState(next)
        syncScrollActive(next)
      },
    })
    syncScrollActive(monitor.getState())
    scrollRestMonitorRef.current = monitor
    const onScroll = () => {
      if (preFillingFirstScreenRef.current) return
      if (el.scrollTop < 180) void loadOlderRef.current({ deferUntilRest: true })
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      el.removeEventListener("scroll", onScroll)
      monitor.dispose()
      if (scrollRestMonitorRef.current === monitor) scrollRestMonitorRef.current = null
      delete el.dataset.scrollActive
      delete el.dataset.scrollHeld
      setScrollRestState({ movingOrHeld: false, holdingTop: false, pointerHeld: false })
    }
  }, [viewportEl])

  useEffect(() => {
    if (autoFillStateRef.current.key !== autoFillKey) {
      autoFillStateRef.current = { key: autoFillKey, attempts: 0, stopped: false, inFlight: false }
    }
  }, [autoFillKey])

  // Safety ceiling: never hold the initial-fill skeleton longer than 1.2 s on slow remote links.
  useEffect(() => {
    if (!preFillingFirstScreen) return
    const timer = window.setTimeout(() => {
      scrollerActionsRef.current?.scrollToEnd(false)
      setRevealedFillKey(autoFillKey)
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [autoFillKey, preFillingFirstScreen])

  useEffect(() => {
    if (
      !timelineMeta.has_more ||
      timelineMeta.loadingOlder ||
      connecting ||
      historyLoading ||
      offline ||
      hasConnectError ||
      !tunnelManager ||
      !tunnelDevice
    ) {
      scheduleAutoFillRef.current = null
      return
    }
    const el = viewportRef.current
    if (!el) {
      scheduleAutoFillRef.current = null
      return
    }
    let cancelled = false
    let rafId: number | null = null

    const finishInitialReveal = () => {
      if (revealedFillKey !== autoFillKey) {
        scrollerActionsRef.current?.scrollToEnd(false)
        setRevealedFillKey(autoFillKey)
      }
    }

    const checkAndFill = () => {
      if (cancelled) return
      const state = autoFillStateRef.current
      if (state.key !== autoFillKey) {
        autoFillStateRef.current = { key: autoFillKey, attempts: 0, stopped: false, inFlight: false }
      }
      const cur = autoFillStateRef.current
      if (cur.inFlight) return
      const snap = store.get()
      if (
        !shouldAutoFillOlderHistory({
          hasMore: snap.has_more,
          loadingOlder: snap.loadingOlder,
          connecting,
          historyLoading,
          offline,
          hasConnectError,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          attempts: cur.attempts,
          stopped: cur.stopped,
        })
      ) {
        finishInitialReveal()
        return
      }
      const callKey = cur.key
      cur.inFlight = true
      cur.attempts += 1
      void loadOlder({ deferUntilRest: false }).then((result) => {
        if (autoFillStateRef.current.key !== callKey) return
        autoFillStateRef.current.inFlight = false
        if (!result.ok || !result.advanced) {
          autoFillStateRef.current.stopped = true
          finishInitialReveal()
          return
        }
        scheduleAutoFillRef.current?.()
      })
    }

    const scheduleCheck = () => {
      if (cancelled) return
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null
          checkAndFill()
        })
      } else {
        checkAndFill()
      }
    }

    scheduleAutoFillRef.current = scheduleCheck
    scheduleCheck()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => scheduleCheck())
      ro.observe(el)
    }
    return () => {
      cancelled = true
      if (scheduleAutoFillRef.current === scheduleCheck) {
        scheduleAutoFillRef.current = null
      }
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId)
      }
      ro?.disconnect()
    }
  }, [
    autoFillKey,
    connecting,
    hasConnectError,
    historyLoading,
    loadOlder,
    offline,
    revealedFillKey,
    store,
    timelineMeta.hasMessages,
    timelineMeta.has_more,
    timelineMeta.loadingOlder,
    tunnelDevice,
    tunnelManager,
  ])

  // Mark unread sessions as read on Connector once opened while online.
  const markedReadRef = useRef<string | null>(null)
  useEffect(() => {
    const key = `${deviceId}:${sessionId}`
    if (!summary?.unread || !tunnelManager || !tunnelDevice || offline) return
    if (markedReadRef.current === key) return
    markedReadRef.current = key
    patchLocalSessionMeta(deviceId, sessionId, { unread: false })
    void tunnelManager
      .markSessionRead(tunnelDevice, sessionId, false)
      .catch(() => {
        if (markedReadRef.current === key) markedReadRef.current = null
        void refreshSessions(deviceId)
      })
  }, [deviceId, offline, patchLocalSessionMeta, refreshSessions, sessionId, summary?.unread, tunnelDevice, tunnelManager])

  const handleTogglePin = useCallback(() => {
    const nextPinned = !pinned
    const key = sessionKey({ device_id: deviceId, id: sessionId })
    setPrefs((p) => ({ pins: toggleIn(p.pins, key, nextPinned) }))
    patchLocalSessionMeta(deviceId, sessionId, { pinned: nextPinned })
    if (tunnelManager && tunnelDevice && !offline) {
      void tunnelManager
        .setSessionPinned(tunnelDevice, sessionId, nextPinned)
        .catch(() => {
          void refreshSessions(deviceId)
        })
    }
  }, [deviceId, offline, patchLocalSessionMeta, pinned, refreshSessions, sessionId, setPrefs, tunnelDevice, tunnelManager])

  // Fall back to a single-device refresh only if `watch_sessions` hasn't caught up after 600ms.
  const liveState = control?.state
  const liveTitle = session?.title
  const liveBlockingCount = (control?.pending ?? []).filter((p) => p.blocking !== false).length
  const summaryState = summary?.state
  const summaryTitle = summary?.title
  const summarySyncRef = useRef<{ state?: string; title?: string; hasSummary: boolean }>({
    state: summaryState,
    title: summaryTitle,
    hasSummary: Boolean(summary),
  })
  useEffect(() => {
    summarySyncRef.current = { state: summaryState, title: summaryTitle, hasSummary: Boolean(summary) }
  }, [summary, summaryState, summaryTitle])
  useEffect(() => {
    if (!liveState) return
    const effectiveLiveState = liveBlockingCount > 0 ? "waiting" : liveState
    if (
      summary &&
      effectiveLiveState === summaryState &&
      (!liveTitle || title === summaryTitle)
    ) {
      return
    }
    const timer = window.setTimeout(() => {
      const latest = summarySyncRef.current
      if (
        latest.hasSummary &&
        effectiveLiveState === latest.state &&
        (!liveTitle || title === latest.title)
      ) {
        return
      }
      void refreshSessions(deviceId)
    }, 600)
    return () => window.clearTimeout(timer)
  }, [deviceId, liveBlockingCount, liveState, liveTitle, refreshSessions, summary, summaryState, summaryTitle, title])

  // ── Attachments ──
  const ports = useTransferPorts(tunnelManager, tunnelDevice)
  const drafts = useDraftAttachments({
    ports,
    draftKey: `${deviceId}:${sessionId}`,
    sessionId,
    cwd,
    isLocalDevice: isLocalDevice(deviceId),
    encrypted,
    rpcMaxBytes: info.settings?.max_rpc_file_bytes,
    quota,
  })

  // A failed call as a toast. The session's agent turned off on the device (aa.v3.Device/update_agent), or no longer
  // there, refuses new turns: say so, with the way to the device page where it is turned on or installed again.
  const showError = useCallback(
    (err: unknown) => {
      if (isLockedByOtherWriterError(err)) {
        toast.error(t("conv.lockedByOtherError", { agent: agentName || "Agent" }))
        return
      }
      if (isProviderUnavailableError(err)) {
        toast.error(t("conv.providerLockedError", { agent: agentName || "Agent" }))
        return
      }
      const infoErr = inspectRpcError(err)
      if (isMissingCwdRpcError(err)) {
        const target =
          typeof infoErr.details?.cwd === "string" && infoErr.details.cwd ? infoErr.details.cwd : (cwd ?? "")
        if (target) reportMissingCwd(target)
        const shown = target ? tildePath(target) : "—"
        toast.error(
          target && isWorktreePath(target)
            ? t("conv.worktreeMissing", { cwd: shown })
            : t("conv.cwdMissing", { cwd: shown })
        )
        return
      }
      const reason = infoErr.reason
      const text =
        reason === "agent_disabled"
          ? t("conv.agentDisabled")
          : reason === "agent_not_installed"
            ? t("conv.agentNotInstalled")
            : reason === "unknown_agent"
              ? t("conv.agentRemoved")
              : reason === "agent_auth_required"
                ? signInText(t, agentName, signInNeeded(err))
                : null
      if (text) toast.error(text, { action: { label: t("conv.openDevice"), onClick: () => router.push(deviceHref(deviceId)) } })
      else toast.error(infoErr.message)
    },
    [agentName, cwd, deviceId, reportMissingCwd, router, t]
  )

  // ── Sending ──
  const deviceSortMode = info.settings?.sort_mode
  const activeSessionCwd = session?.cwd ?? summary?.cwd
  const activeSessionAgent = session?.agent ?? summary?.agent
  const autoReorderSession = prefs.autoReorderSessionOnSend !== false
  const autoReorderProject = prefs.autoReorderProjectOnSend !== false
  const localPinIds = prefs.pins

  const handleSubmit = useCallback(
    async (text: string, delivery: Delivery, command?: CommandInvocation): Promise<boolean> => {
      if (!tunnelManager || !tunnelDevice) return false
      const refs = drafts.items.map((d) => d.ref).filter((r): r is NonNullable<typeof r> => Boolean(r))
      if (refs.length !== drafts.items.length) {
        toast.error(drafts.busy ? t("attach.busy") : t("attach.blocked"))
        return false
      }
      const uploadedAttachments = refs.filter((r) => !r.isFileRef)
      const fileRefs = refs.filter((r) => r.isFileRef).map((r) => ({ path: r.path, label: r.name }))
      const clientMsgId = `msg_${randomUuid()}`
      const sentIds = drafts.items.map((d) => d.id)
      const optimisticText = command ? formatCommandInvocationText(command) : text
      const parts: (ImagePart | FilePart | { type: "text"; text: string })[] = [
        ...refs.map((a) =>
          !a.isFileRef && a.mime.startsWith("image/")
            ? ({ type: "image", path: a.path, mime: a.mime, name: a.name, size: a.size } as const)
            : ({
                type: "file",
                path: a.path,
                mime: a.mime,
                name: a.name,
                size: a.size,
                ...(a.isFileRef ? { isFileRef: true as const } : {}),
              } as const)
        ),
        ...(optimisticText ? [{ type: "text" as const, text: optimisticText }] : []),
      ]
      const currentControl = store.get().control
      const isSessionRunning = currentControl?.state === "running"
      const isQueuedSend = isSessionRunning && delivery === "queue"
      const isNativeSteerSend =
        isSessionRunning && delivery === "steer" && currentControl?.steer === "native"
      if (!isQueuedSend) {
        store.addOutgoing({
          id: clientMsgId,
          seq: Number.MAX_SAFE_INTEGER,
          done: true,
          role: "user",
          ...(isNativeSteerSend ? { steered: true } : {}),
          client_msg_id: clientMsgId,
          created_at: new Date().toISOString(),
          parts,
        })
      }
      scrollerActionsRef.current?.scrollToEnd(true)
      try {
        await tunnelManager.sendMessage(tunnelDevice, {
          id: sessionId,
          client_msg_id: clientMsgId,
          content: command ? undefined : text || undefined,
          ...(command ? { command } : {}),
          delivery,
          attachments: uploadedAttachments.length ? uploadedAttachments : undefined,
          file_refs: fileRefs.length ? fileRefs : undefined,
        })
        drafts.clear(sentIds)
        void applyAutoReorderOnSend({
          deviceId,
          sessionId,
          cwd: activeSessionCwd,
          agent: activeSessionAgent,
          sortMode: deviceSortMode,
          sessions,
          deviceProjects: deviceProjectsMap[deviceId] ?? [],
          localPins: new Set(localPinIds),
          tempContext,
          autoReorderSession,
          autoReorderProject,
          ensureDeviceProject,
          reorderDeviceProject,
          reorderDeviceSession,
        })
        return true
      } catch (err) {
        if (!isQueuedSend) store.removeOutgoing(clientMsgId)
        showError(err)
        return false
      }
    },
    [
      activeSessionAgent,
      activeSessionCwd,
      autoReorderProject,
      autoReorderSession,
      deviceId,
      deviceProjectsMap,
      deviceSortMode,
      drafts,
      ensureDeviceProject,
      localPinIds,
      reorderDeviceProject,
      reorderDeviceSession,
      sessionId,
      sessions,
      showError,
      store,
      t,
      tempContext,
      tunnelDevice,
      tunnelManager,
    ]
  )

  const call = useCallback(
    async <T,>(task: () => Promise<T>, ok?: string): Promise<T | undefined> => {
      try {
        const res = await task()
        if (ok) toast.success(ok)
        return res
      } catch (err) {
        showError(err)
        return undefined
      }
    },
    [showError]
  )

  const handleStop = useCallback(() => {
    if (!tunnelManager || !tunnelDevice) return
    void call(() => tunnelManager.stopSession(tunnelDevice, sessionId))
  }, [call, sessionId, tunnelDevice, tunnelManager])

  const runRewind = useCallback(
    (target: { id: string; content?: string }, mode: "conversation" | "both" = "conversation") => {
      if (!tunnelManager || !tunnelDevice) return
      // Snapshot the rewound user message before the RPC removes it from the timeline so we can
      // restore it straight into the composer for quick editing (pure rewind only, not regenerate).
      const rewoundMsg = !target.content
        ? store.get().messages.find((m) => m.id === target.id && m.role === "user")
        : undefined
      const restoreText =
        rewoundMsg && rewoundMsg.role === "user"
          ? rewoundMsg.parts
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("")
          : ""
      const restoreFileRefs =
        rewoundMsg && rewoundMsg.role === "user"
          ? rewoundMsg.parts.filter(
              (p): p is Extract<(typeof rewoundMsg.parts)[number], { type: "file" }> =>
                p.type === "file" && Boolean(p.isFileRef && p.path)
            )
          : []

      void call(async () => {
        const res = await tunnelManager.rewindSession(
          tunnelDevice,
          sessionId,
          target.id,
          target.content,
          mode
        )
        if (!target.content) {
          if (restoreText) {
            setInject((prev) => ({ text: restoreText, nonce: (prev?.nonce ?? 0) + 1 }))
          }
          for (const ref of restoreFileRefs) {
            drafts.addFileRef(ref.path, ref.name, ref.size)
          }
        }
        return res
      })
    },
    [call, drafts, sessionId, store, tunnelDevice, tunnelManager]
  )

  const handleConfig = useCallback(
    (configId: string, value: SelectionValue) => {
      if (!tunnelManager || !tunnelDevice) return
      const targetSessionId = sessionId
      const seq = ++configSeqRef.current
      const prevSession = store.get().session
      if (prevSession && prevSession.id === targetSessionId && prevSession.config?.length) {
        const optimisticConfig = withPicks(prevSession.config, { [configId]: value })
        if (optimisticConfig !== prevSession.config) {
          store.apply({ type: "session", session: { ...prevSession, config: optimisticConfig } })
        }
      }
      void call(async () => {
        try {
          const updated = await tunnelManager.setSessionConfig(tunnelDevice, targetSessionId, configId, value)
          if (activeSessionRef.current !== targetSessionId || configSeqRef.current !== seq) return
          store.apply({ type: "session", session: updated })
        } catch (err) {
          if (activeSessionRef.current === targetSessionId && configSeqRef.current === seq && prevSession) {
            store.apply({ type: "session", session: prevSession })
          }
          throw err
        }
      })
    },
    [call, sessionId, store, tunnelDevice, tunnelManager]
  )

  const rename = useCallback(
    async (next: string) => {
      if (!tunnelManager || !tunnelDevice) return
      const updated = await call(() => tunnelManager.renameSession(tunnelDevice, sessionId, next))
      if (updated) {
        store.apply({ type: "session", session: updated })
        patchLocalSessionMeta(deviceId, sessionId, { title: updated.title || next })
      }
    },
    [call, deviceId, patchLocalSessionMeta, sessionId, store, tunnelDevice, tunnelManager]
  )

  const lastAssistantId = timelineMeta.lastAssistantId

  const forkAt = useCallback(
    (messageId: string) => {
      if (!tunnelManager || !tunnelDevice) return
      void call(async () => {
        const forked = await tunnelManager.forkSession(tunnelDevice, sessionId, messageId)
        const nowIso = new Date().toISOString()
        prependLocalSession({
          id: forked.id,
          title: forked.title,
          agent: forked.agent,
          device_id: deviceId,
          cwd: forked.cwd || cwd || "",
          state: "idle",
          unread: false,
          pinned: false,
          ...(forked.sort_key ? { sort_key: forked.sort_key } : {}),
          updated_at: forked.updated_at && forked.updated_at > nowIso ? forked.updated_at : nowIso,
        })
        toast.success(t("conv.forked"))
        void refreshSessions(deviceId)
        router.push(sessionHref(deviceId, forked.id))
      })
    },
    [call, cwd, deviceId, prependLocalSession, refreshSessions, router, sessionId, t, tunnelDevice, tunnelManager]
  )

  const compact = useCallback(
    (instructions?: string) => {
      if (!tunnelManager || !tunnelDevice) return
      const runTurnCompact = async (cmdId: string, cmdName: string) => {
        const command: CommandInvocation = {
          id: cmdId,
          name: cmdName,
          ...(instructions?.trim() ? { args: instructions.trim() } : {}),
        }
        const clientMsgId = `msg_${randomUuid()}`
        store.addOutgoing({
          id: clientMsgId,
          seq: Number.MAX_SAFE_INTEGER,
          done: true,
          role: "user",
          client_msg_id: clientMsgId,
          created_at: new Date().toISOString(),
          parts: [{ type: "text", text: formatCommandInvocationText(command) }],
        })
        scrollerActionsRef.current?.scrollToEnd(true)
        try {
          await tunnelManager.sendMessage(tunnelDevice, {
            id: sessionId,
            client_msg_id: clientMsgId,
            command,
            delivery: "auto",
          })
          return { message_id: clientMsgId }
        } catch (err) {
          store.removeOutgoing(clientMsgId)
          throw err
        }
      }
      const knownCompact = (session?.commands ?? []).find(
        (c) => c.name.replace(/^\//, "").toLowerCase() === "compact" || c.id.toLowerCase() === "compact"
      )
      if (knownCompact && knownCompact.execution !== "action") {
        void call(
          () => runTurnCompact(knownCompact.id, knownCompact.name.replace(/^\//, "")),
          t("conv.compactStarted")
        )
        return
      }
      void call(async () => {
        try {
          return await tunnelManager.compactSession(tunnelDevice, sessionId, instructions)
        } catch (err) {
          // ACP agents execute `/compact` as a `turn` slash command via `sessions.send` rather than `runCommand`.
          const msg = err instanceof Error ? err.message : String(err)
          if (!/unsupported_capability|sessions\.send|`turn`/i.test(msg)) throw err
          return await runTurnCompact("compact", "compact")
        }
      }, t("conv.compactStarted"))
    },
    [call, session?.commands, sessionId, store, t, tunnelDevice, tunnelManager]
  )
  const canCompact = Boolean(control?.capabilities?.compact)

  const takeoverInflightRef = useRef<Promise<void> | null>(null)
  const [retryingTakeoverSessionId, setRetryingTakeoverSessionId] = useState<string | null>(null)
  const retryingTakeover = retryingTakeoverSessionId === sessionId
  const [continuingProviderSessionId, setContinuingProviderSessionId] = useState<string | null>(null)
  const continuingWithProvider = continuingProviderSessionId === sessionId

  const continueWithProvider = useCallback(
    async (providerId: string, providerName: string) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly || continuingProviderSessionId === sessionId) return
      const targetSessionId = sessionId
      setContinuingProviderSessionId(targetSessionId)
      try {
        const res = await tunnelManager.runSessionAction(
          tunnelDevice,
          targetSessionId,
          "continue_with_provider",
          providerId
        )
        if (activeSessionRef.current !== targetSessionId) return
        if (res.created_session) {
          const created = res.created_session
          const nowIso = new Date().toISOString()
          prependLocalSession({
            id: created.id,
            title: created.title,
            agent: created.agent,
            device_id: deviceId,
            cwd: created.cwd || cwd || "",
            state: "idle",
            unread: false,
            pinned: false,
            ...(created.sort_key ? { sort_key: created.sort_key } : {}),
            updated_at: created.updated_at && created.updated_at > nowIso ? created.updated_at : nowIso,
          })
          toast.success(t("conv.continuedWithProvider", { provider: providerName }))
          void refreshSessions(deviceId)
          router.push(sessionHref(deviceId, created.id))
        }
      } catch (err) {
        if (activeSessionRef.current !== targetSessionId) return
        showError(err)
      } finally {
        setContinuingProviderSessionId((prev) => (prev === targetSessionId ? null : prev))
      }
    },
    [continuingProviderSessionId, cwd, deviceId, prependLocalSession, refreshSessions, router, sessionId, showError, t, transportReadOnly, tunnelDevice, tunnelManager]
  )

  const pollLockedSession = useCallback(
    async (manual: boolean) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly) return
      if (takeoverInflightRef.current) {
        if (manual) await takeoverInflightRef.current
        return
      }
      const targetSessionId = sessionId
      if (manual) setRetryingTakeoverSessionId(targetSessionId)
      const task = (async () => {
        try {
          const res = await tunnelManager.reloadSession(tunnelDevice, targetSessionId, { silent: true })
          if (activeSessionRef.current !== targetSessionId) return
          if (res.session) {
            store.apply({ type: "session", session: res.session })
          }
          const stillLocked = res.session ? isSessionLockedByOtherWriter(res.session.capabilities) : true
          if (!stillLocked) {
            void refreshSessions(deviceId)
            toast.success(t("conv.takeoverSucceeded"))
          } else if (manual) {
            toast.message(t("conv.takeoverStillLocked", { agent: agentName || "Agent" }))
          }
        } catch (err) {
          if (activeSessionRef.current !== targetSessionId) return
          if (manual) showError(err)
        } finally {
          if (manual) {
            setRetryingTakeoverSessionId((prev) => (prev === targetSessionId ? null : prev))
          }
        }
      })()
      takeoverInflightRef.current = task
      try {
        await task
      } finally {
        if (takeoverInflightRef.current === task) takeoverInflightRef.current = null
      }
    },
    [agentName, deviceId, refreshSessions, sessionId, showError, store, t, transportReadOnly, tunnelDevice, tunnelManager]
  )

  useEffect(() => {
    if (!lockedByOtherWriter || transportReadOnly || !tunnelManager || !tunnelDevice) return
    let cancelled = false
    let timer: number | null = null

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    const schedule = () => {
      clearTimer()
      if (cancelled || document.visibilityState !== "visible") return
      timer = window.setTimeout(() => {
        timer = null
        if (cancelled || document.visibilityState !== "visible") return
        void pollLockedSession(false).finally(() => {
          if (!cancelled) schedule()
        })
      }, LOCKED_SESSION_POLL_INTERVAL_MS)
    }

    const onVisibilityChange = () => {
      if (cancelled) return
      if (document.visibilityState === "visible") {
        clearTimer()
        void pollLockedSession(false).finally(() => {
          if (!cancelled) schedule()
        })
      } else {
        clearTimer()
      }
    }

    schedule()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      cancelled = true
      clearTimer()
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [lockedByOtherWriter, pollLockedSession, transportReadOnly, tunnelDevice, tunnelManager])

  const reload = useCallback(async () => {
    const effectiveState =
      liveBlockingCount > 0 ? "waiting" : (control?.state ?? summary?.state)
    if (
      !tunnelManager ||
      !tunnelDevice ||
      transportReadOnly ||
      reloading ||
      effectiveState === "running" ||
      effectiveState === "waiting"
    ) {
      return
    }
    if (lockedByOtherWriter) {
      await pollLockedSession(true)
      return
    }
    const targetSessionId = sessionId
    setReloadingSessionId(targetSessionId)
    try {
      const res = await tunnelManager.reloadSession(tunnelDevice, targetSessionId)
      if (activeSessionRef.current !== targetSessionId) return
      setConnecting(true)
      store.reset()
      sharedFilePreviewCache.deleteDevice(deviceId)
      invalidateDeviceImages(deviceId)
      setImageRefreshEpoch((n) => n + 1)
      if (res.session) {
        store.apply({ type: "session", session: res.session })
      }
      setRetryNonce((n) => n + 1)
      void refreshSessions(deviceId)
      toast.success(res.notice || t("conv.reloaded"))
    } catch (err) {
      if (activeSessionRef.current !== targetSessionId) return
      const infoErr = inspectRpcError(err)
      if (infoErr.reason === "busy" || (err instanceof AapClientError && err.code === "busy")) {
        toast.error(t("conv.reloadWhileRunning"))
      } else {
        showError(err)
      }
    } finally {
      setReloadingSessionId((prev) => (prev === targetSessionId ? null : prev))
    }
  }, [
    control?.state,
    deviceId,
    liveBlockingCount,
    lockedByOtherWriter,
    pollLockedSession,
    refreshSessions,
    reloading,
    sessionId,
    showError,
    store,
    summary?.state,
    t,
    transportReadOnly,
    tunnelDevice,
    tunnelManager,
  ])

  const sessionHidden = Boolean(summary?.archived)
  const canHideSession = Boolean(
    tunnelManager && tunnelDevice && !offline && (!encrypted || paired || isLocalDevice(deviceId))
  )
  const handleToggleHide = useCallback(async () => {
    if (!canHideSession) return
    const nextHidden = !sessionHidden
    const key = `${deviceId}:${sessionId}`
    const wasPinned = Boolean(summary?.pinned || prefs.pins.includes(key))
    try {
      if (nextHidden && prefs.pins.includes(key)) {
        setPrefs((p) => ({ pins: p.pins.filter((k) => k !== key) }))
      }
      const res = await setDeviceSessionHidden(deviceId, sessionId, nextHidden, { unpin: wasPinned })
      if (nextHidden) {
        toast.success(t("conv.hiddenToast"), {
          action: {
            label: t("common.undo"),
            onClick: () => {
              void setDeviceSessionHidden(deviceId, sessionId, false)
                .then(() => toast.success(t("conv.unhiddenToast")))
                .catch((err) => toast.error(errorText(err)))
            },
          },
        })
        router.replace("/")
      } else if (res.unhidParentProject) {
        toast.success(
          t("conv.unhiddenWithProjectToast", {
            project: res.unhidParentProject.name || res.unhidParentProject.cwd,
          })
        )
      } else {
        toast.success(t("conv.unhiddenToast"))
      }
    } catch (err) {
      if (nextHidden && wasPinned) {
        setPrefs((p) => ({ pins: p.pins.includes(key) ? p.pins : [...p.pins, key] }))
      }
      toast.error(errorText(err))
    }
  }, [
    canHideSession,
    deviceId,
    prefs.pins,
    router,
    sessionHidden,
    sessionId,
    setDeviceSessionHidden,
    setPrefs,
    summary?.pinned,
    t,
  ])

  const exportJson = useCallback(() => {
    const snap = store.get()
    const blob = new Blob([JSON.stringify({ session: snap.session, control: snap.control, messages: snap.messages }, null, 2)], {
      type: "application/json",
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${(title || sessionId).replace(/[\\/:*?"<>|]+/g, "_")}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }, [sessionId, store, title])

  const copy = useCallback(
    (text: string) => {
      void navigator.clipboard
        ?.writeText(text)
        .then(() => toast.success(t("common.copied")))
        .catch(() => toast.error(t("common.copyFailed")))
    },
    [t]
  )

  // ── Composer ──
  // It floats over the thread (Effi Cloud). Its height, which grows with the text, attachments, the queue and
  // approvals, is kept on the column as --composer-h: the thread leaves that much room at its end and the jump-to-end
  // button sits above it. Written by the observer itself, so nothing waits for a React render.
  const composerRef = useCallback((node: HTMLDivElement | null) => {
    const column = node?.parentElement
    if (!node || !column) return
    const observer = new ResizeObserver(() => column.style.setProperty("--composer-h", `${node.offsetHeight}px`))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // ── Side panel ──
  const isMobile = useIsMobile()
  // The room the conversation has (the sidebar and Orches take theirs): the panel docks while the thread keeps
  // MIN_THREAD beside it, and lies over the thread when it would not.
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>()
  const panelDocked = rowWidth - MIN_THREAD >= PANEL_WIDTH_MIN
  const panelCap = panelDocked ? rowWidth - MIN_THREAD : Math.round(rowWidth * 0.88)
  // Side-panel tab definitions & order sync across all connected devices via atomic RPCs, while active
  // tab focus, panel open/closed state, and panel width remain strictly client-local.
  const [sheetOpen, setSheetOpen] = useState(false)
  const panelSessionKey = `${deviceId}:${sessionId}`
  const panelOpenKey = `${PANEL_OPEN_KEY_PREFIX}:${panelSessionKey}`
  const panelWidthSpec = useMemo<PanelWidthSpec>(
    () => ({
      key: `${PANEL_WIDTH_KEY_PREFIX}:${panelSessionKey}`,
      initial: PANEL_WIDTH_INITIAL,
      min: PANEL_WIDTH_MIN,
      max: () =>
        Math.max(
          PANEL_WIDTH_MAX_FLOOR,
          typeof window !== "undefined" ? Math.round(window.innerWidth * 0.7) : PANEL_WIDTH_MAX_FLOOR
        ),
    }),
    [panelSessionKey]
  )
  const [desktopPanelOpen, setDesktopPanelOpen] = usePanelOpen(panelOpenKey)
  const panelOpen = isMobile ? sheetOpen : desktopPanelOpen
  const remoteLayout = session?.layout ?? summary?.layout ?? null
  const cachedPanel = useMemo(() => readCachedSessionPanel(panelSessionKey), [panelSessionKey])
  const initialMergedPanel = useMemo(
    () => mergeSessionPanelTabs(remoteLayout, cachedPanel),
    // Seed initial render for a session before live state updates take over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panelSessionKey]
  )
  const [panelState, setPanelState] = useState<{
    key: string
    tabs: PanelTabSpec[]
    active: string | null
  } | null>(null)
  const currentPanel = panelState?.key === panelSessionKey ? panelState : { key: panelSessionKey, ...initialMergedPanel }
  const panelTabs = currentPanel.tabs
  const panelActiveId =
    currentPanel.active && panelTabs.some((tab) => tab.id === currentPanel.active)
      ? currentPanel.active
      : (panelTabs[0]?.id ?? null)

  const panelTabsRef = useRef<PanelTabSpec[]>(panelTabs)
  const panelActiveRef = useRef<string | null>(panelActiveId)
  const latestRemoteLayoutRef = useRef<SessionLayout | null>(remoteLayout)
  const pendingTabOpsRef = useRef(0)
  const appliedRevRef = useRef<{ key: string; revision: number }>({ key: "", revision: -1 })
  const browserMetaTimersRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    panelTabsRef.current = panelTabs
    panelActiveRef.current = panelActiveId
  }, [panelActiveId, panelTabs])
  useEffect(() => {
    latestRemoteLayoutRef.current = remoteLayout
  }, [remoteLayout])

  // Clear pending browser-meta debounce timers & reset revision watermark on session switch / unmount.
  useEffect(() => {
    pendingTabOpsRef.current = 0
    appliedRevRef.current = { key: panelSessionKey, revision: -1 }
    const timers = browserMetaTimersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [panelSessionKey])

  const setPanelOpenLocal = useCallback(
    (open: boolean) => {
      if (!open) {
        void getDesktopBridge()?.browser?.hideAll()
      }
      if (isMobile) {
        setSheetOpen(open)
      } else {
        setDesktopPanelOpen(open)
      }
    },
    [isMobile, setDesktopPanelOpen]
  )

  const applyAuthoritativeLayout = useCallback(
    (
      nextLayout: SessionLayout,
      opts?: { force?: boolean; preferredActive?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      const nextRev = typeof nextLayout.revision === "number" ? nextLayout.revision : -1
      if (!opts?.force) {
        if (pendingTabOpsRef.current > 0) return
        if (
          nextRev >= 0 &&
          appliedRevRef.current.key === panelSessionKey &&
          nextRev < appliedRevRef.current.revision
        ) {
          return
        }
      }
      if (nextRev >= 0) {
        const currentRev = appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
        appliedRevRef.current = { key: panelSessionKey, revision: Math.max(currentRev, nextRev) }
      }
      const prevTabs = panelTabsRef.current
      const prevActive = panelActiveRef.current
      // Local-only tabs (side questions' `btw`) are never in the device's layout: keep them where they were.
      const remoteTabs = withLocalOnlyTabs(prevTabs, fromSessionLayout(nextLayout)).map((tab) => {
        if (tab.kind !== "file") return tab
        const prev = prevTabs.find((t) => t.id === tab.id && t.kind === "file")
        if (prev && prev.line !== undefined) {
          return { ...tab, line: prev.line, ...(prev.lineNonce !== undefined ? { lineNonce: prev.lineNonce } : {}) }
        }
        return tab
      })
      const preferred = opts?.preferredActive?.(remoteTabs) ?? null
      const nextActive =
        preferred && remoteTabs.some((t) => t.id === preferred)
          ? preferred
          : resolveActiveAfterRemoteTabs(prevTabs, prevActive, remoteTabs)

      // Destroy native Desktop WebContentsViews for any browser tab closed by another client.
      const nextIds = new Set(remoteTabs.map((t) => t.id))
      for (const oldTab of prevTabs) {
        if (oldTab.kind === "browser" && !nextIds.has(oldTab.id)) {
          void getDesktopBridge()?.browser?.close(oldTab.id)
        }
      }

      panelTabsRef.current = remoteTabs
      panelActiveRef.current = nextActive
      setPanelState({ key: panelSessionKey, tabs: remoteTabs, active: nextActive })
      writeCachedSessionPanel(panelSessionKey, { tabs: remoteTabs, active: nextActive })
    },
    [panelSessionKey]
  )

  // Live sync whenever the device broadcasts a new `aa/layout` via `watchSession` (`snapshot` / `session_upsert`).
  const remoteLayoutSignature = useMemo(() => (remoteLayout ? JSON.stringify(remoteLayout) : ""), [remoteLayout])
  useEffect(() => {
    if (!remoteLayout) return
    applyAuthoritativeLayout(remoteLayout)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyAuthoritativeLayout, panelSessionKey, remoteLayoutSignature])

  /** Update client-local tab focus / open state without sending any RPC. */
  const setLocalPanelFocus = useCallback(
    (nextActive: string | null, opts?: { open?: boolean; tabs?: PanelTabSpec[] }) => {
      const tabs = opts?.tabs ?? panelTabsRef.current
      const resolvedActive =
        nextActive && tabs.some((tab) => tab.id === nextActive) ? nextActive : (tabs[0]?.id ?? null)
      panelTabsRef.current = tabs
      panelActiveRef.current = resolvedActive
      setPanelState({ key: panelSessionKey, tabs, active: resolvedActive })
      writeCachedSessionPanel(panelSessionKey, { tabs, active: resolvedActive })
      if (opts?.open !== undefined) {
        setPanelOpenLocal(opts.open)
      }
    },
    [panelSessionKey, setPanelOpenLocal]
  )

  /** Optimistically apply a structural tab change locally and persist it via an atomic device RPC. */
  const runTabMutation = useCallback(
    (
      optimistic: { tabs: PanelTabSpec[]; active: string | null; open?: boolean },
      /** `null`: only local-only tabs changed, so there is nothing to tell the device. */
      rpc: (() => Promise<WorkbenchSessionMeta>) | null,
      opts?: { preferredActiveOnResolve?: (remoteTabs: PanelTabSpec[]) => string | null }
    ) => {
      const tabs = optimistic.tabs
      const active =
        optimistic.active && tabs.some((tab) => tab.id === optimistic.active)
          ? optimistic.active
          : (tabs[0]?.id ?? null)
      panelTabsRef.current = tabs
      panelActiveRef.current = active
      setPanelState({ key: panelSessionKey, tabs, active })
      writeCachedSessionPanel(panelSessionKey, { tabs, active })
      if (optimistic.open !== undefined) {
        setPanelOpenLocal(optimistic.open)
      }
      if (!rpc || !tunnelManager || !tunnelDevice || offline) return

      const capturedKey = panelSessionKey
      pendingTabOpsRef.current += 1
      void rpc()
        .then((meta) => {
          pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          if (capturedKey !== panelSessionKey) return
          if (meta?.layout) {
            applyAuthoritativeLayout(meta.layout, {
              force: pendingTabOpsRef.current === 0,
              preferredActive: opts?.preferredActiveOnResolve,
            })
          }
          if (pendingTabOpsRef.current === 0 && latestRemoteLayoutRef.current) {
            const latestRev = latestRemoteLayoutRef.current.revision ?? -1
            const appliedRev = appliedRevRef.current.key === panelSessionKey ? appliedRevRef.current.revision : -1
            if (latestRev > appliedRev) {
              applyAuthoritativeLayout(latestRemoteLayoutRef.current)
            }
          }
        })
        .catch(() => {
          pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          if (capturedKey !== panelSessionKey) return
          if (pendingTabOpsRef.current === 0 && latestRemoteLayoutRef.current) {
            applyAuthoritativeLayout(latestRemoteLayoutRef.current, { force: true })
          }
        })
    },
    [applyAuthoritativeLayout, offline, panelSessionKey, setPanelOpenLocal, tunnelDevice, tunnelManager]
  )

  /** Open or close the panel locally (never synced across devices). */
  const setPanel = setPanelOpenLocal

  /** Open a view from a new-tab page: navigate the active blank tab in place, else focus or open that view's tab. */
  const openPanelView = useCallback(
    (kind: PanelViewKind) => {
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      if (isLocalOnlyPanelKind(kind)) {
        const { closedBlankId, ...next } = openLocalOnlyTab(currentTabs, currentActive, kind, newPanelTabId)
        runTabMutation(
          next,
          closedBlankId
            ? () => tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [closedBlankId], { fallbackTabs: next.tabs })
            : null,
          { preferredActiveOnResolve: () => next.active }
        )
        return
      }
      if (kind === "files" || kind === "diff") {
        const existing = currentTabs.find((t) => t.kind === kind)
        if (existing) {
          setLocalPanelFocus(existing.id)
          return
        }
      }
      const active = currentTabs.find((tab) => tab.id === currentActive)
      if (active && active.kind === "blank") {
        const next = navigatePanelTab(currentTabs, active.id, kind)
        const targetTab = next.tabs.find((t) => t.id === next.active)
        if (!targetTab) return
        runTabMutation(
          { tabs: next.tabs, active: next.active },
          () =>
            tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(targetTab), {
              replaceTabId: active.id,
              fallbackTabs: next.tabs,
            }),
          {
            preferredActiveOnResolve: (remoteTabs) =>
              remoteTabs.find((t) => t.id === targetTab.id || (kind === "files" || kind === "diff" ? t.kind === kind : false))?.id ??
              null,
          }
        )
        return
      }
      const next = addPanelTab(currentTabs, currentActive, kind, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.id === created.id || (kind === "files" || kind === "diff" ? t.kind === kind : false))?.id ??
            null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )

  const addBlankPanelTab = useCallback(() => {
    const next = addPanelTab(panelTabsRef.current, panelActiveRef.current, "blank", newPanelTabId)
    const created = next.tabs.find((t) => t.id === next.active)
    if (!created) return
    runTabMutation(
      { tabs: next.tabs, active: next.active },
      () =>
        tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
          fallbackTabs: next.tabs,
        }),
      { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
    )
  }, [runTabMutation, sessionId, tunnelDevice, tunnelManager])

  const cancelPendingBrowserMeta = useCallback((tabId: string) => {
    const timer = browserMetaTimersRef.current.get(tabId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      browserMetaTimersRef.current.delete(tabId)
    }
  }, [])

  const closePanelTabFor = useCallback(
    (id: string) => {
      cancelPendingBrowserMeta(id)
      const currentTabs = panelTabsRef.current
      const tab = currentTabs.find((t) => t.id === id)
      const next = closePanelTab(currentTabs, panelActiveRef.current, id)
      runTabMutation(
        next,
        tab && isLocalOnlyPanelKind(tab.kind)
          ? null
          : () => tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, [id], { fallbackTabs: next.tabs })
      )
      // A terminal tab owns its device terminal: closing the tab ends it, the way closing the terminal did before.
      if (tab?.kind === "terminal" && tab.terminalId && tunnelManager && tunnelDevice) {
        void tunnelManager.closeTerminal(tunnelDevice, tab.terminalId).catch(() => undefined)
      }
      // A browser tab owns a native Desktop WebContentsView: destroy it on tab close.
      if (tab?.kind === "browser") {
        void getDesktopBridge()?.browser?.close(tab.id)
      }
    },
    [cancelPendingBrowserMeta, runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const closePanelTabsFor = useCallback(
    (ids: readonly string[]) => {
      const idSet = new Set(ids)
      if (idSet.size === 0) return
      for (const id of idSet) cancelPendingBrowserMeta(id)
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      const removed = currentTabs.filter((t) => idSet.has(t.id))
      const remaining = currentTabs.filter((t) => !idSet.has(t.id))
      const nextActive = resolveActiveAfterRemoteTabs(currentTabs, currentActive, remaining)
      const syncedIds = syncedPanelTabs(removed).map((t) => t.id)
      runTabMutation(
        { tabs: remaining, active: nextActive },
        syncedIds.length === 0
          ? null
          : () => tunnelManager!.closeSessionTabs(tunnelDevice!, sessionId, syncedIds, { fallbackTabs: remaining })
      )
      for (const tab of removed) {
        if (tab.kind === "terminal" && tab.terminalId && tunnelManager && tunnelDevice) {
          void tunnelManager.closeTerminal(tunnelDevice, tab.terminalId).catch(() => undefined)
        }
        if (tab.kind === "browser") {
          void getDesktopBridge()?.browser?.close(tab.id)
        }
      }
    },
    [cancelPendingBrowserMeta, runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const reorderPanelTabsFor = useCallback(
    (orderedIds: readonly string[]) => {
      const currentTabs = panelTabsRef.current
      const byId = new Map(currentTabs.map((t) => [t.id, t]))
      const reordered: PanelTabSpec[] = []
      const seen = new Set<string>()
      for (const id of orderedIds) {
        if (seen.has(id)) continue
        const tab = byId.get(id)
        if (!tab) continue
        seen.add(id)
        reordered.push(tab)
      }
      for (const tab of currentTabs) {
        if (!seen.has(tab.id)) reordered.push(tab)
      }
      if (reordered.length === currentTabs.length && reordered.every((t, i) => t.id === currentTabs[i]?.id)) {
        return
      }
      const syncedBefore = syncedPanelTabs(currentTabs)
      const syncedAfter = syncedPanelTabs(reordered)
      runTabMutation(
        { tabs: reordered, active: panelActiveRef.current },
        syncedAfter.every((t, i) => t.id === syncedBefore[i]?.id)
          ? null
          : () =>
              tunnelManager!.reorderSessionTabs(
                tunnelDevice!,
                sessionId,
                syncedAfter.map((t) => t.id),
                { fallbackTabs: reordered }
              )
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const openBrowserUrlInPanel = useCallback(
    (url: string) => {
      const currentTabs = panelTabsRef.current
      const currentActive = panelActiveRef.current
      const cleanUrl = stripEphemeralPreviewAuth(url) ?? (url.trim() || undefined)
      const activeBlank = currentTabs.find((t) => t.id === currentActive && t.kind === "blank")
      const next = addBrowserTab(currentTabs, currentActive, cleanUrl, undefined, newPanelTabId)
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            ...(activeBlank ? { replaceTabId: activeBlank.id } : {}),
            fallbackTabs: next.tabs,
          }),
        { preferredActiveOnResolve: (remoteTabs) => remoteTabs.find((t) => t.id === created.id)?.id ?? null }
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  const setPanelTabBrowser = useCallback(
    (tabId: string, patch: { url?: string; title?: string }) => {
      const currentTabs = panelTabsRef.current
      const existing = currentTabs.find((t) => t.id === tabId && t.kind === "browser")
      if (!existing) return
      const nextUrl =
        patch.url !== undefined ? stripEphemeralPreviewAuth(patch.url) : existing.url
      const nextTitle =
        patch.title !== undefined ? patch.title.trim() || undefined : existing.title
      if (nextUrl === existing.url && nextTitle === existing.title) return

      const nextTabs = setPanelTabBrowserMeta(currentTabs, tabId, {
        ...(patch.url !== undefined ? { url: nextUrl ?? "" } : {}),
        ...(patch.title !== undefined ? { title: nextTitle ?? "" } : {}),
      })
      if (nextTabs === currentTabs) return

      panelTabsRef.current = nextTabs
      setPanelState({ key: panelSessionKey, tabs: nextTabs, active: panelActiveRef.current })
      writeCachedSessionPanel(panelSessionKey, { tabs: nextTabs, active: panelActiveRef.current })

      if (!tunnelManager || !tunnelDevice || offline) return
      cancelPendingBrowserMeta(tabId)
      const timer = window.setTimeout(() => {
        browserMetaTimersRef.current.delete(tabId)
        const latestTab = panelTabsRef.current.find((t) => t.id === tabId && t.kind === "browser")
        if (!latestTab) return
        const wirePatch = {
          url: stripEphemeralPreviewAuth(latestTab.url) ?? null,
          title: latestTab.title?.trim() || null,
        }
        const capturedKey = panelSessionKey
        pendingTabOpsRef.current += 1
        void tunnelManager
          .updateSessionTab(tunnelDevice, sessionId, tabId, wirePatch, {
            fallbackTabs: panelTabsRef.current,
          })
          .then((meta) => {
            pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
            if (capturedKey !== panelSessionKey) return
            if (meta?.layout && pendingTabOpsRef.current === 0) {
              applyAuthoritativeLayout(meta.layout, { force: true })
            }
          })
          .catch(() => {
            pendingTabOpsRef.current = Math.max(0, pendingTabOpsRef.current - 1)
          })
      }, 150)
      browserMetaTimersRef.current.set(tabId, timer)
    },
    [
      applyAuthoritativeLayout,
      cancelPendingBrowserMeta,
      offline,
      panelSessionKey,
      sessionId,
      tunnelDevice,
      tunnelManager,
    ]
  )

  const setPanelTabTerminal = useCallback(
    (tabId: string, terminalId: string | null) => {
      const currentTabs = panelTabsRef.current
      if (terminalId === (currentTabs.find((t) => t.id === tabId)?.terminalId ?? null)) return
      const nextTabs = setPanelTabTerminalId(currentTabs, tabId, terminalId)
      runTabMutation(
        { tabs: nextTabs, active: panelActiveRef.current },
        () =>
          tunnelManager!.updateSessionTab(
            tunnelDevice!,
            sessionId,
            tabId,
            { terminal_id: terminalId },
            { fallbackTabs: nextTabs }
          )
      )
    },
    [runTabMutation, sessionId, tunnelDevice, tunnelManager]
  )

  /** Open a path in a file preview tab (optionally jumping to & highlighting a 1-based line number). */
  const openPathInPanel = useCallback(
    (path: string, line?: number) => {
      const resolved = resolveDevicePath(path, cwd)
      if (!resolved) return
      pushRecentFile(deviceId, sessionId, resolved)
      const currentTabs = panelTabsRef.current
      const targetKey = canonicalFileTabPathKey(resolved)
      const existing = currentTabs.find(
        (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey
      )
      const next = addFileTab(currentTabs, panelActiveRef.current, resolved, newPanelTabId, line)
      if (existing) {
        // Tab already exists on the device; only focus (and jump to line) locally.
        setLocalPanelFocus(next.active, { open: true, tabs: next.tabs })
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find(
              (t) => t.kind === "file" && t.path && canonicalFileTabPathKey(t.path) === targetKey
            )?.id ?? null,
        }
      )
    },
    [cwd, deviceId, runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )

  /** Open a subagent timeline in a new side-panel tab, or focus the tab already showing it. */
  const openSubagentInPanel = useCallback(
    (subagentId: string, title?: string) => {
      const currentTabs = panelTabsRef.current
      const existing = currentTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)
      const next = addSubagentTab(currentTabs, panelActiveRef.current, subagentId, title, newPanelTabId)
      if (existing) {
        const cleanTitle = title?.trim() || undefined
        if (cleanTitle && !existing.title) {
          runTabMutation(
            { tabs: next.tabs, active: next.active, open: true },
            () =>
              tunnelManager!.updateSessionTab(
                tunnelDevice!,
                sessionId,
                existing.id,
                { title: cleanTitle },
                { fallbackTabs: next.tabs }
              )
          )
        } else {
          setLocalPanelFocus(existing.id, { open: true })
        }
        return
      }
      const created = next.tabs.find((t) => t.id === next.active)
      if (!created) return
      runTabMutation(
        { tabs: next.tabs, active: next.active, open: true },
        () =>
          tunnelManager!.openSessionTab(tunnelDevice!, sessionId, toSessionLayoutTab(created), {
            fallbackTabs: next.tabs,
          }),
        {
          preferredActiveOnResolve: (remoteTabs) =>
            remoteTabs.find((t) => t.kind === "subagent" && t.subagentId === subagentId)?.id ?? null,
        }
      )
    },
    [runTabMutation, sessionId, setLocalPanelFocus, tunnelDevice, tunnelManager]
  )
  const remoteLoopback = useRemoteLoopbackLink({
    deviceName: device?.name ?? deviceId,
    isLocalDevice: Boolean(device?.is_local || isLocalDevice(deviceId)),
    deviceOnline: !offline,
    serverUrl: activeAccount?.serverUrl,
    tunnelManager,
    tunnelDevice,
    onOpenOriginal: openExternalUrl,
    onOpenPreview: (_preview, sourceUrl) => openBrowserUrlInPanel(sourceUrl),
    onNotifyExisting: (name) => toast.success(t("loopbackPrompt.openedExisting", { device: name })),
  })

  // Keep stable refs for ThreadEnv callbacks so opening files/subagents/links from the thread always reads fresh tabs
  // without forcing the entire thread to re-memoize whenever panel tabs change.
  const panelOpenRef = useRef({
    openPath: openPathInPanel,
    openSubagent: openSubagentInPanel,
    openUrl: remoteLoopback.openUrl,
  })
  useEffect(() => {
    panelOpenRef.current = {
      openPath: openPathInPanel,
      openSubagent: openSubagentInPanel,
      openUrl: remoteLoopback.openUrl,
    }
  }, [openPathInPanel, openSubagentInPanel, remoteLoopback.openUrl])

  const caps = session?.capabilities
  const canRename = caps?.rename ? caps.rename.available : true
  const canFork = caps?.fork ? caps.fork.available : true
  const canRewind = caps?.rewind ? caps.rewind.available : true
  const canQueue = caps?.queue ? caps.queue.available : true
  const canInterrupt = caps?.interrupt ? caps.interrupt.available : true
  const canSetSelections = caps?.set_selections ? caps.set_selections.available : true
  const canAttachImage = caps?.input_image ? caps.input_image.available : true
  const canAttachFile = caps?.input_file ? caps.input_file.available : true

  const sessionMetaId = session?.id
  const sessionMetaAgent = session?.agent
  const sessionMetaCwd = session?.cwd
  const sessionMetaTitle = session?.title
  const myName = activeAccount?.user.display_name ?? ""
  const myId = activeAccount?.user.id
  const myPub = clientIdentity?.publicKey
  const sharedDevice = Boolean(device && isSharedDevice(device))
  const sharedOwnerName = sharedDevice ? (device?.owner_display_name ?? null) : null
  const currentAuthorPlatform = useMemo(() => detectClientAuthorPlatform(), [])
  const threadEnv = useMemo<ThreadEnv>(
    () => ({
      me: myName,
      whoIs: (author, authorPlatform, authorUserId, authorName) =>
        resolveMessageAuthorLabel({
          author,
          authorPlatform,
          authorUserId,
          authorName,
          currentPlatform: currentAuthorPlatform,
          myUserId: myId,
          myClientId: clientIdentity?.clientId,
          myPublicKey: myPub,
          isSharedDevice: sharedDevice,
          sharedOwnerName,
          t,
        }),
      isOtherUser: (author, authorUserId) =>
        isOtherUserMessage({
          author,
          authorUserId,
          myUserId: myId,
          isSharedDevice: sharedDevice,
        }),
      // Approvals are answered in the dock above the composer; the thread marks the waiting tool call.
      approvals: "host",
      reduceMotion: false,
      imageSrc: (path, _mime, _name, opts) => (opts?.cacheBust ? "" : (sentPreview(path) ?? "")),
      loadImage:
        tunnelManager && tunnelDevice
          ? (path, mime, opts) => {
              if (opts?.force) {
                sharedFilePreviewCache.delete(tunnelDevice.id, path)
              }
              return loadDeviceImage(tunnelManager, tunnelDevice, path, mime, opts)
            }
          : undefined,
      imageRefreshEpoch,
      answer: (requestId, optionId, input) => {
        if (!tunnelManager || !tunnelDevice) return
        void call(() =>
          tunnelManager.interactSession(tunnelDevice, {
            session_id: sessionId,
            interaction_id: requestId,
            action_id: optionId,
            ...(input !== undefined ? { input } : {}),
          })
        )
      },
      open: (target) => {
        const resolved = resolveOpenTarget(target, cwd)
        if (resolved.kind === "app_route") {
          navigateAppRoute(resolved.route)
          return
        }
        if (resolved.kind === "drive") {
          router.push(driveRefHref(resolved.ref))
          return
        }
        if (resolved.kind === "url") {
          panelOpenRef.current.openUrl(resolved.url)
          return
        }
        if (resolved.path) {
          panelOpenRef.current.openPath(resolved.path, resolved.line)
        }
      },
      openSubagent: (subagentId, title) => {
        panelOpenRef.current.openSubagent(subagentId, title)
      },
      sendFollowup: lockedByOtherWriter || providerUnavailable
        ? undefined
        : (prompt) => {
            setInject({ text: prompt, nonce: Date.now() })
          },
      openThread: (threadId) => {
        router.push(sessionHref(deviceId, threadId))
      },
      canOpenMention: (mention) =>
        mention.kind === "session" ||
        mention.kind === "device" ||
        (mention.kind === "file" && !mention.isDir && mention.deviceId === deviceId),
      openMention: (mention) => {
        if (mention.kind === "session") {
          router.push(sessionHref(mention.deviceId, mention.sessionId))
        } else if (mention.kind === "device") {
          router.push(`/devices/${encodeURIComponent(mention.deviceId)}`)
        } else if (mention.kind === "file" && !mention.isDir && mention.deviceId === deviceId) {
          panelOpenRef.current.openPath(resolveDevicePath(mention.path, cwd))
        }
      },
      copy,
      rewind: canRewind
        ? (messageId, filesRestorable) => {
            setRewindFiles(false)
            setRewindTarget({ id: messageId, filesRestorable })
          }
        : undefined,
      regenerate: canRewind
        ? (messageId) => {
            const s = store.get()
            const index = s.messages.findIndex((m) => m.id === messageId)
            const message = s.messages[index]
            if (!message || message.role !== "user") return
            const content = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("")
            if (!content.trim()) return
            if (index > 0 || s.has_more) {
              setRewindFiles(false)
              setRewindTarget({ id: messageId, content, filesRestorable: message.files_restorable })
            } else {
              runRewind({ id: messageId, content }, "conversation")
            }
          }
        : undefined,
      fork: canFork ? forkAt : undefined,
      exportContext: () => setExportContextOpen(true),
      getSlot:
        tunnelManager && tunnelDevice
          ? (slotId) => tunnelManager.getSlot(tunnelDevice, sessionId, slotId)
          : undefined,
      watchSlot:
        tunnelManager && tunnelDevice
          ? (slotId, signal) => tunnelManager.watchSlot(tunnelDevice, sessionId, slotId, signal)
          : undefined,
      sessionMeta:
        sessionMetaId && sessionMetaAgent !== undefined
          ? { id: sessionMetaId, agent: sessionMetaAgent, cwd: sessionMetaCwd ?? "", title: sessionMetaTitle ?? "" }
          : undefined,
      isLocalDevice: Boolean(device?.is_local || isLocalDevice(deviceId)),
    }),
    [call, canFork, canRewind, clientIdentity?.clientId, copy, currentAuthorPlatform, cwd, device?.is_local, deviceId, forkAt, imageRefreshEpoch, isLocalDevice, lockedByOtherWriter, myId, myName, myPub, navigateAppRoute, providerUnavailable, router, runRewind, sessionId, sessionMetaAgent, sessionMetaCwd, sessionMetaId, sessionMetaTitle, sharedDevice, sharedOwnerName, store, t, tunnelDevice, tunnelManager]
  )

  // Lazy on-demand slash command catalog: `watchSession` subscribes with `include_commands: false` so initial
  // session open stays lean; commands load once when the user opens "/" or submits a "/..." invocation.
  const commandsCacheKey = `${deviceId}:${sessionId}`
  const [lazyCommandsState, setLazyCommandsState] = useState<{
    key: string
    status: "idle" | "loading" | "loaded" | "error"
    commands: CommandDescriptor[]
  }>({ key: "", status: "idle", commands: [] })
  const commandsInflightRef = useRef<{ key: string; promise: Promise<CommandDescriptor[]> } | null>(null)

  // Side questions (`/btw`) live in the side panel's btw tab: `/btw <question>` asks there, a bare `/btw` opens it.
  const canSideQuestion = Boolean(info.status?.runtimes?.find((r) => r.id === agentId)?.side_question)
  const showSideQuestions = useCallback(() => {
    openPanelView("btw")
    setPanel(true)
  }, [openPanelView, setPanel])
  const { panel: sideQuestions, open: openSideQuestions } = useSideQuestionTab({
    tunnelManager, device: tunnelDevice, sessionId, available: canSideQuestion, disabled: readOnly, agent: agentName, show: showSideQuestions,
  })

  const buildComposerCommands = useCallback(
    (rawCommands: readonly CommandDescriptorView[]): ComposerCommand[] => {
      const list: ComposerCommand[] = []
      const seen = new Set<string>()
      // Ours, not the agent's: an agent command of the same name would go into the conversation as a turn.
      if (canSideQuestion) {
        seen.add("btw")
        list.push({ name: "btw", description: t("composer.cmdBtw"), run: (arg) => openSideQuestions(arg) })
      }
      for (const cmd of rawCommands) {
        if (cmd.disabled) continue
        const cmdName = cmd.name.replace(/^\//, "")
        if (!cmdName || seen.has(cmdName.toLowerCase())) continue
        seen.add(cmdName.toLowerCase())
        list.push({
          name: cmdName,
          description: cmd.description ?? "",
          ...(cmd.execution !== "action" ? { allowAttachments: true } : {}),
          run: async (arg, delivery) => {
            if (!tunnelManager || !tunnelDevice) return false
            if (cmd.execution === "action") {
              const res = await call(() =>
                tunnelManager.runSessionCommand(tunnelDevice, sessionId, cmd.id, arg || undefined)
              )
              if (res) {
                toast.success(res.notice || t("composer.commandDone"))
                return true
              }
              return false
            }
            return handleSubmit("", delivery, { id: cmd.id, name: cmdName, ...(arg ? { args: arg } : {}) })
          },
        })
      }
      if (canCompact && !seen.has("compact")) {
        list.push({ name: "compact", description: t("composer.cmdCompact"), run: (arg) => compact(arg || undefined) })
      }
      if (canRename && !seen.has("rename")) {
        list.push({
          name: "rename",
          description: t("composer.cmdRename"),
          run: async (arg) => {
            if (arg) await rename(arg)
          },
        })
      }
      if (canFork && lastAssistantId && !seen.has("fork")) {
        list.push({ name: "fork", description: t("composer.cmdFork"), run: () => forkAt(lastAssistantId) })
      }
      if (running && canInterrupt && !seen.has("stop")) {
        list.push({ name: "stop", description: t("composer.cmdStop"), run: handleStop })
      }
      return list
    },
    [call, canCompact, canFork, canInterrupt, canRename, canSideQuestion, compact, forkAt, handleStop, handleSubmit, lastAssistantId, openSideQuestions, rename, running, sessionId, t, tunnelDevice, tunnelManager]
  )

  const activeLazyCommands = lazyCommandsState.key === commandsCacheKey ? lazyCommandsState : null
  const effectiveRawCommands = useMemo<readonly CommandDescriptorView[]>(() => {
    if (session?.commands?.length) return session.commands
    if (activeLazyCommands?.commands.length) return activeLazyCommands.commands
    return []
  }, [activeLazyCommands?.commands, session?.commands])

  const commands = useMemo<ComposerCommand[]>(
    () => buildComposerCommands(effectiveRawCommands),
    [buildComposerCommands, effectiveRawCommands]
  )

  const commandsLoading = activeLazyCommands?.status === "loading"

  const requestCommands = useCallback(async (): Promise<ComposerCommand[]> => {
    if (session?.commands?.length) {
      return buildComposerCommands(session.commands)
    }
    if (activeLazyCommands?.status === "loaded" && activeLazyCommands.commands.length > 0) {
      return buildComposerCommands(activeLazyCommands.commands)
    }
    if (!tunnelManager || !tunnelDevice) {
      return buildComposerCommands([])
    }
    const inflight = commandsInflightRef.current
    if (inflight && inflight.key === commandsCacheKey) {
      const raw = await inflight.promise
      return buildComposerCommands(raw)
    }
    setLazyCommandsState((prev) => ({
      key: commandsCacheKey,
      status: "loading",
      commands: prev.key === commandsCacheKey ? prev.commands : [],
    }))
    const promise = tunnelManager
      .getSessionCommands(tunnelDevice, sessionId)
      .then((loaded) => {
        setLazyCommandsState({ key: commandsCacheKey, status: "loaded", commands: loaded })
        return loaded
      })
      .catch(() => {
        setLazyCommandsState((prev) => ({
          key: commandsCacheKey,
          status: "error",
          commands: prev.key === commandsCacheKey ? prev.commands : [],
        }))
        return [] as CommandDescriptor[]
      })
      .finally(() => {
        if (commandsInflightRef.current?.promise === promise) {
          commandsInflightRef.current = null
        }
      })
    commandsInflightRef.current = { key: commandsCacheKey, promise }
    const raw = await promise
    return buildComposerCommands(raw)
  }, [activeLazyCommands, buildComposerCommands, commandsCacheKey, session?.commands, sessionId, tunnelDevice, tunnelManager])

  const queued = control?.queued ?? []
  const pending = control?.pending ?? []
  const blockingPendingCount = pending.filter((p) => p.blocking !== false).length
  const queueActions = {
    onSteer: (q: QueuedMessage) =>
      tunnelManager && tunnelDevice && void call(() => tunnelManager.steerQueued(tunnelDevice, sessionId, q.client_msg_id)),
    onRemove: (q: QueuedMessage) =>
      tunnelManager && tunnelDevice && void call(() => tunnelManager.cancelQueued(tunnelDevice, sessionId, q.client_msg_id)),
    onEdit: (q: QueuedMessage) => {
      if (!tunnelManager || !tunnelDevice) return
      void call(async () => {
        await tunnelManager.cancelQueued(tunnelDevice, sessionId, q.client_msg_id)
        setInject((prev) => ({ text: q.content, nonce: (prev?.nonce ?? 0) + 1 }))
        // Its files are already on the device: they come back as ready chips (preserving device file_ref flags).
        if (q.attachments?.length) {
          drafts.restore(
            q.attachments.map((att) => ({
              path: att.path,
              name: att.name,
              mime: att.mime,
              size: att.size,
              ...(att.type === "file" && att.isFileRef ? { isFileRef: true } : {}),
            }))
          )
        }
      })
    },
  }

  // While the agent works, the composer says what Enter does instead.
  const placeholder = offline
    ? t("composer.placeholderOffline")
    : t("composer.placeholder", { agent: agentName || "Agent" })

  const handleTogglePanel = useCallback(() => setPanel(!panelOpen), [panelOpen, setPanel])
  const handleClosePanel = useCallback(() => setPanel(false), [setPanel])
  const handleActivatePanelTab = useCallback(
    (id: string) => {
      setLocalPanelFocus(id, { open: true })
    },
    [setLocalPanelFocus]
  )
  const handleAttachDeviceFile = useCallback(() => setDeviceFileOpen(true), [])
  const headerActions = useMemo(
    () => ({
      rename,
      togglePin: handleTogglePin,
      fork: canFork && lastAssistantId ? () => forkAt(lastAssistantId) : undefined,
      compact: () => compact(),
      reload: () => void reload(),
      details: () => setDetailsOpen(true),
      copyId: () => copy(sessionId),
      exportContext: () => setExportContextOpen(true),
      exportJson,
      toggleHide: () => void handleToggleHide(),
    }),
    [canFork, compact, copy, exportJson, forkAt, handleToggleHide, handleTogglePin, lastAssistantId, reload, rename, sessionId]
  )
  const runtimeSupportsUsage = Boolean(
    (!device || !isSharedDevice(device)) && info.status?.runtimes.find((r) => r.id === agentId)?.usage
  )
  const composerUsageContext = useMemo(
    () => ({
      tunnelManager,
      device: tunnelDevice,
      agentId,
      supported: runtimeSupportsUsage,
    }),
    [agentId, runtimeSupportsUsage, tunnelDevice, tunnelManager]
  )
  const composerContext = useMemo(
    () => (
      <ContextMeter
        usage={control?.usage}
        canCompact={canCompact}
        compactDisabled={readOnly || running}
        onCompact={() => compact()}
      />
    ),
    [canCompact, compact, control?.usage, readOnly, running]
  )

  const panel = (
    <ThreadEnvContext.Provider value={threadEnv}>
      <ConnectedSidePanel
        store={store}
        open={panelOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        deviceName={device?.name ?? deviceId}
        sessionId={sessionId}
        cwd={cwd}
        cwdPending={Boolean(!cwd && connecting)}
        control={control}
        threadEnv={threadEnv}
        detail={prefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL}
        tabs={panelTabs}
        activeId={panelActiveId}
        onActivate={handleActivatePanelTab}
        onCloseTab={closePanelTabFor}
        onCloseTabs={closePanelTabsFor}
        onReorderTabs={reorderPanelTabsFor}
        onNewTab={addBlankPanelTab}
        onOpenView={openPanelView}
        onOpenPath={openPathInPanel}
        onOpenSubagent={openSubagentInPanel}
        onOpenBrowserUrl={openBrowserUrlInPanel}
        onBrowserMeta={setPanelTabBrowser}
        onTerminal={setPanelTabTerminal}
        onMissingCwd={reportMissingCwd}
        onClose={handleClosePanel}
        clearWinTitlebar={!isMobile}
        sideQuestions={sideQuestions}
        className="h-full"
      />
    </ThreadEnvContext.Provider>
  )

  const noMessages = timelineMeta.noMessages
  // The device reports how far it has got reading history; neither `loading` nor `failed` is an empty conversation.
  const loadState = control?.load?.state ?? "ready"
  const loadError = control?.load?.error
  // Nothing said yet: the greeting and the composer sit in the middle; the first message moves the composer down.
  const centered =
    !connecting &&
    Boolean(tunnelManager) &&
    noMessages &&
    loadState === "ready" &&
    !offline &&
    !connectError &&
    !lockedByOtherWriter &&
    !providerUnavailable &&
    !timelineMeta.has_more
  const drop = useDropZone((files) => drafts.add(files), !readOnly)

  if (!device && workbenchReady) {
    if (!devicesLoaded) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <header
            className={cn(
              "desktop-drag desktop-win-header-end flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4",
              (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
            )}
          >
            <SidebarReopen />
          </header>
          {meshError ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 pb-14 text-center">
              <p className="text-base font-semibold text-foreground">{t("devices.listLoadFailed")}</p>
              <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">{meshError}</p>
              <div className="mt-5 flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={retryMesh}>
                  <RefreshCwIcon className="size-3.5" />
                  {t("wb.retry")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => router.push("/")}>
                  {t("conv.backToWorkbench")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          )}
        </div>
      )
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <header
          className={cn(
            "desktop-drag desktop-win-header-end flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4",
            (isMobile || sidebarState === "collapsed") && "desktop-mac-collapsed-clearance"
          )}
        >
          <SidebarReopen />
        </header>
        <div className="flex flex-1 flex-col items-center justify-center px-6 pb-14 text-center">
          <LaptopIcon className="size-8 stroke-[1.5] text-muted-foreground" />
          <h2 className="mt-4 text-base font-semibold text-foreground">
            {t("conv.deviceUnavailableTitle")}
          </h2>
          <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
            {t("conv.deviceUnavailableDesc")}
          </p>
          <Button size="sm" className="mt-5" onClick={() => router.push("/")}>
            {t("conv.backToWorkbench")}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div ref={rowRef} className="relative flex min-h-0 flex-1 overflow-hidden">
        <MessageScrollerProvider actionsRef={scrollerActionsRef}>
        <div
          data-soft-edge-scroll-scope=""
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          {...drop.handlers}
        >
          <DropOverlay show={drop.over} />

          {connectError?.code === "e2e_not_paired" || connectError?.code === "tunnel_revoked" ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
              <LockIcon className="size-8 stroke-[1.5] text-warning" />
              <h2 className="mt-4 text-base font-semibold text-foreground">{t("devices.unpaired")}</h2>
              <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">{t("devices.unpairedHint")}</p>
              <Button size="sm" className="mt-5" onClick={() => setPairOpen(true)}>{t("devices.pair")}</Button>
            </div>
          ) : connectError && !timelineMeta.hasMessages ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
              <p className="max-w-md text-sm font-medium text-foreground">
                {connectError.code === "e2e_required_locally"
                  ? t(isDesktopApp() ? "devices.locallyLockedErrorDesktop" : "devices.locallyLockedError")
                  : connectError.message}
              </p>
              {connectError.code === "e2e_required_locally" && device?.mode_hint === "normal" && trust ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-4"
                  onClick={() => requestNormalFallbackConfirm(device.id)}
                >
                  {t("devices.normalFallbackAction")}
                </Button>
              ) : (
                <Button variant="outline" size="sm" className="mt-4" onClick={() => setRetryNonce((n) => n + 1)}>
                  <RefreshCwIcon className="size-3.5" />
                  {t("common.refresh")}
                </Button>
              )}
            </div>
          ) : !connecting && control?.load?.state === "failed" && noMessages ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
              <p className="text-base font-semibold text-foreground">{t("conv.loadFailedTitle")}</p>
              <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
                {t("conv.loadFailedHint", { error: loadError ?? t("conv.loadFailedUnknown") })}
              </p>
              <Button variant="outline" size="sm" className="mt-5" onClick={() => setRetryNonce((n) => n + 1)}>
                <RefreshCwIcon className="size-3.5" />
                {t("common.refresh")}
              </Button>
            </div>
          ) : (
            <>
              {centered ? (
                <div key="greeting" className="flex min-h-0 flex-1 flex-col items-center justify-end px-6 pt-16 pb-8 text-center">
                  <p className="font-heading text-2xl font-semibold tracking-tight text-foreground">{t("conv.emptyTitle")}</p>
                  <p className="mt-2 max-w-md text-sm text-muted-foreground">
                    {t("conv.emptyHint", {
                      agent: agentName || "Agent",
                      cwd: cwd ? tildePath(cwd) : "~",
                      device: device?.name ?? deviceId,
                    })}
                  </p>
                </div>
              ) : (
              <ScrollRootContext.Provider key="thread" value={getScrollRoot}>
                <ThreadEnvContext.Provider value={threadEnv}>
                  <MessageScroller key={`${deviceId}:${sessionId}`} className="relative min-h-0 flex-1">
                    {preFillingFirstScreen && (
                      <div
                        aria-hidden="false"
                        className="absolute inset-0 z-10 overflow-hidden bg-background px-4 pt-[calc(4.5rem+env(safe-area-inset-top,0px))] sm:px-6"
                      >
                        <ConversationSkeleton />
                      </div>
                    )}
                    <MessageScrollerViewport
                      ref={setViewportRef}
                      data-soft-edge-scroller=""
                      className={cn(
                        "scroll-pt-[calc(4.5rem+env(safe-area-inset-top,0px))] px-4 pt-[calc(4.5rem+env(safe-area-inset-top,0px))] sm:px-6",
                        preFillingFirstScreen && "pointer-events-none opacity-0"
                      )}
                    >
                      <MessageScrollerContent className="mx-auto w-full max-w-3xl pb-[calc(var(--composer-h,0px)+4.5rem)]">
                        {timelineMeta.has_more && !noMessages && (
                          <div className="flex min-h-8 items-center justify-center pb-2">
                            {(scrollRestState.holdingTop || (timelineMeta.loadingOlder && scrollRestState.movingOrHeld)) ? (
                              <span className="text-xs text-muted-foreground">
                                {t("sessions.releaseToLoadOlder")}
                              </span>
                            ) : timelineMeta.loadingOlder ? (
                              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                <LoaderCircleIcon className="size-3.5 animate-spin" />
                                {t("sessions.loadingOlder")}
                              </span>
                            ) : (
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  autoFillStateRef.current.stopped = false
                                  void loadOlder({ deferUntilRest: false })
                                }}
                              >
                                {t("sessions.loadOlder")}
                              </Button>
                            )}
                          </div>
                        )}
                        {(connecting && noMessages) || (noMessages && loadState === "loading") ? (
                          <ConversationSkeleton />
                        ) : noMessages ? (
                          <p className="py-24 text-center text-sm text-muted-foreground">
                            {offline
                              ? t("conv.offlineEmpty")
                              : lockedByOtherWriter || providerUnavailable
                                ? t("conv.lockedEmpty")
                                : t("common.loading")}
                          </p>
                        ) : (
                          <ConnectedThread store={store} detail={prefs.detail ?? DEFAULT_CHAT_DETAIL} />
                        )}
                      </MessageScrollerContent>
                    </MessageScrollerViewport>
                    <ConversationFloatingBottomRow
                      key={`${deviceId}:${sessionId}`}
                      slots={control?.slots}
                      sessionRunning={running}
                      tunnelManager={tunnelManager}
                      device={tunnelDevice}
                      sessionId={sessionId}
                      scrollButton={<MessageScrollerButton direction="end" inline />}
                    />
                  </MessageScroller>
                </ThreadEnvContext.Provider>
              </ScrollRootContext.Provider>
              )}

              <div
                key="composer"
                ref={composerRef}
                className={cn(
                  "px-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-6 sm:pb-[max(1rem,env(safe-area-inset-bottom,0px))]",
                  // Over the thread, which scrolls under it; the see-through room around the box lets clicks through.
                  centered ? "shrink-0" : "pointer-events-none absolute inset-x-0 bottom-0 z-10"
                )}
              >
                {!centered && <ProgressiveBlur direction="bottom" />}
                <div className={cn("relative mx-auto w-full max-w-3xl", !centered && "pointer-events-auto")}>
                  {(() => {
                    if (lockedByOtherWriter) {
                      return (
                        <LockedSessionBar
                          agent={agentName || "Agent"}
                          checking={retryingTakeover}
                          disabled={transportReadOnly}
                          onRetry={() => void pollLockedSession(true)}
                        />
                      )
                    }
                    if (providerUnavailable) {
                      return (
                        <ProviderLockedSessionBar
                          agent={agentName || "Agent"}
                          threadProvider={session?.provider_lock?.thread_provider}
                          activeProvider={session?.provider_lock?.active_provider}
                          availableProviders={session?.provider_lock?.available_providers ?? []}
                          continuing={continuingWithProvider}
                          disabled={transportReadOnly}
                          onContinue={(providerId, providerName) =>
                            void continueWithProvider(providerId, providerName)
                          }
                        />
                      )
                    }
                    const hasBlockingApproval = pending.some((p) => p.blocking !== false)
                    const queueTray = (
                      <QueueRows
                        queued={queued}
                        canSteer={(control?.steer ?? "interrupt") !== "none"}
                        disabled={readOnly}
                        detached={hasBlockingApproval && pending.length > 1}
                        {...queueActions}
                      />
                    )
                    const approvalDock = (
                      <ConnectedApprovalDock
                        store={store}
                        pending={pending}
                        agent={agentName || "Agent"}
                        disabled={readOnly}
                        className={hasBlockingApproval ? undefined : "mb-2"}
                        onOpenSlot={(slotId) => {
                          const title = control?.slots?.find((s) => s.id === slotId)?.title
                          openSubagentInPanel(slotId, title)
                        }}
                        onAnswer={async (requestId, optionId, input) => {
                          if (!tunnelManager || !tunnelDevice) return
                          await call(() =>
                            tunnelManager.interactSession(tunnelDevice, {
                              session_id: sessionId,
                              interaction_id: requestId,
                              action_id: optionId,
                              ...(input !== undefined ? { input } : {}),
                            })
                          )
                        }}
                      />
                    )
                    if (hasBlockingApproval) {
                      return (
                        <>
                          {queueTray}
                          {approvalDock}
                        </>
                      )
                    }
                    return (
                      <>
                        {approvalDock}
                        <Composer
                          agent={agentName || "Agent"}
                          config={session?.config ?? []}
                          configLoading={!session}
                          onConfig={handleConfig}
                          usageContext={composerUsageContext}
                          running={running}
                          steer={control?.steer ?? "interrupt"}
                          defaultRunningDelivery={prefs.sendWhileRunning ?? "queue"}
                          disabled={readOnly}
                          placeholder={placeholder}
                          drafts={drafts}
                          draftKey={`${deviceId}:${sessionId}`}
                          inject={inject}
                          commands={commands}
                          commandsLoading={commandsLoading}
                          onRequestCommands={!readOnly ? requestCommands : undefined}
                          canAttachImage={canAttachImage}
                          canAttachFile={canAttachFile}
                          canQueue={canQueue}
                          canSetSelections={canSetSelections}
                          onAttachDeviceFile={!readOnly ? handleAttachDeviceFile : undefined}
                          mentionContext={{ deviceId, cwd, sessionId }}
                          context={composerContext}
                          above={queueTray}
                          onSubmit={handleSubmit}
                          onStop={canInterrupt ? handleStop : undefined}
                          autoFocus={centered}
                        />
                      </>
                    )
                  })()}
                </div>
              </div>
              {centered && <div key="below" aria-hidden className={cn("min-h-0 flex-[1.3]")} />}
            </>
          )}

          {/* Render the overlaid drag header after MessageScroller so scrolled content never masks -webkit-app-region: drag in Electron. */}
          <ConversationHeader
            title={title}
            deviceId={deviceId}
            deviceName={device?.name}
            agent={agentId || undefined}
            agentName={agentId ? agentName : undefined}
            cwd={cwd}
            state={control?.state ?? summary?.state}
            encrypted={encrypted}
            paired={Boolean(trust || isLocalDevice(deviceId))}
            pinned={pinned}
            hidden={sessionHidden}
            panelOpen={panelOpen}
            onTogglePanel={handleTogglePanel}
            canCompact={canCompact}
            canRename={canRename}
            canHide={canHideSession}
            reloading={reloading || retryingTakeover}
            pendingCount={blockingPendingCount}
            readOnly={readOnly}
            canReload={!transportReadOnly}
            clearWinTitlebar={!(panelOpen && panelDocked && !isMobile)}
            actions={headerActions}
          />

          <SessionStatusCapsule
            hasMessages={!noMessages}
            offline={offline}
            reconnecting={reconnecting}
            reconnectAttempt={reconnectAttempt}
            connectError={connectError}
            meshConnected={meshConnected}
            meshReconnecting={meshReconnecting}
            meshReconnectAttempt={meshReconnectAttempt}
            meshError={meshError}
            canNormalFallback={Boolean(device?.mode_hint === "normal" && trust)}
            loadFailed={control?.load?.state === "failed"}
            loadError={loadError}
            missingCwd={missingCwdNotice?.sessionId === sessionId ? missingCwdNotice.cwd : null}
            blockingPendingCount={blockingPendingCount}
            onRetry={() => {
              retryMesh()
              setRetryNonce((n) => n + 1)
            }}
            onNormalFallback={() => {
              if (device) requestNormalFallbackConfirm(device.id)
            }}
          />
        </div>
        </MessageScrollerProvider>

        {/* Side panel: beside the thread when both fit, over it when not; a bottom sheet on phones. */}
        {!isMobile && rowWidth > 0 && (
          <Dock
            open={panelOpen}
            spec={panelWidthSpec}
            cap={panelCap}
            overlay={!panelDocked}
            resizeLabel={t("shell.resizePanel")}
            resizeTitle={t("shell.resizeHint")}
          >
            {panel}
          </Dock>
        )}
      </div>

      {isMobile && (
        <MobilePanelSheet
          open={panelOpen}
          onOpenChange={(open) => setPanel(open)}
          title={t("conv.togglePanel")}
        >
          {panel}
        </MobilePanelSheet>
      )}

      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("conv.details")}</DialogTitle>
          </DialogHeader>
          <dl className="divide-y divide-border text-sm">
            {[
              [t("conv.id"), sessionId, true],
              [t("newConv.device"), device?.name ?? deviceId, false],
              [t("newConv.agent"), agentName, false],
              [
                t("conv.directory"),
                cwd ? (
                  <span key="cwd-row" className="inline-flex max-w-full items-center justify-end gap-1">
                    <span className="min-w-0 break-all">{tildePath(cwd)}</span>
                    {isDesktopLocalTarget({ device, deviceId, tunnelManager, isLocalDevice }) && (
                      <LocalFolderOpenButton path={cwd} className="shrink-0" />
                    )}
                  </span>
                ) : (
                  "—"
                ),
                true,
              ],
              [t("conv.branch"), session?.branch ?? "—", true],
              [t("conv.state"), control?.state ?? summary?.state ?? "—", false],
              [t("conv.messages"), <DetailsMessageCount key="msg-count" store={store} sessionCount={session?.message_count} />, false],
              [
                t("conv.created"),
                session?.created_at ? new Date(session.created_at).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US") : "—",
                false,
              ],
            ].map(([label, value, mono]) => (
              <div key={String(label)} className="flex items-start justify-between gap-4 py-2.5">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd className={mono ? "min-w-0 font-mono text-xs break-all text-foreground" : "text-right text-foreground"}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>

      <ExportContextDialog
        open={exportContextOpen}
        onOpenChange={setExportContextOpen}
        sessionId={sessionId}
        offline={offline || !tunnelManager || !tunnelDevice}
        onExport={(params, signal) => {
          if (!tunnelManager || !tunnelDevice) {
            return Promise.reject(new Error(t("exportContext.offlineDesc")))
          }
          return tunnelManager.exportSessionContext(tunnelDevice, params, signal)
        }}
        onHandoff={({ file }) => {
          const handoffId = stashContextHandoff({
            file,
            prompt: t("exportContext.handoffPrompt"),
            sourceTitle: title,
            sourceAgent: agentName || agentId || undefined,
            sourceDeviceId: deviceId,
            sourceCwd: cwd || undefined,
          })
          const nextParams = new URLSearchParams()
          if (deviceId) nextParams.set("device", deviceId)
          if (cwd) nextParams.set("cwd", cwd)
          nextParams.set("handoff", handoffId)
          router.push(`/new?${nextParams.toString()}`)
        }}
      />

      <Dialog
        open={rewindTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRewindTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{rewindTarget?.content ? t("conv.regenerateTitle") : t("conv.rewindTitle")}</DialogTitle>
            <DialogDescription>
              {rewindTarget?.content ? t("conv.regenerateDesc") : t("conv.rewindDesc")}
            </DialogDescription>
          </DialogHeader>
          {rewindTarget?.filesRestorable && (
            <label className="flex items-start gap-2.5 rounded-2xl bg-card px-3.5 py-3 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={rewindFiles}
                onChange={(e) => setRewindFiles(e.target.checked)}
                className="mt-1 size-4 accent-foreground"
              />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium text-foreground">{t("aap.rewindFilesOption")}</span>
                <span className="block text-xs text-muted-foreground">{t("aap.rewindFilesHint")}</span>
              </span>
            </label>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRewindTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant={rewindTarget?.content ? "default" : "destructive"}
              onClick={() => {
                const target = rewindTarget
                const mode = target?.filesRestorable && rewindFiles ? "both" : "conversation"
                setRewindTarget(null)
                if (target) runRewind(target, mode)
              }}
            >
              {rewindTarget?.content ? t("conv.regenerate") : t("conv.rewind")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DeviceFilePickerDialog
        open={deviceFileOpen}
        onOpenChange={setDeviceFileOpen}
        tunnelManager={tunnelManager}
        device={tunnelDevice}
        deviceName={device?.name ?? deviceId}
        start={cwd}
        onPick={(file) => drafts.addFileRef(file.path, file.name, file.size)}
      />

      <PairDeviceDialog
        open={pairOpen}
        onOpenChange={(open) => {
          setPairOpen(open)
          if (!open) setRetryNonce((n) => n + 1)
        }}
        deviceNameHint={device?.name}
        deviceId={device?.id}
      />

      <RemoteLoopbackDialog
        target={remoteLoopback.pending}
        deviceName={device?.name ?? deviceId}
        serverUrl={activeAccount?.serverUrl}
        opensInSideBrowser
        onOpenChange={(open) => {
          if (!open) remoteLoopback.setPending(null)
        }}
        onStartForward={remoteLoopback.startForward}
        onOpenOriginal={openExternalUrl}
      />
    </>
  )
}
