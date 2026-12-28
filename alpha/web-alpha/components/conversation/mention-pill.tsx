"use client"

// Inline `@` resource mention pills for sent & queued user messages.
// Matches the live composer pill (`mention-editor.tsx`) 1:1 in iconography, device color dots,
// typography, and semantic Anywhere UI tokens so sent messages read seamlessly like the input box.
import { Fragment, useMemo, useSyncExternalStore } from "react"
import { ChevronDownIcon, FileTextIcon, FolderIcon, LockIcon, MessagesSquareIcon } from "lucide-react"

import { useThreadEnv } from "./env"
import { useI18n } from "@/components/i18n-provider"
import { useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { parseGroupPrompt } from "@/lib/workbench/group-prompt"
import { agentLabel } from "@/lib/workbench/tree"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { cn } from "@/lib/utils"
import {
  mentionTooltip,
  parseCompiledComposerPrompt,
  type ComposerMention,
  type ParsedCompiledPrompt,
} from "@/lib/workbench/composer-mentions"

// Read already available metadata only. Rendering scrollback must never initiate device RPCs.
function useLiveMention(mention: ComposerMention): ComposerMention {
  const id = mention.deviceId
  const device = useHostMirror((s) => s.devices.find((d) => d.id === id))
  const manager = useHostTunnelManager()
  const info = useSyncExternalStore(
    deviceInfoCache.subscribe,
    () => deviceInfoCache.get(manager, id),
    () => deviceInfoCache.get(null, id)
  )
  const live = {
    deviceColor: device?.color ?? info.settings?.device_color ?? mention.deviceColor,
    deviceName: device?.name || mention.deviceName,
  }
  if (mention.kind === "session" || mention.kind === "agent") {
    const agent = mention.kind === "agent" ? mention.agentId : mention.agent
    const runtime = info.status?.runtimes?.find((r) => r.id === agent)
    const name = runtime?.name || (mention.agentName !== agent ? mention.agentName : agentLabel(agent))
    return { ...mention, ...live, agentName: name }
  }
  if (mention.kind === "device") return { ...mention, ...live, presence: device?.presence ?? mention.presence }
  return { ...mention, ...live }
}

export function MentionPill({
  mention: original,
  onClick,
  compact = false,
}: {
  mention: ComposerMention
  onClick?: (mention: ComposerMention) => void
  compact?: boolean
}) {
  const mention = useLiveMention(original)
  const swatch = resolveDeviceColor(mention.deviceId, mention.deviceColor)
  const tip = mentionTooltip(mention)
  const interactive = Boolean(onClick)

  const icon = (() => {
    switch (mention.kind) {
      case "session":
        return (
          <>
            <AgentIcon agent={mention.agent} name={mention.agentName} className="size-3.5 shrink-0 text-foreground/85" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background dark:ring-secondary",
                swatch.dotClass
              )}
            />
          </>
        )
      case "agent":
        return (
          <>
            <AgentIcon agent={mention.agentId} name={mention.agentName} className="size-3.5 shrink-0 text-foreground/85" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background dark:ring-secondary",
                swatch.dotClass
              )}
            />
          </>
        )
      case "project":
        return (
          <>
            <FolderIcon className="size-3.5 shrink-0 text-foreground/80" />
            <span
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background dark:ring-secondary",
                swatch.dotClass
              )}
            />
          </>
        )
      case "device":
        return mention.deviceEncrypted ? (
          <LockIcon className="size-3 shrink-0 text-foreground/80" />
        ) : (
          <span
            className={cn(
              "size-2 rounded-full",
              mention.presence === "offline" ? "bg-muted-foreground/50" : swatch.dotClass
            )}
          />
        )
      case "file":
        return mention.isDir ? (
          <FolderIcon className="size-3.5 shrink-0 text-foreground/80" />
        ) : (
          <FileTextIcon className="size-3.5 shrink-0 text-foreground/80" />
        )
    }
  })()

  const baseClass = cn(
    "mx-0.5 inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/85 px-1.5 align-[-0.125em] font-medium text-foreground select-none transition-colors dark:border-border/65 dark:bg-secondary/80",
    compact ? "max-w-[12rem] py-0 text-[0.875em] leading-[1.3]" : "max-w-[16rem] py-px text-[0.9em] leading-[1.35]",
    interactive &&
      "cursor-pointer hover:border-border hover:bg-background focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none dark:hover:bg-secondary"
  )

  const content = (
    <>
      <span
        aria-hidden="true"
        className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
      >
        {icon}
      </span>
      <span className="min-w-0 truncate">{mention.label}</span>
    </>
  )

  if (interactive && onClick) {
    return (
      <button
        type="button"
        data-slot="sent-mention-pill"
        data-mention-kind={mention.kind}
        data-mention-key={mention.key}
        title={tip}
        onClick={(e) => {
          e.stopPropagation()
          onClick(mention)
        }}
        className={baseClass}
      >
        {content}
      </button>
    )
  }

  return (
    <span
      data-slot="sent-mention-pill"
      data-mention-kind={mention.kind}
      data-mention-key={mention.key}
      title={tip}
      className={baseClass}
    >
      {content}
    </span>
  )
}

/**
 * Renders a user message body: when the message uses the `<aa-refs>` self-contained mention syntax,
 * renders clean inline text + composer-matched `<MentionPill />` chips and hides the `<aa-refs>` block;
 * otherwise renders the plain text verbatim.
 */
export function UserMessageContent({
  text,
  parsed: preParsed,
  group: preGroup,
  onOpenMention,
  canOpenMention,
  compact = false,
}: {
  text: string
  parsed?: ParsedCompiledPrompt | null
  group?: ReturnType<typeof parseGroupPrompt>
  onOpenMention?: (mention: ComposerMention) => void
  canOpenMention?: (mention: ComposerMention) => boolean
  compact?: boolean
}) {
  const { mentionOrigin } = useThreadEnv()
  const parsed = useMemo(
    () => (preParsed !== undefined ? preParsed : parseCompiledComposerPrompt(text, mentionOrigin)),
    [preParsed, text, mentionOrigin]
  )

  const { t } = useI18n()
  const group = preGroup === undefined ? parseGroupPrompt(text) : preGroup
  if (group) {
    const role = group.role === "leader_cc" ? "group.ccLeader" : group.role === "nudge" ? "group.replyReminder" : "group.primary"
    const title = t("group.fromChat", { title: group.title })
    if (compact) return <>{title}</>
    return (
      <details data-slot="group-prompt" className="group/prompt text-sm whitespace-normal">
        <summary className="flex cursor-pointer list-none items-center gap-2 outline-offset-2 [&::-webkit-details-marker]:hidden">
          <MessagesSquareIcon aria-hidden className="size-4 shrink-0" />
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="font-medium wrap-anywhere">{title}</span>
            <span className="text-xs text-muted-foreground">
              {t(role)}{group.unread ? " · " + t("group.newCount", { count: group.unread }) : null}
            </span>
          </span>
          <ChevronDownIcon aria-hidden className="ml-auto size-4 shrink-0 text-muted-foreground group-open/prompt:rotate-180" />
        </summary>
        <div className="mt-2 border-t border-border/60 pt-2 whitespace-pre-wrap wrap-anywhere">{text}</div>
      </details>
    )
  }
  if (!parsed) {
    return <>{text}</>
  }

  return (
    <>
      {parsed.segments.map((seg, idx) =>
        seg.type === "text" ? (
          <Fragment key={idx}>{seg.text}</Fragment>
        ) : (
          <MentionPill
            key={`${seg.mention.key}-${idx}`}
            mention={seg.mention}
            compact={compact}
            onClick={
              onOpenMention && (!canOpenMention || canOpenMention(seg.mention))
                ? onOpenMention
                : undefined
            }
          />
        )
      )}
    </>
  )
}
