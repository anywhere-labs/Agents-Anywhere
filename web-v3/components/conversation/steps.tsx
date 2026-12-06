"use client"

// One agent step per item, on AI Elements' Trace (https://ui.shadcn.com/docs/ai-elements/base/tool and its siblings
// Reasoning, Terminal, Plan, Subagent): a muted line ("运行了 …", "查看了 file#L70-95", "修改了 file +9 −4") that opens in
// place to the detail. The rules are the patterns' own: a line runs (shimmer) while its item streams; a terminal opens
// once output arrives and a reasoning while it is written; whatever the reader opens or closes by hand wins.
import { memo, useEffect, useMemo, useState } from 'react'
import type * as React from 'react'
import { createContext, useContext } from 'react'
import { ChevronRightIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, FileIcon, LoaderCircleIcon } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import type { Locale } from '@/lib/i18n'
import { mapAapTurnsToMessages } from '@/lib/aap/timeline-adapter'
import { sortTurns, upsertItemInList, upsertTurnInList, type AapSession, type AapTurn, type SlotSnapshot } from '@/lib/aap/web-client'
import type { AssistantMessage, PendingRequest, PlanPart, SubagentPart, ThinkingPart, ToolPart } from '@/lib/types/v3'
import { parseUnifiedDiff } from '@/lib/workbench/unified-diff'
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
import { useHighlightedCode } from '@/hooks/use-highlighted-code'
import { cn } from '@/lib/utils'
import { diffCounts, lineDiff } from './diff'
import { useThreadEnv } from './env'
import { threadMemory } from './virtual'
import { Markdown } from './markdown'
import { Answered, Confirmation } from './confirmation'
import { basename, duration, commandOf, cwdOf, exitCodeOf, fileOf, languageOf, outputText, queryOf, rangeOf, startLineOf } from './text'
import type { Step } from './turns'

/** How much of a turn's steps starts unfolded (设置 › 展开程度), as Effi Cloud has it. */
export type DetailMode = "minimal" | "compact" | "normal" | "verbose"

const DetailContext = createContext<DetailMode>("normal")

/** Sets the 展开程度 for the turns below it; a step or group the reader toggled by hand keeps their choice. */
export function DetailProvider({ detail, children }: { detail: DetailMode; children: React.ReactNode }) {
  return <DetailContext.Provider value={detail}>{children}</DetailContext.Provider>
}

/** The stock open-state rule: `auto` until the reader toggles it; a tap is a light haptic on mobile. */
function useOpen(auto: boolean) {
  const detail = useContext(DetailContext)
  const env = useThreadEnv()
  const [open, setOpen] = useState<boolean>()
  const initial = detail === "verbose" ? true : detail === "minimal" || detail === "compact" ? false : auto
  return {
    open: open ?? initial,
    onOpenChange: (v: boolean) => {
      env.haptic?.("light")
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
      const fallbackAnswered: AnsweredRequest[] =
        answered.length === 0 && part.resolved_by
          ? [
              {
                request: {
                  request_id: part.id,
                  message_id: step.id,
                  tool_call_id: part.id,
                  title: part.title,
                  options: [],
                },
                by: part.resolved_by,
                option_id: part.status === 'failed' ? 'reject' : 'allow',
              },
            ]
          : []
      const shownAnswered = answered.length > 0 ? answered : fallbackAnswered
      return (
        <>
          <ToolStep message={step} part={part} request={pending} />
          {pending && env.approvals === 'inline' && <Confirmation request={pending} tool={part} />}
          {shownAnswered.map((a) => (
            <Answered key={a.request.request_id} request={a.request} by={a.by} device={a.device} option_id={a.option_id} />
          ))}
        </>
      )
    }
  }
})

// ── Step group (Effi Cloud's StepGroup) ───────────────────────────────────────────────────────────────────────────

const KIND_DONE_ZH: Record<string, [string, string]> = {
  read: ['查看了', '个文件'],
  edit: ['修改了', '处'],
  delete: ['删除了', '个文件'],
  move: ['移动了', '个文件'],
  search: ['搜索了', '次'],
  execute: ['运行了', '条命令'],
  fetch: ['访问了', '次'],
}

const KIND_DONE_EN: Record<string, [string, string, string]> = {
  read: ['Read', 'file', 'files'],
  edit: ['Edited', 'change', 'changes'],
  delete: ['Deleted', 'file', 'files'],
  move: ['Moved', 'file', 'files'],
  search: ['Searched', 'time', 'times'],
  execute: ['Ran', 'command', 'commands'],
  fetch: ['Fetched', 'time', 'times'],
}

/** Finished steps in a few words. Defaults to `zh-CN` when called outside React; components pass active `locale`. */
export function stepsSummary(tools: ToolPart[], thought: boolean, subagents = 0, locale: Locale = 'zh-CN'): string {
  const counts = new Map<string, number>()
  let skipped = 0
  for (const t of tools) {
    if (t.status === 'failed') {
      skipped++
      continue
    }
    const k = t.kind !== 'think' && KIND_DONE_ZH[t.kind] ? t.kind : 'other'
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const en = locale !== 'zh-CN'
  const phrases = [...counts.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      if (en) {
        if (k === 'other') return `Ran ${n} ${n === 1 ? 'action' : 'actions'}`
        const [verb, sing, plur] = KIND_DONE_EN[k]!
        return `${verb} ${n} ${n === 1 ? sing : plur}`
      }
      return k === 'other' ? `操作了 ${n} 次` : `${KIND_DONE_ZH[k][0]} ${n} ${KIND_DONE_ZH[k][1]}`
    })
  if (subagents) phrases.unshift(en ? `Used ${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}` : `用了 ${subagents} 个子代理`)
  if (skipped) phrases.push(en ? `${skipped} ${skipped === 1 ? 'step' : 'steps'} skipped` : `${skipped} 步没有执行`)
  if (!phrases.length) return thought ? (en ? 'Thought' : '想了一下') : (en ? 'Done' : '完成')
  const sep = en ? ', ' : '，'
  return phrases.length > 3 ? `${phrases.slice(0, 3).join(sep)}…` : phrases.join(sep)
}

/** A stretch of steps in one line. */
export function runSummary(steps: Step[], locale: Locale = 'zh-CN'): string {
  const parts = steps.map((s) => s.parts[0])
  const thoughts = parts.filter((p) => p.type === 'thinking').length
  const tools = parts.filter((p): p is ToolPart => p.type === 'tool')
  const subagents = parts.filter((p) => p.type === 'subagent').length
  const rest = tools.length || subagents ? stepsSummary(tools, false, subagents, locale) : ''
  const en = locale !== 'zh-CN'
  const thoughtStr = thoughts > 0 ? (en ? `Thought ${thoughts} ${thoughts === 1 ? 'time' : 'times'}` : `想了 ${thoughts} 次`) : false
  return [thoughtStr, rest].filter(Boolean).join(en ? ', ' : '，') || (en ? 'Done' : '完成')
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
  const en = locale !== 'zh-CN'
  return [
    ms !== undefined && formatDuration(ms, locale),
    tools > 0 && (en ? `${tools} ${tools === 1 ? 'tool' : 'tools'}` : `${tools} 个工具`),
    subagents > 0 && (en ? `${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}` : `${subagents} 个子代理`),
  ]
    .filter(Boolean)
    .join(' · ')
}

function useNow(live: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [live])
  return now
}

/**
 * The steps between two things the agent says, under one line, as Effi Cloud draws them: "运行中 · 12 秒 · 3 个工具"
 * (open, shimmering) while they run, "用时 1 分 40 秒 · 想了 2 次，运行了 3 条命令" (folded) once done; opened, a finished
 * group's line says 收起. One finished step needs no group line: its own line says it. A step waiting for an answer
 * keeps the group open; a subagent still running stays in view outside the fold. Flush with the column: no rule, no
 * indent, here or in anything a step opens.
 *
 * `turnMs`: for the turn's last group, how long the turn took.
 */
export const StepGroup = memo(StepGroupImpl, (a, b) => a.live === b.live && a.turnMs === b.turnMs && a.ctx === b.ctx && a.steps.length === b.steps.length && a.steps.every((s, i) => s === b.steps[i]))

function StepGroupImpl({ steps, live, turnMs, ctx }: { steps: Step[]; live: boolean; turnMs?: number; ctx: StepContext }) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  // Opened or folded by hand: remembered past the turn being let go off screen (virtual.tsx).
  const [open, setOpenState] = useState<boolean | undefined>(() => threadMemory.opened.get(steps[0].id))
  const setOpen = (v: boolean) => {
    threadMemory.opened.set(steps[0].id, v)
    setOpenState(v)
  }
  const asking = steps.some((s) => s.parts[0].type === 'tool' && ctx.requestsFor(s.parts[0], s.id).pending)
  // 展开程度: 详细 opens every group, 标准 opens the running one, 精简/紧凑 keep them all folded (a hand toggle wins).
  const detail = useContext(DetailContext)
  const auto = detail === 'verbose' ? true : detail === 'normal' ? live : false
  const shown = asking || (open ?? auto)
  const now = useNow(live)
  if (!live && steps.length === 1) return <StepRow step={steps[0]} ctx={ctx} />
  const subagents = steps.filter((s) => s.parts[0].type === 'subagent').length
  const started = new Date(steps[0].created_at).getTime()
  const header = live
    ? [t('conv.runningNow'), statsText(Number.isFinite(started) ? Math.max(0, now - started) : undefined, toolCount(steps), subagents, locale)].filter(Boolean).join(' · ')
    : turnMs !== undefined
      ? locale === 'zh-CN'
        ? `用时 ${formatDuration(turnMs, locale)} · ${runSummary(steps, locale)}`
        : `${formatDuration(turnMs, locale)} · ${runSummary(steps, locale)}`
      : runSummary(steps, locale)
  return (
    <>
      <TraceCollapsible
        data-instant={open === undefined || undefined}
        open={shown}
        onOpenChange={(v) => {
          env.haptic?.('light')
          setOpen(v)
        }}
      >
        <TraceCollapsibleTrigger>
          <TraceLine status={live ? 'running' : undefined}>
            <TraceTitle>{!live && shown ? t('conv.collapse') : header}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className={cn(FLUSH, 'flex flex-col gap-2')}>
          {steps.map((s) => (
            <StepRow key={s.id} step={s} ctx={ctx} />
          ))}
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
  const state = useOpen(running)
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
        <Markdown streaming={running} size="compact" className="text-muted-foreground">
          {part.text}
        </Markdown>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

// ── Tool ───────────────────────────────────────────────────────────────────────────────────────────────────────────

function toolWords(part: ToolPart, phase: 'running' | 'done' | 'failed' | 'waiting' | 'unfinished', locale: Locale) {
  const file = fileOf(part)
  const en = locale !== 'zh-CN'
  const v = (zh: [string, string, string, string], eng: [string, string, string, string, string]) =>
    en
      ? { done: eng[0], running: eng[1], waiting: eng[2], failed: eng[3], unfinished: eng[4] }[phase]
      : { done: zh[0], running: zh[1], waiting: zh[2], failed: zh[3], unfinished: `没有${zh[0].replace(/了$/, '')}完` }[phase]

  switch (part.kind) {
    case 'execute': {
      const cmd = commandOf(part) ?? part.title
      const code = exitCodeOf(part.output)
      if (phase === 'failed' && code !== undefined) {
        return { verb: '', subject: en ? `${cmd} exited with code ${code}` : `${cmd} 以退出码 ${code} 结束`, mono: true }
      }
      return { verb: v(['运行了', '正在运行', '请求运行', '运行失败'], ['Ran', 'Running', 'Requesting to run', 'Failed to run', 'Interrupted']), subject: cmd, mono: true }
    }
    case 'read':
      return {
        verb: v(['查看了', '正在查看', '请求查看', '没能查看'], ['Read', 'Reading', 'Requesting to read', 'Failed to read', 'Did not finish reading']),
        subject: file ? `${basename(file)}${rangeOf(part)}` : part.title,
        mono: !!file,
      }
    case 'edit': {
      const created = !!part.diffs?.length && part.diffs.every((d) => !d.old_text)
      const extraCount = (part.diffs?.length ?? 0) > 1
      const subject = file
        ? basename(file) + (extraCount ? (en ? ` and ${part.diffs!.length - 1} more` : ` 等 ${part.diffs!.length} 个文件`) : '')
        : part.title
      return created
        ? { verb: v(['新建了', '正在新建', '请求新建', '没能新建'], ['Created', 'Creating', 'Requesting to create', 'Failed to create', 'Did not finish creating']), subject, mono: !!file }
        : { verb: v(['修改了', '正在修改', '请求修改', '没能修改'], ['Edited', 'Editing', 'Requesting to edit', 'Failed to edit', 'Did not finish editing']), subject, mono: !!file }
    }
    case 'delete':
      return {
        verb: v(['删除了', '正在删除', '请求删除', '没能删除'], ['Deleted', 'Deleting', 'Requesting to delete', 'Failed to delete', 'Did not finish deleting']),
        subject: file ? basename(file) : part.title,
        mono: !!file,
      }
    case 'move':
      return {
        verb: v(['移动了', '正在移动', '请求移动', '没能移动'], ['Moved', 'Moving', 'Requesting to move', 'Failed to move', 'Did not finish moving']),
        subject: file ? basename(file) : part.title,
        mono: !!file,
      }
    case 'search':
      return {
        verb: v(['搜索了', '正在搜索', '请求搜索', '搜索失败'], ['Searched', 'Searching', 'Requesting to search', 'Search failed', 'Search interrupted']),
        subject: queryOf(part),
        mono: true,
      }
    case 'fetch':
      return {
        verb: v(['访问了', '正在访问', '请求访问', '没能访问'], ['Fetched', 'Fetching', 'Requesting to fetch', 'Failed to fetch', 'Fetch interrupted']),
        subject: queryOf(part),
        mono: false,
      }
    default:
      return { verb: '', subject: part.title, mono: false }
  }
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
      const c = diffCounts(lineDiff(d.old_text ?? '', d.new_text))
      return { additions: s.additions + c.additions, deletions: s.deletions + c.deletions }
    },
    { additions: 0, deletions: 0 },
  )
  const words = toolWords(part, phase, locale)
  const hasDetail = !!(output || diffs.length || part.locations?.length || (part.kind === 'execute' && commandOf(part)))
  const state = useOpen(phase === 'running' && part.kind === 'execute' && output.length > 0)
  const status = phase === 'running' ? 'running' : phase === 'failed' || phase === 'unfinished' ? 'error' : phase === 'waiting' ? 'pending' : undefined

  const line = (
    <TraceLine status={status}>
      <TraceTitle>
        {words.verb && <>{words.verb} </>}
        <span className={cn(words.mono && 'font-mono text-[0.92em]')}>{words.subject}</span>
      </TraceTitle>
      {diffs.length > 0 && phase === 'done' && (
        <TraceDescription className="tabular-nums">
          <span className="text-success">+{counts.additions}</span> <span className="text-destructive">−{counts.deletions}</span>
        </TraceDescription>
      )}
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
          <ToolDetail part={part} output={output} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {marker}
    </>
  )
}

function ToolDetail({ part, output }: { part: ToolPart; output: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const diffs = part.diffs ?? []
  const command = part.kind === 'execute' ? commandOf(part) : undefined
  // A read's excerpt and a diff name their file in their header: the location line would say it again.
  const excerpt = !command && !!output && !diffs.length && part.kind === 'read'
  const shown = new Set([...diffs.map((d) => d.path), ...(excerpt ? [fileOf(part) ?? ''] : [])])
  const locations = (part.locations ?? []).filter((l) => !shown.has(l.path))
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
            <CodeBlockLine>
              <span className="text-muted-foreground select-none">$ </span>
              {command}
              {tail.text ? `\n${tail.text}` : ''}
            </CodeBlockLine>
          </CodeBlockContent>
          {tail.hidden > 0 && <MoreLines hidden={tail.hidden} where="before" onMore={tail.more} />}
        </CodeBlock>
      )}
      {diffs.map((d, i) => (
        <DiffBlock key={i} path={d.path} oldText={d.old_text ?? ''} newText={d.new_text} />
      ))}
      {!command && output && !diffs.length && (excerpt ? <FileExcerpt part={part} text={output} /> : <OutputBlock text={output} />)}
    </>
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

function OutputBlock({ text }: { text: string }) {
  const tail = useLines(text, 'tail')
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64">
        {tail.text}
      </CodeBlockContent>
      {tail.hidden > 0 && <MoreLines hidden={tail.hidden} where="before" onMore={tail.more} />}
    </CodeBlock>
  )
}

/** What a read returned, highlighted and numbered from where it started (Code Block › Start Line). */
function FileExcerpt({ part, text }: { part: ToolPart; text: string }) {
  const env = useThreadEnv()
  const path = fileOf(part) ?? ''
  const head = useLines(text, 'head')
  const lines = useHighlightedCode(head.text, languageOf(path) || 'text')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal">
          <button type="button" className="truncate hover:underline" onClick={() => env.open({ kind: 'file', path, line: startLineOf(part) })}>
            {path}
          </button>
        </CodeBlockTitle>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers startLine={startLineOf(part) ?? 1} className="max-h-64">
        {lines.map((l, i) => (
          <CodeBlockLine key={i}>{l}</CodeBlockLine>
        ))}
      </CodeBlockContent>
      {head.hidden > 0 && <MoreLines hidden={head.hidden} where="after" onMore={head.more} />}
    </CodeBlock>
  )
}

function computeDiffRows(oldText: string, newText: string) {
  if (!oldText && (newText.startsWith('diff --git') || newText.startsWith('--- ') || newText.includes('\n@@ '))) {
    const parsed = parseUnifiedDiff(newText)
    if (parsed.length > 0) {
      return parsed.flatMap((f) =>
        f.lines
          .filter((l) => l.kind !== 'hunk')
          .map((l) => ({
            kind: l.kind === 'add' ? ('add' as const) : l.kind === 'del' ? ('del' as const) : ('same' as const),
            text: l.text,
          }))
      )
    }
  }
  return lineDiff(oldText, newText)
}

/** ACP/AAP diffs: supports both (oldText, newText) pairs and unified diff patches when oldText is empty. */
function DiffBlock({ path, oldText, newText }: { path: string; oldText: string; newText: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const rows = useMemo(() => computeDiffRows(oldText, newText), [oldText, newText])
  const { additions, deletions } = diffCounts(rows)
  const [limit, setLimit] = useState(PREVIEW)
  const shownRows = rows.length > limit ? rows.slice(0, limit) : rows
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal">
          <button type="button" className="truncate hover:underline" onClick={() => env.open({ kind: 'file', path })}>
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
            {r.text}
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
  const state = useOpen(true)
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
  const state = useOpen(false)
  const [slotTurns, setSlotTurns] = useState<AapTurn[] | null>(null)
  const [slotSummary, setSlotSummary] = useState<string | null>(null)
  const [slotStatus, setSlotStatus] = useState<SubagentPart['status'] | null>(null)
  const [loadedSlotId, setLoadedSlotId] = useState<string | null>(null)
  const loadingSlot =
    !opensInPanel && state.open && Boolean(env.watchSlot || env.getSlot) && loadedSlotId !== part.id && slotTurns === null

  useEffect(() => {
    if (opensInPanel || !state.open || (!env.watchSlot && !env.getSlot)) return
    const abort = new AbortController()
    let alive = true
    const applySnapshot = (snap: SlotSnapshot) => {
      if (snap.kind !== 'timeline') return
      setSlotTurns(sortTurns(snap.turns))
      if (snap.slot.summary) setSlotSummary(snap.slot.summary)
      if (snap.slot.status === 'completed' || snap.slot.status === 'ready') setSlotStatus('completed')
      else if (snap.slot.status === 'failed') setSlotStatus('failed')
      else if (snap.slot.status === 'cancelled') setSlotStatus('cancelled')
      else setSlotStatus('running')
      setLoadedSlotId(part.id)
    }
    ;(async () => {
      try {
        if (env.watchSlot) {
          for await (const ev of env.watchSlot(part.id, abort.signal)) {
            if (!alive || abort.signal.aborted) break
            if (ev.type === 'slot_snapshot') {
              applySnapshot(ev.snapshot)
            } else if (ev.type === 'turn_upsert') {
              setSlotTurns((prev) => upsertTurnInList(prev ?? [], ev.turn))
              setLoadedSlotId(part.id)
            } else if (ev.type === 'item_upsert') {
              setSlotTurns((prev) =>
                (prev ?? []).map((t) =>
                  t.id === ev.turn_id ? { ...t, items: upsertItemInList(t.items, ev.item) } : t
                )
              )
              setLoadedSlotId(part.id)
            }
          }
        } else if (env.getSlot) {
          const snap = await env.getSlot(part.id)
          if (alive) applySnapshot(snap)
        }
      } catch {
        // Ignore cancelled or failed slot watches; loaded state clears below.
      } finally {
        if (alive) setLoadedSlotId(part.id)
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [env, opensInPanel, part.id, state.open])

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
  const { t, locale } = useI18n()
  const who = part.agent_type && part.agent_type !== 'subagent' ? part.agent_type : t('conv.subagentFallback')
  const what = slotSummary || part.description || part.title
  const subVerb =
    locale === 'zh-CN'
      ? running
        ? '正在运行'
        : failed
          ? '没能完成'
          : effectiveStatus === 'cancelled'
            ? '取消了'
            : '运行了'
      : running
        ? 'Running'
        : failed
          ? 'Failed'
          : effectiveStatus === 'cancelled'
            ? 'Cancelled'
            : 'Ran'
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
          <TraceTitle>
            {subVerb} {who}
            {locale === 'zh-CN' ? `：${what}` : `: ${what}`}
          </TraceTitle>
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
          <TraceTitle>
            {subVerb} {who}
            {locale === 'zh-CN' ? `：${what}` : `: ${what}`}
          </TraceTitle>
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
