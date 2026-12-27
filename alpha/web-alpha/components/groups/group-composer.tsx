"use client"

/**
 * IM group message composer (`GroupComposer`).
 *
 * - Typing `@` opens a docked picker defaulting to 「本群成员」(all humans & Agents with avatar,
 *   live activity dot, and `Leader` badge) plus a secondary 「引用资源」 tab for attaching read-only
 *   project/device references (`ResourceRefPartPayload`).
 * - Compiles structured `MessagePart[]` (`text`, `mention`, `resource_ref`) with idempotent
 *   `client_msg_id` via `randomUuid()`.
 * - IME-safe Enter-to-submit (`isImeComposing` + `keyCode === 229` per Modern Web Guidance) and
 *   `field-sizing: content` auto-growing textarea.
 * - Optional busy-delivery override selector beside Send; hides/disables `interrupt` when viewer
 *   lacks device access (`accessible_device_ids.length === 0`).
 */

import { useMemo, useRef, useState } from "react"
import {
  ArrowUpIcon,
  AtSignIcon,
  FolderIcon,
  LaptopIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { UserAvatar } from "@/components/console/user-avatar"
import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import type {
  BusyDeliveryPolicy,
  MessagePart,
  Participant,
  ResourceRefPartPayload,
  Room,
  ViewerRoomCapabilities,
} from "@/lib/chat/chat-types"
import { randomUuid } from "@/lib/crypto/webcrypto"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { detectAtTrigger } from "@/lib/workbench/composer-mentions"
import { activityDotClass, activityLabel, busyPolicyLabel, formatChatError } from "./group-status-helpers"

export interface GroupComposerProps {
  room: Room
  participants: readonly Participant[]
  capabilities: ViewerRoomCapabilities | null
  viewerUserId: string | null
  onSend: (params: {
    parts: MessagePart[]
    clientMsgId: string
    busyPolicyOverride?: BusyDeliveryPolicy | null
  }) => Promise<void>
}

type PickerTab = "members" | "refs"

/**
 * Tokenizes plain composer text into interleaved `text` and `mention` `MessagePart` segments
 * (matching active room participants by `@handle` case-insensitively, without duplicating the
 * raw `@handle` text and a trailing mention chip), followed by attached `resource_ref` parts.
 */
export function tokenizeGroupComposerParts(
  rawText: string,
  participants: readonly Participant[],
  attachedRefs: readonly ResourceRefPartPayload[] = []
): MessagePart[] {
  const parts: MessagePart[] = []
  const trimmed = rawText.trim()
  if (trimmed) {
    const activeByHandle = new Map<string, Participant>()
    for (const p of participants) {
      if (p.removed_at == null && p.handle) {
        activeByHandle.set(p.handle.toLowerCase(), p)
      }
    }

    const tokenRe = /(^|[\s(（【])@([a-z0-9][a-z0-9_-]{0,31})(?=$|[\s.,!?;:)\]}）】，。！？；：])/gi
    let cursor = 0
    let match: RegExpExecArray | null
    while ((match = tokenRe.exec(trimmed)) !== null) {
      const prefix = match[1] ?? ""
      const handle = match[2] ?? ""
      const found = activeByHandle.get(handle.toLowerCase())
      if (!found) continue
      const atStart = match.index + prefix.length
      if (atStart > cursor) {
        parts.push({ type: "text", text: { text: trimmed.slice(cursor, atStart) } })
      }
      parts.push({
        type: "mention",
        mention: {
          participant_id: found.id,
          handle: found.handle,
          display_name: found.display_name,
          kind: found.kind,
        },
      })
      cursor = match.index + match[0].length
    }
    if (cursor < trimmed.length) {
      parts.push({ type: "text", text: { text: trimmed.slice(cursor) } })
    }
  }

  for (const ref of attachedRefs) {
    parts.push({ type: "resource_ref", resource_ref: ref })
  }
  return parts
}

export function GroupComposer({
  room,
  participants,
  capabilities,
  viewerUserId,
  onSend,
}: GroupComposerProps) {
  const { t } = useI18n()
  const workbench = useOptionalWorkbench()
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const [text, setText] = useState("")
  const [attachedRefs, setAttachedRefs] = useState<ResourceRefPartPayload[]>([])
  const [policyOverride, setPolicyOverride] = useState<BusyDeliveryPolicy | null>(null)
  const [sending, setSending] = useState(false)

  // `@` mention picker state
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerTab, setPickerTab] = useState<PickerTab>("members")
  const [pickerQuery, setPickerQuery] = useState("")
  const [triggerRange, setTriggerRange] = useState<{ start: number; end: number } | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const leaderId = room.orchestration?.leader_participant_id ?? null
  const roomDefaultPolicy: BusyDeliveryPolicy = room.orchestration?.busy_delivery_policy ?? "queue"
  const canUseInterrupt =
    Boolean(capabilities?.can_manage_room) ||
    (capabilities?.accessible_device_ids.length ?? 0) > 0
  const paused = Boolean(room.orchestration?.paused)

  const filteredMembers = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase()
    return participants
      .filter((p) => p.removed_at == null && p.subject.user?.user_id !== viewerUserId)
      .filter((p) => {
        if (!q) return true
        return `${p.display_name} ${p.handle} ${p.subject.aap_session?.device_name ?? ""}`
          .toLowerCase()
          .includes(q)
      })
  }, [participants, pickerQuery, viewerUserId])

  const filteredRefs = useMemo<ResourceRefPartPayload[]>(() => {
    if (!workbench) return []
    const q = pickerQuery.trim().toLowerCase()
    const out: ResourceRefPartPayload[] = []
    for (const dev of workbench.devices) {
      if (!q || `${dev.name} ${dev.id}`.toLowerCase().includes(q)) {
        out.push({
          ref_kind: "device",
          key: `device:${dev.id}`,
          label: dev.name,
          device_id: dev.id,
          device_name: dev.name,
        })
      }
      const projects = workbench.deviceProjectsMap[dev.id] ?? []
      for (const proj of projects) {
        if (proj.archived) continue
        const label = proj.name || proj.cwd
        if (!q || `${label} ${proj.cwd} ${dev.name}`.toLowerCase().includes(q)) {
          out.push({
            ref_kind: "project",
            key: `project:${dev.id}:${proj.cwd}`,
            label,
            device_id: dev.id,
            device_name: dev.name,
            cwd: proj.cwd,
          })
        }
      }
    }
    return out.slice(0, 20)
  }, [pickerQuery, workbench])

  const activeItemsLength = pickerTab === "members" ? filteredMembers.length : filteredRefs.length

  const syncAtTrigger = (value: string, caret: number) => {
    const match = detectAtTrigger(value.slice(0, caret))
    if (match) {
      setPickerOpen(true)
      setPickerQuery(match.query)
      setTriggerRange({ start: match.start, end: match.end })
      setActiveIndex(0)
    } else {
      setPickerOpen(false)
      setTriggerRange(null)
    }
  }

  const pickMember = (member: Participant) => {
    let nextText: string
    let nextCaret: number
    if (triggerRange) {
      const before = text.slice(0, triggerRange.start)
      const after = text.slice(triggerRange.end)
      const needsTrailingSpace = !after.startsWith(" ")
      const insertion = `@${member.handle}${needsTrailingSpace ? " " : ""}`
      nextText = `${before}${insertion}${after}`
      nextCaret = triggerRange.start + `@${member.handle} `.length
    } else {
      const sep = text && !/\s$/.test(text) ? " " : ""
      nextText = `${text}${sep}@${member.handle} `
      nextCaret = nextText.length
    }
    setText(nextText)
    setPickerOpen(false)
    setTriggerRange(null)
    setPickerQuery("")
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const pickRef = (ref: ResourceRefPartPayload) => {
    if (triggerRange) {
      setText(`${text.slice(0, triggerRange.start)}${text.slice(triggerRange.end)}`)
    }
    setAttachedRefs((prev) => (prev.some((r) => r.key === ref.key) ? prev : [...prev, ref]))
    setPickerOpen(false)
    setTriggerRange(null)
    setPickerQuery("")
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const openPickerManually = () => {
    setPickerTab("members")
    setPickerQuery("")
    setTriggerRange(null)
    setActiveIndex(0)
    setPickerOpen((prev) => !prev)
    textareaRef.current?.focus()
  }

  const canSend = !sending && (text.trim().length > 0 || attachedRefs.length > 0)

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!canSend) return
    const parts = tokenizeGroupComposerParts(text, participants, attachedRefs)
    if (parts.length === 0) return

    const clientMsgId = `grp_${randomUuid()}`
    setSending(true)
    try {
      await onSend({
        parts,
        clientMsgId,
        busyPolicyOverride: policyOverride,
      })
      setText("")
      setAttachedRefs([])
      setPolicyOverride(null)
      setPickerOpen(false)
      setTriggerRange(null)
    } catch (err) {
      toast.error(formatChatError(err, t))
    } finally {
      setSending(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (pickerOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        if (activeItemsLength > 0) setActiveIndex((i) => (i + 1) % activeItemsLength)
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        if (activeItemsLength > 0) setActiveIndex((i) => (i - 1 + activeItemsLength) % activeItemsLength)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        setPickerOpen(false)
        return
      }
      if (e.key === "Enter" && !e.shiftKey) {
        if (isImeComposing(e) || e.keyCode === 229) return
        if (pickerTab === "members" && filteredMembers[activeIndex]) {
          e.preventDefault()
          pickMember(filteredMembers[activeIndex]!)
          return
        }
        if (pickerTab === "refs" && filteredRefs[activeIndex]) {
          e.preventDefault()
          pickRef(filteredRefs[activeIndex]!)
          return
        }
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      if (isImeComposing(e) || e.keyCode === 229) return
      void handleSubmit()
    }
  }

  return (
    <div
      data-slot="group-composer"
      className="relative shrink-0 border-t border-border/70 bg-background px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom,0px))] sm:px-5"
    >
      <div className="relative mx-auto w-full max-w-4xl">
        {/* Docked `@` mention & resource reference picker */}
        {pickerOpen && (
          <div
            role="listbox"
            aria-label={t("groups.composerMentionTabMembers")}
            data-slot="group-mention-picker"
            className="absolute inset-x-0 bottom-full z-30 mb-2 overflow-hidden rounded-2xl border border-input bg-card/95 shadow-lg backdrop-blur-xl"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
              <div role="tablist" className="flex items-center gap-1">
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerTab === "members"}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPickerTab("members")
                    setActiveIndex(0)
                  }}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs transition-colors",
                    pickerTab === "members"
                      ? "bg-secondary font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  )}
                >
                  {t("groups.composerMentionTabMembers")}
                </button>
                {workbench && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pickerTab === "refs"}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setPickerTab("refs")
                      setActiveIndex(0)
                    }}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs transition-colors",
                      pickerTab === "refs"
                        ? "bg-secondary font-medium text-foreground"
                        : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                    )}
                  >
                    {t("groups.composerMentionTabRefs")}
                  </button>
                )}
              </div>
              <span className="text-xs text-muted-foreground max-sm:hidden">↑↓ · Enter · Esc</span>
            </div>

            <div className="max-h-60 overflow-y-auto overscroll-contain py-1">
              {pickerTab === "members" ? (
                filteredMembers.length === 0 ? (
                  <p className="px-3.5 py-3 text-xs text-muted-foreground">
                    {t("groups.composerNoMembers")}
                  </p>
                ) : (
                  filteredMembers.map((m, idx) => {
                    const selected = idx === activeIndex
                    const isLeader = leaderId === m.id
                    const aap = m.subject.aap_session
                    const swatch = aap ? resolveDeviceColor(aap.device_id, aap.device_color) : null
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-group-mention-member={m.handle}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pickMember(m)}
                        className={cn(
                          "flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors",
                          selected ? "bg-surface-hover text-foreground" : "hover:bg-surface-hover/60"
                        )}
                      >
                        {m.kind === "agent" && aap ? (
                          <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-background ring-1 ring-border/70">
                            <AgentIcon agent={aap.agent_id || ""} name={aap.agent_name} className="size-3.5 text-foreground" />
                            {swatch && (
                              <span
                                className={cn(
                                  "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                                  swatch.dotClass
                                )}
                              />
                            )}
                          </span>
                        ) : (
                          <UserAvatar
                            user={{
                              display_name: m.display_name,
                              email: m.subject.user?.email ?? undefined,
                              avatar: m.subject.user?.avatar_url ?? undefined,
                            }}
                            className="size-6 shrink-0 text-xs"
                          />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {m.display_name}
                            </span>
                            {isLeader && (
                              <Badge variant="secondary" className="h-4 px-1.5 text-xs">
                                {t("groups.leaderBadge")}
                              </Badge>
                            )}
                          </span>
                          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <span>@{m.handle}</span>
                            {m.kind === "agent" && (
                              <>
                                <span>·</span>
                                <span
                                  className={cn("size-1.5 rounded-full", activityDotClass(m.activity))}
                                />
                                <span>{activityLabel(m.activity, t)}</span>
                              </>
                            )}
                          </span>
                        </span>
                      </button>
                    )
                  })
                )
              ) : filteredRefs.length === 0 ? (
                <p className="px-3.5 py-3 text-xs text-muted-foreground">
                  {t("groups.composerNoRefs")}
                </p>
              ) : (
                filteredRefs.map((ref, idx) => {
                  const selected = idx === activeIndex
                  return (
                    <button
                      key={ref.key}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickRef(ref)}
                      className={cn(
                        "flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors",
                        selected ? "bg-surface-hover text-foreground" : "hover:bg-surface-hover/60"
                      )}
                    >
                      {ref.ref_kind === "project" ? (
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">
                          {ref.label}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {ref.cwd ? `${ref.device_name} · ${ref.cwd}` : ref.device_name}
                        </span>
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-3xl border border-input bg-card p-2 transition-colors focus-within:border-border-strong"
        >
          {attachedRefs.length > 0 && (
            <div className="mb-1.5 flex flex-wrap gap-1.5 px-2 pt-1">
              {attachedRefs.map((ref) => (
                <span
                  key={ref.key}
                  className="inline-flex max-w-60 items-center gap-1 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs text-foreground"
                >
                  <span className="truncate">{ref.label}</span>
                  <button
                    type="button"
                    aria-label={t("composer.mentionRemove", { name: ref.label })}
                    onClick={() => setAttachedRefs((prev) => prev.filter((r) => r.key !== ref.key))}
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <label htmlFor="group-message-input" className="sr-only">
            {t("groups.composerPlaceholder")}
          </label>
          <textarea
            id="group-message-input"
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={sending}
            placeholder={t("groups.composerPlaceholder")}
            onChange={(e) => {
              const nextVal = e.target.value
              setText(nextVal)
              syncAtTrigger(nextVal, e.target.selectionStart ?? nextVal.length)
            }}
            onKeyDown={handleKeyDown}
            className="max-h-40 min-h-9 w-full resize-none bg-transparent px-2.5 py-1.5 text-base leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-reading [field-sizing:content]"
          />

          <div className="mt-1 flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={t("groups.composerMentionTabMembers")}
                title={t("groups.composerMentionTabMembers")}
                onClick={openPickerManually}
                className="size-8 rounded-full text-muted-foreground hover:text-foreground"
              >
                <AtSignIcon className="size-4" />
              </Button>
              {paused && (
                <span className="text-xs text-muted-foreground max-sm:hidden">
                  {t("groups.composerPausedHint")}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={sending}
                      aria-label={t("groups.policyLabel")}
                      className="h-8 gap-1 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
                    />
                  }
                >
                  <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
                  <span>
                    {policyOverride
                      ? busyPolicyLabel(policyOverride, t)
                      : busyPolicyLabel(roomDefaultPolicy, t)}
                  </span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuItem onClick={() => setPolicyOverride(null)}>
                    {t("groups.policyDefaultOption", {
                      policy: busyPolicyLabel(roomDefaultPolicy, t),
                    })}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setPolicyOverride("queue")}>
                    {t("groups.policyQueue")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setPolicyOverride("defer")}>
                    {t("groups.policyDefer")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!canUseInterrupt}
                    onClick={() => canUseInterrupt && setPolicyOverride("interrupt")}
                    className="flex flex-col items-start gap-0.5"
                  >
                    <span>{t("groups.policyInterrupt")}</span>
                    {!canUseInterrupt && (
                      <span className="text-xs text-muted-foreground">
                        {t("groups.policyInterruptOwnerHint")}
                      </span>
                    )}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Button
                type="submit"
                size="icon-sm"
                disabled={!canSend}
                aria-label={t("groups.composerSend")}
                className="size-8 rounded-full"
              >
                {sending ? (
                  <Spinner className="size-4 text-primary-foreground" />
                ) : (
                  <ArrowUpIcon className="size-4" />
                )}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}
