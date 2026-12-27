"use client"

/**
 * Pure React conversation workspace helpers & fine-grained session runtime consumers extracted
 * from `app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx`.
 *
 * Performance invariant: `ConnectedThread` renders pure React `<Thread>` / `TurnCache` /
 * `LazyTurn` / `steps.tsx` / `Markdown` directly with ZERO `<Slot>` or `<SlotErrorBoundary>`
 * wrappers on message rows or tool steps.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type * as React from "react"

import { ApprovalDock } from "@/components/conversation/approval-dock"
import { SidePanel } from "@/components/conversation/side-panel"
import type { DetailMode } from "@/components/conversation/steps"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { useI18n } from "@/components/i18n-provider"
import { MessageScrollerItem, useMessageScroller } from "@/components/ui/message-scroller"
import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useBrowserOnline } from "@/hooks/use-browser-online"
import { countLoadedTurns } from "@/lib/aap/timeline-adapter"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useSessionRuntimeSlice } from "@/lib/state/use-session-runtime"
import type { TimelineState, TimelineStore } from "@/lib/timeline/store"
import type { Control, Message, Session, ToolPart } from "@/lib/types/v3"
import { canonicalFileTabPathKey, isWorktreePath, resolveDevicePath, tildePath } from "@/lib/workbench/tree"

const WebThreadItem: ThreadItem = ({ id, anchor, children }) => (
  <MessageScrollerItem data-turn-id={id} scrollAnchor={anchor}>
    {children}
  </MessageScrollerItem>
)

const EMPTY_MESSAGES: Message[] = []
const noopSubscribe = () => () => {}

export interface TimelineMeta {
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
 * Subscribe only to coarse timeline metadata so `SessionWorkspacePage` (and its Composer, Header,
 * and idle SidePanel) skips re-rendering on every in-flight streaming text/tool chunk.
 */
export function useTimelineMeta(store: TimelineStore): TimelineMeta {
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

export function ConnectedThread({ store, detail }: { store: TimelineStore; detail: DetailMode }) {
  const timeline = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  return <Thread state={timeline} Item={WebThreadItem} showQueued={false} detail={detail} />
}

export function ConnectedApprovalDock({
  store,
  ...props
}: Omit<React.ComponentProps<typeof ApprovalDock>, "messages"> & { store: TimelineStore }) {
  const hasPending = props.pending.length > 0
  const messages = useSyncExternalStore(
    hasPending ? store.subscribe : noopSubscribe,
    () => (hasPending ? store.snapshot().messages : EMPTY_MESSAGES),
    () => EMPTY_MESSAGES,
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

export function ConnectedSidePanel({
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
    () => EMPTY_MESSAGES,
  )
  const activeFileEditVersion = useSyncExternalStore(
    open && activeFilePath ? store.subscribe : noopSubscribe,
    () => (open && activeFilePath ? countCompletedFileEdits(store.snapshot().messages, activeFilePath, props.cwd) : 0),
    () => 0,
  )
  return <SidePanel {...props} messages={messages} activeFileEditVersion={activeFileEditVersion} />
}

export function DetailsMessageCount({ store, sessionCount }: { store: TimelineStore; sessionCount?: number }) {
  const getCount = () => {
    const messages = store.snapshot().messages
    if (sessionCount !== undefined) return Math.max(sessionCount, countLoadedTurns(messages))
    return messages.length
  }
  const count = useSyncExternalStore(store.subscribe, getCount, getCount)
  return <>{String(count)}</>
}

const RECONNECT_PILL_DEBOUNCE_MS = 350
const RECONNECTED_FLASH_MS = 1600

export function SessionStatusCapsule({
  embedded = false,
  hasMessages,
  offline,
  meshConnected,
  meshReconnecting,
  meshReconnectAttempt,
  meshError,
  canNormalFallback,
  loadFailed,
  loadError,
  blockingPendingCount,
  onRetry,
  onNormalFallback,
}: {
  embedded?: boolean
  hasMessages: boolean
  offline: boolean
  meshConnected: boolean
  meshReconnecting: boolean
  meshReconnectAttempt: number
  meshError: string | null
  canNormalFallback: boolean
  loadFailed: boolean
  loadError?: string
  blockingPendingCount: number
  onRetry: () => void
  onNormalFallback: () => void
}) {
  const { t } = useI18n()
  const browserOnline = useBrowserOnline()
  const { atEnd, scrollToEnd } = useMessageScroller()
  const { reconnecting, reconnectAttempt, connectError, missingCwd } = useSessionRuntimeSlice((s) => ({
    reconnecting: s.reconnecting,
    reconnectAttempt: s.reconnectAttempt,
    connectError: s.connectError,
    missingCwd: s.missingCwd,
  }))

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
        detail: attempt > 0 ? t("statusCapsule.reconnectingAttempt", { attempt }) : undefined,
        technicalDetail: connectError?.message ?? meshError ?? undefined,
        action: { label: t("statusCapsule.retryNow"), onClick: onRetry },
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
  return <StatusCapsule items={items} className={embedded ? "top-2" : undefined} />
}
