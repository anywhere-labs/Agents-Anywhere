"use client"

/**
 * Inline approval / question card (`GroupApprovalCard`).
 *
 * Enforces server-backed `viewer_capabilities` strictly:
 * - Authorized + `can_answer_inline === true`: clickable option buttons (`answerInteraction`).
 * - Authorized + `can_answer_inline === false`: one-click link to handle in native 1v1 session.
 * - Unauthorized (`!accessible_device_ids.includes(device_id)`): read-only status (`Waiting for device owner…`).
 * - Resolved / expired / dismissed: compact settled summary.
 */

import Link from "next/link"
import { useState } from "react"
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  HelpCircleIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  canViewerAnswerInteractionInline,
  canViewerOpenInteractionNative,
  type RoomState,
} from "@/lib/chat/chat-reducer"
import type { ChatEvent, Participant } from "@/lib/chat/chat-types"
import { sessionHref } from "@/lib/workbench/tree"
import { formatChatError } from "./group-status-helpers"

export interface GroupApprovalCardProps {
  event: ChatEvent
  roomState: RoomState
  participantById: ReadonlyMap<string, Participant>
  onAnswer: (eventId: string, optionId: string) => Promise<void>
}

export function GroupApprovalCard({
  event,
  roomState,
  participantById,
  onAnswer,
}: GroupApprovalCardProps) {
  const { t } = useI18n()
  const [answeringOptionId, setAnsweringOptionId] = useState<string | null>(null)

  const ix = event.interaction
  if (!ix) return null

  const source = participantById.get(ix.source_participant_id)
  const sourceName = source?.display_name ?? ix.source_participant_id
  const deviceName =
    source?.subject.type === "aap_session" ? source.subject.aap_session?.device_name : undefined
  const canInline = canViewerAnswerInteractionInline(roomState, event)
  const canOpenNative = canViewerOpenInteractionNative(roomState, event)
  const nativeUrl = sessionHref(ix.device_id, ix.session_id)

  const handleSelectOption = async (optionId: string) => {
    if (answeringOptionId || !canInline) return
    setAnsweringOptionId(optionId)
    try {
      await onAnswer(event.id, optionId)
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setAnsweringOptionId(null)
    }
  }

  if (ix.status !== "pending") {
    const settledText =
      ix.status === "resolved"
        ? ix.resolved_by_display_name && ix.resolved_option_label
          ? t("groups.approvalResolved", {
              actor: ix.resolved_by_display_name,
              option: ix.resolved_option_label,
            })
          : t("groups.approvalResolvedSimple")
        : ix.status === "expired"
          ? t("groups.approvalExpired")
          : t("groups.approvalDismissed")

    return (
      <div
        data-slot="group-approval-card"
        data-status={ix.status}
        className="my-2 flex justify-center px-4"
      >
        <div className="inline-flex max-w-xl items-center gap-2 rounded-full bg-card px-3.5 py-1.5 text-xs text-muted-foreground">
          <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span className="truncate font-medium text-foreground">{ix.title}</span>
          <span>·</span>
          <span className="truncate">{settledText}</span>
        </div>
      </div>
    )
  }

  return (
    <div
      data-slot="group-approval-card"
      data-status="pending"
      className="my-2.5 flex justify-center px-3 sm:px-4"
    >
      <div className="w-full max-w-xl rounded-card border border-border/80 bg-card p-4 shadow-xs">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {ix.role === "question" ? (
              <HelpCircleIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
            ) : (
              <ShieldAlertIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
            )}
            <span className="truncate text-sm font-medium text-foreground">{ix.title}</span>
          </div>
          <Badge variant="warning" className="shrink-0">
            {ix.role === "question"
              ? t("groups.approvalRoleQuestion")
              : t("groups.approvalRoleApproval")}
          </Badge>
        </div>

        <p className="mt-1 text-xs text-muted-foreground">
          {deviceName ? `${sourceName} · ${deviceName}` : sourceName}
        </p>

        {ix.summary && (
          <p className="mt-2 rounded-xl bg-background/80 px-3 py-2 font-mono text-xs leading-relaxed text-foreground-secondary break-words">
            {ix.summary}
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {canInline ? (
            ix.options.map((opt) => {
              const variant =
                opt.style === "primary"
                  ? "default"
                  : opt.style === "danger"
                    ? "destructive"
                    : "secondary"
              const busy = answeringOptionId === opt.id
              return (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={variant}
                  disabled={Boolean(answeringOptionId)}
                  onClick={() => void handleSelectOption(opt.id)}
                >
                  {busy && <Spinner className="size-3.5" />}
                  <span>{opt.label}</span>
                </Button>
              )
            })
          ) : canOpenNative ? (
            <Link
              href={nativeUrl}
              className={buttonVariants({ variant: "secondary", size: "sm" })}
            >
              <span>{t("groups.approvalOpenNative")}</span>
              <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
            </Link>
          ) : (
            <p
              data-slot="group-approval-readonly-hint"
              className="text-xs text-muted-foreground"
            >
              {t("groups.approvalWaitingOwner")}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
