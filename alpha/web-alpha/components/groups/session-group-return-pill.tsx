"use client"

/**
 * Lightweight return pill mounted in 1v1 `ConversationHeader` when the active session belongs
 * to an active collaboration group (`← 返回群组「{roomTitle}」`).
 *
 * Uses `useSessionGroupMembership` only (zero `useWorkbench` coupling), keeping mobile-embed
 * BFS completely clean.
 */

import Link from "next/link"
import { ArrowLeftIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { useSessionGroupMembership } from "@/lib/chat/chat-context"
import { groupHref } from "./group-status-helpers"

export function SessionGroupReturnPill({
  deviceId,
  sessionId,
}: {
  deviceId: string
  sessionId?: string
}) {
  const { t } = useI18n()
  const membership = useSessionGroupMembership(deviceId, sessionId)

  if (!membership) return null

  return (
    <Link
      href={groupHref(membership.roomId)}
      data-slot="session-group-return-pill"
      title={t("groups.backToGroup", { title: membership.roomTitle })}
      className="inline-flex h-7 max-w-48 shrink-0 items-center gap-1 rounded-full border border-border/80 bg-card/85 px-2.5 text-xs font-medium text-foreground-secondary backdrop-blur-md transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none sm:max-w-60"
    >
      <ArrowLeftIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{t("groups.backToGroup", { title: membership.roomTitle })}</span>
    </Link>
  )
}
