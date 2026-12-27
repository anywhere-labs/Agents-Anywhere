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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { LaptopIcon, LoaderCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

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
import {
  ConnectedApprovalDock,
  ConnectedSidePanel,
  ConnectedThread,
  DetailsMessageCount,
  SessionStatusCapsule,
  useTimelineMeta,
} from "@/components/conversation/session-workspace-parts"
import { ConversationFloatingBottomRow } from "@/components/conversation/todo-pill"
import { ScrollRootContext, threadMemory, useWindowTrimmer } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { countLoadedTurns } from "@/lib/aap/timeline-adapter"
import { getDesktopBridge, isDesktopApp, openExternalUrl } from "@/lib/platform/desktop"
import { detectClientAuthorPlatform, isOtherUserMessage, resolveMessageAuthorLabel } from "@/lib/workbench/authors"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  type MessageScrollerHandle,
} from "@/components/ui/message-scroller"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { useSidebar } from "@/components/ui/sidebar"
import { DeviceFilePickerDialog } from "@/components/workbench/device-file-picker"
import { LocalFolderOpenButton } from "@/components/workbench/local-file-actions"
import { MobilePanelSheet } from "@/components/workbench/mobile-panel-sheet"
import { PairDeviceDialog } from "@/components/workbench/pair-device-dialog"
import { SidebarReopen } from "@/components/workbench/sidebar-reopen"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useForegroundWake } from "@/hooks/use-browser-online"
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
} from "@/lib/aap/session-lock"
import type { CommandInvocation, SelectionValue } from "@/lib/aap/web-client"
import { loadDeviceImage, sentPreview } from "@/lib/attachments/previews"
import { driveRefHref } from "@/lib/drive/refs"
import { inspectRpcError, isMissingCwdRpcError } from "@/lib/errors/rpc-error"
import { resolveOpenTarget } from "@/lib/file-refs"
import { useStore } from "@/lib/kernel"
import { isDesktopLocalTarget } from "@/lib/platform/local-file-actions"
import { useRouteParams } from "@/lib/platform/route-params"
import {
  SessionRuntimeProvider,
  useSessionRuntime,
  useSessionRuntimeLiveSync,
} from "@/lib/state/use-session-runtime"
import { useWorkbench } from "@/lib/state/workbench-context"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import { stashContextHandoff } from "@/lib/workbench/context-handoff"
import { didOlderHistoryAdvance, shouldAutoFillOlderHistory } from "@/lib/timeline/auto-fill"
import { createScrollRestMonitor, type ScrollRestMonitor, type ScrollRestState } from "@/lib/timeline/scroll-settle"
import {
  isSharedDevice,
  type CommandDescriptorView,
  type FilePart,
  type ImagePart,
  type QueuedMessage,
} from "@/lib/types/v3"
import { applyAutoReorderOnSend } from "@/lib/workbench/auto-reorder"
import { conversationTitle } from "@/lib/workbench/title"
import { useDevice, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { DEFAULT_CHAT_DETAIL, DEFAULT_SUBAGENT_DETAIL, toggleIn, useLocalPrefs } from "@/lib/workbench/local-prefs"
import { resolveDevicePath } from "@/lib/workbench/tree"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { cn } from "@/lib/utils"
import { signInNeeded, signInText } from "@/lib/workbench/sign-in"
import { agentLabel, deviceHref, isWorktreePath, sessionHref, sessionKey, tildePath } from "@/lib/workbench/tree"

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

  const offline = device?.presence === "offline"
  const isMobile = useIsMobile()
  const [sheetOpen, setSheetOpen] = useState(false)
  const panelSessionKey = `${deviceId}:${sessionId}`
  const panelOpenKey = `${PANEL_OPEN_KEY_PREFIX}:${panelSessionKey}`
  const [desktopPanelOpen, setDesktopPanelOpen] = usePanelOpen(panelOpenKey)
  const panelOpen = isMobile ? sheetOpen : desktopPanelOpen
  const setPanelOpenLocal = useCallback(
    (open: boolean) => {
      if (!open) void getDesktopBridge()?.browser?.hideAll()
      if (isMobile) setSheetOpen(open)
      else setDesktopPanelOpen(open)
    },
    [isMobile, setDesktopPanelOpen]
  )

  const runtime = useSessionRuntime({
    deviceId,
    sessionId,
    tunnelManager,
    tunnelDevice,
    offline,
    paired,
    initialRemoteLayout: summary?.layout ?? null,
    patchLocalSessionMeta,
    refreshSessions,
    onPanelOpenRequested: setPanelOpenLocal,
    onLockedSessionUnlocked: () => toast.success(t("conv.takeoverSucceeded")),
  })
  const store = runtime.timeline
  const timelineMeta = useTimelineMeta(store)
  const {
    connecting,
    connectError,
    reloading,
    retryingTakeover,
    continuingWithProvider,
    imageRefreshEpoch,
    commandsState,
    panel: panelSyncState,
  } = useStore(runtime.store, (s) => ({
    connecting: s.connecting,
    connectError: s.connectError,
    reloading: s.reloading,
    retryingTakeover: s.retryingTakeover,
    continuingWithProvider: s.continuingWithProvider,
    imageRefreshEpoch: s.imageRefreshEpoch,
    commandsState: s.commandsState,
    panel: s.panel,
  }))
  const panelTabs = panelSyncState.tabs
  const panelActiveId = panelSyncState.activeId
  const [retryCount, setRetryCount] = useState(0)
  const triggerRetryWatch = useCallback(() => {
    setRetryCount((n) => n + 1)
    runtime.actions.retryWatch()
  }, [runtime.actions])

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
  useForegroundWake()
  const [pairOpen, setPairOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [exportContextOpen, setExportContextOpen] = useState(false)
  const [deviceFileOpen, setDeviceFileOpen] = useState(false)
  const [inject, setInject] = useState<{ text: string; nonce: number } | null>(null)
  // Rewinding drops a message and everything after it (and the agent's context): asked first. With `content`, the
  // prompt is sent again (regenerate).
  const [rewindTarget, setRewindTarget] = useState<{ id: string; content?: string; filesRestorable?: boolean } | null>(null)
  const [rewindFiles, setRewindFiles] = useState(false)
  const reportMissingCwd = useCallback(
    (path: string) => runtime.actions.reportMissingCwd(path),
    [runtime.actions]
  )

  const getScrollRoot = useCallback(() => viewportRef.current, [])
  useWindowTrimmer(store, getScrollRoot)

  // Reset remembered turn/block heights synchronously in `useLayoutEffect` scoped to the new
  // session so departing turns' unmount snapshots can never pollute the incoming session.
  // Passive cleanup releases memory ONLY if this session still owns `activeScope` (PathKeyed-safe).
  useLayoutEffect(() => {
    threadMemory.reset(`${deviceId}:${sessionId}`)
  }, [deviceId, sessionId])

  useEffect(() => {
    const scope = `${deviceId}:${sessionId}`
    return () => {
      threadMemory.releaseScope(scope)
    }
  }, [deviceId, sessionId])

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
  const transportReadOnly = !device || offline || Boolean(connectError)
  const lockedByOtherWriter = isSessionLockedByOtherWriter(session?.capabilities)
  const providerUnavailable = isSessionProviderUnavailable(session?.capabilities)
  const readOnly = transportReadOnly || lockedByOtherWriter || providerUnavailable
  const pinned = Boolean(summary?.pinned) || prefs.pins.includes(`${deviceId}:${sessionId}`)
  const remoteLayout = session?.layout ?? summary?.layout ?? null
  const liveBlockingCount = (control?.pending ?? []).filter((p) => p.blocking !== false).length

  useSessionRuntimeLiveSync(runtime, {
    remoteLayout,
    unread: Boolean(summary?.unread),
    canSync: Boolean(tunnelManager && tunnelDevice && !offline),
    lockedPollingEnabled: Boolean(lockedByOtherWriter && !transportReadOnly && tunnelManager && tunnelDevice),
    summarySync: {
      liveState: control?.state,
      liveTitle: session?.title,
      liveBlockingCount,
      resolvedTitle: title,
      summaryState: summary?.state,
      summaryTitle: summary?.title,
      hasSummary: Boolean(summary),
    },
  })

  // Auto-fill the first viewport whenever earlier history exists (`has_more`) but the initial messages do not yet
  // fill > 1 viewport, holding the conversation skeleton until pre-fill settles so the first reveal is full & scrollable.
  const autoFillStateRef = useRef<{ key: string; attempts: number; stopped: boolean; inFlight: boolean }>({
    key: "",
    attempts: 0,
    stopped: false,
    inFlight: false,
  })
  const scheduleAutoFillRef = useRef<(() => void) | null>(null)
  const autoFillKey = `${deviceId}:${sessionId}:${retryCount}`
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
      void call(() => runtime.actions.setConfig(configId, value))
    },
    [call, runtime.actions, tunnelDevice, tunnelManager]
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

  const continueWithProvider = useCallback(
    async (providerId: string, providerName: string) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly || continuingWithProvider) return
      const res = await runtime.actions.continueWithProvider(providerId)
      if (res.status === "error") {
        showError(res.error)
        return
      }
      if (res.status === "ok" && res.createdSession) {
        const created = res.createdSession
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
    },
    [continuingWithProvider, cwd, deviceId, prependLocalSession, refreshSessions, router, runtime.actions, showError, t, transportReadOnly, tunnelDevice, tunnelManager]
  )

  const pollLockedSession = useCallback(
    async (manual: boolean) => {
      if (!tunnelManager || !tunnelDevice || transportReadOnly) return
      const res = await runtime.actions.pollLockedSession(manual)
      if (res.status === "still_locked" && manual) {
        toast.message(t("conv.takeoverStillLocked", { agent: agentName || "Agent" }))
      } else if (res.status === "error" && manual) {
        showError(res.error)
      }
    },
    [agentName, runtime.actions, showError, t, transportReadOnly, tunnelDevice, tunnelManager]
  )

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
    const res = await runtime.actions.reload()
    if (res.status === "ok") {
      setRetryCount((n) => n + 1)
      toast.success(res.notice || t("conv.reloaded"))
    } else if (res.status === "busy") {
      toast.error(t("conv.reloadWhileRunning"))
    } else if (res.status === "error") {
      showError(res.error)
    }
  }, [
    control?.state,
    liveBlockingCount,
    lockedByOtherWriter,
    pollLockedSession,
    reloading,
    runtime.actions,
    showError,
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
    const resolvedDeviceName = device?.name || info.status?.device_name || snap.session?.device.name
    const exportedSession = snap.session
      ? {
          ...snap.session,
          message_count: Math.max(snap.session.message_count ?? 0, countLoadedTurns(snap.messages)),
          device: {
            ...snap.session.device,
            ...(resolvedDeviceName ? { name: resolvedDeviceName } : {}),
          },
        }
      : snap.session
    const blob = new Blob([JSON.stringify({ session: exportedSession, control: snap.control, messages: snap.messages }, null, 2)], {
      type: "application/json",
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${(title || sessionId).replace(/[\\/:*?"<>|]+/g, "_")}.json`
    a.click()
    runtime.actions.scheduleBlobRevoke(url, 5000)
  }, [device?.name, info.status?.device_name, runtime.actions, sessionId, store, title])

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
  // The room the conversation has: the panel docks while the thread keeps MIN_THREAD beside it,
  // and lies over the thread when it would not.
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>()
  const panelDocked = rowWidth - MIN_THREAD >= PANEL_WIDTH_MIN
  const panelCap = panelDocked ? rowWidth - MIN_THREAD : Math.round(rowWidth * 0.88)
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

  const setPanel = setPanelOpenLocal
  const {
    openPanelView,
    addBlankPanelTab,
    closePanelTab: closePanelTabFor,
    closePanelTabs: closePanelTabsFor,
    reorderPanelTabs: reorderPanelTabsFor,
    openBrowserUrl: openBrowserUrlInPanel,
    setBrowserMeta: setPanelTabBrowser,
    setTerminalId: setPanelTabTerminal,
    openSubagentInPanel,
    setLocalPanelFocus,
  } = runtime.actions
  const openPathInPanel = useCallback(
    (path: string, line?: number) => runtime.actions.openPathInPanel(path, line, cwd),
    [cwd, runtime.actions]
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

  const buildComposerCommands = useCallback(
    (rawCommands: readonly CommandDescriptorView[]): ComposerCommand[] => {
      const list: ComposerCommand[] = []
      const seen = new Set<string>()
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
    [call, canCompact, canFork, canInterrupt, canRename, compact, forkAt, handleStop, handleSubmit, lastAssistantId, rename, running, sessionId, t, tunnelDevice, tunnelManager]
  )

  const effectiveRawCommands = useMemo<readonly CommandDescriptorView[]>(() => {
    if (session?.commands?.length) return session.commands
    if (commandsState.commands.length) return commandsState.commands
    return []
  }, [commandsState.commands, session?.commands])

  const commands = useMemo<ComposerCommand[]>(
    () => buildComposerCommands(effectiveRawCommands),
    [buildComposerCommands, effectiveRawCommands]
  )

  const commandsLoading = commandsState.status === "loading"

  const requestCommands = useCallback(async (): Promise<ComposerCommand[]> => {
    if (!tunnelManager || !tunnelDevice) {
      return buildComposerCommands(session?.commands ?? [])
    }
    const raw = await runtime.actions.loadCommands(session?.commands)
    return buildComposerCommands(raw)
  }, [buildComposerCommands, runtime.actions, session?.commands, tunnelDevice, tunnelManager])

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
    <SessionRuntimeProvider store={runtime.store} actions={runtime.actions}>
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
                <Button variant="outline" size="sm" className="mt-4" onClick={triggerRetryWatch}>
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
              <Button variant="outline" size="sm" className="mt-5" onClick={triggerRetryWatch}>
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
            sessionId={sessionId}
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
            meshConnected={meshConnected}
            meshReconnecting={meshReconnecting}
            meshReconnectAttempt={meshReconnectAttempt}
            meshError={meshError}
            canNormalFallback={Boolean(device?.mode_hint === "normal" && trust)}
            loadFailed={control?.load?.state === "failed"}
            loadError={loadError}
            blockingPendingCount={blockingPendingCount}
            onRetry={() => {
              retryMesh()
              triggerRetryWatch()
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
          if (!open) triggerRetryWatch()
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
    </SessionRuntimeProvider>
  )
}
