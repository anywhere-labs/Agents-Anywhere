"use client"

// Inline `@` resource mention pills for sent & queued user messages.
// Matches the live composer pill (`mention-editor.tsx`) 1:1 in iconography, device color dots,
// typography, and semantic Anywhere UI tokens so sent messages read seamlessly like the input box.
import { Fragment, useMemo } from "react"
import { FileTextIcon, FolderIcon, LockIcon, UsersIcon } from "lucide-react"

import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { cn } from "@/lib/utils"
import {
  mentionTooltip,
  parseCompiledComposerPrompt,
  type ComposerMention,
  type ParsedCompiledPrompt,
} from "@/lib/workbench/composer-mentions"

export function MentionPill({
  mention,
  onClick,
  compact = false,
}: {
  mention: ComposerMention
  onClick?: (mention: ComposerMention) => void
  compact?: boolean
}) {
  const swatch = resolveDeviceColor(mention.deviceId, mention.deviceColor)
  const tip = mentionTooltip(mention)
  const interactive = Boolean(onClick)

  const icon = (() => {
    switch (mention.kind) {
      case "group_member":
        if (mention.memberKind === "agent" && mention.agent) {
          return (
            <>
              <AgentIcon
                agent={mention.agent}
                name={mention.agentName}
                className="size-3.5 shrink-0 text-foreground/85"
              />
              <span
                className={cn(
                  "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background dark:ring-secondary",
                  swatch.dotClass
                )}
              />
            </>
          )
        }
        return <UsersIcon className="size-3.5 shrink-0 text-foreground/80" />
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
  onOpenMention,
  canOpenMention,
  compact = false,
}: {
  text: string
  parsed?: ParsedCompiledPrompt | null
  onOpenMention?: (mention: ComposerMention) => void
  canOpenMention?: (mention: ComposerMention) => boolean
  compact?: boolean
}) {
  const parsed = useMemo(
    () => (preParsed !== undefined ? preParsed : parseCompiledComposerPrompt(text)),
    [preParsed, text]
  )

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
