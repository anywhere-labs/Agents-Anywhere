"use client"

// Waiting AAP v0.1 interactions above the composer: supports all 4 action kinds (`button`, `text_input`, `form`, `open_url`),
// non-blocking notices vs blocking approval gates, badges/metrics, and stacked-card visual depth.
import { ExternalLinkIcon, ShieldQuestionIcon } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

import { FLOATING_SURFACE } from "@/components/conversation/composer"
import { argumentsText, commandOf, cwdOf } from "@/components/conversation/text"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { FormField, InteractionAction } from "@/lib/aap/web-client"
import { getDesktopBridge } from "@/lib/platform/desktop"
import type { Message, PendingRequest, ToolPart } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const ORDER = { reject_always: 0, reject_once: 1, allow_always: 2, allow_once: 3 } as const
const MAX_BEHIND = 2
const PEEK = 8
const MAX_ARGUMENTS = 20_000
const CODE = "max-h-28 overflow-auto rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap text-foreground"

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

export function ApprovalDock({
  pending,
  messages,
  agent,
  disabled,
  onAnswer,
}: {
  pending: PendingRequest[]
  messages: Message[]
  agent: string
  disabled?: boolean
  onAnswer: (requestId: string, optionId: string, input?: unknown) => Promise<void>
}) {
  const request = pending[0]
  if (!request) return null
  return (
    <ApprovalDockCard
      key={request.request_id}
      request={request}
      total={pending.length}
      messages={messages}
      agent={agent}
      disabled={disabled}
      onAnswer={onAnswer}
    />
  )
}

function ApprovalDockCard({
  request,
  total,
  messages,
  agent,
  disabled,
  onAnswer,
}: {
  request: PendingRequest
  total: number
  messages: Message[]
  agent: string
  disabled?: boolean
  onAnswer: (requestId: string, optionId: string, input?: unknown) => Promise<void>
}) {
  const { t } = useI18n()
  const [answering, setAnswering] = useState<string | null>(null)
  const [confirmingButtonId, setConfirmingButtonId] = useState<string | null>(null)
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
  const actions: InteractionAction[] = request.actions?.length
    ? request.actions
    : request.options
        .toSorted((a, b) => ORDER[a.kind] - ORDER[b.kind])
        .map((o) => ({
          id: o.id,
          kind: "button" as const,
          label: o.name,
          ...(o.kind.startsWith("reject") ? { tone: "danger" as const } : {}),
        }))

  const buttonActions = actions.filter((a): a is Extract<InteractionAction, { kind: "button" }> => a.kind === "button")
  const richActions = actions.filter((a) => a.kind !== "button")
  const behind = Math.min(total - 1, MAX_BEHIND)
  const isBlocking = request.blocking !== false

  const submit = async (actionId: string, input?: unknown) => {
    setAnswering(actionId)
    try {
      await onAnswer(request.request_id, actionId, input)
    } finally {
      setAnswering(null)
    }
  }

  const updateFormField = (actionId: string, fieldId: string, value: string | string[]) => {
    setFormValues((prev) => ({
      ...prev,
      [actionId]: { ...(prev[actionId] ?? {}), [fieldId]: value },
    }))
  }

  const submitFormAction = async (act: Extract<InteractionAction, { kind: "form" }>) => {
    const vals = formValues[act.id] ?? {}
    const payload: Record<string, unknown> = {}
    for (const f of act.fields) {
      const raw = vals[f.id]
      if (f.input.type === "multi_select") {
        const list = Array.isArray(raw) ? [...raw] : []
        const extra = (customInputs[`${act.id}:${f.id}`] ?? "").trim()
        if (f.input.allow_custom && extra) list.push(extra)
        if (f.required && list.length === 0) {
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = list
      } else if (f.input.type === "single_select") {
        const customKey = `${act.id}:${f.id}`
        const picked = typeof raw === "string" ? raw : ""
        const val = picked === "__custom__" ? (customInputs[customKey] ?? "").trim() : picked
        if (f.required && !val) {
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = val
      } else {
        const val = typeof raw === "string" ? raw.trim() : ""
        if (f.required && !val) {
          toast.error(t("agentSignIn.requiredField"))
          return
        }
        payload[f.id] = val
      }
    }
    await submit(act.id, payload)
  }

  const renderFormField = (actId: string, field: FormField) => {
    const vals = formValues[actId] ?? {}
    const current = vals[field.id]
    const customKey = `${actId}:${field.id}`
    if (field.input.type === "single_select") {
      const selected = typeof current === "string" ? current : ""
      return (
        <div key={field.id} className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">
            {field.label}
            {field.required && <span className="ml-0.5 text-destructive">*</span>}
          </p>
          {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
          <div className="flex flex-wrap gap-1.5">
            {field.input.options.map((opt) => (
              <Button
                key={opt.value}
                type="button"
                size="xs"
                variant={selected === opt.value ? "default" : "outline"}
                onClick={() => updateFormField(actId, field.id, opt.value)}
                title={opt.description}
              >
                {opt.label}
              </Button>
            ))}
            {field.input.allow_custom && (
              <Button
                type="button"
                size="xs"
                variant={selected === "__custom__" ? "default" : "outline"}
                onClick={() => updateFormField(actId, field.id, "__custom__")}
              >
                {t("aap.customOption")}
              </Button>
            )}
          </div>
          {field.input.allow_custom && selected === "__custom__" && (
            <Input
              value={customInputs[customKey] ?? ""}
              onChange={(e) => setCustomInputs((prev) => ({ ...prev, [customKey]: e.target.value }))}
              placeholder={t("aap.customOption")}
              className="h-8 text-xs"
            />
          )}
        </div>
      )
    }
    if (field.input.type === "multi_select") {
      const selectedList = Array.isArray(current) ? current : []
      const toggle = (val: string) => {
        const next = selectedList.includes(val)
          ? selectedList.filter((v) => v !== val)
          : [...selectedList, val]
        updateFormField(actId, field.id, next)
      }
      return (
        <div key={field.id} className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">
            {field.label}
            {field.required && <span className="ml-0.5 text-destructive">*</span>}
          </p>
          {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
          <div className="flex flex-wrap gap-1.5">
            {field.input.options.map((opt) => {
              const checked = selectedList.includes(opt.value)
              return (
                <Button
                  key={opt.value}
                  type="button"
                  size="xs"
                  variant={checked ? "default" : "outline"}
                  aria-pressed={checked}
                  onClick={() => toggle(opt.value)}
                  title={opt.description}
                >
                  {opt.label}
                </Button>
              )
            })}
          </div>
          {field.input.allow_custom && (
            <Input
              value={customInputs[customKey] ?? ""}
              onChange={(e) => setCustomInputs((prev) => ({ ...prev, [customKey]: e.target.value }))}
              placeholder={t("aap.customOption")}
              className="h-8 text-xs"
            />
          )}
        </div>
      )
    }
    return (
      <div key={field.id} className="space-y-1">
        <label className="text-xs font-medium text-foreground" htmlFor={`inter-${request.request_id}-${field.id}`}>
          {field.label}
          {field.required && <span className="ml-0.5 text-destructive">*</span>}
        </label>
        {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        <Input
          id={`inter-${request.request_id}-${field.id}`}
          type={field.input.secret ? "password" : "text"}
          value={typeof current === "string" ? current : ""}
          onChange={(e) => updateFormField(actId, field.id, e.target.value)}
          placeholder={field.input.placeholder}
          className="h-8 text-xs"
          autoComplete="off"
        />
      </div>
    )
  }

  return (
    <div className="relative mb-2" style={{ marginTop: behind * PEEK }}>
      {Array.from({ length: behind }, (_, i) => behind - i).map((depth) => (
        <div
          key={depth}
          aria-hidden
          className="absolute inset-0 origin-top rounded-card border border-input transition-transform duration-300 motion-reduce:transition-none"
          style={{
            transform: `translateY(${-depth * PEEK}px) scale(${1 - depth * 0.04})`,
            backgroundColor: `color-mix(in oklab, var(--card) ${100 - depth * 15}%, var(--background))`,
          }}
        />
      ))}
      <section
        aria-live="polite"
        className={cn(
          "relative space-y-3 rounded-card p-4 ring-1",
          isBlocking ? "ring-warning/30" : "ring-border",
          FLOATING_SURFACE,
          "bg-card dark:bg-card",
          "animate-in fade-in slide-in-from-top-1 duration-200 motion-reduce:animate-none"
        )}
      >
        <div className="flex items-start gap-3">
          <span className={cn("mt-0.5 flex shrink-0 [&_svg]:size-4", isBlocking ? "text-warning" : "text-muted-foreground")}>
            <ShieldQuestionIcon />
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">{t("conv.approvalTitle", { agent })}</span>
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
              {total > 1 && (
                <span className="shrink-0 tabular-nums">{t("conv.approvalMore", { count: total - 1 })}</span>
              )}
            </div>
            {command ? (
              <>
                <p className="text-sm font-medium text-foreground">{t("conv.approvalRun")}</p>
                <pre className={CODE}>{command}</pre>
                {cwd && <p className="truncate text-xs text-muted-foreground">{t("conv.approvalIn", { cwd })}</p>}
              </>
            ) : (
              <>
                <p className="text-sm font-medium break-words text-foreground">{request.title || t("conv.approvalAllow")}</p>
                {request.summary && (
                  <p className="text-xs whitespace-pre-wrap text-muted-foreground">{request.summary}</p>
                )}
                {args && <pre className={CODE}>{args.slice(0, MAX_ARGUMENTS)}</pre>}
                {args.length > MAX_ARGUMENTS && (
                  <p className="text-xs text-muted-foreground">{t("conv.approvalCut", { count: args.length - MAX_ARGUMENTS })}</p>
                )}
              </>
            )}
            {request.metrics && request.metrics.length > 0 && (
              <dl className="flex flex-wrap gap-x-4 gap-y-1 pt-0.5 text-xs">
                {request.metrics.map((m, idx) => (
                  <div key={idx} className="flex items-baseline gap-1.5">
                    <dt className="text-muted-foreground">{m.label}:</dt>
                    <dd className="font-mono text-foreground tabular-nums">{m.value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </div>

        {/* Rich AAP interaction actions: text_input, form, open_url */}
        {richActions.map((act) => {
          if (act.kind === "text_input") {
            const val = textValues[act.id] ?? ""
            return (
              <form
                key={act.id}
                className="space-y-2 border-t border-border pt-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submit(act.id, { text: val })
                }}
              >
                <label className="text-xs font-medium text-foreground" htmlFor={`inter-txt-${request.request_id}-${act.id}`}>
                  {act.label}
                </label>
                {act.multiline ? (
                  <Textarea
                    id={`inter-txt-${request.request_id}-${act.id}`}
                    value={val}
                    onChange={(e) => setTextValues((prev) => ({ ...prev, [act.id]: e.target.value }))}
                    placeholder={act.placeholder}
                    rows={3}
                    className="text-sm"
                  />
                ) : (
                  <Input
                    id={`inter-txt-${request.request_id}-${act.id}`}
                    value={val}
                    onChange={(e) => setTextValues((prev) => ({ ...prev, [act.id]: e.target.value }))}
                    placeholder={act.placeholder}
                    className="h-9 text-sm"
                  />
                )}
                <div className="flex justify-end">
                  <Button type="submit" size="sm" disabled={disabled || answering !== null}>
                    {act.submit_label || t("aap.submit")}
                  </Button>
                </div>
              </form>
            )
          }
          if (act.kind === "form") {
            return (
              <form
                key={act.id}
                className="space-y-3 border-t border-border pt-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submitFormAction(act)
                }}
              >
                {act.label && <p className="text-xs font-medium text-muted-foreground">{act.label}</p>}
                <div className="space-y-2.5">{act.fields.map((f) => renderFormField(act.id, f))}</div>
                <div className="flex justify-end">
                  <Button type="submit" size="sm" disabled={disabled || answering !== null}>
                    {act.submit_label || t("aap.submit")}
                  </Button>
                </div>
              </form>
            )
          }
          if (act.kind === "open_url") {
            return (
              <div key={act.id} className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
                <Button type="button" variant="outline" size="sm" onClick={() => openExternalLink(act.url)}>
                  <ExternalLinkIcon className="size-3.5" />
                  {act.label || t("aap.openLink")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled || answering !== null}
                  onClick={() => void submit(act.id, {})}
                >
                  {act.confirm_label || t("aap.confirmContinue")}
                </Button>
              </div>
            )
          }
          return null
        })}

        {buttonActions.length > 0 && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {buttonActions.map((act, i) => {
              const needsConfirm = Boolean(act.confirm && confirmingButtonId === act.id)
              const isPrimary =
                act.tone === "accent" || (act.tone !== "danger" && richActions.length === 0 && i === buttonActions.length - 1)
              return (
                <Button
                  key={act.id}
                  size="sm"
                  variant={act.tone === "danger" ? "outline" : isPrimary ? "default" : "outline"}
                  className={cn(act.tone === "danger" && "text-destructive hover:text-destructive")}
                  disabled={disabled || answering !== null}
                  onClick={() => {
                    if (act.confirm && confirmingButtonId !== act.id) {
                      setConfirmingButtonId(act.id)
                      toast.message(act.confirm)
                      return
                    }
                    setConfirmingButtonId(null)
                    void submit(act.id)
                  }}
                >
                  {needsConfirm ? `${act.label} ✓` : act.label}
                </Button>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
