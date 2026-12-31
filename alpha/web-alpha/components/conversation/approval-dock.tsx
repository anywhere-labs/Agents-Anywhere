"use client"

// Waiting AAP v0.1 interactions: takes over the bottom composer footprint when blocking (or floats cleanly above
// it when non-blocking). Supports all 4 action kinds (`button`, `text_input`, `form`, `open_url`), numbered
// keyboard-first decision lists (1-9, ↑↓, Enter, Esc) for permission & plan approvals, inline feedback row,
// stepped full-row option cards for structured questions, and bounded Markdown preview for plan approvals.
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  FilePenIcon,
  ListChecksIcon,
  MessageCircleQuestionIcon,
  PanelRightOpenIcon,
  ShieldAlertIcon,
  TerminalIcon,
} from "lucide-react"
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { Markdown } from "@/components/conversation/markdown"
import { argumentsText, commandOf, cwdOf } from "@/components/conversation/text"
import { formatApprovalTitle } from "@/components/conversation/tool-summary"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { isDeclineAction } from "@/lib/aap/interactions"
import type { FormField, InteractionAction } from "@/lib/aap/web-client"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { guardImeFormEnter, isImeComposing } from "@/lib/ui/ime"
import type { Message, PendingRequest, ToolPart } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { tildePath } from "@/lib/workbench/tree"

const LEGACY_ORDER = { allow_once: 0, allow_always: 1, reject_once: 2, reject_always: 3 } as const
const MAX_BEHIND = 2
const PEEK = 7
const MAX_ARGUMENTS = 20_000

const SHEET_SURFACE =
  "border border-border-strong/65 bg-card/95 shadow-[0_12px_32px_-18px_rgb(0_0_0/0.35)] backdrop-blur-xl backdrop-saturate-150 dark:bg-card/95 dark:shadow-[0_14px_36px_-16px_rgb(0_0_0/0.9)]"

function toolFor(messages: Message[], request: PendingRequest): ToolPart | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    const p = m.parts[0]
    if (p.type === "tool" && (p.id === request.tool_call_id || m.id === request.message_id)) return p
  }
  return undefined
}

function openExternalLink(url: string) {
  const bridge = getDesktopBridge()
  if (bridge) {
    void bridge.openExternal(url)
  } else {
    window.open(url, "_blank", "noopener,noreferrer")
  }
}

type DecisionItem =
  | { kind: "button"; action: Extract<InteractionAction, { kind: "button" }> }
  | { kind: "open_url"; action: Extract<InteractionAction, { kind: "open_url" }> }
  | { kind: "text_input"; action: Extract<InteractionAction, { kind: "text_input" }> }

function orderDecisionItems(actions: readonly InteractionAction[]): DecisionItem[] {
  const primaryButtons: DecisionItem[] = []
  const neutralButtons: DecisionItem[] = []
  const urlItems: DecisionItem[] = []
  const dangerButtons: DecisionItem[] = []
  const textItems: DecisionItem[] = []
  for (const act of actions) {
    if (act.kind === "button") {
      if (act.tone === "accent") primaryButtons.push({ kind: "button", action: act })
      else if (act.tone === "danger") dangerButtons.push({ kind: "button", action: act })
      else neutralButtons.push({ kind: "button", action: act })
    } else if (act.kind === "open_url") {
      urlItems.push({ kind: "open_url", action: act })
    } else if (act.kind === "text_input") {
      textItems.push({ kind: "text_input", action: act })
    }
  }
  return [...primaryButtons, ...neutralButtons, ...urlItems, ...dangerButtons, ...textItems]
}

export const ApprovalDock = memo(function ApprovalDock({
  pending,
  messages,
  agent,
  disabled,
  shortcuts = true,
  allowQuestionCollapse,
  className,
  onOpenSlot,
  onAnswer,
}: {
  pending: PendingRequest[]
  allowQuestionCollapse?: boolean
  messages: Message[]
  agent: string
  disabled?: boolean
  /** Set to false when the host owns Escape and Enter. Keep the document listener and its hints in sync. */
  shortcuts?: boolean
  className?: string
  onOpenSlot?: (slotId: string) => void
  onAnswer: (requestId: string, optionId: string, input?: unknown) => Promise<void>
}) {
  const { t } = useI18n()
  const bodyId = useId()
  const [collapsedId, setCollapsedId] = useState<string | null>(null)
  // While the composer is hidden, the front card must be one that can unblock the turn.
  const request = pending.find((entry) => entry.blocking !== false) ?? pending[0]
  if (!request) return null
  const collapsible = allowQuestionCollapse && request.role === "question" && request.blocking === false
  const collapsed = collapsible && collapsedId === request.request_id
  const card = (
    <ApprovalDockCard
      key={request.request_id}
      request={request}
      total={pending.length}
      messages={messages}
      agent={agent}
      disabled={disabled}
      shortcuts={shortcuts && !collapsed}
      className={collapsible ? undefined : className}
      onOpenSlot={onOpenSlot}
      onAnswer={onAnswer}
    />
  )
  if (!collapsible) return card
  return (
    <div className={className}>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        onClick={() => setCollapsedId(collapsed ? null : request.request_id)}
        className="mb-1 text-muted-foreground"
      >
        {collapsed ? t("conv.questionExpand") : t("conv.questionCollapse")}
      </Button>
      <div id={bodyId} hidden={collapsed}>{card}</div>
    </div>
  )
})

function ApprovalDockCard({
  request,
  total,
  messages,
  agent,
  disabled,
  shortcuts = true,
  className,
  onOpenSlot,
  onAnswer,
}: {
  request: PendingRequest
  total: number
  messages: Message[]
  agent: string
  disabled?: boolean
  /** Set to false when the host owns Escape and Enter. Keep the document listener and its hints in sync. */
  shortcuts?: boolean
  className?: string
  onOpenSlot?: (slotId: string) => void
  onAnswer: (requestId: string, optionId: string, input?: unknown) => Promise<void>
}) {
  const { t, locale } = useI18n()
  const formId = useId()
  const [answering, setAnswering] = useState<string | null>(null)
  const [confirmingButtonId, setConfirmingButtonId] = useState<string | null>(null)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [copiedCommand, setCopiedCommand] = useState(false)
  const [step, setStep] = useState(0)
  const inputRefs = useRef<Record<string, HTMLInputElement | HTMLTextAreaElement | null>>({})

  const [textValues, setTextValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const act of request.actions ?? []) {
      if (act.kind === "text_input" && act.initial_value) {
        init[act.id] = act.initial_value
      }
    }
    return init
  })

  const [formValues, setFormValues] = useState<Record<string, Record<string, string | string[]>>>(() => {
    const init: Record<string, Record<string, string | string[]>> = {}
    for (const act of request.actions ?? []) {
      if (act.kind === "form") {
        const map: Record<string, string | string[]> = {}
        for (const f of act.fields) {
          if (f.input.type === "text" && f.input.default_value) map[f.id] = f.input.default_value
          else if (f.input.type === "single_select" && f.input.options[0]) map[f.id] = f.input.options[0].value
          else if (f.input.type === "multi_select") map[f.id] = []
        }
        init[act.id] = map
      }
    }
    return init
  })
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({})

  const tool = toolFor(messages, request)
  const command = tool?.kind === "execute" ? commandOf(tool) : undefined
  const cwd = tool ? cwdOf(tool) : undefined
  const args = tool && !command && !tool.diffs?.length ? argumentsText(tool, request.title) : ""

  const actions: InteractionAction[] = useMemo(
    () =>
      request.actions?.length
        ? request.actions
        : request.options
            .toSorted((a, b) => LEGACY_ORDER[a.kind] - LEGACY_ORDER[b.kind])
            .map((o) => ({
              id: o.id,
              kind: "button" as const,
              label: o.name,
              ...(o.kind === "allow_once" ? { tone: "accent" as const } : {}),
              ...(o.kind.startsWith("reject") ? { tone: "danger" as const } : {}),
            })),
    [request.actions, request.options]
  )

  const formAction = useMemo(
    () => actions.find((a): a is Extract<InteractionAction, { kind: "form" }> => a.kind === "form") ?? null,
    [actions]
  )
  const formButtonActions = useMemo(
    () => actions.filter((a): a is Extract<InteractionAction, { kind: "button" }> => a.kind === "button"),
    [actions]
  )
  const decisionItems = useMemo(() => (formAction ? [] : orderDecisionItems(actions)), [actions, formAction])
  const declineAction = useMemo(
    () =>
      decisionItems.find(
        (d): d is Extract<DecisionItem, { kind: "button" }> =>
          d.kind === "button" && isDeclineAction(d.action.id, d.action.tone)
      )?.action ?? null,
    [decisionItems]
  )

  const behind = Math.min(total - 1, MAX_BEHIND)
  const role = request.role ?? "permission"

  const submit = useCallback(
    async (actionId: string, input?: unknown) => {
      if (disabled || answering !== null) return
      setAnswering(actionId)
      try {
        await onAnswer(request.request_id, actionId, input)
      } finally {
        setAnswering(null)
      }
    },
    [answering, disabled, onAnswer, request.request_id]
  )

  const triggerButton = useCallback(
    (act: Extract<InteractionAction, { kind: "button" }>) => {
      if (disabled || answering !== null) return
      if (act.confirm && confirmingButtonId !== act.id) {
        setConfirmingButtonId(act.id)
        toast.message(act.confirm)
        return
      }
      setConfirmingButtonId(null)
      void submit(act.id)
    },
    [answering, confirmingButtonId, disabled, submit]
  )

  const activateDecision = useCallback(
    (item: DecisionItem) => {
      if (item.kind === "button") {
        triggerButton(item.action)
      } else if (item.kind === "open_url") {
        openExternalLink(item.action.url)
      } else if (item.kind === "text_input") {
        const el = inputRefs.current[item.action.id]
        if (el) {
          el.focus()
        }
      }
    },
    [triggerButton]
  )

  // Keyboard-first navigation for permission & plan approval decision lists (↑↓, Enter, 1-9, Esc).
  useEffect(() => {
    if (!shortcuts || formAction || decisionItems.length === 0 || disabled || answering !== null) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      // Never steal keys when a modal dialog or menu is open on top.
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      const target = e.target as HTMLElement | null
      const inOwnInput = target?.dataset?.approvalInput === "true"
      const inOtherField =
        !inOwnInput &&
        Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable))
      if (inOtherField) return

      if (inOwnInput) {
        if (e.key === "Escape") {
          e.preventDefault()
          target?.blur()
        }
        return
      }

      if (e.key === "ArrowDown") {
        e.preventDefault()
        setSelectedIdx((i) => (i + 1) % decisionItems.length)
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        setSelectedIdx((i) => (i - 1 + decisionItems.length) % decisionItems.length)
        return
      }
      if (e.key === "Enter") {
        const current = decisionItems[Math.min(selectedIdx, decisionItems.length - 1)]
        if (current) {
          e.preventDefault()
          activateDecision(current)
        }
        return
      }
      if (e.key === "Escape" && declineAction) {
        e.preventDefault()
        triggerButton(declineAction)
        return
      }
      if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1
        const item = decisionItems[idx]
        if (item) {
          e.preventDefault()
          setSelectedIdx(idx)
          activateDecision(item)
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [activateDecision, answering, decisionItems, declineAction, disabled, formAction, selectedIdx, shortcuts, triggerButton])

  const updateFormField = (actionId: string, fieldId: string, value: string | string[]) => {
    setFormValues((prev) => ({
      ...prev,
      [actionId]: { ...(prev[actionId] ?? {}), [fieldId]: value },
    }))
  }

  const isFieldAnswered = (actionId: string, f: FormField): boolean => {
    const raw = formValues[actionId]?.[f.id]
    const customKey = `${actionId}:${f.id}`
    if (f.input.type === "multi_select") {
      const list = Array.isArray(raw) ? raw : []
      return list.length > 0 || Boolean((customInputs[customKey] ?? "").trim())
    }
    if (f.input.type === "single_select") {
      if (raw === "__custom__") return Boolean((customInputs[customKey] ?? "").trim())
      return typeof raw === "string" && raw.length > 0
    }
    return typeof raw === "string" && raw.trim().length > 0
  }

  const submitFormAction = async (act: Extract<InteractionAction, { kind: "form" }>) => {
    const vals = formValues[act.id] ?? {}
    const payload: Record<string, unknown> = {}
    for (let idx = 0; idx < act.fields.length; idx++) {
      const f = act.fields[idx]!
      const raw = vals[f.id]
      if (f.input.type === "multi_select") {
        const list = Array.isArray(raw) ? [...raw] : []
        const extra = (customInputs[`${act.id}:${f.id}`] ?? "").trim()
        if (f.input.allow_custom && extra) list.push(extra)
        if (f.required && list.length === 0) {
          setStep(idx)
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = list
      } else if (f.input.type === "single_select") {
        const customKey = `${act.id}:${f.id}`
        const picked = typeof raw === "string" ? raw : ""
        const val = picked === "__custom__" ? (customInputs[customKey] ?? "").trim() : picked
        if (f.required && !val) {
          setStep(idx)
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = val
      } else {
        const val = typeof raw === "string" ? raw.trim() : ""
        if (f.required && !val) {
          setStep(idx)
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = val
      }
    }
    await submit(act.id, payload)
  }

  const copyCommand = () => {
    if (!command) return
    void navigator.clipboard
      ?.writeText(command)
      .then(() => {
        setCopiedCommand(true)
        window.setTimeout(() => setCopiedCommand(false), 1500)
      })
      .catch(() => toast.error(t("common.copyFailed")))
  }

  // Role-specific header metadata
  const headerIcon =
    role === "question" ? (
      <MessageCircleQuestionIcon className="size-4 shrink-0 text-foreground-secondary" />
    ) : role === "plan_approval" ? (
      <ListChecksIcon className="size-4 shrink-0 text-foreground-secondary" />
    ) : command ? (
      <TerminalIcon className="size-4 shrink-0 text-warning" />
    ) : tool?.kind === "edit" ? (
      <FilePenIcon className="size-4 shrink-0 text-warning" />
    ) : (
      <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
    )

  const headerTitle =
    role === "question"
      ? t("conv.approvalQuestionTitle", { agent })
      : role === "plan_approval"
        ? t("conv.approvalPlanTitle", { agent })
        : t("conv.approvalTitle", { agent })

  const renderFormField = (actId: string, field: FormField) => {
    const vals = formValues[actId] ?? {}
    const current = vals[field.id]
    const customKey = `${actId}:${field.id}`

    if (field.input.type === "single_select") {
      const selected = typeof current === "string" ? current : ""
      return (
        <div key={field.id} className="space-y-2.5">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">
              {field.label}
              {field.required && <span className="ml-1 text-destructive">*</span>}
            </p>
            {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
          </div>
          <div className="space-y-1.5" role="radiogroup" aria-label={field.label}>
            {field.input.options.map((opt, idx) => {
              const isSelected = selected === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => updateFormField(actId, field.id, opt.value)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-xl border px-3 py-2 text-left transition-colors",
                    isSelected
                      ? "border-foreground/30 bg-surface-hover/85"
                      : "border-border/70 bg-background/55 hover:bg-surface-hover/50"
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                      isSelected ? "bg-foreground text-background" : "bg-secondary text-muted-foreground"
                    )}
                  >
                    {isSelected ? <CheckIcon className="size-3" /> : idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block text-sm font-medium text-foreground">{opt.label}</span>
                    {opt.description && (
                      <span className="block text-xs leading-relaxed text-muted-foreground">{opt.description}</span>
                    )}
                  </span>
                </button>
              )
            })}
            {field.input.allow_custom && (
              <div
                onClick={() => updateFormField(actId, field.id, "__custom__")}
                className={cn(
                  "flex items-center gap-3 rounded-xl border px-3 py-2 transition-colors",
                  selected === "__custom__"
                    ? "border-foreground/30 bg-surface-hover/85"
                    : "border-border/70 bg-background/55 hover:bg-surface-hover/50"
                )}
              >
                <span
                  className={cn(
                    "inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                    selected === "__custom__" ? "bg-foreground text-background" : "bg-secondary text-muted-foreground"
                  )}
                >
                  {selected === "__custom__" ? <CheckIcon className="size-3" /> : field.input.options.length + 1}
                </span>
                <input
                  type="text"
                  value={customInputs[customKey] ?? ""}
                  onFocus={() => updateFormField(actId, field.id, "__custom__")}
                  onChange={(e) => {
                    updateFormField(actId, field.id, "__custom__")
                    setCustomInputs((prev) => ({ ...prev, [customKey]: e.target.value }))
                  }}
                  onKeyDown={(e) => {
                    guardImeFormEnter(e)
                  }}
                  placeholder={t("conv.approvalOtherPlaceholder")}
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                />
              </div>
            )}
          </div>
        </div>
      )
    }

    if (field.input.type === "multi_select") {
      const selectedList = Array.isArray(current) ? current : []
      const toggle = (val: string) => {
        const next = selectedList.includes(val) ? selectedList.filter((v) => v !== val) : [...selectedList, val]
        updateFormField(actId, field.id, next)
      }
      return (
        <div key={field.id} className="space-y-2.5">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">
              {field.label}
              {field.required && <span className="ml-1 text-destructive">*</span>}
            </p>
            {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
          </div>
          <div className="space-y-1.5">
            {field.input.options.map((opt, idx) => {
              const checked = selectedList.includes(opt.value)
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => toggle(opt.value)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-xl border px-3 py-2 text-left transition-colors",
                    checked
                      ? "border-foreground/30 bg-surface-hover/85"
                      : "border-border/70 bg-background/55 hover:bg-surface-hover/50"
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                      checked ? "bg-foreground text-background" : "bg-secondary text-muted-foreground"
                    )}
                  >
                    {checked ? <CheckIcon className="size-3" /> : idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block text-sm font-medium text-foreground">{opt.label}</span>
                    {opt.description && (
                      <span className="block text-xs leading-relaxed text-muted-foreground">{opt.description}</span>
                    )}
                  </span>
                </button>
              )
            })}
            {field.input.allow_custom && (
              <div className="flex items-center gap-3 rounded-xl border border-border/70 bg-background/55 px-3 py-2 focus-within:border-foreground/30 focus-within:bg-surface-hover/70">
                <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-secondary font-mono text-xs text-muted-foreground tabular-nums">
                  +
                </span>
                <input
                  type="text"
                  value={customInputs[customKey] ?? ""}
                  onChange={(e) => setCustomInputs((prev) => ({ ...prev, [customKey]: e.target.value }))}
                  onKeyDown={(e) => {
                    guardImeFormEnter(e)
                  }}
                  placeholder={t("conv.approvalOtherPlaceholder")}
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                />
              </div>
            )}
          </div>
        </div>
      )
    }

    return (
      <div key={field.id} className="space-y-1.5">
        <label className="block text-sm font-medium text-foreground" htmlFor={`inter-${request.request_id}-${field.id}`}>
          {field.label}
          {field.required && <span className="ml-1 text-destructive">*</span>}
        </label>
        {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        <Input
          id={`inter-${request.request_id}-${field.id}`}
          type={field.input.secret ? "password" : "text"}
          value={typeof current === "string" ? current : ""}
          onChange={(e) => updateFormField(actId, field.id, e.target.value)}
          onKeyDown={(e) => {
            guardImeFormEnter(e)
          }}
          placeholder={field.input.placeholder}
          className="h-9 text-sm"
          autoComplete="off"
        />
      </div>
    )
  }

  const formFields = formAction?.fields ?? []
  const clampedStep = formFields.length > 0 ? Math.min(step, formFields.length - 1) : 0
  const activeField = formFields[clampedStep]
  const multiStep = formFields.length > 1

  return (
    <div className={cn("relative z-10", className)} style={{ marginTop: behind > 0 ? behind * PEEK : undefined }}>
      {Array.from({ length: behind }, (_, i) => behind - i).map((depth) => (
        <div
          key={depth}
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 origin-top rounded-card border border-border-strong/50 transition-transform duration-300 motion-reduce:transition-none",
            depth === 1 ? "bg-card/80 dark:bg-card/75" : "bg-card/50 dark:bg-card/45"
          )}
          style={{
            transform: `translateY(${-depth * PEEK}px) scale(${1 - depth * 0.03})`,
          }}
        />
      ))}

      <section
        aria-live="polite"
        className={cn("aa-dock-entry relative overflow-hidden rounded-card", SHEET_SURFACE)}
      >
        {/* Full-width compact header */}
        <header className="flex items-center justify-between gap-2.5 border-b border-border/60 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {headerIcon}
            <span className="truncate text-sm font-medium text-foreground">{headerTitle}</span>
            {request.badge && (
              <Badge
                variant={
                  request.badge.tone === "danger"
                    ? "destructive"
                    : request.badge.tone === "warning"
                      ? "warning"
                      : "secondary"
                }
              >
                {request.badge.label}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {role === "plan_approval" && request.slot_id && onOpenSlot && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onOpenSlot(request.slot_id!)}
                className="gap-1 text-muted-foreground hover:text-foreground"
              >
                <PanelRightOpenIcon className="size-3.5" />
                {t("conv.approvalOpenPlan")}
              </Button>
            )}
            {total > 1 && (
              <span className="inline-flex h-5 items-center rounded-full bg-secondary px-2 text-xs font-medium text-foreground tabular-nums">
                {t("conv.approvalCounter", { current: 1, total })}
              </span>
            )}
          </div>
        </header>

        {/* Body */}
        {formAction ? (
          <form
            id={formId}
            onSubmit={(e) => {
              e.preventDefault()
              if (multiStep && clampedStep < formFields.length - 1) {
                setStep((s) => Math.min(formFields.length - 1, s + 1))
                return
              }
              void submitFormAction(formAction)
            }}
          >
            {(request.summary || multiStep) && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2">
                {request.summary ? (
                  <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{request.summary}</p>
                ) : (
                  <span className="text-xs font-medium text-muted-foreground tabular-nums">
                    {t("conv.approvalStepOf", { current: clampedStep + 1, total: formFields.length })}
                  </span>
                )}
                {multiStep && (
                  <div className="flex items-center gap-1">
                    {formFields.map((f, idx) => {
                      const answered = isFieldAnswered(formAction.id, f)
                      const isCur = idx === clampedStep
                      return (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setStep(idx)}
                          className={cn(
                            "inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium tabular-nums transition-colors",
                            isCur
                              ? "bg-foreground text-background"
                              : answered
                                ? "bg-secondary text-foreground hover:bg-surface-hover"
                                : "bg-background/60 text-muted-foreground hover:bg-surface-hover"
                          )}
                        >
                          {idx + 1}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="max-h-72 overflow-y-auto px-4 py-3.5">
              {activeField && renderFormField(formAction.id, activeField)}
            </div>

            {/* Unified single-row footer */}
            <footer className="flex items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5">
              <div className="flex items-center gap-1.5">
                {formButtonActions.map((act) => (
                  <Button
                    key={act.id}
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled || answering !== null}
                    onClick={() => triggerButton(act)}
                    className={cn(
                      "text-muted-foreground hover:text-foreground",
                      act.tone === "danger" && "text-destructive hover:text-destructive"
                    )}
                  >
                    {act.label}
                  </Button>
                ))}
                {multiStep && clampedStep > 0 && (
                  <Button
                    key="approval-prev-step"
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={(e) => {
                      e.preventDefault()
                      setStep((s) => Math.max(0, s - 1))
                    }}
                  >
                    <ChevronLeftIcon className="size-3.5" />
                    {t("conv.approvalPrevStep")}
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {multiStep && clampedStep < formFields.length - 1 ? (
                  <Button
                    key="approval-next-step"
                    type="button"
                    size="sm"
                    variant="default"
                    onClick={(e) => {
                      e.preventDefault()
                      setStep((s) => Math.min(formFields.length - 1, s + 1))
                    }}
                  >
                    {t("conv.approvalNextStep")}
                    <ChevronRightIcon className="size-3.5" />
                  </Button>
                ) : (
                  <Button
                    key="approval-submit"
                    type="submit"
                    form={formId}
                    size="sm"
                    variant="default"
                    disabled={disabled || answering !== null}
                  >
                    {formAction.submit_label || t("aap.submit")}
                  </Button>
                )}
              </div>
            </footer>
          </form>
        ) : (
          <>
            <div className="space-y-2.5 px-4 py-3">
              {command ? (
                <>
                  <div className="group relative rounded-xl border border-border/70 bg-background/85 px-3 py-2.5 dark:bg-background/70">
                    <pre className="max-h-32 overflow-auto pr-7 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-foreground">
                      <span className="mr-1.5 select-none text-muted-foreground/70">$</span>
                      {command}
                    </pre>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("common.copy")}
                            onClick={copyCommand}
                            className="absolute top-1.5 right-1.5 size-6 rounded-md text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:text-foreground"
                          />
                        }
                      >
                        {copiedCommand ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
                      </TooltipTrigger>
                      <TooltipContent>{t("common.copy")}</TooltipContent>
                    </Tooltip>
                  </div>
                  {(cwd || (request.metrics && request.metrics.length > 0)) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      {cwd && (
                        <span className="min-w-0 truncate font-mono" title={cwd}>
                          {tildePath(cwd)}
                        </span>
                      )}
                      {request.metrics && request.metrics.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {request.metrics.map((m, idx) => (
                            <span
                              key={idx}
                              className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2 py-0.5 text-xs text-foreground-secondary tabular-nums"
                            >
                              <span className="text-muted-foreground">{m.label}</span>
                              <span className="font-medium text-foreground">{m.value}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : role === "plan_approval" ? (
                <>
                  {request.title && <p className="text-sm font-medium text-foreground">{request.title}</p>}
                  {request.summary && (
                    <div className="max-h-44 overflow-y-auto rounded-xl border border-border/60 bg-background/70 px-3.5 py-2.5">
                      <Markdown size="compact">{request.summary}</Markdown>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="text-sm font-medium break-words text-foreground">
                    {formatApprovalTitle(tool, request.title || t("conv.approvalAllow"), locale)}
                  </p>
                  {request.summary && (
                    <p className="max-h-24 overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                      {request.summary}
                    </p>
                  )}
                  {args && (
                    <pre className="max-h-28 overflow-auto rounded-xl border border-border/70 bg-background/85 px-3 py-2 font-mono text-xs break-all whitespace-pre-wrap text-foreground dark:bg-background/70">
                      {args.slice(0, MAX_ARGUMENTS)}
                    </pre>
                  )}
                  {args.length > MAX_ARGUMENTS && (
                    <p className="text-xs text-muted-foreground">
                      {t("conv.approvalCut", { count: args.length - MAX_ARGUMENTS })}
                    </p>
                  )}
                  {request.metrics && request.metrics.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {request.metrics.map((m, idx) => (
                        <span
                          key={idx}
                          className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2 py-0.5 text-xs tabular-nums"
                        >
                          <span className="text-muted-foreground">{m.label}</span>
                          <span className="font-medium text-foreground">{m.value}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Numbered keyboard-first decision list (Claude Code / Codex rhythm) */}
            {decisionItems.length > 0 && (
              <div className="space-y-0.5 border-t border-border/60 p-2" role="listbox" aria-label={headerTitle}>
                {decisionItems.map((item, idx) => {
                  const isActive = idx === Math.min(selectedIdx, decisionItems.length - 1)
                  const keyNum = idx + 1

                  if (item.kind === "text_input") {
                    const act = item.action
                    const val = textValues[act.id] ?? ""
                    const hasVal = val.trim().length > 0
                    return (
                      <form
                        key={act.id}
                        onMouseMove={() => setSelectedIdx(idx)}
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (!hasVal) {
                            inputRefs.current[act.id]?.focus()
                            return
                          }
                          void submit(act.id, val.trim())
                        }}
                        className={cn(
                          "flex items-center gap-3 rounded-xl px-2.5 py-1.5 transition-colors",
                          isActive ? "bg-surface-hover" : "hover:bg-surface-hover/60"
                        )}
                      >
                        <span
                          className={cn(
                            "inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                            isActive || hasVal
                              ? "bg-foreground font-medium text-background"
                              : "bg-secondary text-muted-foreground"
                          )}
                        >
                          {keyNum}
                        </span>
                        <input
                          ref={(el) => {
                            inputRefs.current[act.id] = el
                          }}
                          data-approval-input="true"
                          type="text"
                          value={val}
                          disabled={disabled || answering !== null}
                          onFocus={() => setSelectedIdx(idx)}
                          onChange={(e) => setTextValues((prev) => ({ ...prev, [act.id]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (guardImeFormEnter(e)) return
                            if (e.key === "ArrowUp" && !val) {
                              e.preventDefault()
                              e.currentTarget.blur()
                              setSelectedIdx((idx - 1 + decisionItems.length) % decisionItems.length)
                            }
                          }}
                          placeholder={act.placeholder || act.label}
                          aria-label={act.label}
                          className="min-w-0 flex-1 bg-transparent py-0.5 text-sm text-foreground outline-none placeholder:text-muted-foreground"
                        />
                        <Button
                          type="submit"
                          size="icon-xs"
                          variant={hasVal ? "default" : "ghost"}
                          disabled={disabled || answering !== null || !hasVal}
                          aria-label={act.submit_label || t("conv.approvalSendFeedback")}
                          className="size-6 shrink-0 rounded-full"
                        >
                          <ArrowUpIcon className="size-3.5" />
                        </Button>
                      </form>
                    )
                  }

                  if (item.kind === "open_url") {
                    const act = item.action
                    return (
                      <div
                        key={act.id}
                        onMouseMove={() => setSelectedIdx(idx)}
                        className={cn(
                          "flex items-center gap-3 rounded-xl px-2.5 py-2 text-sm transition-colors",
                          isActive ? "bg-surface-hover" : "hover:bg-surface-hover/60"
                        )}
                      >
                        <span
                          className={cn(
                            "inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                            isActive ? "bg-foreground font-medium text-background" : "bg-secondary text-muted-foreground"
                          )}
                        >
                          {keyNum}
                        </span>
                        <button
                          type="button"
                          onClick={() => openExternalLink(act.url)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-foreground"
                        >
                          <ExternalLinkIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{act.label || t("aap.openLink")}</span>
                        </button>
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          disabled={disabled || answering !== null}
                          onClick={() => void submit(act.id, {})}
                        >
                          {act.confirm_label || t("aap.confirmContinue")}
                        </Button>
                      </div>
                    )
                  }

                  const act = item.action
                  const needsConfirm = Boolean(act.confirm && confirmingButtonId === act.id)
                  const isDanger = act.tone === "danger"
                  return (
                    <button
                      key={act.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      disabled={disabled || answering !== null}
                      onMouseMove={() => setSelectedIdx(idx)}
                      onClick={() => triggerButton(act)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm transition-colors disabled:opacity-45",
                        isActive ? "bg-surface-hover" : "hover:bg-surface-hover/60"
                      )}
                    >
                      <span
                        className={cn(
                          "inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-xs tabular-nums transition-colors",
                          isActive
                            ? isDanger
                              ? "bg-destructive font-medium text-background"
                              : "bg-foreground font-medium text-background"
                            : "bg-secondary text-muted-foreground"
                        )}
                      >
                        {keyNum}
                      </span>
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate",
                          isDanger
                            ? "font-medium text-destructive"
                            : isActive || act.tone === "accent"
                              ? "font-medium text-foreground"
                              : "text-foreground-secondary"
                        )}
                      >
                        {needsConfirm ? `${act.label} ✓` : act.label}
                      </span>
                      {shortcuts && isActive && (
                        <CornerDownLeftIcon className="hidden size-3.5 shrink-0 text-muted-foreground sm:block" />
                      )}
                    </button>
                  )
                })}
              </div>
            )}

            {/* Quiet keyboard shortcut hint bar (desktop only) */}
            {shortcuts && decisionItems.length > 0 && (
              <div className="hidden items-center justify-between gap-2 border-t border-border/50 px-4 py-2 text-xs text-muted-foreground sm:flex">
                <span>{t("conv.approvalKeysHint")}</span>
                {declineAction && <span>{t("conv.approvalEscHint")}</span>}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
