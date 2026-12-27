"use client"

/**
 * Full IM group collaboration workspace (`GroupRoomView`).
 *
 * Orchestrates `useChatRoom(roomId)` with `GroupHeader`, `GroupMessageList`, `GroupComposer`,
 * collapsible desktop `<Dock>` / mobile `<Sheet>` `GroupMemberPanel`, and modals
 * (`AddGroupAgentDialog`, `GroupInviteDialog`, confirm dialogs for remove/leave/delete).
 */

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { CircleAlertIcon, LoaderCircleIcon, PauseIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useSidebar } from "@/components/ui/sidebar"
import { Dock } from "@/components/workbench/dock"
import type { PanelWidthSpec } from "@/hooks/use-panel-width"
import { useChatRoom, useChatRooms } from "@/lib/chat/chat-context"
import { canViewerOpenNativeSession } from "@/lib/chat/chat-reducer"
import type { BusyDeliveryPolicy, Participant } from "@/lib/chat/chat-types"
import { sessionHref } from "@/lib/workbench/tree"
import { AddGroupAgentDialog } from "./add-group-agent-dialog"
import { GroupComposer } from "./group-composer"
import { GroupHeader } from "./group-header"
import { GroupInviteDialog } from "./group-invite-dialog"
import { GroupMemberPanel } from "./group-member-panel"
import { GroupMessageList } from "./group-message-list"
import { formatChatError } from "./group-status-helpers"

const MEMBER_PANEL_SPEC: PanelWidthSpec = {
  key: "aa.groups.memberPanelWidth",
  initial: 280,
  min: 232,
  max: () => (typeof window !== "undefined" ? Math.min(380, Math.round(window.innerWidth * 0.36)) : 360),
}

export interface GroupRoomViewProps {
  roomId: string
}

type ConfirmAction =
  | { kind: "remove"; participant: Participant }
  | { kind: "leave" }
  | { kind: "delete" }
  | null

export function GroupRoomView({ roomId }: GroupRoomViewProps) {
  const { t } = useI18n()
  const router = useRouter()
  const { isMobile } = useSidebar()
  const { userId, refreshRooms } = useChatRooms()
  const roomHook = useChatRoom(roomId)

  const [desktopPanelOpen, setDesktopPanelOpen] = useState(true)
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false)
  const [busyUpdating, setBusyUpdating] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [addAgentOpen, setAddAgentOpen] = useState(false)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null)
  const lastMarkedSeqRef = useRef(0)

  const panelOpen = isMobile ? mobilePanelOpen : desktopPanelOpen
  const handleTogglePanel = useCallback(() => {
    if (isMobile) setMobilePanelOpen((v) => !v)
    else setDesktopPanelOpen((v) => !v)
  }, [isMobile])

  // Reset local read-cursor guard when switching rooms.
  useEffect(() => {
    lastMarkedSeqRef.current = 0
  }, [roomId])

  const { state } = roomHook
  const room = state.room

  const handleMarkRead = useCallback(
    (seq: number) => {
      if (seq <= lastMarkedSeqRef.current) return
      lastMarkedSeqRef.current = seq
      void roomHook.setReadCursor(seq).catch(() => undefined)
    },
    [roomHook]
  )

  const handleOpenAgentSession = useCallback(
    (participant: Participant) => {
      if (participant.subject.type !== "aap_session" || !participant.subject.aap_session) return
      if (!canViewerOpenNativeSession(state, participant)) {
        toast.info(t("groups.noDeviceAccessToast"))
        return
      }
      router.push(
        sessionHref(participant.subject.aap_session.device_id, participant.subject.aap_session.session_id)
      )
    },
    [router, state, t]
  )

  const runMutation = useCallback(
    async (fn: () => Promise<void>) => {
      if (busyUpdating) return
      setBusyUpdating(true)
      try {
        await fn()
      } catch (err) {
        toast.error(formatChatError(err, t))
      } finally {
        setBusyUpdating(false)
      }
    },
    [busyUpdating, t]
  )

  const handleTogglePause = useCallback(() => {
    if (!room) return
    const currentlyPaused = Boolean(room.orchestration?.paused)
    void runMutation(() =>
      roomHook.updateOrchestration({
        paused: !currentlyPaused,
        ...(currentlyPaused ? { resetAutoHops: true } : {}),
      })
    )
  }, [room, roomHook, runMutation])

  const handleChangeBusyPolicy = useCallback(
    (policy: BusyDeliveryPolicy) => {
      void runMutation(() => roomHook.updateOrchestration({ busyDeliveryPolicy: policy }))
    },
    [roomHook, runMutation]
  )

  const handleContinueAutoHops = useCallback(async () => {
    await runMutation(() =>
      roomHook.updateOrchestration({ paused: false, resetAutoHops: true })
    )
  }, [roomHook, runMutation])

  const handleToggleLeader = useCallback(
    (participant: Participant) => {
      const currentLeader = room?.orchestration?.leader_participant_id ?? null
      const clearing = currentLeader === participant.id
      void runMutation(() =>
        roomHook.updateOrchestration(
          clearing ? { clearLeader: true } : { leaderParticipantId: participant.id }
        )
      )
    },
    [room?.orchestration?.leader_participant_id, roomHook, runMutation]
  )

  const handleConfirmDestructive = async () => {
    const action = confirmAction
    setConfirmAction(null)
    if (!action) return
    if (action.kind === "remove") {
      await runMutation(() => roomHook.removeParticipant(action.participant.id))
      return
    }
    if (action.kind === "leave") {
      await runMutation(async () => {
        await roomHook.leaveRoom()
        await refreshRooms().catch(() => undefined)
        router.replace("/")
      })
      return
    }
    if (action.kind === "delete") {
      await runMutation(async () => {
        await roomHook.deleteRoom()
        await refreshRooms().catch(() => undefined)
        router.replace("/")
      })
    }
  }

  const renderMemberPanel = useCallback(
    (clearWinTitlebar: boolean) => {
      if (!room) return null
      return (
        <GroupMemberPanel
          roomState={state}
          viewerUserId={userId}
          busyUpdating={busyUpdating}
          clearWinTitlebar={clearWinTitlebar}
          onOpenInvite={() => setInviteOpen(true)}
          onOpenAddAgent={() => setAddAgentOpen(true)}
          onOpenAgentSession={handleOpenAgentSession}
          onToggleLeader={handleToggleLeader}
          onRequestRemoveParticipant={(p) => setConfirmAction({ kind: "remove", participant: p })}
        />
      )
    },
    [busyUpdating, handleOpenAgentSession, handleToggleLeader, room, state, userId]
  )

  if (roomHook.unavailable) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <CircleAlertIcon className="size-8 text-muted-foreground" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-foreground">
          {t("groups.unavailableTitle")}
        </h1>
        <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
          {t("groups.unavailableDesc")}
        </p>
        <Button className="mt-5" variant="secondary" nativeButton={false} render={<Link href="/" />}>
          {t("groups.backHome")}
        </Button>
      </div>
    )
  }

  if (roomHook.notFound) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <CircleAlertIcon className="size-8 text-muted-foreground" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-foreground">{t("groups.notFoundTitle")}</h1>
        <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
          {t("groups.notFoundDesc")}
        </p>
        <Button className="mt-5" variant="secondary" nativeButton={false} render={<Link href="/" />}>
          {t("groups.backHome")}
        </Button>
      </div>
    )
  }

  if (roomHook.loading && !room) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  if (!room) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <CircleAlertIcon className="size-8 text-destructive" aria-hidden="true" />
        <p className="mt-3 max-w-md text-sm text-muted-foreground">
          {roomHook.error ?? t("groups.errorGeneric")}
        </p>
        <Button type="button" className="mt-4" variant="secondary" onClick={roomHook.retry}>
          <RefreshCwIcon className="size-4" aria-hidden="true" />
          <span>{t("wb.retry")}</span>
        </Button>
      </div>
    )
  }

  const paused = Boolean(room.orchestration?.paused)
  const pausedByHopLimit = paused && room.orchestration?.pause_reason === "auto_hop_limit"
  const canTogglePause = state.viewer_capabilities?.can_toggle_pause ?? true

  return (
    <div data-slot="group-room-view" className="flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-background">
      {/* Main IM column */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <GroupHeader
          room={room}
          memberCount={state.participants.length}
          capabilities={state.viewer_capabilities}
          panelOpen={panelOpen}
          busyUpdating={busyUpdating}
          clearWinTitlebar={!(desktopPanelOpen && !isMobile)}
          onTogglePanel={handleTogglePanel}
          onTogglePause={handleTogglePause}
          onChangeBusyPolicy={handleChangeBusyPolicy}
          onRename={async (nextTitle) => {
            await runMutation(() => roomHook.updateRoom({ title: nextTitle }))
          }}
          onOpenInvite={() => setInviteOpen(true)}
          onOpenAddAgent={() => setAddAgentOpen(true)}
          onRequestLeave={() => setConfirmAction({ kind: "leave" })}
          onRequestDelete={() => setConfirmAction({ kind: "delete" })}
        />

        {/* Paused / Reconnecting status strip */}
        {(roomHook.reconnecting || paused) && (
          <div className="shrink-0 border-b border-border/60 bg-card/85 px-4 py-2 text-xs">
            <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2">
              {roomHook.reconnecting ? (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                  <span>{t("groups.reconnecting")}</span>
                </span>
              ) : pausedByHopLimit ? (
                <span className="inline-flex items-center gap-1.5 text-foreground-secondary">
                  <PauseIcon className="size-3.5 text-warning" aria-hidden="true" />
                  <span>
                    {t("groups.autoHopLimitBanner", {
                      count: room.orchestration?.max_auto_hops ?? 20,
                    })}
                  </span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <PauseIcon className="size-3.5" aria-hidden="true" />
                  <span>{t("groups.routingPausedBanner")}</span>
                </span>
              )}

              {paused && canTogglePause && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busyUpdating}
                  onClick={
                    pausedByHopLimit ? () => void handleContinueAutoHops() : handleTogglePause
                  }
                  className="h-7 rounded-full px-2.5 text-xs"
                >
                  {pausedByHopLimit ? t("groups.continueAutoHops") : t("groups.resumeRouting")}
                </Button>
              )}
            </div>
          </div>
        )}

        <GroupMessageList
          roomState={state}
          viewerUserId={userId}
          loadingOlder={roomHook.loadingOlder}
          busyUpdating={busyUpdating}
          onLoadOlder={roomHook.loadOlderEvents}
          onOpenAgentSession={handleOpenAgentSession}
          onRetryDelivery={roomHook.retryDelivery}
          onCancelDelivery={roomHook.cancelDelivery}
          onAnswerInteraction={async (eventId, optionId) => {
            await roomHook.answerInteraction(eventId, optionId)
          }}
          onContinueAutoHops={handleContinueAutoHops}
          onMarkRead={handleMarkRead}
        />

        <GroupComposer
          room={room}
          participants={state.participants}
          capabilities={state.viewer_capabilities}
          viewerUserId={userId}
          onSend={roomHook.sendMessage}
        />
      </div>

      {/* Desktop right-hand docked member sidebar */}
      {!isMobile && (
        <Dock
          open={desktopPanelOpen}
          spec={MEMBER_PANEL_SPEC}
          resizeLabel={t("groups.membersResize")}
          resizeTitle={t("groups.membersResize")}
          className="border-l border-border/70"
        >
          {renderMemberPanel(true)}
        </Dock>
      )}

      {/* Mobile member sheet */}
      {isMobile && (
        <Sheet open={mobilePanelOpen} onOpenChange={setMobilePanelOpen}>
          <SheetContent side="right" className="w-[85vw] max-w-sm p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>{t("groups.membersPanelTitle")}</SheetTitle>
            </SheetHeader>
            {renderMemberPanel(false)}
          </SheetContent>
        </Sheet>
      )}

      {/* Dialogs */}
      <AddGroupAgentDialog
        open={addAgentOpen}
        onOpenChange={setAddAgentOpen}
        participants={state.participants}
        onAdd={roomHook.addAgentParticipant}
      />
      <GroupInviteDialog open={inviteOpen} onOpenChange={setInviteOpen} roomId={room.id} />

      <AlertDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmAction?.kind === "remove"
                ? t("groups.removeMemberConfirmTitle", { name: confirmAction.participant.display_name })
                : confirmAction?.kind === "leave"
                  ? t("groups.leaveGroupConfirmTitle", { title: room.title })
                  : t("groups.deleteGroupConfirmTitle", { title: room.title })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmAction?.kind === "remove"
                ? t("groups.removeMemberConfirmDesc")
                : confirmAction?.kind === "leave"
                  ? t("groups.leaveGroupConfirmDesc")
                  : t("groups.deleteGroupConfirmDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void handleConfirmDestructive()}
            >
              {confirmAction?.kind === "remove"
                ? t("groups.removeMemberAction")
                : confirmAction?.kind === "leave"
                  ? t("groups.leaveGroupAction")
                  : t("groups.deleteGroupAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
