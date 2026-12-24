"use client"

/**
 * Coarse `TimelineStore` selector hook and store-connected subcomponents for the session page.
 * Isolating high-frequency streaming subscriptions here keeps the page shell, composer, header,
 * and idle side panel from re-rendering on every in-flight text/tool delta.
 */
import { useCallback, useRef, useSyncExternalStore } from "react"
import type * as React from "react"
import { LoaderCircleIcon } from "lucide-react"

import { ApprovalDock } from "@/components/conversation/approval-dock"
import { SidePanel } from "@/components/conversation/side-panel"
import type { DetailMode } from "@/components/conversation/steps"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { MessageScrollerItem } from "@/components/ui/message-scroller"
import type { ScrollRestState } from "@/lib/timeline/scroll-settle"
import type { TimelineState, TimelineStore } from "@/lib/timeline/store"
import type { Message } from "@/lib/types/v3"

import { countCompletedFileEdits, type TimelineMeta } from "./types"

const WebThreadItem: ThreadItem = ({ id, anchor, children }) => (
  <MessageScrollerItem data-turn-id={id} scrollAnchor={anchor}>
    {children}
  </MessageScrollerItem>
)

const EMPTY_MESSAGES: Message[] = []
const noopSubscribe = () => () => {}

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

/** Store-connected conversation thread renderer. */
export function ConnectedThread({ store, detail }: { store: TimelineStore; detail: DetailMode }) {
  const timeline = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  return <Thread state={timeline} Item={WebThreadItem} showQueued={false} detail={detail} />
}

/** Store-connected approval dock that subscribes to messages only while approvals are pending. */
export function ConnectedApprovalDock({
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

/** Store-connected side panel that subscribes to messages or per-file edit counts only when needed. */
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

/** Store-connected message count used inside the session details dialog. */
export function DetailsMessageCount({ store, sessionCount }: { store: TimelineStore; sessionCount?: number }) {
  const count = useSyncExternalStore(
    sessionCount === undefined ? store.subscribe : noopSubscribe,
    () => (sessionCount !== undefined ? sessionCount : store.snapshot().messages.length),
    () => sessionCount ?? 0
  )
  return <>{String(count)}</>
}

/** Top pagination bar displayed above the thread when earlier history pages remain. */
export function SessionOlderHistoryBar({
  scrollRestState,
  loadingOlder,
  onLoadOlder,
}: {
  scrollRestState: ScrollRestState
  loadingOlder: boolean
  onLoadOlder: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex min-h-8 items-center justify-center pb-2">
      {scrollRestState.holdingTop || (loadingOlder && scrollRestState.movingOrHeld) ? (
        <span className="text-xs text-muted-foreground">{t("sessions.releaseToLoadOlder")}</span>
      ) : loadingOlder ? (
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
          onClick={onLoadOlder}
        >
          {t("sessions.loadOlder")}
        </Button>
      )}
    </div>
  )
}
