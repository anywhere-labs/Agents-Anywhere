"use client"

// The conversation's input. Look after Effi's PromptInput / Effi Cloud's Composer (in Anywhere UI): attachments above
// a see-through, frosted card (on the conversation page the thread scrolls under it) whose field grows with its text;
// "+" (upload image / file — also paste or drop), the model chip, then on the right the permission chip, the context
// ring and the primary button. Behaviour after AA v2 (web-next session-composer.tsx):
//   - Enter sends, Shift+Enter is a new line, nothing happens while an IME composes;
//   - while the agent works, Enter follows `defaultRunningDelivery` (queue or steer) and ⌘/Ctrl+Enter uses the other
//     (when supported), as the placeholder says; the right action cluster stays strictly circular (Codex style): Stop
//     alone when empty, or secondary Stop + solid Send side by side once there is text/attachments (zero dropdowns);
//   - "/" at the start opens the command menu (↑ ↓, Tab completes, Enter runs, Esc closes);
//   - the draft is kept per conversation (localStorage) until it is sent;
//   - sending waits for attachments to finish uploading and refuses ones that cannot go.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type * as React from "react"
import {
  ArrowUpIcon,
  AtSignIcon,
  FileIcon,
  FolderSearchIcon,
  ImageIcon,
  Loader2Icon,
  PlusIcon,
  SquareIcon,
} from "lucide-react"

import { DraftChips, type DraftAttachments } from "@/components/conversation/attachments"
import { extractIncomingFromDataTransfer, extractIncomingFromFiles } from "@/lib/attachments/incoming"
import {
  ConfigPickerProbes,
  ConfigPickers,
  resolveChipLayout,
  resolveConfigPickerSummary,
  type ChipLayoutResult,
  type ModelUsageContext,
} from "@/components/conversation/config-pickers"
import {
  MentionEditor,
  type ActiveAtTrigger,
  type MentionEditorHandle,
} from "@/components/conversation/mention-editor"
import {
  MentionPicker,
  useMentionCandidates,
  type MentionCategory,
  type MentionContext,
} from "@/components/conversation/mention-picker"
import { cliBlock } from "@/lib/orches/access"
import { CliGuide, useCliGuideDismiss } from "@/components/orches/cli-guide"
import { useI18n } from "@/components/i18n-provider"
import { DeviceFilePickerDialog } from "@/components/workbench/device-file-picker"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/ui/input-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useIsMobile } from "@/hooks/use-mobile"
import { findMatchingCommand } from "@/lib/aap/parts"
import type { SelectionValue } from "@/lib/aap/web-client"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import { isImeComposing } from "@/lib/ui/ime"
import type { ConfigOption, DeviceRecord } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import {
  appendPromptToSegments,
  compileComposerPrompt,
  decodeComposerDraft,
  encodeComposerDraft,
  hasComposerContent,
  hasMentions,
  segmentsToPlainText,
  type ComposerMention,
  type ComposerSegment,
} from "@/lib/workbench/composer-mentions"
import { deviceInfoCache } from "@/lib/workbench/device-info"

/**
 * What floats over the conversation (Effi Cloud): see-through enough to show the thread scrolling under it, frosted so
 * that it stays legible, edged like an input and lifted by a soft shadow.
 */
export const FLOATING_SURFACE =
  "border border-input bg-card/75 shadow-[0_10px_30px_-18px_rgb(0_0_0/0.35)] backdrop-blur-xl backdrop-saturate-150 dark:bg-card/70 dark:shadow-[0_12px_32px_-16px_rgb(0_0_0/0.9)]"

export type Delivery = "auto" | "steer" | "queue"

export interface ComposerCommand {
  /** Without the slash: "compact". */
  name: string
  description: string
  /** True when the command sends a conversation turn and should keep attached files/images. */
  allowAttachments?: boolean
  /** Takes the rest of the line as its argument and the active delivery mode. Return false to keep draft text. */
  run: (arg: string, delivery: Delivery) => void | boolean | Promise<void | boolean>
}

const isMac = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

const draftStorageKey = (key: string) => `aa-v3.draft.${key}`

function readDraft(key?: string): string {
  if (!key || typeof window === "undefined") return ""
  try {
    return window.localStorage.getItem(draftStorageKey(key)) ?? ""
  } catch {
    return ""
  }
}

/** Store (or, when empty, forget) the composer draft kept under `key` — e.g. to hand text over to another page. */
export function writeDraft(key: string, text: string) {
  try {
    if (text) window.localStorage.setItem(draftStorageKey(key), text)
    else window.localStorage.removeItem(draftStorageKey(key))
  } catch {
    // Storage unavailable: the draft lives for this page only.
  }
}

/** Steep typographic forward slash (~69°) — Lucide's 45° `SlashIcon` looks too diagonal for a `/command` icon. */
function CommandSlashIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("size-4", className)}
    >
      <path d="M15 4 9 20" />
    </svg>
  )
}

/** A command-like token at the start ("/comp", "/git:commit"), not a path ("/Users/…"). */
function commandToken(text: string): string | null {
  const m = /^\/([a-z][\w:.-]*)?$/i.exec(text)
  return m ? (m[1] ?? "") : null
}

/**
 * Decides whether a non-IME `Enter` keydown in the composer should submit the message
 * rather than insert a newline.
 * - On desktop pointers: `Enter` (or `Cmd/Ctrl + Enter` for alternate running delivery) submits,
 *   while `Shift + Enter` inserts a newline.
 * - On mobile / coarse-pointer touch devices: plain `Enter` inserts a newline (soft keyboards lack
 *   a Shift key), while an attached hardware keyboard can still submit with `Cmd/Ctrl + Enter`.
 */
export function shouldComposerEnterSubmit(
  event: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean },
  opts: { touchLike: boolean }
): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return false
  if (opts.touchLike) return event.metaKey || event.ctrlKey
  return true
}

export const Composer = memo(function Composer({
  agent,
  config,
  configLoading,
  onConfig,
  usageContext,
  running = false,
  steer = "interrupt",
  defaultRunningDelivery = "queue",
  disabled,
  placeholder,
  drafts,
  context,
  above,
  autoFocus,
  className,
  draftKey,
  commands = [],
  commandsLoading = false,
  onRequestCommands,
  inject,
  canAttachImage = true,
  canAttachFile = true,
  canQueue = true,
  canSetSelections = true,
  onAttachDeviceFile,
  mentionContext,
  onSubmit,
  onStop,
}: {
  /** The agent's display name. */
  agent: string
  config?: ConfigOption[]
  configLoading?: boolean
  onConfig: (configId: string, value: SelectionValue) => void
  /** Subscription usage context for displaying compact quota bars inside the model picker. */
  usageContext?: ModelUsageContext
  /** The agent is working: Enter follows `defaultRunningDelivery`, ⌘/Ctrl+Enter uses the alternate, empty button stops. */
  running?: boolean
  /** How the agent takes a message mid-turn (Control.steer); "none" offers no steering. */
  steer?: "native" | "interrupt" | "none"
  /** Default Enter behavior while a turn is running (from Settings › General). */
  defaultRunningDelivery?: "queue" | "steer"
  disabled?: boolean
  placeholder?: string
  drafts?: DraftAttachments
  /** The context ring, before the primary button. */
  context?: React.ReactNode
  /** Above the field (approvals, queued messages). */
  above?: React.ReactNode
  autoFocus?: boolean
  className?: string
  /** Keep the unsent text under this key (one per conversation). */
  draftKey?: string
  /** Put this text into the input (a queued message taken back for editing); a new `nonce` repeats it. */
  inject?: { text: string; nonce: number } | null
  /** The "/" menu. */
  commands?: ComposerCommand[]
  /** True while slash commands are being fetched on demand. */
  commandsLoading?: boolean
  /** Triggered when the user opens "/" or submits a "/..." line so commands can load lazily on demand. */
  onRequestCommands?: () => Promise<readonly ComposerCommand[] | void> | void
  canAttachImage?: boolean
  canAttachFile?: boolean
  canQueue?: boolean
  canSetSelections?: boolean
  onAttachDeviceFile?: () => void
  /** Context used to rank `@` resource mentions and tailor compiled `orches` prompt guidance. */
  mentionContext?: MentionContext
  /** Resolve true to clear the input. */
  onSubmit: (text: string, delivery: Delivery) => Promise<boolean> | boolean
  onStop?: () => void
}) {
  const { t, locale } = useI18n()
  const workbench = useOptionalWorkbench()
  const currentDevice = workbench?.devices.find((d) => d.id === mentionContext?.deviceId)
  const origin = { deviceId: mentionContext?.deviceId, deviceName: currentDevice?.name }
  const block = mentionContext?.isOrchesAssistant ? undefined : cliBlock(currentDevice)
  const needsCli = block !== undefined
  const awaitingDevice = needsCli && (!mentionContext?.deviceId || (!currentDevice && !workbench?.devicesLoaded))
  const mentionDisabled = awaitingDevice || (disabled && block !== "install")
  const form = useRef<HTMLFormElement>(null)
  const editorRef = useRef<MentionEditorHandle>(null)
  const commandListRef = useRef<HTMLDivElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{ key?: string; segments: ComposerSegment[] }>(() => ({
    key: draftKey,
    segments: decodeComposerDraft(readDraft(draftKey), origin),
  }))
  // Another conversation: its own draft (adjusting state while rendering, not in an effect).
  if (draft.key !== draftKey) setDraft({ key: draftKey, segments: decodeComposerDraft(readDraft(draftKey), origin) })
  const segments = draft.key === draftKey ? draft.segments : decodeComposerDraft(readDraft(draftKey), origin)
  const setSegments = useCallback(
    (next: ComposerSegment[]) => setDraft({ key: draftKey, segments: next }),
    [draftKey]
  )
  const setPlainText = useCallback(
    (value: string) => setDraft({ key: draftKey, segments: value ? [{ type: "text", text: value }] : [] }),
    [draftKey]
  )
  const encodedDraft = useMemo(() => encodeComposerDraft(segments), [segments])
  const plainText = useMemo(() => segmentsToPlainText(segments), [segments])
  const containsMentions = useMemo(() => hasMentions(segments), [segments])

  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuClosed, setMenuClosed] = useState(false)
  // "+ → Commands" opens the "/" menu over whatever is typed (the text then becomes the command's argument).
  const [menuForced, setMenuForced] = useState(false)
  // `@` resource mention picker state.
  const [atTrigger, setAtTrigger] = useState<ActiveAtTrigger | null>(null)
  const atTriggerRef = useRef<ActiveAtTrigger | null>(null)
  const [guideRequested, setGuideRequested] = useState(false)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [mentionCategory, setMentionCategory] = useState<MentionCategory>("all")
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionSelectedKey, setMentionSelectedKey] = useState<string | null>(null)
  const [mentionFileDeviceId, setMentionFileDeviceId] = useState<string | null>(null)
  const [mentionBrowseTarget, setMentionBrowseTarget] = useState<{ device: DeviceRecord; cwd: string } | null>(null)

  const [injected, setInjected] = useState<number | null>(null)
  if (inject && inject.nonce !== injected) {
    setInjected(inject.nonce)
    setDraft({ key: draftKey, segments: appendPromptToSegments(segments, inject.text, origin) })
  }

  // Focus the editor and move the caret to the end whenever text is restored/injected (e.g. rewind or unqueue).
  const injectNonce = inject?.nonce ?? null
  useEffect(() => {
    if (injectNonce === null) return
    const frame = requestAnimationFrame(() => {
      editorRef.current?.focusEnd()
    })
    return () => cancelAnimationFrame(frame)
  }, [injectNonce])

  // Saved 300 ms after typing stops; a cleared input (sent) is forgotten at once, and a save still waiting when the
  // reader switches conversations or leaves the page is written then, not dropped.
  const unsaved = useRef<{ key: string; raw: string } | null>(null)
  useEffect(() => {
    if (!draftKey) return
    if (!encodedDraft) {
      unsaved.current = null
      writeDraft(draftKey, "")
      return
    }
    unsaved.current = { key: draftKey, raw: encodedDraft }
    const timer = window.setTimeout(() => {
      writeDraft(draftKey, encodedDraft)
      unsaved.current = null
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draftKey, encodedDraft])
  useEffect(() => {
    const box = unsaved
    const flush = () => {
      const pending = box.current
      if (pending) writeDraft(pending.key, pending.raw)
      box.current = null
    }
    window.addEventListener("pagehide", flush)
    return () => {
      window.removeEventListener("pagehide", flush)
      flush()
    }
  }, [draftKey])

  const hasFiles = !!drafts?.items.length
  const hasText = hasComposerContent(segments)
  const uploadsReady = !drafts?.blocked && !drafts?.busy
  const canSteer = steer !== "none"
  const canSendWhileRunning = canQueue || canSteer
  const effectiveRunningDelivery: "queue" | "steer" =
    defaultRunningDelivery === "steer" && canSteer ? "steer" : canQueue ? "queue" : "steer"
  const altRunningDelivery: "queue" | "steer" | null =
    effectiveRunningDelivery === "steer" ? (canQueue ? "queue" : null) : canSteer ? "steer" : null
  const canSend = !disabled && !sending && !(running && !canSendWhileRunning) && (hasText || hasFiles) && uploadsReady
  const mod = isMac() ? "⌘" : "Ctrl"
  const phone = useIsMobile()
  const [coarsePointer, setCoarsePointer] = useState(false)
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mql = window.matchMedia("(pointer: coarse)")
    const sync = () => setCoarsePointer(mql.matches)
    sync()
    mql.addEventListener("change", sync)
    return () => mql.removeEventListener("change", sync)
  }, [])
  const touchLike = phone || coarsePointer
  // While the agent works the field says what Enter does (Effi Cloud keeps this in the placeholder too): a hint line
  // under the box pushed it up whenever a turn started or ended. An empty field is as tall as its placeholder, so that
  // stays one line: phones, which have no shortcuts, get the short one.
  const shownPlaceholder =
    running && !disabled && canSendWhileRunning
      ? effectiveRunningDelivery === "steer"
        ? phone
          ? t("composer.placeholderRunningSteerShort")
          : canQueue
            ? t("composer.placeholderRunningSteer", { mod })
            : t("composer.placeholderRunningSteerOnly")
        : phone
          ? t("composer.placeholderRunningShort")
          : canSteer
            ? t("composer.placeholderRunning", { mod })
            : t("composer.placeholderRunningQueue")
      : placeholder

  // The "/" menu: built-in commands and skills — prefix matches first, then substring matches.
  // Only active when there are no inline mention pills.
  const token = containsMentions ? null : commandToken(plainText)
  const matches = useMemo(() => {
    if (containsMentions) return []
    if (token === null) return menuForced ? commands : []
    const q = token.toLowerCase()
    if (!q) return commands
    const prefix: ComposerCommand[] = []
    const contains: ComposerCommand[] = []
    for (const c of commands) {
      const name = c.name.toLowerCase()
      if (name.startsWith(q)) prefix.push(c)
      else if (name.includes(q)) contains.push(c)
    }
    return [...prefix, ...contains]
  }, [commands, containsMentions, menuForced, token])
  const menuOpen = !menuClosed && (matches.length > 0 || (commandsLoading && (token !== null || menuForced)))
  const active = Math.min(menuIndex, Math.max(0, matches.length - 1))

  const mentionRequested = !menuOpen && !mentionDismissed && Boolean(workbench) && (atTrigger !== null || guideRequested)
  const mentionOpen = !disabled && !needsCli && mentionRequested
  const showInstall = needsCli && !mentionDisabled && mentionRequested
  const dismissGuide = useCallback(() => {
    setGuideRequested(false)
    setMentionDismissed(true)
  }, [])
  const composerRoot = useCliGuideDismiss(showInstall, dismissGuide)
  const requestMention = () => {
    if (mentionDisabled) return
    if (showInstall) return dismissGuide()
    setMenuClosed(true)
    setMenuForced(false)
    setMentionDismissed(false)
    if (needsCli) {
      // Opening the installer from a button must never alter the draft.
      editorRef.current?.saveCaretSnapshot()
      setGuideRequested(true)
      requestAnimationFrame(() => editorRef.current?.focus())
      return
    }
    requestAnimationFrame(() => editorRef.current?.insertAtTrigger())
  }
  const mentionCandidates = useMentionCandidates({
    open: mentionOpen,
    query: atTrigger?.query ?? "",
    category: mentionCategory,
    fileDeviceId: mentionFileDeviceId,
    context: mentionContext,
  })
  // Track the keyboard highlight by stable mention key so async file results arriving below never jump selection.
  const activeMentionIdx = useMemo(() => {
    const len = mentionCandidates.items.length
    if (len === 0) return 0
    if (mentionSelectedKey) {
      const found = mentionCandidates.items.findIndex((opt) => opt.mention.key === mentionSelectedKey)
      if (found >= 0) return found
    }
    return Math.min(mentionIndex, len - 1)
  }, [mentionCandidates.items, mentionIndex, mentionSelectedKey])

  const selectMentionIndex = useCallback(
    (idx: number) => {
      setMentionIndex(idx)
      setMentionSelectedKey(mentionCandidates.items[idx]?.mention.key ?? null)
    },
    [mentionCandidates.items]
  )

  const handleAtTriggerChange = useCallback((next: ActiveAtTrigger | null) => {
    const prev = atTriggerRef.current
    if (prev?.query === next?.query && Boolean(prev) === Boolean(next)) return
    atTriggerRef.current = next
    setGuideRequested(false)
    setAtTrigger(next)
    if (next === null) {
      setMentionDismissed(false)
      setMentionCategory("all")
      setMentionIndex(0)
      setMentionSelectedKey(null)
    } else {
      if (prev === null) {
        setMentionDismissed(false)
      }
      setMentionIndex(0)
      setMentionSelectedKey(null)
    }
  }, [])

  const pickMention = useCallback((mention: ComposerMention) => {
    if (needsCli) return
    setGuideRequested(false)
    editorRef.current?.replaceActiveTrigger(mention)
    atTriggerRef.current = null
    setAtTrigger(null)
    setMentionDismissed(false)
    setMentionCategory("all")
    setMentionIndex(0)
    setMentionSelectedKey(null)
  }, [needsCli])

  const removeMentionLabel = useCallback((label: string) => t("composer.mentionRemove", { name: label }), [t])

  useEffect(() => {
    if (!onRequestCommands) return
    if (token !== null || menuForced) {
      void onRequestCommands()
    }
  }, [menuForced, onRequestCommands, token])

  useEffect(() => {
    if (!menuOpen) return
    const el = commandListRef.current?.querySelector<HTMLElement>(`[data-cmd-index="${active}"]`)
    el?.scrollIntoView({ block: "nearest" })
  }, [active, menuOpen])

  const submit = async (delivery: Delivery) => {
    if (!canSend) {
      editorRef.current?.focus()
      return
    }
    if (needsCli && containsMentions) {
      setMentionDismissed(false)
      setGuideRequested(true)
      return
    }
    let resolvedCommands: readonly ComposerCommand[] = commands
    if (!containsMentions && plainText.trimStart().startsWith("/") && onRequestCommands) {
      try {
        const loaded = await onRequestCommands()
        if (loaded) resolvedCommands = loaded
      } catch {
        // Keep current commands list; submit falls back cleanly.
      }
    }
    const matched = containsMentions ? null : findMatchingCommand(resolvedCommands, plainText)
    const isCommand = matched !== null && (!hasFiles || Boolean(matched.command.allowAttachments))
    const submittedSegments = segments
    const submittedEncoded = encodedDraft
    const restoreCommandDraft = () => {
      setDraft((prev) => {
        if (prev.key !== draftKey || hasComposerContent(prev.segments)) return prev
        if (draftKey) writeDraft(draftKey, submittedEncoded)
        return { key: draftKey, segments: submittedSegments }
      })
    }
    if (isCommand) {
      setSegments([])
      unsaved.current = null
      if (draftKey) writeDraft(draftKey, "")
    }
    setSending(true)
    try {
      if (isCommand) {
        const res = await matched.command.run(matched.args, delivery)
        if (res === false) {
          restoreCommandDraft()
        }
        return
      }
      const compiled = compileComposerPrompt(segments, {
        currentDeviceId: mentionContext?.deviceId,
        isOrchesAssistant: mentionContext?.isOrchesAssistant,
        locale,
      })
      const raw = onSubmit(compiled, delivery)
      const ok = raw instanceof Promise ? await raw : raw
      if (ok) {
        setSegments([])
        atTriggerRef.current = null
        setGuideRequested(false)
        setAtTrigger(null)
        setMentionSelectedKey(null)
        unsaved.current = null
        if (draftKey) writeDraft(draftKey, "")
      }
    } catch (err) {
      if (isCommand) restoreCommandDraft()
      throw err
    } finally {
      setSending(false)
    }
  }

  const pickCommand = (c: ComposerCommand) => {
    // From "+ → Commands" over typed text: that text becomes the argument (e.g. /rename <title>).
    setPlainText(token === null && plainText.trim() ? `/${c.name} ${plainText.trim()}` : `/${c.name} `)
    setMenuForced(false)
    setMenuClosed(true)
    requestAnimationFrame(() => editorRef.current?.focusEnd())
  }

  const hasInput = hasText || hasFiles
  const showStopButton = running && Boolean(onStop)
  const showSendButton = !running || ((hasInput || sending) && canSendWhileRunning) || !showStopButton
  const runningPrimaryLabel = effectiveRunningDelivery === "steer" ? t("composer.steer") : t("composer.queue")
  const runningAltLabel = altRunningDelivery === "steer" ? t("composer.steer") : t("composer.queue")
  const sendAriaLabel = running ? runningPrimaryLabel : t("composer.send")

  // Measure natural un-truncated widths of the model and permission chips against the real available bottom-bar width
  // so they display in full whenever space allows, and collapse cleanly to circular icons (never half-truncated `…`)
  // when space is tight — guaranteeing right-side Stop/Send buttons always stay inside the composer.
  const barRef = useRef<HTMLDivElement>(null)
  const addBtnWrapRef = useRef<HTMLDivElement>(null)
  const rightFixedRef = useRef<HTMLDivElement>(null)
  const modelProbeRef = useRef<HTMLSpanElement>(null)
  const modeProbeRef = useRef<HTMLSpanElement>(null)
  const [chipLayout, setChipLayout] = useState<ChipLayoutResult>({ compactModel: false, compactMode: false })
  const hasAddMenu = Boolean(drafts || commands.length > 0 || onAttachDeviceFile || workbench)
  const hasContext = Boolean(context)
  const pickerSummary = resolveConfigPickerSummary(config, agent, t("composer.defaultModel"))

  useIsomorphicLayoutEffect(() => {
    let alive = true
    const measure = () => {
      const bar = barRef.current
      if (!bar) return
      const barWidth = bar.clientWidth
      if (barWidth <= 0) return
      const style = window.getComputedStyle(bar)
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
      const addW = addBtnWrapRef.current ? Math.ceil(addBtnWrapRef.current.getBoundingClientRect().width) + 2 : 0
      const rightW = rightFixedRef.current ? Math.ceil(rightFixedRef.current.getBoundingClientRect().width) : 0
      const modelFullWidth = modelProbeRef.current
        ? Math.ceil(modelProbeRef.current.getBoundingClientRect().width)
        : 0
      const modeFullWidth = modeProbeRef.current
        ? Math.ceil(modeProbeRef.current.getBoundingClientRect().width)
        : 0
      const availableWidth = barWidth - padX - addW - rightW - 12
      const next = resolveChipLayout({
        availableWidth,
        hasModel: pickerSummary.hasModelPicker,
        modelFullWidth,
        hasMode: pickerSummary.hasModePicker,
        modeFullWidth,
      })
      setChipLayout((prev) =>
        prev.compactModel === next.compactModel && prev.compactMode === next.compactMode ? prev : next
      )
    }

    measure()
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
    if (ro) {
      if (barRef.current) ro.observe(barRef.current)
      if (rightFixedRef.current) ro.observe(rightFixedRef.current)
      if (addBtnWrapRef.current) ro.observe(addBtnWrapRef.current)
      if (modelProbeRef.current) ro.observe(modelProbeRef.current)
      if (modeProbeRef.current) ro.observe(modeProbeRef.current)
    }
    const fontsReady = typeof document !== "undefined" ? document.fonts?.ready : undefined
    void fontsReady?.then(() => {
      if (alive) measure()
    })
    return () => {
      alive = false
      ro?.disconnect()
    }
  }, [
    pickerSummary.hasModelPicker,
    pickerSummary.modelLabel,
    pickerSummary.levelText,
    pickerSummary.hasModePicker,
    pickerSummary.modeLabel,
    hasAddMenu,
    showStopButton,
    showSendButton,
    hasContext,
  ])

  return (
    <div ref={composerRoot} className={cn("group/composer-dock relative", className)}>
      {drafts && <DraftChips drafts={drafts} />}
      {above}
      <div className="relative z-10">
        {menuOpen && (
          <div
            role="listbox"
            aria-label={t("composer.commands")}
            className="aa-dock-entry absolute inset-x-6 bottom-full z-30 -mb-px overflow-hidden rounded-t-2xl rounded-b-none border border-b-0 border-input bg-card/90 backdrop-blur-xl backdrop-saturate-150 dark:bg-card/90"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-foreground-secondary">{t("composer.commands")}</span>
                {matches.length > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1.5 text-xs font-medium text-foreground tabular-nums">
                    {matches.length}
                  </span>
                )}
                {commandsLoading && matches.length > 0 && (
                  <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" aria-hidden />
                )}
              </div>
              <span className="text-xs text-muted-foreground max-sm:hidden">↑↓ · Tab / Enter · Esc</span>
            </div>
            <div
              ref={commandListRef}
              className="max-h-[min(17rem,42dvh)] divide-y divide-border/50 overflow-y-auto overscroll-contain"
            >
              {matches.length === 0 && commandsLoading ? (
                <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-muted-foreground">
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
                  <span>{t("common.loading")}</span>
                </div>
              ) : (
                matches.map((c, i) => (
                  <button
                    key={c.name}
                    type="button"
                    role="option"
                    data-cmd-index={i}
                    aria-selected={i === active}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setMenuIndex(i)}
                    onClick={() => pickCommand(c)}
                    className={cn(
                      "flex w-full items-center gap-3 px-3.5 py-2 text-left transition-colors",
                      i === active ? "bg-surface-hover/85 text-foreground" : "text-foreground hover:bg-surface-hover/55"
                    )}
                  >
                    <span className="max-w-[50%] shrink-0 truncate whitespace-nowrap font-mono text-sm font-medium text-foreground">
                      /{c.name}
                    </span>
                    {c.description && (
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{c.description}</span>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
        {showInstall && <CliGuide onDismiss={dismissGuide} device={currentDevice} />}
        <MentionPicker
          open={mentionOpen}
          query={atTrigger?.query ?? ""}
          category={mentionCategory}
          onCategoryChange={(cat) => {
            setMentionCategory(cat)
            setMentionIndex(0)
            setMentionSelectedKey(null)
          }}
          candidates={mentionCandidates}
          activeIndex={activeMentionIdx}
          onActiveIndexChange={selectMentionIndex}
          onPick={pickMention}
          onSelectFileDevice={(devId) => {
            setMentionFileDeviceId(devId)
            setMentionIndex(0)
            setMentionSelectedKey(null)
          }}
          onBrowseFiles={
            workbench?.tunnelManager
              ? (device, cwd) => {
                  editorRef.current?.saveCaretSnapshot()
                  setMentionBrowseTarget({ device, cwd })
                }
              : undefined
          }
        />
        <form
          ref={form}
        onSubmit={(e) => {
          e.preventDefault()
          void submit(running ? effectiveRunningDelivery : "auto")
        }}
        onDragOver={(e) => {
          if (!drafts || disabled || !e.dataTransfer.types.includes("Files")) return
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false)
          if (!drafts || disabled) return
          const incoming = extractIncomingFromDataTransfer(e.dataTransfer)
          if (!incoming.length) return
          e.preventDefault()
          drafts.add(incoming)
        }}
      >
        <InputGroup
          data-composer-shell=""
          className={cn(
            "@container/composer h-auto overflow-hidden rounded-[25px] has-data-[align=block-end]:rounded-[25px] has-data-[align=block-start]:rounded-[25px] transition-shadow has-[[data-slot=input-group-control]:focus-visible]:border-input has-[[data-slot=input-group-control]:focus-visible]:ring-2 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/25",
            FLOATING_SURFACE,
            "group-has-[[data-slot=queue-tray]]/composer-dock:bg-card dark:group-has-[[data-slot=queue-tray]]/composer-dock:bg-card",
            dragging && "ring-2 ring-ring/40"
          )}
        >
          <MentionEditor
            ref={editorRef}
            segments={segments}
            disabled={disabled}
            autoFocus={autoFocus}
            onSegmentsChange={(next) => {
              setGuideRequested(false)
              setSegments(next)
              setMenuClosed(false)
              setMenuForced(false)
              setMenuIndex(0)
            }}
            onAtTriggerChange={handleAtTriggerChange}
            removeMentionLabel={removeMentionLabel}
            onPasteFiles={(dataTransfer) => {
              if (!drafts) return false
              const incoming = extractIncomingFromDataTransfer(dataTransfer)
              if (!incoming.length) return false
              drafts.add(incoming)
              return true
            }}
            placeholder={dragging ? t("composer.dropHere") : shownPlaceholder}
            ariaLabel={shownPlaceholder ?? t("composer.send")}
            enterKeyHint={touchLike ? "enter" : "send"}
            ariaHasPopup={mentionOpen || menuOpen ? "listbox" : undefined}
            ariaExpanded={mentionOpen || menuOpen ? true : undefined}
            ariaActiveDescendant={
              mentionOpen && mentionCandidates.items.length > 0
                ? `composer-mention-opt-${activeMentionIdx}`
                : undefined
            }
            onKeyDown={(e) => {
              // Safari ends the composition before the Enter that confirms a candidate; that Enter has keyCode 229.
              if (isImeComposing(e)) return
              if (showInstall && e.key === " ") {
                dismissGuide()
                return
              }
              if (mentionOpen) {
                const count = mentionCandidates.items.length
                if ((e.key === "ArrowDown" || e.key === "ArrowUp") && count > 0) {
                  e.preventDefault()
                  selectMentionIndex((activeMentionIdx + (e.key === "ArrowDown" ? 1 : count - 1)) % count)
                  return
                }
                if (e.key === "Tab" && count > 0) {
                  e.preventDefault()
                  pickMention(mentionCandidates.items[activeMentionIdx]!.mention)
                  return
                }
                if (e.key === "Escape") {
                  e.preventDefault()
                  setMentionDismissed(true)
                  return
                }
                if (e.key === "Enter" && !e.shiftKey && count > 0) {
                  e.preventDefault()
                  pickMention(mentionCandidates.items[activeMentionIdx]!.mention)
                  return
                }
              }
              if (menuOpen) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault()
                  const n = matches.length
                  setMenuIndex((active + (e.key === "ArrowDown" ? 1 : n - 1)) % n)
                  return
                }
                if (e.key === "Tab") {
                  e.preventDefault()
                  pickCommand(matches[active])
                  return
                }
                if (e.key === "Escape") {
                  e.preventDefault()
                  setMenuClosed(true)
                  setMenuForced(false)
                  return
                }
                if (e.key === "Enter" && !e.shiftKey && (token === null || matches[active]?.name !== token)) {
                  e.preventDefault()
                  pickCommand(matches[active])
                  return
                }
              }
              // Esc stops the running turn (Claude Code, Codex), as the Stop button does.
              if (e.key === "Escape" && running && onStop) {
                e.preventDefault()
                onStop()
                return
              }
              if (shouldComposerEnterSubmit(e, { touchLike })) {
                e.preventDefault()
                if (running && (e.metaKey || e.ctrlKey) && altRunningDelivery) void submit(altRunningDelivery)
                else void submit(running ? effectiveRunningDelivery : "auto")
              }
            }}
          />
          <InputGroupAddon
            ref={barRef}
            align="block-end"
            className="relative min-w-0 gap-1 px-2 pt-0 pb-2"
            onClick={(e) => {
              if (!e.currentTarget.contains(e.target as Node)) return
              if ((e.target as HTMLElement).closest("button")) return
              editorRef.current?.focus()
            }}
          >
            <ConfigPickerProbes
              config={config}
              agent={agent}
              modelProbeRef={modelProbeRef}
              modeProbeRef={modeProbeRef}
            />
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
              {hasAddMenu && (
                <div ref={addBtnWrapRef} className="flex shrink-0 items-center">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <InputGroupButton
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                          aria-label={t("composer.add")}
                          disabled={disabled}
                        />
                      }
                    >
                      <PlusIcon className="size-[18px]" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" side="top" className="w-52">
                      {drafts && canAttachImage && (
                        <DropdownMenuItem onClick={() => imageInput.current?.click()}>
                          <ImageIcon />
                          {t("composer.uploadImage")}
                        </DropdownMenuItem>
                      )}
                      {drafts && canAttachFile && (
                        <DropdownMenuItem onClick={() => fileInput.current?.click()}>
                          <FileIcon />
                          {t("composer.uploadFile")}
                        </DropdownMenuItem>
                      )}
                      {onAttachDeviceFile && canAttachFile && (
                        <DropdownMenuItem onClick={onAttachDeviceFile}>
                          <FolderSearchIcon />
                          {t("composer.attachDeviceFile")}
                        </DropdownMenuItem>
                      )}
                      {workbench && (
                        <DropdownMenuItem disabled={mentionDisabled} onClick={requestMention}>
                          <AtSignIcon />
                          {t("composer.mentionAction")}
                        </DropdownMenuItem>
                      )}
                      {(commands.length > 0 || Boolean(onRequestCommands)) && (
                        <DropdownMenuItem
                          onClick={() => {
                            void onRequestCommands?.()
                            atTriggerRef.current = null
                            setAtTrigger(null)
                            setMentionSelectedKey(null)
                            if (!hasComposerContent(segments)) setPlainText("/")
                            else setMenuForced(true)
                            setMenuClosed(false)
                            setMenuIndex(0)
                            requestAnimationFrame(() => editorRef.current?.focusEnd())
                          }}
                        >
                          <CommandSlashIcon />
                          {t("composer.commands")}
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
              <ConfigPickers
                place="model"
                config={config}
                agent={agent}
                onChange={onConfig}
                disabled={disabled || !canSetSelections}
                loading={configLoading}
                compact={chipLayout.compactModel}
                usageContext={usageContext}
              />
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <ConfigPickers
                place="mode"
                config={config}
                agent={agent}
                onChange={onConfig}
                disabled={disabled || !canSetSelections}
                compact={chipLayout.compactMode}
              />
              <div ref={rightFixedRef} className="flex shrink-0 items-center gap-0.5">
                {workbench && (
                  <InputGroupButton type="button" size="icon-sm" variant="ghost"
                    className="size-8 rounded-full text-muted-foreground" disabled={mentionDisabled} aria-expanded={showInstall || mentionOpen}
                    aria-label={t("composer.mentionAction")} onClick={requestMention}>
                    <AtSignIcon className="size-4" />
                  </InputGroupButton>
                )}
                {context && <div className="flex shrink-0 items-center">{context}</div>}
                <div className="ml-1 flex shrink-0 items-center gap-1.5">
                {showStopButton && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <InputGroupButton
                          type="button"
                          size="icon-sm"
                          variant={showSendButton ? "secondary" : "default"}
                          className="size-8 rounded-full"
                          aria-label={t("composer.stop")}
                          onClick={onStop}
                        />
                      }
                    >
                      <SquareIcon className="size-3 fill-current" />
                    </TooltipTrigger>
                    <TooltipContent>
                      {phone ? (
                        t("composer.stop")
                      ) : (
                        <span className="flex items-center gap-2">
                          <span>{t("composer.stop")}</span>
                          <span className="font-mono text-xs opacity-70">Esc</span>
                        </span>
                      )}
                    </TooltipContent>
                  </Tooltip>
                )}
                {showSendButton && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <InputGroupButton
                          type="submit"
                          size="icon-sm"
                          variant="default"
                          className={cn(
                            "size-8 rounded-full",
                            running && "aa-composer-action-in",
                            !canSend && "opacity-40"
                          )}
                          aria-label={sendAriaLabel}
                          // Not `disabled`: the input group dims itself when anything inside is disabled.
                          aria-disabled={!canSend}
                          onClick={(e) => {
                            if (running && (e.metaKey || e.ctrlKey) && altRunningDelivery) {
                              e.preventDefault()
                              void submit(altRunningDelivery)
                            }
                          }}
                        />
                      }
                    >
                      {sending ? <Loader2Icon className="size-4 animate-spin" /> : <ArrowUpIcon className="size-[18px]" />}
                    </TooltipTrigger>
                    <TooltipContent>
                      {drafts?.busy ? (
                        t("attach.busy")
                      ) : drafts?.blocked ? (
                        t("attach.blocked")
                      ) : running && canSendWhileRunning ? (
                        <div className="flex flex-col gap-0.5 py-0.5">
                          <span className="flex items-center justify-between gap-3">
                            <span>{runningPrimaryLabel}</span>
                            {!phone && <span className="font-mono text-xs opacity-70">Enter</span>}
                          </span>
                          {!phone && altRunningDelivery && (
                            <span className="flex items-center justify-between gap-3 opacity-75">
                              <span>{runningAltLabel}</span>
                              <span className="font-mono text-xs">{mod}+Enter</span>
                            </span>
                          )}
                        </div>
                      ) : (
                        t("composer.send")
                      )}
                    </TooltipContent>
                  </Tooltip>
                )}
                </div>
              </div>
            </div>
          </InputGroupAddon>
        </InputGroup>
      </form>
      </div>
      {drafts && (
        <>
          <input
            ref={imageInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) drafts.add(extractIncomingFromFiles(e.target.files))
              e.target.value = ""
            }}
          />
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) drafts.add(extractIncomingFromFiles(e.target.files))
              e.target.value = ""
            }}
          />
        </>
      )}
      {!needsCli && mentionBrowseTarget && workbench?.tunnelManager && (
        <DeviceFilePickerDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setMentionBrowseTarget(null)
              requestAnimationFrame(() => editorRef.current?.focus())
            }
          }}
          tunnelManager={workbench.tunnelManager}
          device={mentionBrowseTarget.device}
          deviceName={mentionBrowseTarget.device.name}
          start={mentionBrowseTarget.cwd}
          onPick={(file) => {
            const dev = mentionBrowseTarget.device
            const cached = deviceInfoCache.get(workbench.tunnelManager, dev.id)
            const devColor = dev.color ?? cached.settings?.device_color ?? workbench.preferences.deviceColors?.[dev.id] ?? null
            const devEncrypted = isDeviceEncrypted(dev, workbench.deviceTrusts[dev.id])
            setMentionBrowseTarget(null)
            requestAnimationFrame(() => {
              pickMention({
                kind: "file",
                key: `file:${dev.id}:${file.path}`,
                label: file.name,
                deviceId: dev.id,
                deviceName: dev.name,
                deviceColor: devColor,
                deviceEncrypted: devEncrypted,
                path: file.path,
                isDir: false,
              })
            })
          }}
        />
      )}
    </div>
  )
})
