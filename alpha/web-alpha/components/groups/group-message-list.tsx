"use client"

/**
 * Scrollable IM message timeline (`GroupMessageList`).
 *
 * - Projects canonical events via `projectHumanTimeline(events, viewerUserId)`.
 * - Renders `GroupMessageBubble`, `GroupNoticeRow`, `GroupApprovalCard`, and centered system rows
 *   (including one-click `Continue (+20 Turns)` on `auto_hop_limit_reached`).
 * - Supports bounded backward pagination (`Load older messages`), bottom auto-stick on new messages,
 *   automatic monotonic `setReadCursor`, and a bottom live-activity indicator bar.
 */

import { useEffect, useMemo, useRef } from "react"
import { ArrowDownIcon, LoaderCircleIcon, PlayIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Marker, MarkerContent } from "@/components/ui/marker"
import { projectHumanTimeline } from "@/lib/chat/chat-projector"
import type { RoomState } from "@/lib/chat/chat-reducer"
import type { BusyDeliveryPolicy, Delivery, Participant } from "@/lib/chat/chat-types"
import { GroupApprovalCard } from "./group-approval-card"
import { GroupMessageBubble } from "./group-message-bubble"
import { GroupNoticeRow } from "./group-notice-row"

export interface GroupMessageListProps {
  roomState: RoomState
  viewerUserId: string | null
  loadingOlder: boolean
  busyUpdating: boolean
  onLoadOlder: () => Promise<void>
  onOpenAgentSession: (participant: Participant) => void
  onRetryDelivery: (deliveryId: string, busyPolicyOverride?: BusyDeliveryPolicy | null) => Promise<void>
  onCancelDelivery: (deliveryId: string) => Promise<void>
  onAnswerInteraction: (eventId: string, optionId: string) => Promise<void>
  onContinueAutoHops: () => Promise<void>
  onMarkRead: (seq: number) => void
}

export function GroupMessageList({
  roomState,
  viewerUserId,
  loadingOlder,
  busyUpdating,
  onLoadOlder,
  onOpenAgentSession,
  onRetryDelivery,
  onCancelDelivery,
  onAnswerInteraction,
  onContinueAutoHops,
  onMarkRead,
}: GroupMessageListProps) {
  const { t } = useI18n()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const initialScrolledRoomRef = useRef<string | null>(null)

  const participantById = useMemo(() => {
    const map = new Map<string, Participant>()
    for (const p of roomState.participants) map.set(p.id, p)
    return map
  }, [roomState.participants])

  const selfParticipantId = useMemo(() => {
    if (!viewerUserId) return null
    const me = roomState.participants.find(
      (p) => p.kind === "human" && p.subject.type === "user" && p.subject.user?.user_id === viewerUserId
    )
    return me?.id ?? null
  }, [roomState.participants, viewerUserId])

  const deliveriesByEventId = useMemo(() => {
    const map = new Map<string, Delivery[]>()
    for (const d of roomState.deliveries) {
      const list = map.get(d.event_id)
      if (list) list.push(d)
      else map.set(d.event_id, [d])
    }
    return map
  }, [roomState.deliveries])

  const rows = useMemo(
    () => projectHumanTimeline(roomState.events, viewerUserId),
    [roomState.events, viewerUserId]
  )

  const leaderId = roomState.room?.orchestration?.leader_participant_id ?? null
  const canManageRoom = Boolean(roomState.viewer_capabilities?.can_manage_room)
  const accessibleDeviceIds = roomState.viewer_capabilities?.accessible_device_ids ?? []
  const canTogglePause = roomState.viewer_capabilities?.can_toggle_pause ?? true
  const lastEventSeq = roomState.events[roomState.events.length - 1]?.seq ?? 0
  const roomId = roomState.room?.id ?? null

  // Initial scroll to bottom (fallback alongside scroll-target anchor) + auto-stick on new events.
  useEffect(() => {
    if (!roomId || roomState.events.length === 0) return
    const isInitialForRoom = initialScrolledRoomRef.current !== roomId
    if (isInitialForRoom) {
      initialScrolledRoomRef.current = roomId
      stickToBottomRef.current = true
      bottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" })
    } else if (stickToBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
    }
  }, [lastEventSeq, roomId, roomState.events.length])

  // Monotonically advance read cursor when viewing the latest events.
  useEffect(() => {
    if (!roomId || lastEventSeq <= 0) return
    if (stickToBottomRef.current) {
      onMarkRead(lastEventSeq)
    }
  }, [lastEventSeq, onMarkRead, roomId])

  const handleScroll = () => {
    const el = scrollerRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom < 80
    stickToBottomRef.current = nearBottom
    if (nearBottom && lastEventSeq > 0) {
      onMarkRead(lastEventSeq)
    }
  }

  // Live agent activity indicators at bottom of timeline.
  const runningAgents = useMemo(
    () => roomState.participants.filter((p) => p.kind === "agent" && p.activity === "running"),
    [roomState.participants]
  )
  const waitingAgents = useMemo(
    () => roomState.participants.filter((p) => p.kind === "agent" && p.activity === "waiting"),
    [roomState.participants]
  )
  const listSep = t("groups.noticeListSeparator")

  return (
    <div
      ref={scrollerRef}
      onScroll={handleScroll}
      data-slot="group-message-list"
      className="relative flex-1 overflow-y-auto overscroll-contain pb-4"
    >
      <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col justify-end py-3">
        {roomState.has_more_before && (
          <div className="mb-2 flex justify-center">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={loadingOlder}
              onClick={() => void onLoadOlder()}
              className="rounded-full text-xs text-muted-foreground"
            >
              {loadingOlder ? (
                <>
                  <Spinner className="size-3.5" />
                  <span>{t("groups.loadingOlder")}</span>
                </>
              ) : (
                t("groups.loadOlder")
              )}
            </Button>
          </div>
        )}

        {rows.length === 0 ? (
          <div className="my-auto flex flex-col items-center justify-center px-6 py-16 text-center">
            <p className="text-lg font-medium text-foreground">{t("groups.emptyTimelineTitle")}</p>
            <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
              {t("groups.emptyTimelineDesc")}
            </p>
          </div>
        ) : (
          rows.map((row) => {
            if (row.kind === "collapsed_private_chat_notice") {
              return (
                <GroupNoticeRow
                  key={`notice-${row.first_seq}-${row.last_seq}`}
                  row={row}
                  roomState={roomState}
                  participantById={participantById}
                  onOpenAgentSession={onOpenAgentSession}
                />
              )
            }

            if (row.kind === "message") {
              const senderId = row.event.message?.sender_participant_id ?? ""
              const sender = participantById.get(senderId)
              const isSelf = Boolean(selfParticipantId && senderId === selfParticipantId)
              return (
                <GroupMessageBubble
                  key={row.event_id}
                  event={row.event}
                  groupPosition={row.group_position}
                  isSelf={isSelf}
                  sender={sender}
                  isLeader={Boolean(leaderId && senderId === leaderId)}
                  deliveries={deliveriesByEventId.get(row.event_id) ?? []}
                  participantById={participantById}
                  canManageRoom={canManageRoom}
                  accessibleDeviceIds={accessibleDeviceIds}
                  onOpenAgentSession={onOpenAgentSession}
                  onRetryDelivery={onRetryDelivery}
                  onCancelDelivery={onCancelDelivery}
                />
              )
            }

            if (row.kind === "interaction") {
              return (
                <GroupApprovalCard
                  key={row.event_id}
                  event={row.event}
                  roomState={roomState}
                  participantById={participantById}
                  onAnswer={onAnswerInteraction}
                />
              )
            }

            if (row.kind === "system" && row.event.system) {
              const sys = row.event.system
              const isHopLimit = sys.system_type === "auto_hop_limit_reached"
              return (
                <div
                  key={row.event_id}
                  data-slot="group-system-row"
                  data-system-type={sys.system_type}
                  className="my-2.5 flex flex-col items-center gap-2 px-4"
                >
                  <Marker variant="separator" className="max-w-lg text-xs">
                    <MarkerContent>{sys.text}</MarkerContent>
                  </Marker>
                  {isHopLimit && roomState.room?.orchestration?.paused && canTogglePause && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={busyUpdating}
                      onClick={() => void onContinueAutoHops()}
                      className="rounded-full text-xs"
                    >
                      <PlayIcon className="size-3.5" aria-hidden="true" />
                      <span>{t("groups.continueAutoHops")}</span>
                    </Button>
                  )}
                </div>
              )
            }

            return null
          })
        )}

        {/* Live Agent activity strip */}
        {(runningAgents.length > 0 || waitingAgents.length > 0) && (
          <div
            data-slot="group-live-activity"
            className="mt-3 flex flex-wrap items-center gap-3 px-4 text-xs text-muted-foreground sm:px-5"
          >
            {runningAgents.length > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <LoaderCircleIcon className="size-3.5 animate-spin text-success" aria-hidden="true" />
                <span>
                  {t("groups.typingRunning", {
                    names: runningAgents.map((a) => a.display_name || a.handle).join(listSep),
                  })}
                </span>
              </span>
            )}
            {waitingAgents.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-warning">
                <ArrowDownIcon className="size-3.5" aria-hidden="true" />
                <span>
                  {t("groups.typingWaiting", {
                    names: waitingAgents.map((a) => a.display_name || a.handle).join(listSep),
                  })}
                </span>
              </span>
            )}
          </div>
        )}

        <div ref={bottomRef} className="h-1 shrink-0" />
      </div>
    </div>
  )
}
