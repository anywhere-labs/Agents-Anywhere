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
import type { Locale } from '@/lib/i18n'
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
import { TERMINAL_THEMES } from '@/lib/highlighter'
import { isDesktopLocalTarget, openLocalPathContextMenu } from '@/lib/platform/local-file-actions'
import { cn } from '@/lib/utils'
import { resolveDevicePath } from '@/lib/workbench/tree'
import { computeToolDiffRows, diffCounts, isCreatedDiff } from './diff'
import { useThreadEnv } from './env'
import { threadMemory, VirtualChunkList } from './virtual'
import { Markdown, useIsInitialSnapshotMessage } from './markdown'
import { Answered, Confirmation } from './confirmation'
import { argumentsText, basename, duration, commandOf, cwdOf, exitCodeOf, fileOf, languageOf, outputText, queryOf, rangeOf, startLineOf } from './text'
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
            <Answered key={a.request.request_id} request={a.request} by={a.by} byPlatform={a.by_platform} device={a.device} option_id={a.option_id} />
          ))}
        </>
      )
    }
  }
})

// ── Step group (Effi Cloud's StepGroup) ───────────────────────────────────────────────────────────────────────────

const KIND_DONE_ZH: Record<Exclude<StepGroupCategory, 'other'>, [string, string]> = {
  read: ['查看了', '个文件'],
  edit: ['修改了', '处'],
  delete: ['删除了', '个文件'],
  move: ['移动了', '个文件'],
  search: ['搜索了', '次'],
  execute: ['运行了', '条命令'],
  fetch: ['访问了', '次'],
  orchestrate_read: ['查询了', '项状态'],
  orchestrate_write: ['调度了', '次对话'],
  script: ['运行了', '段脚本'],
  mcp: ['调用了', '次工具'],
}

const KIND_DONE_EN: Record<Exclude<StepGroupCategory, 'other'>, [string, string, string]> = {
  read: ['Read', 'file', 'files'],
  edit: ['Edited', 'change', 'changes'],
  delete: ['Deleted', 'file', 'files'],
  move: ['Moved', 'file', 'files'],
  search: ['Searched', 'time', 'times'],
  execute: ['Ran', 'command', 'commands'],
  fetch: ['Fetched', 'time', 'times'],
  orchestrate_read: ['Checked', 'item', 'items'],
  orchestrate_write: ['Ran', 'session action', 'session actions'],
  script: ['Ran', 'script', 'scripts'],
  mcp: ['Used', 'tool', 'tools'],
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
  const en = locale !== 'zh-CN'
  const phrases = [...counts.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      if (en) {
        if (k === 'other') return `Ran ${n} ${n === 1 ? 'action' : 'actions'}`
        const [verb, sing, plur] = KIND_DONE_EN[k]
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
  if (!live && steps.length === 1) return <StepRow step={steps[0]} ctx={ctx} />
  const subagents = steps.filter((s) => s.parts[0].type === 'subagent').length
  const started = new Date(steps[0].created_at).getTime()
  const tools = live ? toolCount(steps) : 0
  const finishedHeader = live
    ? ''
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
            scopeKey={`steps:${steps[0].id}`}
            chunkSize={8}
            threshold={10}
            itemEstimatePx={32}
            initialAnchor="both"
            anchorable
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
      const created = !!part.diffs?.length && part.diffs.every((d) => isCreatedDiff(d.old_text, d.new_text))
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

function scriptCodeOf(part: ToolPart): string | undefined {
  if (!part.input || typeof part.input !== 'object' || Array.isArray(part.input)) return undefined
  const code = (part.input as Record<string, unknown>).code
  return typeof code === 'string' && code.trim() ? code : undefined
}

function compactOutputCounts(output: string, locale: Locale): string {
  const pieces: string[] = []
  const en = locale !== 'zh-CN'
  const trimmed = output.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (Array.isArray(parsed.sessions)) {
        const count = parsed.sessions.length
        const total = typeof parsed.total === 'number' ? parsed.total : count
        pieces.push(total > count ? `${count}/${total}` : en ? `${count} sessions` : `${count} 条对话`)
      } else if (Array.isArray(parsed.turns)) {
        const n = parsed.turns.length
        const more = parsed.has_more === true ? '+' : ''
        pieces.push(en ? `${n}${more} turns` : `${n}${more} 轮`)
      } else if (Array.isArray(parsed.devices)) {
        const n = parsed.devices.length
        pieces.push(en ? `${n} devices` : `${n} 台设备`)
      } else if (Array.isArray(parsed.agents)) {
        const n = parsed.agents.length
        pieces.push(en ? `${n} agents` : `${n} 个 Agent`)
      } else if (Array.isArray(parsed.projects)) {
        const n = parsed.projects.length
        pieces.push(en ? `${n} projects` : `${n} 个项目`)
      }
      if (parsed.truncated === true) {
        pieces.push(en ? 'trimmed' : '已裁剪')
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
  const hasParams = Boolean(argumentsText(part))
  const hasDetail = !!(output || diffs.length || part.locations?.length || hasParams || (part.kind === 'execute' && commandOf(part)))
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
          <ToolDetail part={part} output={output} rawToolName={natural?.rawToolName} />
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

function ToolDetail({ part, output, rawToolName }: { part: ToolPart; output: string; rawToolName?: string }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const diffs = part.diffs ?? []
  const todoEntries = useMemo(() => parseTodoStepsFromTool(part), [part])
  const hasTodoEntries = Boolean(todoEntries && todoEntries.length > 0)
  const command = part.kind === 'execute' ? commandOf(part) : undefined
  const scriptCode = !command ? scriptCodeOf(part) : undefined
  // A read's excerpt and a diff name their file in their header: the location line would say it again.
  const excerpt = !command && !scriptCode && !!output && !diffs.length && part.kind === 'read' && Boolean(fileOf(part))
  const shown = new Set([...diffs.map((d) => d.path), ...(excerpt ? [fileOf(part) ?? ''] : [])])
  const locations = (part.locations ?? []).filter((l) => !shown.has(l.path))
  const showParamsBlock = !hasTodoEntries && !command && !diffs.length && !excerpt && !scriptCode && Boolean(argumentsText(part))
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
      {!command && output && !diffs.length && !hideTrivialTodoOutput && (excerpt ? <FileExcerpt part={part} text={output} /> : <OutputBlock text={output} />)}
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
  const head = useLines(text, 'head')
  const lines = useHighlightedCode(head.text, languageOf(path) || 'text')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal">
          <button
            type="button"
            className="truncate hover:underline"
            onClick={() => env.open({ kind: 'file', path, line: startLineOf(part) })}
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
                    onSelect: () => env.open({ kind: 'file', path, line: startLineOf(part) }),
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
      <CodeBlockContent lineNumbers startLine={startLineOf(part) ?? 1} className="max-h-64">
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
  const shownRows = rows.length > limit ? rows.slice(0, limit) : rows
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
