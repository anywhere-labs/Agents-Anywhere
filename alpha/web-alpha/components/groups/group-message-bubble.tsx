"use client"

/**
 * Classic IM message bubble (`GroupMessageBubble`) following Anywhere UI v2 monochrome semantics:
 * - Current user right-aligned (`bg-secondary text-secondary-foreground`).
 * - Other humans & Agents left-aligned (`bg-card text-card-foreground`).
 * - Consecutive same-sender messages share a tight group: name + optional `Leader` badge at group
 *   start (`first`/`single`), avatar anchored at group end (`last`/`single`).
 * - Renders structured `MessagePart` segments (Markdown text, `@mention` inline highlights,
 *   `resource_ref` capsules, `attachment` pills) plus an expandable protocol delivery footer.
 */

import { useState } from "react"
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderIcon,
  LaptopIcon,
  PaperclipIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { UserAvatar } from "@/components/console/user-avatar"
import { Markdown } from "@/components/conversation/markdown"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import type { MessageGroupPosition } from "@/lib/chat/chat-projector"
import type {
  BusyDeliveryPolicy,
  ChatEvent,
  Delivery,
  MessagePart,
  Participant,
} from "@/lib/chat/chat-types"
import { intlLocale } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import {
  deliveryStatusLabel,
  formatChatError,
  isDeliveryCancellable,
  isDeliveryRetryable,
  summarizeDeliveries,
} from "./group-status-helpers"

export interface GroupMessageBubbleProps {
  event: ChatEvent
  groupPosition: MessageGroupPosition
  isSelf: boolean
  sender: Participant | undefined
  isLeader: boolean
  deliveries: readonly Delivery[]
  participantById: ReadonlyMap<string, Participant>
  canManageRoom?: boolean
  accessibleDeviceIds?: readonly string[]
  onOpenAgentSession: (participant: Participant) => void
  onRetryDelivery: (deliveryId: string, busyPolicyOverride?: BusyDeliveryPolicy | null) => Promise<void>
  onCancelDelivery: (deliveryId: string) => Promise<void>
}

function hasBlockMarkdown(text: string): boolean {
  return /```|^\s*[-*+]\s|^\s*\d+\.\s|^#{1,6}\s|\|.*\|/m.test(text)
}

function hasInlineOrBlockMarkdown(text: string): boolean {
  return (
    hasBlockMarkdown(text) ||
    /`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]]+\]\([^)]+\)|aa:\/\//i.test(text)
  )
}

function formatMessageTime(iso: string, locale: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ""
  return new Intl.DateTimeFormat(intlLocale(locale as "en" | "zh-CN"), {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts))
}

function renderMessageParts(parts: readonly MessagePart[], previewText: string) {
  if (!parts || parts.length === 0) {
    return <p className="whitespace-pre-wrap text-reading">{previewText}</p>
  }

  // If a single text part contains inline or block Markdown (inline code, bold, links, `aa://`, code blocks, lists, headings, tables), render via Streamdown Markdown.
  if (
    parts.length === 1 &&
    parts[0]?.type === "text" &&
    parts[0].text?.text &&
    hasInlineOrBlockMarkdown(parts[0].text.text)
  ) {
    return <Markdown size="compact">{parts[0].text.text}</Markdown>
  }

  return (
    <div className="space-y-1.5 text-reading break-words">
      <div className="whitespace-pre-wrap">
        {parts.map((part, idx) => {
          if (part.type === "text" && part.text) {
            if (hasBlockMarkdown(part.text.text)) {
              return (
                <div key={`t-${idx}`} className="my-1">
                  <Markdown size="compact">{part.text.text}</Markdown>
                </div>
              )
            }
            return <span key={`t-${idx}`}>{part.text.text}</span>
          }

          if (part.type === "mention" && part.mention) {
            return (
              <span
                key={`m-${idx}-${part.mention.participant_id}`}
                data-slot="group-inline-mention"
                className="mx-0.5 inline-flex items-center rounded-md bg-foreground/10 px-1.5 py-0.5 align-baseline text-sm font-medium text-foreground"
              >
                @{part.mention.display_name || part.mention.handle}
              </span>
            )
          }

          if (part.type === "resource_ref" && part.resource_ref) {
            const ref = part.resource_ref
            const Icon =
              ref.ref_kind === "project"
                ? FolderIcon
                : ref.ref_kind === "device"
                  ? LaptopIcon
                  : FileTextIcon
            return (
              <span
                key={`r-${idx}-${ref.key}`}
                data-slot="group-inline-ref"
                title={ref.path ? `${ref.path} · ${ref.device_name}` : `${ref.label} · ${ref.device_name}`}
                className="mx-0.5 inline-flex max-w-64 items-center gap-1 rounded-md border border-border/80 bg-background/70 px-1.5 py-0.5 align-baseline text-xs font-medium text-foreground"
              >
                <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{ref.label}</span>
              </span>
            )
          }

          if (part.type === "attachment" && part.attachment) {
            return (
              <span
                key={`a-${idx}-${part.attachment.name}`}
                data-slot="group-inline-attachment"
                className="mx-0.5 inline-flex max-w-64 items-center gap-1 rounded-md border border-border/80 bg-background/70 px-1.5 py-0.5 align-baseline text-xs font-medium text-foreground"
              >
                <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{part.attachment.name}</span>
              </span>
            )
          }

          return null
        })}
      </div>
    </div>
  )
}

export function GroupMessageBubble({
  event,
  groupPosition,
  isSelf,
  sender,
  isLeader,
  deliveries,
  participantById,
  canManageRoom = false,
  accessibleDeviceIds = [],
  onOpenAgentSession,
  onRetryDelivery,
  onCancelDelivery,
}: GroupMessageBubbleProps) {
  const { t, locale } = useI18n()
  const [receiptsExpanded, setReceiptsExpanded] = useState(false)
  const [busyDeliveryId, setBusyDeliveryId] = useState<string | null>(null)

  const msg = event.message
  if (!msg) return null

  const showHeader = !isSelf && (groupPosition === "single" || groupPosition === "first")
  const showAvatar = !isSelf && (groupPosition === "single" || groupPosition === "last")
  const isAgent = sender?.kind === "agent" || msg.sender_kind === "agent"
  const senderLabel = sender?.display_name || sender?.handle || msg.sender_participant_id
  const timeLabel = formatMessageTime(event.created_at, locale)
  const deliverySummary = summarizeDeliveries(deliveries, participantById, t)

  const bubbleRadius = isSelf
    ? cn(
        "rounded-2xl",
        groupPosition === "first" && "rounded-br-md",
        groupPosition === "middle" && "rounded-r-md",
        groupPosition === "last" && "rounded-tr-md"
      )
    : cn(
        "rounded-2xl",
        groupPosition === "first" && "rounded-bl-md",
        groupPosition === "middle" && "rounded-l-md",
        groupPosition === "last" && "rounded-tl-md"
      )

  const handleAgentClick = () => {
    if (sender && isAgent) {
      onOpenAgentSession(sender)
    }
  }

  const handleRetry = async (deliveryId: string, policy?: BusyDeliveryPolicy) => {
    if (busyDeliveryId) return
    setBusyDeliveryId(deliveryId)
    try {
      await onRetryDelivery(deliveryId, policy)
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setBusyDeliveryId(null)
    }
  }

  const handleCancel = async (deliveryId: string) => {
    if (busyDeliveryId) return
    setBusyDeliveryId(deliveryId)
    try {
      await onCancelDelivery(deliveryId)
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setBusyDeliveryId(null)
    }
  }

  const renderAvatar = () => {
    if (!sender) {
      return (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
          {senderLabel.slice(0, 1).toUpperCase()}
        </span>
      )
    }
    if (sender.kind === "agent" && sender.subject.type === "aap_session" && sender.subject.aap_session) {
      const aap = sender.subject.aap_session
      const swatch = resolveDeviceColor(aap.device_id, aap.device_color)
      return (
        <button
          type="button"
          onClick={handleAgentClick}
          title={t("groups.openNativeSession")}
          aria-label={`${senderLabel} · ${t("groups.openNativeSession")}`}
          className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-card ring-1 ring-border/70 transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <AgentIcon agent={aap.agent_id || ""} name={aap.agent_name} className="size-4 text-foreground" />
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-background",
              swatch.dotClass
            )}
          />
        </button>
      )
    }
    return (
      <UserAvatar
        user={{
          display_name: sender.display_name,
          email: sender.subject.user?.email ?? undefined,
          avatar: sender.subject.user?.avatar_url ?? undefined,
        }}
        className="size-8 shrink-0 text-xs"
      />
    )
  }

  return (
    <div
      data-slot="group-message-row"
      data-align={isSelf ? "end" : "start"}
      data-group-position={groupPosition}
      className={cn(
        "flex w-full px-3 sm:px-5",
        isSelf ? "justify-end" : "justify-start",
        groupPosition === "single" || groupPosition === "first" ? "mt-3" : "mt-1"
      )}
    >
      <div
        className={cn(
          "flex max-w-[85%] min-w-0 items-end gap-2.5 sm:max-w-[82%]",
          isSelf && "flex-row-reverse"
        )}
      >
        {/* Left avatar column (anchored at bottom of consecutive message group) */}
        {!isSelf && (
          <div className="w-8 shrink-0 self-end">
            {showAvatar ? renderAvatar() : <span className="block size-8" aria-hidden="true" />}
          </div>
        )}

        <div className={cn("flex min-w-0 flex-col", isSelf ? "items-end" : "items-start")}>
          {showHeader && (
            <div className="mb-1 flex items-center gap-1.5 px-1">
              {sender && isAgent ? (
                <button
                  type="button"
                  onClick={handleAgentClick}
                  className="truncate text-xs font-medium text-foreground-secondary transition-colors hover:text-foreground hover:underline"
                >
                  {senderLabel}
                </button>
              ) : (
                <span className="truncate text-xs font-medium text-foreground-secondary">
                  {senderLabel}
                </span>
              )}
              {isLeader && (
                <Badge variant="secondary" className="h-4 px-1.5 text-xs">
                  {t("groups.leaderBadge")}
                </Badge>
              )}
              {timeLabel && (
                <span className="text-xs text-muted-foreground tabular-nums">{timeLabel}</span>
              )}
            </div>
          )}

          <div
            data-slot="group-message-bubble"
            className={cn(
              "w-fit max-w-full min-w-0 overflow-hidden px-3.5 py-2.5",
              bubbleRadius,
              isSelf
                ? "bg-secondary text-secondary-foreground"
                : "bg-card text-card-foreground"
            )}
          >
            {renderMessageParts(msg.parts, msg.preview_text)}
          </div>

          {deliverySummary && (
            <div className={cn("mt-1 flex flex-col", isSelf ? "items-end" : "items-start")}>
              <button
                type="button"
                aria-expanded={receiptsExpanded}
                data-slot="group-delivery-summary"
                onClick={() => setReceiptsExpanded((v) => !v)}
                className="inline-flex items-center gap-1 px-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <span>{deliverySummary}</span>
                {receiptsExpanded ? (
                  <ChevronDownIcon className="size-3" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon className="size-3" aria-hidden="true" />
                )}
              </button>

              {receiptsExpanded && (
                <div
                  data-slot="group-delivery-details"
                  className="mt-1 w-full min-w-60 space-y-1.5 rounded-xl border border-border/70 bg-card p-2.5 text-xs"
                >
                  {deliveries.map((d) => {
                    const target = participantById.get(d.target_participant_id)
                    const targetName = target?.display_name || target?.handle || d.target_participant_id
                    const targetDeviceId =
                      target?.subject.type === "aap_session"
                        ? (target.subject.aap_session?.device_id ?? null)
                        : null
                    const canInterruptTarget =
                      canManageRoom ||
                      (targetDeviceId !== null && accessibleDeviceIds.includes(targetDeviceId))
                    const retryable = isDeliveryRetryable(d.status)
                    const cancellable = isDeliveryCancellable(d.status)
                    const isBusy = busyDeliveryId === d.id
                    return (
                      <div key={d.id} className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{targetName}</span>
                            {d.role === "leader_cc" && (
                              <span className="rounded bg-muted px-1 text-xs text-muted-foreground">
                                {t("groups.deliveryRoleLeaderCc")}
                              </span>
                            )}
                          </div>
                          <p className="text-muted-foreground">
                            {deliveryStatusLabel(d.status, t)}
                            {d.error_message ? ` · ${d.error_message}` : ""}
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {retryable && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleRetry(d.id)}
                              className="h-6 px-2 text-xs"
                            >
                              <RefreshCwIcon className={cn("size-3", isBusy && "animate-spin")} />
                              <span>{t("groups.deliveryRetry")}</span>
                            </Button>
                          )}
                          {retryable && canInterruptTarget && d.status === "deferred" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleRetry(d.id, "interrupt")}
                              className="h-6 px-2 text-xs"
                            >
                              {t("groups.deliveryInterruptRetry")}
                            </Button>
                          )}
                          {cancellable && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleCancel(d.id)}
                              className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                            >
                              <XIcon className="size-3" />
                              <span>{t("groups.deliveryCancel")}</span>
                            </Button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
