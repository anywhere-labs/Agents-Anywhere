"use client"

/**
 * Centered collapsible private-chat notice row (`GroupNoticeRow`).
 *
 * Renders an unbounded consecutive run of `private_chat` notices as a single muted centered pill
 * (e.g. `你向 aa 全站、aa 交叉评审 发送了若干消息`). Clicking expands in-place to show individual
 * timestamps and target members (clickable to open the native 1v1 session when authorized).
 */

import { useState } from "react"
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import type { ProjectedCollapsedNoticeRow } from "@/lib/chat/chat-projector"
import { canViewerOpenNativeSession, type RoomState } from "@/lib/chat/chat-reducer"
import type { Participant } from "@/lib/chat/chat-types"
import { intlLocale } from "@/lib/i18n"

export interface GroupNoticeRowProps {
  row: ProjectedCollapsedNoticeRow
  roomState: RoomState
  participantById: ReadonlyMap<string, Participant>
  onOpenAgentSession: (participant: Participant) => void
}

function formatClockTime(iso: string, locale: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ""
  return new Intl.DateTimeFormat(intlLocale(locale as "en" | "zh-CN"), {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts))
}

/** Add a CJK-Latin space after an ASCII alphanumeric actor (e.g. `Alice 向…`), never after CJK (`你向…`). */
function formatNoticeActor(actor: string, locale: string): string {
  if (locale !== "zh-CN") return actor
  return /[A-Za-z0-9]$/.test(actor) ? `${actor} ` : actor
}

/** Pad ASCII alphanumeric edges of target names when embedded inside Chinese prose (`你向 aa 全站发送了…`). */
function formatNoticeTarget(target: string, locale: string): string {
  if (locale !== "zh-CN") return target
  const lead = /^[A-Za-z0-9@]/.test(target) ? " " : ""
  const trail = /[A-Za-z0-9]$/.test(target) ? " " : ""
  return `${lead}${target}${trail}`
}

export function GroupNoticeRow({
  row,
  roomState,
  participantById,
  onOpenAgentSession,
}: GroupNoticeRowProps) {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(false)

  const listSep = t("groups.noticeListSeparator")
  const clauseSep = t("groups.noticeClauseSeparator")

  const summaryText = row.actor_groups
    .map((group) => {
      const rawActor = group.is_self ? t("groups.noticeSelfActor") : group.actor_label
      const rawTargets = group.targets
        .map((target) => target.display_name || target.handle)
        .join(listSep)
      return t("groups.noticeSummarySingle", {
        actor: formatNoticeActor(rawActor, locale),
        targets: formatNoticeTarget(rawTargets, locale),
      })
    })
    .join(clauseSep)

  return (
    <div
      data-slot="group-notice-row"
      className="my-2 flex flex-col items-center justify-center px-4"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/65 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        <span className="truncate">{summaryText}</span>
        {row.count > 1 && (
          <span className="shrink-0 tabular-nums opacity-80">({row.count})</span>
        )}
        {expanded ? (
          <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
        )}
      </button>

      {expanded && (
        <div
          data-slot="group-notice-details"
          className="mt-1.5 w-full max-w-md space-y-1 rounded-xl bg-card px-3 py-2 text-xs text-muted-foreground"
        >
          {row.events.map((ev) => {
            const notice = ev.notice
            if (!notice) return null
            const isSelf = row.actor_groups.some(
              (g) => g.actor_user_id === notice.actor_user_id && g.is_self
            )
            const rawActor = isSelf ? t("groups.noticeSelfActor") : notice.actor_display_name
            const rawTarget = notice.target_display_name || `@${notice.target_handle}`
            const targetParticipant = participantById.get(notice.target_participant_id)
            const canOpen = targetParticipant
              ? canViewerOpenNativeSession(roomState, targetParticipant)
              : false
            const timeLabel = formatClockTime(ev.created_at, locale)
            return (
              <div key={ev.id} className="flex items-center justify-between gap-2 py-0.5">
                <span className="min-w-0 truncate">
                  {t("groups.noticeItemLine", {
                    actor: formatNoticeActor(rawActor, locale),
                    target: formatNoticeTarget(rawTarget, locale),
                  })}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {targetParticipant && canOpen && (
                    <button
                      type="button"
                      onClick={() => onOpenAgentSession(targetParticipant)}
                      className="font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                    >
                      1v1 ↗
                    </button>
                  )}
                  {timeLabel && <span className="tabular-nums">{timeLabel}</span>}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
