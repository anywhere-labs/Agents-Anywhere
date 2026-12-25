"use client"

// One agent step per item, on AI Elements' Trace (https://ui.shadcn.com/docs/ai-elements/base/tool and its siblings
// Reasoning, Terminal, Plan, Subagent): a muted line ("运行了 …", "查看了 file#L70-95", "修改了 file +9 −4") that opens in
// place to the detail. The rules are the patterns' own: a line runs (shimmer) while its item streams; a terminal opens
// once output arrives and a reasoning while it is written; whatever the reader opens or closes by hand wins.
import { Fragment, memo, useEffect, useMemo, useState } from 'react'
import type * as React from 'react'
import { createContext, useContext } from 'react'
import { ChevronRightIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, FileIcon, LoaderCircleIcon } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import { translate, type Locale, type MessageKey } from '@/lib/i18n'
import { mapAapTurnsToMessages } from '@/lib/aap/timeline-adapter'
import { mapSlotStatus, useSlotWatch } from '@/lib/aap/use-slot-watch'
import type { AapSession } from '@/lib/aap/web-client'
import type { AssistantMessage, PendingRequest, PlanPart, SubagentPart, ThinkingPart, ToolPart } from '@/lib/types/v3'
import { Badge } from '@/components/ui/badge'
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from '@/components/ui/code-block'
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import { useHighlightedCode, useTerminalOutput } from '@/hooks/use-highlighted-code'
import { useHighlightedDiff } from '@/hooks/use-highlighted-diff'
import { TERMINAL_THEMES } from '@/lib/highlighter'
import { isDesktopLocalTarget, openLocalPathContextMenu } from '@/lib/platform/local-file-actions'
import { cn } from '@/lib/utils'
import { resolveDevicePath } from '@/lib/workbench/tree'
import { computeToolDiffRows, diffCounts, isCreatedDiff } from './diff'
import { useThreadEnv } from './env'
import { threadMemory, VirtualChunkList } from './virtual'
import { Markdown, useIsInitialSnapshotMessage } from './markdown'
import { Answered, Confirmation } from './confirmation'
import { resolveReadImageTarget, type ReadImageTarget } from './read-image'
import { ReadImagePreview } from './read-image-preview'
import { argumentsText, basename, duration, commandOf, cwdOf, exitCodeOf, fileOf, languageOf, outputText, queryOf, rangeOf, startLineOf, stripReadLineNumbers } from './text'
import { ChecklistEntriesList } from './todo-pill'
import { classifyToolForStepGroup, formatNaturalToolSummary, parseTodoStepsFromTool, type StepGroupCategory } from './tool-summary'
import type { Step } from './turns'

/** How much of a turn's steps starts unfolded (设置 › 展开程度), as Effi Cloud has it. */
export type DetailMode = "minimal" | "compact" | "normal" | "verbose"

const DetailContext = createContext<DetailMode>("normal")

/** Sets the 展开程度 for the turns below it; a step or group the reader toggled by hand keeps their choice. */
export function DetailProvider({ detail, children }: { detail: DetailMode; children: React.ReactNode }) {
  return <DetailContext.Provider value={detail}>{children}</DetailContext.Provider>
}

/** The stock open-state rule: `auto` until the reader toggles it; persists manual toggles across virtual unmounts. */
function useOpen(auto: boolean, memoryKey?: string) {
  const detail = useContext(DetailContext)
  const env = useThreadEnv()
  const [open, setOpen] = useState<boolean | undefined>(() =>
    memoryKey ? threadMemory.opened.get(memoryKey) : undefined
  )
  const initial = detail === "verbose" ? true : detail === "minimal" || detail === "compact" ? false : auto
  return {
    open: open ?? initial,
    onOpenChange: (v: boolean) => {
      env.haptic?.("light")
      if (memoryKey) threadMemory.setOpened(memoryKey, v)
      setOpen(v)
    },
  }
}

export interface StepContext {
  /** The permission request waiting on a tool step, and the ones already answered for it. */
  requestsFor: (part: ToolPart, messageId: string) => { pending?: PendingRequest; answered: AnsweredRequest[] }
  /** A subagent's own steps. */
  subagentSteps: Map<string, AssistantMessage[]>
}

export interface AnsweredRequest {
  request: PendingRequest
  by: string
  by_platform?: string
  by_user_id?: string
  by_user_name?: string
  device?: string
  option_id: string
}

/**
 * One step. A tool step carries its permission request: the Confirmation (inline) right under it, or the "等待你确认"
 * marker (native dock), and "已由 X 在 Y 上处理" once answered.
 */
export const StepRow = memo(function StepRow({ step, ctx }: { step: Step; ctx: StepContext }) {
  const env = useThreadEnv()
  const part = step.parts[0]
  switch (part.type) {
    case 'thinking':
      return <ReasoningStep message={step} part={part} />
    case 'subagent':
      return <SubagentStep part={part} ctx={ctx} />
    case 'plan':
      return <PlanStep message={step} part={part} />
    case 'tool': {
      const { pending, answered } = ctx.requestsFor(part, step.id)
      return (
        <>
          <ToolStep message={step} part={part} request={pending} />
          {pending && env.approvals === 'inline' && <Confirmation request={pending} tool={part} />}
          {answered.map((a) => (
            <Answered
              key={a.request.request_id}
              request={a.request}
              by={a.by}
              byPlatform={a.by_platform}
              byUserId={a.by_user_id}
              byUserName={a.by_user_name}
              device={a.device}
              option_id={a.option_id}
            />
          ))}
        </>
      )
    }
  }
})

// ── Step group (Effi Cloud's StepGroup) ───────────────────────────────────────────────────────────────────────────

const STEP_GROUP_KEYS: Record<StepGroupCategory, { one: MessageKey; many: MessageKey }> = {
  read: { one: 'steps.cat.read.one', many: 'steps.cat.read.many' },
  edit: { one: 'steps.cat.edit.one', many: 'steps.cat.edit.many' },
  delete: { one: 'steps.cat.delete.one', many: 'steps.cat.delete.many' },
  move: { one: 'steps.cat.move.one', many: 'steps.cat.move.many' },
  search: { one: 'steps.cat.search.one', many: 'steps.cat.search.many' },
  execute: { one: 'steps.cat.execute.one', many: 'steps.cat.execute.many' },
  fetch: { one: 'steps.cat.fetch.one', many: 'steps.cat.fetch.many' },
  orchestrate_read: { one: 'steps.cat.orchestrateRead.one', many: 'steps.cat.orchestrateRead.many' },
  orchestrate_write: { one: 'steps.cat.orchestrateWrite.one', many: 'steps.cat.orchestrateWrite.many' },
  script: { one: 'steps.cat.script.one', many: 'steps.cat.script.many' },
  mcp: { one: 'steps.cat.mcp.one', many: 'steps.cat.mcp.many' },
  other: { one: 'steps.cat.other.one', many: 'steps.cat.other.many' },
}

/** Finished steps in a few words. Defaults to `zh-CN` when called outside React; components pass active `locale`. */
export function stepsSummary(tools: ToolPart[], thought: boolean, subagents = 0, locale: Locale = 'zh-CN'): string {
  const counts = new Map<StepGroupCategory, number>()
  let skipped = 0
  for (const t of tools) {
    if (t.status === 'failed') {
      skipped++
      continue
    }
    const k: StepGroupCategory = t.kind === 'think' ? 'other' : classifyToolForStepGroup(t)
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const phrases = [...counts.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      const keys = STEP_GROUP_KEYS[k]
      return translate(locale, n === 1 ? keys.one : keys.many, { count: n })
    })
  if (subagents) {
    phrases.unshift(
      translate(locale, subagents === 1 ? 'steps.usedSubagent.one' : 'steps.usedSubagent.many', { count: subagents })
    )
  }
  if (skipped) {
    phrases.push(
      translate(locale, skipped === 1 ? 'steps.skipped.one' : 'steps.skipped.many', { count: skipped })
    )
  }
  if (!phrases.length) return translate(locale, thought ? 'steps.thoughtOnce' : 'steps.done')
  const sep = translate(locale, 'steps.listSep')
  return phrases.length > 3 ? `${phrases.slice(0, 3).join(sep)}…` : phrases.join(sep)
}

/** A stretch of steps in one line. */
export function runSummary(steps: Step[], locale: Locale = 'zh-CN'): string {
  const parts = steps.map((s) => s.parts[0])
  const thoughts = parts.filter((p) => p.type === 'thinking').length
  const tools = parts.filter((p): p is ToolPart => p.type === 'tool')
  const subagents = parts.filter((p) => p.type === 'subagent').length
  const rest = tools.length || subagents ? stepsSummary(tools, false, subagents, locale) : ''
  const thoughtStr =
    thoughts > 0
      ? translate(locale, thoughts === 1 ? 'steps.thoughtCount.one' : 'steps.thoughtCount.many', { count: thoughts })
      : false
  const sep = translate(locale, 'steps.listSep')
  return [thoughtStr, rest].filter(Boolean).join(sep) || translate(locale, 'steps.done')
}

function toolCount(steps: Step[]): number {
  return steps.reduce((n, s) => {
    const p = s.parts[0]
    return n + (p.type === 'tool' ? 1 : p.type === 'subagent' ? p.tool_count : 0)
  }, 0)
}

function formatDuration(ms: number, locale: Locale): string {
  if (locale === 'zh-CN') return duration(ms)
  const totalSec = Math.max(0, Math.round(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`
}

function statsText(ms: number | undefined, tools: number, subagents: number, locale: Locale): string {
  return [
    ms !== undefined && formatDuration(ms, locale),
    tools > 0 && translate(locale, tools === 1 ? 'steps.statTools.one' : 'steps.statTools.many', { count: tools }),
    subagents > 0 &&
      translate(locale, subagents === 1 ? 'steps.statSubagents.one' : 'steps.statSubagents.many', { count: subagents }),
  ]
    .filter(Boolean)
    .join(' · ')
}

function useNow(live: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    let timer: ReturnType<typeof setInterval> | null = null
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const start = () => {
      if (timer !== null) return
      if (typeof document !== 'undefined' && document.hidden) return
      timer = setInterval(() => setNow(Date.now()), 1000)
    }
    const onVisibility = () => {
      if (document.hidden) {
        stop()
      } else {
        setNow(Date.now())
        start()
      }
    }
    start()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      stop()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [live])
  return now
}

/** Isolated 1s timer leaf so ticking elapsed duration never re-renders the StepGroup or its StepRow children. */
const RunningStepGroupTitle = memo(function RunningStepGroupTitle({
  started,
  tools,
  subagents,
}: {
  started: number
  tools: number
  subagents: number
}) {
  const { t, locale } = useI18n()
  const now = useNow(true)
  const text = [
    t('conv.runningNow'),
    statsText(Number.isFinite(started) ? Math.max(0, now - started) : undefined, tools, subagents, locale),
  ]
    .filter(Boolean)
    .join(' · ')
  return <TraceTitle>{text}</TraceTitle>
})

/**
 * The steps between two things the agent says, under one line, as Effi Cloud draws them: "运行中 · 12 秒 · 3 个工具"
 * (open, shimmering) while they run, "用时 1 分 40 秒 · 想了 2 次，运行了 3 条命令" (folded) once done; opened, a finished
 * group's line says 收起. One finished step needs no group line: its own line says it. A step waiting for an answer
 * keeps the group open; a subagent still running stays in view outside the fold. Flush with the column: no rule, no
 * indent, here or in anything a step opens.
 *
 * `turnMs`: for the turn's last group, how long the turn took.
 */
export const StepGroup = memo(
  StepGroupImpl,
  (a, b) =>
    a.groupKey === b.groupKey &&
    a.live === b.live &&
    a.turnMs === b.turnMs &&
    a.eager === b.eager &&
    a.ctx === b.ctx &&
    a.steps.length === b.steps.length &&
    a.steps.every((s, i) => s === b.steps[i])
)

function StepGroupImpl({
  steps,
  groupKey,
  live,
  turnMs,
  eager = false,
  ctx,
}: {
  steps: Step[]
  /** Stable segment anchor key (survives leading empty thinking items finalizing). */
  groupKey?: string
  live: boolean
  turnMs?: number
  /** Mount all step chunks eagerly (up to 48 steps) on initial snapshot / newly prepended turns so exact heights cache at rest. */
  eager?: boolean
  ctx: StepContext
}) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const stableId = groupKey ?? steps[0].id
  // Opened or folded by hand: remembered past the turn being let go off screen (virtual.tsx).
  const [open, setOpenState] = useState<boolean | undefined>(() => threadMemory.opened.get(stableId))
  const setOpen = (v: boolean) => {
    threadMemory.setOpened(stableId, v)
    setOpenState(v)
  }
  const asking = steps.some((s) => s.parts[0].type === 'tool' && ctx.requestsFor(s.parts[0], s.id).pending)
  // 展开程度: 详细 opens every group, 标准 opens the running one, 精简/紧凑 keep them all folded (a hand toggle wins).
  const detail = useContext(DetailContext)
  const auto = detail === 'verbose' ? true : detail === 'normal' ? live : false
  const shown = asking || (open ?? auto)
  if (!live && steps.length === 1) return <StepRow step={steps[0]} ctx={ctx} />
  const subagents = steps.filter((s) => s.parts[0].type === 'subagent').length
  const started = new Date(steps[0].created_at).getTime()
  const tools = live ? toolCount(steps) : 0
  const finishedHeader = live
    ? ''
    : turnMs !== undefined
      ? t('steps.elapsedSummary', { duration: formatDuration(turnMs, locale), summary: runSummary(steps, locale) })
      : runSummary(steps, locale)
  return (
    <>
      <TraceCollapsible
        open={shown}
        onOpenChange={(v) => {
          env.haptic?.('light')
          setOpen(v)
        }}
      >
        <TraceCollapsibleTrigger>
          <TraceLine status={live ? 'running' : undefined}>
            {live ? (
              <RunningStepGroupTitle started={started} tools={tools} subagents={subagents} />
            ) : (
              <TraceTitle>{shown ? t('conv.collapse') : finishedHeader}</TraceTitle>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className={cn(FLUSH, 'flex flex-col gap-2')}>
          <VirtualChunkList
            items={steps}
            scopeKey={`steps:${stableId}`}
            chunkSize={8}
            threshold={10}
            itemEstimatePx={32}
            initialAnchor={eager && steps.length <= 48 ? 'all' : 'both'}
            anchorable
            stableChunks
            className="flex flex-col gap-2"
            chunkClassName="flex flex-col gap-2"
            isItemPinned={(s, idx) =>
              !s.done ||
              (live && idx >= steps.length - 4) ||
              (s.parts[0].type === 'tool' && Boolean(ctx.requestsFor(s.parts[0], s.id).pending)) ||
              (s.parts[0].type === 'subagent' && s.parts[0].status === 'running')
            }
            renderChunk={(chunk) => chunk.map((s) => <StepRow key={s.id} step={s} ctx={ctx} />)}
          />
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {!shown && steps.map((s) => (s.parts[0].type === 'subagent' && s.parts[0].status === 'running' ? <StepRow key={s.id} step={s} ctx={ctx} /> : null))}
    </>
  )
}

/** Trace's collapsible content is inset behind a rule; Effi Cloud's steps open flush with the column. */
const FLUSH = 'ml-0 border-l-0 pl-0 pr-0'

// ── Reasoning ──────────────────────────────────────────────────────────────────────────────────────────────────────

function ReasoningStep({ message, part }: { message: AssistantMessage; part: ThinkingPart }) {
  const { t } = useI18n()
  const running = !message.done
  const isInitialSnapshot = useIsInitialSnapshotMessage(message.id)
  const state = useOpen(running, `step:${message.id}`)
  const line = (
    <TraceLine status={running ? 'running' : undefined}>
      <TraceTitle>{running ? t('conv.thinkingNow') : t('conv.thoughtBrief')}</TraceTitle>
    </TraceLine>
  )
  if (!part.text) return line
  return (
    <TraceCollapsible {...state}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className={FLUSH}>
        <Markdown streaming={running} animate={!isInitialSnapshot} size="compact" className="text-muted-foreground">
          {part.text}
        </Markdown>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

// ── Tool ───────────────────────────────────────────────────────────────────────────────────────────────────────────

type ToolVerbKind = 'execute' | 'read' | 'create' | 'edit' | 'delete' | 'move' | 'search' | 'fetch'
type ToolVerbPhase = 'done' | 'running' | 'waiting' | 'failed' | 'unfinished'

function toolVerb(kind: ToolVerbKind, phase: ToolVerbPhase, locale: Locale): string {
  return translate(locale, `steps.verb.${kind}.${phase}` as MessageKey)
}

function toolWords(part: ToolPart, phase: ToolVerbPhase, locale: Locale) {
  const file = fileOf(part)

  switch (part.kind) {
    case 'execute': {
      const cmd = commandOf(part) ?? part.title
      const code = exitCodeOf(part.output)
      if (phase === 'failed' && code !== undefined) {
        return { verb: '', subject: translate(locale, 'steps.exitedWithCode', { cmd, code }), mono: true }
      }
      return { verb: toolVerb('execute', phase, locale), subject: cmd, mono: true }
    }
    case 'read':
      return {
        verb: toolVerb('read', phase, locale),
        subject: file ? `${basename(file)}${rangeOf(part)}` : part.title,
        mono: !!file,
      }
    case 'edit': {
      const created = !!part.diffs?.length && part.diffs.every((d) => isCreatedDiff(d.old_text, d.new_text))
      const extraCount = (part.diffs?.length ?? 0) > 1
      const subject = file
        ? basename(file) +
          (extraCount
            ? translate(locale, 'steps.editMoreFiles', {
                total: part.diffs!.length,
                more: part.diffs!.length - 1,
              })
            : '')
        : part.title
      return created
        ? { verb: toolVerb('create', phase, locale), subject, mono: !!file }
        : { verb: toolVerb('edit', phase, locale), subject, mono: !!file }
    }
    case 'delete':
      return {
        verb: toolVerb('delete', phase, locale),
        subject: file ? basename(file) : part.title,
        mono: !!file,
      }
    case 'move':
      return {
        verb: toolVerb('move', phase, locale),
        subject: file ? basename(file) : part.title,
        mono: !!file,
      }
    case 'search':
      return {
        verb: toolVerb('search', phase, locale),
        subject: queryOf(part),
        mono: true,
      }
    case 'fetch':
      return {
        verb: toolVerb('fetch', phase, locale),
        subject: queryOf(part),
        mono: false,
      }
    default:
      return { verb: '', subject: part.title, mono: false }
  }
}

function scriptCodeOf(part: ToolPart): string | undefined {
  if (!part.input || typeof part.input !== 'object' || Array.isArray(part.input)) return undefined
  const code = (part.input as Record<string, unknown>).code
  return typeof code === 'string' && code.trim() ? code : undefined
}

function compactOutputCounts(output: string, locale: Locale): string {
  const pieces: string[] = []
  const trimmed = output.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (Array.isArray(parsed.sessions)) {
        const count = parsed.sessions.length
        const total = typeof parsed.total === 'number' ? parsed.total : count
        pieces.push(total > count ? `${count}/${total}` : translate(locale, 'steps.countSessions', { count }))
      } else if (Array.isArray(parsed.turns)) {
        const n = parsed.turns.length
        const more = parsed.has_more === true ? '+' : ''
        pieces.push(translate(locale, 'steps.countTurns', { count: `${n}${more}` }))
      } else if (Array.isArray(parsed.devices)) {
        pieces.push(translate(locale, 'steps.countDevices', { count: parsed.devices.length }))
      } else if (Array.isArray(parsed.agents)) {
        pieces.push(translate(locale, 'steps.countAgents', { count: parsed.agents.length }))
      } else if (Array.isArray(parsed.projects)) {
        pieces.push(translate(locale, 'steps.countProjects', { count: parsed.projects.length }))
      }
      if (parsed.truncated === true) {
        pieces.push(translate(locale, 'steps.trimmed'))
      }
    } catch {
      // Non-JSON text output; skip JSON summary.
    }
  }
  return pieces.join(' · ')
}

function tryPrettyJson(text: string): { text: string; isJson: boolean } {
  const trimmed = text.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed)
      return { text: JSON.stringify(parsed, null, 2), isJson: true }
    } catch {
      return { text, isJson: false }
    }
  }
  return { text, isJson: false }
}

function ToolStep({ message, part, request }: { message: AssistantMessage; part: ToolPart; request?: PendingRequest }) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const live = !message.done
  const waiting = !!request
  const unfinished = part.status === 'pending' || part.status === 'in_progress'
  const cutOff = !!message.interrupted && part.status === 'failed'
  const phase = waiting ? 'waiting' : cutOff ? 'unfinished' : part.status === 'failed' ? 'failed' : unfinished ? (live ? 'running' : 'unfinished') : 'done'
  const output = outputText(part.output)
  const diffs = part.diffs ?? []
  const counts = diffs.reduce(
    (s, d) => {
      const c = diffCounts(computeToolDiffRows(d.old_text, d.new_text))
      return { additions: s.additions + c.additions, deletions: s.deletions + c.deletions }
    },
    { additions: 0, deletions: 0 },
  )
  const natural = useMemo(() => formatNaturalToolSummary(part, phase, output, locale), [locale, output, part, phase])
  const words = useMemo(() => (natural ? null : toolWords(part, phase, locale)), [locale, natural, part, phase])
  const readImage = useMemo(() => resolveReadImageTarget(part), [part])
  const hasParams = Boolean(argumentsText(part))
  const hasDetail = !!(readImage || output || diffs.length || part.locations?.length || hasParams || (part.kind === 'execute' && commandOf(part)))
  const fallbackSummary = useMemo(() => (natural ? '' : compactOutputCounts(output, locale)), [locale, natural, output])
  const detailText = natural ? natural.detail : fallbackSummary
  const detailMono = natural ? Boolean(natural.detailMono) : false
  const state = useOpen(
    phase === 'running' && part.kind === 'execute' && Boolean(commandOf(part)) && output.length > 0,
    `step:${message.id}`,
  )
  const status = phase === 'running' ? 'running' : phase === 'failed' || phase === 'unfinished' ? 'error' : phase === 'waiting' ? 'pending' : undefined

  const line = (
    <TraceLine status={status}>
      <TraceTitle>
        {natural ? (
          natural.headline
        ) : (
          <>
            {words?.verb && <>{words.verb} </>}
            <span className={cn(words?.mono && 'font-mono text-[0.92em]')}>{words?.subject}</span>
          </>
        )}
      </TraceTitle>
      {diffs.length > 0 && phase === 'done' ? (
        <TraceDescription className="tabular-nums">
          <span className="text-success">+{counts.additions}</span> <span className="text-destructive">−{counts.deletions}</span>
        </TraceDescription>
      ) : detailText ? (
        <TraceDescription className={cn('max-w-xs truncate text-xs', detailMono && 'font-mono text-[11px]')}>
          {detailText}
        </TraceDescription>
      ) : null}
    </TraceLine>
  )
  const marker = waiting && env.approvals === 'host' && (
    <Badge variant="outline" className="ml-6 w-fit text-warning">
      {t('conv.waitingConfirmBadge')}
    </Badge>
  )
  if (!hasDetail)
    return (
      <>
        {line}
        {marker}
      </>
    )
  return (
    <>
      <TraceCollapsible {...state}>
        <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent className={cn(FLUSH, 'flex flex-col gap-2')}>
          <ToolDetail part={part} output={output} rawToolName={natural?.rawToolName} open={state.open} readImage={readImage} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {marker}
    </>
  )
}

function isTrivialAckOutput(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed === 'OK' || trimmed === 'ok') return true
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const vals = Object.values(parsed as Record<string, unknown>)
      if (vals.length === 1 && (vals[0] === 'OK' || vals[0] === 'ok' || vals[0] === true)) return true
    }
  } catch {
    // Non-JSON output
  }
  return false
}

function ToolDetail({
  part,
  output,
  rawToolName,
  open,
  readImage,
}: {
  part: ToolPart
  output: string
  rawToolName?: string
  open: boolean
  readImage: ReadImageTarget | null
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const diffs = part.diffs ?? []
  const todoEntries = useMemo(() => parseTodoStepsFromTool(part), [part])
  const hasTodoEntries = Boolean(todoEntries && todoEntries.length > 0)
  const command = part.kind === 'execute' ? commandOf(part) : undefined
  const scriptCode = !command ? scriptCodeOf(part) : undefined
  // A read's excerpt/image preview and a diff name their file in their header: the location line would say it again.
  const excerpt = !command && !scriptCode && !readImage && !!output && !diffs.length && part.kind === 'read' && Boolean(fileOf(part))
  const shown = new Set([
    ...diffs.map((d) => d.path),
    ...(excerpt ? [fileOf(part) ?? ''] : []),
    ...(readImage?.path ? [readImage.path] : []),
  ])
  const locations = (part.locations ?? []).filter((l) => !shown.has(l.path))
  const showParamsBlock = !hasTodoEntries && !command && !diffs.length && !excerpt && !readImage && !scriptCode && Boolean(argumentsText(part))
  const hideTrivialTodoOutput = hasTodoEntries && isTrivialAckOutput(output)
  const paramsText = useMemo(() => {
    if (!showParamsBlock) return ''
    if (part.input && typeof part.input === 'object') {
      try {
        return JSON.stringify(part.input, null, 2)
      } catch {
        return argumentsText(part)
      }
    }
    return argumentsText(part)
  }, [part, showParamsBlock])
  const extraScriptInput = useMemo(() => {
    if (!scriptCode || !part.input || typeof part.input !== 'object' || Array.isArray(part.input)) return ''
    const rest = { ...(part.input as Record<string, unknown>) }
    delete rest.code
    if (Object.keys(rest).length === 0) return ''
    try {
      return JSON.stringify(rest, null, 2)
    } catch {
      return ''
    }
  }, [part.input, scriptCode])
  const tail = useLines(output, 'tail')
  return (
    <>
      {locations.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs">
          {locations.map((l, i) => (
            <button
              key={i}
              type="button"
              className="flex min-w-0 items-center gap-1 text-muted-foreground underline-offset-3 hover:text-foreground hover:underline"
              onClick={() => {
                env.haptic?.('light')
                env.open({ kind: 'file', path: l.path, line: l.line })
              }}
              onContextMenu={(e) => {
                const resolvedPath = resolveDevicePath(l.path, env.sessionMeta?.cwd)
                openLocalPathContextMenu(e, {
                  path: resolvedPath,
                  kind: 'file',
                  isLocal: isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
                  t,
                  desktopOnly: true,
                  buildEntries: (localEntries) => [
                    {
                      id: 'open-file',
                      label: t('contextMenu.openFile'),
                      icon: 'file',
                      onSelect: () => env.open({ kind: 'file', path: l.path, line: l.line }),
                    },
                    ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
                    { type: 'separator' },
                    {
                      id: 'copy-path',
                      label: t('panel.copyPath'),
                      icon: 'copy',
                      onSelect: () => env.copy(l.path),
                    },
                  ],
                })
              }}
            >
              <FileIcon className="size-3 shrink-0" />
              <span className="truncate">
                {l.path}
                {l.line ? `:${l.line}` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
      {command && (
        <CodeBlock size="sm">
          <CodeBlockHeader>
            <CodeBlockTitle className="font-mono font-normal text-muted-foreground">{cwdOf(part) ?? t('conv.terminalFallback')}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={command} aria-label={t('conv.copyCommand')} onClick={() => env.copy(command)} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent wrap className="max-h-64">
            <TerminalLines command={command} output={tail.text} />
          </CodeBlockContent>
          {tail.hidden > 0 && <MoreLines hidden={tail.hidden} where="before" onMore={tail.more} />}
        </CodeBlock>
      )}
      {scriptCode && (
        <ScriptInputBlock code={scriptCode} extraInput={extraScriptInput} />
      )}
      {hasTodoEntries && todoEntries && (
        <div className="rounded-xl border border-border/60 bg-card/50 px-2.5 py-1">
          <ChecklistEntriesList entries={todoEntries} dense />
        </div>
      )}
      {showParamsBlock && paramsText && (
        <ParamsBlock text={paramsText} toolName={rawToolName} />
      )}
      {diffs.map((d, i) => (
        <DiffBlock key={i} path={d.path} oldText={d.old_text ?? ''} newText={d.new_text} />
      ))}
      {readImage && (
        <ReadImagePreview
          target={readImage}
          output={output}
          active={open}
          renderSource={
            output
              ? () => (readImage.path ? <FileExcerpt part={part} text={output} /> : <OutputBlock text={output} />)
              : undefined
          }
        />
      )}
      {!command && !readImage && output && !diffs.length && !hideTrivialTodoOutput && (excerpt ? <FileExcerpt part={part} text={output} /> : <OutputBlock text={output} />)}
    </>
  )
}

function ScriptInputBlock({ code, extraInput }: { code: string; extraInput: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const head = useLines(code, 'head')
  const highlighted = useHighlightedCode(head.text, 'javascript')
  return (
    <>
      <CodeBlock size="sm">
        <CodeBlockHeader>
          <CodeBlockTitle className="font-normal text-muted-foreground">{t('conv.toolCode')}</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={code} aria-label={t('conv.copyCode')} onClick={() => env.copy(code)} />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent lineNumbers className="max-h-64">
          {highlighted.map((l, i) => (
            <CodeBlockLine key={i}>{l}</CodeBlockLine>
          ))}
        </CodeBlockContent>
        {head.hidden > 0 && <MoreLines hidden={head.hidden} where="after" onMore={head.more} />}
      </CodeBlock>
      {extraInput && <ParamsBlock text={extraInput} />}
    </>
  )
}

function ParamsBlock({ text, toolName }: { text: string; toolName?: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const head = useLines(text, 'head')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-normal text-muted-foreground">
          {t('conv.toolParams')}
          {toolName && <span className="ml-1.5 font-mono text-[11px] text-muted-foreground/75">· {toolName}</span>}
        </CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={text} aria-label={t('conv.copyParams')} onClick={() => env.copy(text)} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className="max-h-48">
        {head.text}
      </CodeBlockContent>
      {head.hidden > 0 && <MoreLines hidden={head.hidden} where="after" onMore={head.more} />}
    </CodeBlock>
  )
}

// Long output is drawn in part: the last (terminal) or first (file, diff) PREVIEW lines, all of it up to FULL lines on
// request. A 2000-line terminal or a 1000-line read is tens of thousands of nodes (or one huge text node to lay out on
// every push) otherwise; nobody reads that inside a chat bubble.
const PREVIEW = 200
const FULL = 2000

function useLines(text: string, keep: 'head' | 'tail') {
  const [limit, setLimit] = useState(PREVIEW)
  return useMemo(() => {
    const trimmed = text.replace(/\n$/, '')
    if (!trimmed) return { text: '', hidden: 0, more: undefined }
    const lines = trimmed.split('\n')
    const shown = keep === 'tail' ? lines.slice(-limit) : lines.slice(0, limit)
    return { text: shown.join('\n'), hidden: lines.length - shown.length, more: limit < FULL ? () => setLimit(FULL) : undefined }
  }, [text, keep, limit])
}

function MoreLines({ hidden, where, onMore }: { hidden: number; where: 'before' | 'after'; onMore?: () => void }) {
  const { t } = useI18n()
  const all = hidden + PREVIEW <= FULL
  return (
    <div className="flex items-center gap-2 px-2.5 pb-2 text-xs text-muted-foreground">
      <span className="tabular-nums">
        {where === 'before'
          ? t('conv.linesHiddenBefore', { count: hidden })
          : t('conv.linesHiddenAfter', { count: hidden })}
      </span>
      {onMore && (
        <button type="button" className="font-medium text-foreground underline-offset-3 hover:underline" onClick={onMore}>
          {all
            ? t('conv.showAllLines')
            : where === 'before'
              ? t('conv.showLastLines', { count: FULL })
              : t('conv.showFirstLines', { count: FULL })}
        </button>
      )}
    </div>
  )
}

/** A terminal block's body: the command highlighted as shell, then its output (in its own colours, if it has any). */
function TerminalLines({ command, output }: { command: string; output: string }) {
  const commandLines = useHighlightedCode(command, 'shellscript', false, TERMINAL_THEMES)
  const printed = useTerminalOutput(output)
  return (
    <CodeBlockLine>
      <span className="text-muted-foreground select-none">$ </span>
      {commandLines.map((l, i) => (
        <Fragment key={i}>
          {i > 0 && '\n'}
          {l}
        </Fragment>
      ))}
      {output && (
        <>
          {'\n'}
          {printed}
        </>
      )}
    </CodeBlockLine>
  )
}

function OutputBlock({ text }: { text: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const formatted = useMemo(() => tryPrettyJson(text), [text])
  const slice = useLines(formatted.text, formatted.isJson ? 'head' : 'tail')
  const printed = useTerminalOutput(slice.text)
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-normal text-muted-foreground">
          {t('conv.toolOutput')}
        </CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={formatted.text} aria-label={t('conv.copyOutput')} onClick={() => env.copy(formatted.text)} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className="max-h-72">
        {printed}
      </CodeBlockContent>
      {slice.hidden > 0 && (
        <MoreLines hidden={slice.hidden} where={formatted.isJson ? 'after' : 'before'} onMore={slice.more} />
      )}
    </CodeBlock>
  )
}

/** What a read returned, highlighted and numbered from where it started (Code Block › Start Line). */
function FileExcerpt({ part, text }: { part: ToolPart; text: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const path = fileOf(part) ?? ''
  const read = useMemo(() => stripReadLineNumbers(text), [text])
  const openLine = read.startLine && read.startLine > 1 ? read.startLine : startLineOf(part)
  const startLine = read.startLine ?? startLineOf(part) ?? 1
  const head = useLines(read.text, 'head')
  const lines = useHighlightedCode(head.text, languageOf(path) || 'text')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal">
          <button
            type="button"
            className="truncate hover:underline"
            onClick={() => env.open({ kind: 'file', path, line: openLine })}
            onContextMenu={(e) => {
              const resolvedPath = resolveDevicePath(path, env.sessionMeta?.cwd)
              openLocalPathContextMenu(e, {
                path: resolvedPath,
                kind: 'file',
                isLocal: isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
                t,
                desktopOnly: true,
                buildEntries: (localEntries) => [
                  {
                    id: 'open-file',
                    label: t('contextMenu.openFile'),
                    icon: 'file',
                    onSelect: () => env.open({ kind: 'file', path, line: openLine }),
                  },
                  ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
                  { type: 'separator' },
                  {
                    id: 'copy-path',
                    label: t('panel.copyPath'),
                    icon: 'copy',
                    onSelect: () => env.copy(path),
                  },
                ],
              })
            }}
          >
            {path}
          </button>
        </CodeBlockTitle>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers startLine={startLine} className="max-h-64">
        {lines.map((l, i) => (
          <CodeBlockLine key={i}>{l}</CodeBlockLine>
        ))}
      </CodeBlockContent>
      {head.hidden > 0 && <MoreLines hidden={head.hidden} where="after" onMore={head.more} />}
    </CodeBlock>
  )
}

/** ACP/AAP diffs: supports both (oldText, newText) pairs and unified diff patches when oldText is empty. */
function DiffBlock({ path, oldText, newText }: { path: string; oldText: string; newText: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const rows = useMemo(() => computeToolDiffRows(oldText, newText), [oldText, newText])
  const { additions, deletions } = diffCounts(rows)
  const [limit, setLimit] = useState(PREVIEW)
  const shownRows = useMemo(() => (rows.length > limit ? rows.slice(0, limit) : rows), [rows, limit])
  // Shown rows are a prefix of the diff, so highlighting just them still gives each line its full grammar context.
  const highlighted = useHighlightedDiff(shownRows, languageOf(path))
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal">
          <button
            type="button"
            className="truncate hover:underline"
            onClick={() => env.open({ kind: 'file', path })}
            onContextMenu={(e) => {
              const resolvedPath = resolveDevicePath(path, env.sessionMeta?.cwd)
              openLocalPathContextMenu(e, {
                path: resolvedPath,
                kind: 'file',
                isLocal: isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
                t,
                desktopOnly: true,
                buildEntries: (localEntries) => [
                  {
                    id: 'open-file',
                    label: t('contextMenu.openFile'),
                    icon: 'file',
                    onSelect: () => env.open({ kind: 'file', path }),
                  },
                  ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
                  { type: 'separator' },
                  {
                    id: 'copy-path',
                    label: t('panel.copyPath'),
                    icon: 'copy',
                    onSelect: () => env.copy(path),
                  },
                ],
              })
            }}
          >
            {path}
          </button>
        </CodeBlockTitle>
        <span className="shrink-0 font-mono text-xs tabular-nums">
          <span className="text-success">+{additions}</span> <span className="text-destructive">−{deletions}</span>
        </span>
        <CodeBlockActions>
          <CodeBlockCopyButton value={newText} aria-label={t('conv.copyNewContent')} onClick={() => env.copy(newText)} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-72">
        {shownRows.map((r, i) => (
          <CodeBlockLine key={i} variant={r.kind === 'add' ? 'added' : r.kind === 'del' ? 'removed' : 'default'}>
            {highlighted[i]}
          </CodeBlockLine>
        ))}
      </CodeBlockContent>
      {rows.length > shownRows.length && <MoreLines hidden={rows.length - shownRows.length} where="after" onMore={limit < FULL ? () => setLimit(FULL) : undefined} />}
    </CodeBlock>
  )
}

// ── Plan ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export function PlanStep({ message, part }: { message: AssistantMessage; part: PlanPart }) {
  const { t } = useI18n()
  const done = part.entries.filter((e) => e.status === 'completed').length
  const running = !message.done && part.entries.some((e) => e.status === 'in_progress')
  const state = useOpen(true, `step:${message.id}`)
  return (
    <TraceCollapsible {...state}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? 'running' : undefined}>
          <TraceTitle>{t('conv.planTitle')}</TraceTitle>
          <TraceDescription className="tabular-nums">
            {t('conv.planDoneCount', { done, total: part.entries.length })}
          </TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className={FLUSH}>
        <Trace>
          {part.entries.map((e, i) => (
            <TraceLine key={i} status={e.status === 'in_progress' && !message.done ? 'running' : e.status === 'pending' ? 'pending' : undefined}>
              <TraceIcon>{e.status === 'completed' ? <CircleCheckIcon /> : e.status === 'in_progress' ? <CircleDotIcon /> : <CircleIcon />}</TraceIcon>
              <TraceTitle className={cn(e.status === 'completed' && 'text-foreground/70')}>{e.content}</TraceTitle>
            </TraceLine>
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

// ── Subagent ───────────────────────────────────────────────────────────────────────────────────────────────────────

function SubagentStep({ part, ctx }: { part: SubagentPart; ctx: StepContext }) {
  const env = useThreadEnv()
  const opensInPanel = Boolean(env.openSubagent)
  const state = useOpen(false, `subagent:${part.id}`)
  const slotWatch = useSlotWatch({
    slotId: part.id,
    enabled: !opensInPanel && state.open && Boolean(env.watchSlot || env.getSlot),
    watchSlot: env.watchSlot,
    getSlot: env.getSlot,
    resetKey: env.sessionMeta?.id,
  })
  const timelineSnap = slotWatch.snapshot?.kind === 'timeline' ? slotWatch.snapshot : null
  const slotTurns = timelineSnap ? timelineSnap.turns : null
  const slotSummary = timelineSnap?.slot.summary ?? null
  const slotStatus = timelineSnap ? mapSlotStatus(timelineSnap.slot.status) : null
  const loadingSlot =
    !opensInPanel && state.open && Boolean(env.watchSlot || env.getSlot) && !slotWatch.loaded && slotTurns === null

  const liveMessages = useMemo(() => {
    if (!slotTurns) return null
    const pseudoSession = {
      id: env.sessionMeta?.id ?? part.id,
      title: env.sessionMeta?.title ?? part.title,
      agent: { id: env.sessionMeta?.agent ?? 'subagent', title: env.sessionMeta?.agent ?? 'subagent' },
      cwd: env.sessionMeta?.cwd,
      status: 'running',
      created_at: part.started_at,
      updated_at: part.started_at,
    } as unknown as AapSession
    return mapAapTurnsToMessages(slotTurns, { session: pseudoSession, slots: [] }).filter(
      (m): m is AssistantMessage => m.role === 'assistant'
    )
  }, [env.sessionMeta, part.id, part.started_at, part.title, slotTurns])

  const combined = liveMessages ?? ctx.subagentSteps.get(part.id) ?? []
  const effectiveStatus = slotStatus ?? part.status
  const running = effectiveStatus === 'running'
  const failed = effectiveStatus === 'failed'
  const steps = combined.filter((m): m is Step => m.parts[0].type !== 'text' && m.parts[0].type !== 'compaction')
  const words = combined.filter((m) => m.parts[0].type === 'text')
  const toolCalls = liveMessages
    ? steps.filter((s) => s.parts[0].type === 'tool').length
    : part.tool_count
  const { t } = useI18n()
  const who = part.agent_type && part.agent_type !== 'subagent' ? part.agent_type : t('conv.subagentFallback')
  const what = slotSummary || part.description || part.title
  const subVerb = running
    ? t('conv.subagentVerbRunning')
    : failed
      ? t('conv.subagentVerbFailed')
      : effectiveStatus === 'cancelled'
        ? t('conv.subagentVerbCancelled')
        : t('conv.subagentVerbDone')
  const subLabel = t('conv.subagentLine', { verb: subVerb, who, what })
  if (env.openSubagent) {
    const tabTitle =
      (part.agent_type && part.agent_type !== 'subagent' ? part.agent_type : null) ||
      part.title ||
      t('conv.subagentFallback')
    return (
      <button
        type="button"
        onClick={() => env.openSubagent!(part.id, tabTitle)}
        className="flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md text-left text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 has-[[data-status=error]]:text-destructive"
      >
        <TraceLine status={running ? 'running' : failed ? 'error' : undefined}>
          <TraceTitle>{subLabel}</TraceTitle>
          {toolCalls > 0 && <TraceDescription className="tabular-nums">{t('conv.subagentCalls', { count: toolCalls })}</TraceDescription>}
        </TraceLine>
        <TraceIcon>
          <ChevronRightIcon />
        </TraceIcon>
      </button>
    )
  }
  return (
    <TraceCollapsible {...state}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? 'running' : failed ? 'error' : undefined}>
          <TraceTitle>{subLabel}</TraceTitle>
          {toolCalls > 0 && <TraceDescription className="tabular-nums">{t('conv.subagentCalls', { count: toolCalls })}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted className={cn(FLUSH, 'flex flex-col gap-3')}>
        {loadingSlot && steps.length === 0 && words.length === 0 && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            <span>{t('aap.subagentLoading')}</span>
          </div>
        )}
        {steps.length > 0 && (
          <Trace>
            {steps.map((s) => (
              <StepRow key={s.id} step={s} ctx={ctx} />
            ))}
          </Trace>
        )}
        {words.map((m) => (
          <Markdown key={m.id} size="compact" className="text-muted-foreground">
            {m.parts[0].type === 'text' ? m.parts[0].text : ''}
          </Markdown>
        ))}
        {part.result && <Markdown size="compact" className="text-muted-foreground">{part.result}</Markdown>}
        {part.error && <p className="text-destructive">{part.error}</p>}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}
