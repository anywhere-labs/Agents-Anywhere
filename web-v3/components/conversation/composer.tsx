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
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type * as React from "react"
import {
  ArrowUpIcon,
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
import { useI18n } from "@/components/i18n-provider"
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
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useIsMobile } from "@/hooks/use-mobile"
import { findMatchingCommand } from "@/lib/aap/parts"
import type { SelectionValue } from "@/lib/aap/web-client"
import { isImeComposing } from "@/lib/ui/ime"
import type { ConfigOption } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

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
  /** Resolve true to clear the input. */
  onSubmit: (text: string, delivery: Delivery) => Promise<boolean> | boolean
  onStop?: () => void
}) {
  const { t } = useI18n()
  const form = useRef<HTMLFormElement>(null)
  const commandListRef = useRef<HTMLDivElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{ key?: string; text: string }>(() => ({ key: draftKey, text: readDraft(draftKey) }))
  // Another conversation: its own draft (adjusting state while rendering, not in an effect).
  if (draft.key !== draftKey) setDraft({ key: draftKey, text: readDraft(draftKey) })
  const text = draft.key === draftKey ? draft.text : readDraft(draftKey)
  const setText = (value: string) => setDraft({ key: draftKey, text: value })
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuClosed, setMenuClosed] = useState(false)
  // "+ → Commands" opens the "/" menu over whatever is typed (the text then becomes the command's argument).
  const [menuForced, setMenuForced] = useState(false)
  const [injected, setInjected] = useState<number | null>(null)
  if (inject && inject.nonce !== injected) {
    setInjected(inject.nonce)
    setDraft({ key: draftKey, text: text ? `${text}\n${inject.text}` : inject.text })
  }

  // Focus the textarea and move the caret to the end whenever text is restored/injected (e.g. rewind or unqueue).
  const injectNonce = inject?.nonce ?? null
  useEffect(() => {
    if (injectNonce === null) return
    const frame = requestAnimationFrame(() => {
      const textarea = form.current?.querySelector("textarea")
      if (!textarea) return
      textarea.focus()
      const end = textarea.value.length
      textarea.setSelectionRange(end, end)
    })
    return () => cancelAnimationFrame(frame)
  }, [injectNonce])

  // Saved 300 ms after typing stops; a cleared input (sent) is forgotten at once, and a save still waiting when the
  // reader switches conversations or leaves the page is written then, not dropped.
  const unsaved = useRef<{ key: string; text: string } | null>(null)
  useEffect(() => {
    if (!draftKey) return
    if (!text) {
      unsaved.current = null
      writeDraft(draftKey, "")
      return
    }
    unsaved.current = { key: draftKey, text }
    const timer = window.setTimeout(() => {
      writeDraft(draftKey, text)
      unsaved.current = null
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draftKey, text])
  useEffect(() => {
    const box = unsaved
    const flush = () => {
      const pending = box.current
      if (pending) writeDraft(pending.key, pending.text)
      box.current = null
    }
    window.addEventListener("pagehide", flush)
    return () => {
      window.removeEventListener("pagehide", flush)
      flush()
    }
  }, [draftKey])

  const hasFiles = !!drafts?.items.length
  const hasText = Boolean(text.trim())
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
  const token = commandToken(text)
  const matches = useMemo(() => {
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
  }, [commands, menuForced, token])
  const menuOpen = !menuClosed && (matches.length > 0 || (commandsLoading && (token !== null || menuForced)))
  const active = Math.min(menuIndex, Math.max(0, matches.length - 1))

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
      form.current?.querySelector("textarea")?.focus()
      return
    }
    let resolvedCommands: readonly ComposerCommand[] = commands
    if (text.trimStart().startsWith("/") && onRequestCommands) {
      try {
        const loaded = await onRequestCommands()
        if (loaded) resolvedCommands = loaded
      } catch {
        // Keep current commands list; submit falls back cleanly.
      }
    }
    const matched = findMatchingCommand(resolvedCommands, text)
    const isCommand = matched !== null && (!hasFiles || Boolean(matched.command.allowAttachments))
    const submittedText = text
    const restoreCommandDraft = () => {
      setDraft((prev) => {
        if (prev.key !== draftKey || prev.text) return prev
        if (draftKey) writeDraft(draftKey, submittedText)
        return { key: draftKey, text: submittedText }
      })
    }
    if (isCommand) {
      setText("")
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
      const raw = onSubmit(text.trim(), delivery)
      const ok = raw instanceof Promise ? await raw : raw
      if (ok) {
        setText("")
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
    setText(token === null && text.trim() ? `/${c.name} ${text.trim()}` : `/${c.name} `)
    setMenuForced(false)
    setMenuClosed(true)
    requestAnimationFrame(() => form.current?.querySelector("textarea")?.focus())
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
  const hasAddMenu = Boolean(drafts || commands.length > 0 || onAttachDeviceFile)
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
    <div className={cn("group/composer-dock relative", className)}>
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
          className={cn(
            "@container/composer h-auto overflow-hidden rounded-card transition-shadow has-[[data-slot=input-group-control]:focus-visible]:border-input has-[[data-slot=input-group-control]:focus-visible]:ring-2 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/25",
            FLOATING_SURFACE,
            "group-has-[[data-slot=queue-tray]]/composer-dock:bg-card dark:group-has-[[data-slot=queue-tray]]/composer-dock:bg-card",
            dragging && "ring-2 ring-ring/40"
          )}
        >
          <InputGroupTextarea
            value={text}
            disabled={disabled}
            autoFocus={autoFocus}
            onChange={(e) => {
              setText(e.target.value)
              setMenuClosed(false)
              setMenuForced(false)
              setMenuIndex(0)
            }}
            onPaste={(e) => {
              if (!drafts) return
              const incoming = extractIncomingFromDataTransfer(e.clipboardData)
              if (!incoming.length) return
              e.preventDefault()
              drafts.add(incoming)
            }}
            placeholder={dragging ? t("composer.dropHere") : shownPlaceholder}
            aria-label={shownPlaceholder ?? t("composer.send")}
            className="max-h-60 min-h-12 px-4 pt-3.5 pb-1 text-reading leading-relaxed pointer-coarse:text-reading"
            onKeyDown={(e) => {
              // Safari ends the composition before the Enter that confirms a candidate; that Enter has keyCode 229.
              if (isImeComposing(e)) return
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
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                if (running && (e.metaKey || e.ctrlKey) && altRunningDelivery) void submit(altRunningDelivery)
                else void submit(running ? effectiveRunningDelivery : "auto")
              }
            }}
          />
          <InputGroupAddon ref={barRef} align="block-end" className="relative min-w-0 gap-1 px-2 pt-0 pb-2">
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
                      {(commands.length > 0 || Boolean(onRequestCommands)) && (
                        <DropdownMenuItem
                          onClick={() => {
                            void onRequestCommands?.()
                            if (!text) setText("/")
                            else setMenuForced(true)
                            setMenuClosed(false)
                            setMenuIndex(0)
                            requestAnimationFrame(() => form.current?.querySelector("textarea")?.focus())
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
    </div>
  )
})
