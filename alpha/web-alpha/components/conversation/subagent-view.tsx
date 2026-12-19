"use client"

// Side-panel tab viewer for a subagent's own timeline: subscribes live to the subagent's AAP timeline slot
// (`watchSlot` / `getSlot`) and falls back to any inline `subagent_id` messages already in the parent session.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { BotIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { Markdown } from "@/components/conversation/markdown"
import type { DetailMode } from "@/components/conversation/steps"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { ScrollRootContext } from "@/components/conversation/virtual"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import type { StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { useStatusCapsuleNotice } from "@/components/workbench/status-capsule-context"
import { mapAapTurnsToMessages } from "@/lib/aap/timeline-adapter"
import { mapSlotStatus, useSlotWatch } from "@/lib/aap/use-slot-watch"
import type { AapSession } from "@/lib/aap/web-client"
import { invalidateDeviceImages } from "@/lib/attachments/previews"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { TimelineState } from "@/lib/timeline/store"
import type { AssistantMessage, Control, DeviceRecord, Message, SubagentPart } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const SubagentThreadItem: ThreadItem = ({ id, anchor, children }) => (
  <MessageScrollerItem data-turn-id={id} scrollAnchor={anchor}>
    {children}
  </MessageScrollerItem>
)

function findParentSubagent(messages: Message[], subagentId: string): SubagentPart | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    const part = m.parts[0]
    if (part.type === "subagent" && part.id === subagentId) return part
  }
  return null
}

export function SubagentPanelView({
  tunnelManager,
  device,
  sessionId,
  subagentId,
  title,
  messages,
  threadEnv,
  detail = "verbose",
  active = true,
  reloadNonce = 0,
  className,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  subagentId: string
  title?: string
  messages: Message[]
  threadEnv?: ThreadEnv
  /** Step-detail preference for this subagent side-panel view (`minimal` | `compact` | `normal` | `verbose`, defaults to `"verbose"`). */
  detail?: DetailMode
  /** Whether this tab is currently visible; hidden mounted tabs pause watchSlot while keeping their snapshot. */
  active?: boolean
  /** Incremented by SidePanel tab context menu to force-reload the subagent timeline and bust image/file caches. */
  reloadNonce?: number
  className?: string
}) {
  const { t } = useI18n()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const getScrollRoot = useCallback(() => scrollRef.current, [])

  const parentPart = useMemo(() => findParentSubagent(messages, subagentId), [messages, subagentId])
  const inlineMessages = useMemo<AssistantMessage[]>(
    () =>
      messages
        .filter((m): m is AssistantMessage => m.role === "assistant" && m.subagent_id === subagentId)
        .map((m) => ({ ...m, subagent_id: undefined })),
    [messages, subagentId]
  )

  const watchSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string, signal?: AbortSignal) => tunnelManager.watchSlot(device, sessionId, id, signal)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const getSlotFn = useMemo(
    () =>
      tunnelManager && device && device.presence === "online"
        ? (id: string) => tunnelManager.getSlot(device, sessionId, id)
        : undefined,
    [device, sessionId, tunnelManager]
  )
  const [retryNonce, setRetryNonce] = useState(0)
  const triggerRefresh = useCallback(() => {
    if (device) {
      sharedFilePreviewCache.deleteDevice(device.id)
      invalidateDeviceImages(device.id)
    } else {
      invalidateDeviceImages()
    }
    setRetryNonce((n) => n + 1)
  }, [device])

  const lastExternalReloadRef = useRef(reloadNonce)
  useEffect(() => {
    if (reloadNonce === lastExternalReloadRef.current) return
    lastExternalReloadRef.current = reloadNonce
    queueMicrotask(() => triggerRefresh())
  }, [reloadNonce, triggerRefresh])

  const { snapshot, loaded, error, reconnecting, reconnectAttempt } = useSlotWatch({
    slotId: subagentId,
    enabled: active && Boolean(watchSlotFn),
    preserveWhileDisabled: true,
    watchSlot: watchSlotFn,
    getSlot: getSlotFn,
    resetKey: `${device?.id ?? ""}:${sessionId}:${retryNonce}`,
  })
  const subagentCapsuleItems = useMemo<StatusCapsuleItem[]>(() => {
    if (!active) return []
    if (reconnecting) {
      return [
        {
          id: `panel-subagent-reconnecting-${subagentId}`,
          tone: "info",
          icon: "reconnecting",
          label: t("statusCapsule.reconnecting"),
          detail:
            reconnectAttempt > 0
              ? t("statusCapsule.reconnectingAttempt", { attempt: reconnectAttempt })
              : undefined,
          technicalDetail: error ?? undefined,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: triggerRefresh,
          },
        },
      ]
    }
    if (error) {
      return [
        {
          id: `panel-subagent-error-${subagentId}`,
          tone: "danger",
          icon: "danger",
          label: t("statusCapsule.subagentLoadFailed"),
          technicalDetail: error,
          action: {
            label: t("statusCapsule.retryNow"),
            onClick: triggerRefresh,
          },
        },
      ]
    }
    return []
  }, [active, error, reconnectAttempt, reconnecting, subagentId, t, triggerRefresh])

  const hasStatusScope = useStatusCapsuleNotice(`panel-subagent-${subagentId}`, subagentCapsuleItems, 65)
  const timelineSnap = snapshot?.kind === "timeline" ? snapshot : null
  const slotTurns = timelineSnap ? timelineSnap.turns : null
  const slotMeta = useMemo(
    () =>
      timelineSnap
        ? {
            title: timelineSnap.slot.title || undefined,
            summary: timelineSnap.slot.summary || undefined,
            status: mapSlotStatus(timelineSnap.slot.status),
          }
        : null,
    [timelineSnap]
  )

  const mappedMessages = useMemo<Message[] | null>(() => {
    if (!slotTurns) return null
    const startedAt = parentPart?.started_at ?? new Date().toISOString()
    const pseudoSession = {
      id: subagentId,
      title: slotMeta?.title ?? parentPart?.title ?? title ?? subagentId,
      agent: {
        id: threadEnv?.sessionMeta?.agent ?? "subagent",
        title: threadEnv?.sessionMeta?.agent ?? "subagent",
      },
      cwd: threadEnv?.sessionMeta?.cwd,
      status: slotMeta?.status === "running" ? "running" : "idle",
      created_at: startedAt,
      updated_at: startedAt,
    } as unknown as AapSession
    return mapAapTurnsToMessages(slotTurns, { session: pseudoSession, slots: [] })
  }, [parentPart?.started_at, parentPart?.title, slotMeta?.status, slotMeta?.title, slotTurns, subagentId, threadEnv?.sessionMeta, title])

  const displayedMessages = useMemo<Message[]>(() => {
    if (mappedMessages && mappedMessages.length > 0) return mappedMessages
    return inlineMessages
  }, [inlineMessages, mappedMessages])

  const effectiveStatus = slotMeta?.status ?? parentPart?.status ?? (loaded ? "completed" : "running")
  const running = effectiveStatus === "running"
  const failed = effectiveStatus === "failed"
  const toolCalls = useMemo(() => {
    if (mappedMessages) {
      return mappedMessages.filter((m) => m.role === "assistant" && m.parts[0].type === "tool").length
    }
    return parentPart?.tool_count ?? 0
  }, [mappedMessages, parentPart?.tool_count])

  const heading =
    (parentPart?.agent_type && parentPart.agent_type !== "subagent" ? parentPart.agent_type : null) ||
    slotMeta?.title ||
    parentPart?.title ||
    title ||
    t("conv.subagentFallback")
  const subtitle = slotMeta?.summary || parentPart?.description || (parentPart?.title && parentPart.title !== heading ? parentPart.title : undefined)

  const parentError = parentPart?.error
  const subagentControl = useMemo<Control>(
    () => ({
      state: running ? "running" : failed ? "error" : "idle",
      pending: [],
      queued: [],
      steer: "none",
      ...(parentError ? { error: parentError } : {}),
    }),
    [failed, parentError, running]
  )

  const timelineState = useMemo<TimelineState>(
    () => ({
      session: null,
      messages: displayedMessages,
      has_more: false,
      control: subagentControl,
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
    }),
    [displayedMessages, subagentControl]
  )

  // Read-only thread env for the subagent panel: preserves file links, nested subagent tabs, copy, and image loading,
  // while disabling main-conversation rewind/regenerate/fork mutations.
  const subagentEnv = useMemo<ThreadEnv>(
    () => ({
      me: threadEnv?.me ?? "",
      whoIs: threadEnv?.whoIs,
      approvals: "host",
      reduceMotion: threadEnv?.reduceMotion ?? false,
      imageSrc: threadEnv?.imageSrc ?? (() => ""),
      loadImage: threadEnv?.loadImage,
      imageRefreshEpoch: (threadEnv?.imageRefreshEpoch ?? 0) + retryNonce,
      answer: threadEnv?.answer ?? (() => {}),
      open: threadEnv?.open ?? (() => {}),
      openSubagent: threadEnv?.openSubagent,
      copy: threadEnv?.copy ?? (() => {}),
      getSlot: threadEnv?.getSlot,
      watchSlot: threadEnv?.watchSlot,
      sessionMeta: threadEnv?.sessionMeta,
      isLocalDevice: threadEnv?.isLocalDevice,
      markdownControls: threadEnv?.markdownControls,
    }),
    [retryNonce, threadEnv]
  )

  const statusText = running
    ? t("conv.subagentStatusRunning")
    : failed
      ? t("conv.subagentStatusFailed")
      : effectiveStatus === "cancelled"
        ? t("conv.subagentStatusCancelled")
        : null

  const hasAssistantReply = displayedMessages.some(
    (m) => m.role === "assistant" && m.parts[0].type === "text" && m.parts[0].text.trim().length > 0
  )
  const showResultFallback = Boolean(parentPart?.result && !hasAssistantReply)

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", className)}>
      <div className="flex shrink-0 items-start gap-2.5 border-b border-border/60 px-3 py-2">
        {running ? (
          <LoaderCircleIcon className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        ) : (
          <BotIcon className="mt-0.5 size-4 shrink-0 stroke-[1.75] text-muted-foreground" aria-hidden />
        )}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 truncate text-sm font-medium text-foreground">{heading}</h2>
            {statusText && (
              <span
                className={cn(
                  "shrink-0 text-xs",
                  failed ? "text-destructive" : "text-muted-foreground"
                )}
              >
                {statusText}
              </span>
            )}
            {toolCalls > 0 && (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {t("conv.subagentCalls", { count: toolCalls })}
              </span>
            )}
          </div>
          {subtitle && (
            <p className="truncate text-xs text-muted-foreground" title={subtitle}>
              {subtitle}
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("common.refresh")}
          title={t("common.refresh")}
          onClick={triggerRefresh}
          className="shrink-0"
        >
          <RefreshCwIcon className={cn("size-3.5", !loaded && !error && "animate-spin")} />
        </Button>
      </div>

      <ScrollRootContext.Provider value={getScrollRoot}>
        <ThreadEnvContext.Provider value={subagentEnv}>
          <MessageScroller isolated className="min-h-0 flex-1">
            <MessageScrollerViewport
              ref={scrollRef}
              className="overscroll-contain [scrollbar-gutter:stable] px-3 pt-3 pb-6"
            >
              <MessageScrollerContent className="gap-4 px-0 py-0">
                {!loaded && displayedMessages.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    <span>{t("aap.subagentLoading")}</span>
                  </div>
                ) : error && !hasStatusScope && displayedMessages.length === 0 && !parentPart?.result && !parentPart?.error ? (
                  <div role="alert" className="rounded-2xl bg-card p-4 text-xs leading-relaxed wrap-break-word text-destructive">
                    {t("panel.subagentLoadFailed", { error })}
                  </div>
                ) : displayedMessages.length > 0 ? (
                  <>
                    <Thread state={timelineState} Item={SubagentThreadItem} showQueued={false} detail={detail} />
                    {showResultFallback && parentPart?.result && (
                      <Markdown size="compact" className="text-foreground">
                        {parentPart.result}
                      </Markdown>
                    )}
                  </>
                ) : showResultFallback && parentPart?.result ? (
                  <Markdown size="compact" className="text-foreground">
                    {parentPart.result}
                  </Markdown>
                ) : parentPart?.error ? (
                  <div role="alert" className="rounded-2xl bg-card p-4 text-xs leading-relaxed wrap-break-word text-destructive">
                    {parentPart.error}
                  </div>
                ) : (
                  <p className="py-12 text-center text-xs text-muted-foreground">{t("aap.subagentEmpty")}</p>
                )}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton direction="end" className="bottom-3" />
          </MessageScroller>
        </ThreadEnvContext.Provider>
      </ScrollRootContext.Provider>
    </div>
  )
}
