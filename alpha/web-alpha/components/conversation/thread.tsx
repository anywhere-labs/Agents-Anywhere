"use client"

// The thread, shared by the web app and the mobile renderer: AI Elements · Chat (Message Scroller items) with Message,
// Bubble, Attachment and the step patterns. Items become turns (turns.ts); each turn is one scroller item, anchored on
// the person's message as Chat says. Who scrolls is the caller's: the web wraps these in Message Scroller, the renderer
// in the document scroller (renderer/document-scroller.tsx). Everything that acts goes out through ThreadEnv.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { ChevronRightIcon, CopyIcon, FileIcon, FileOutputIcon, GitForkIcon, ImageIcon, RefreshCwIcon, Undo2Icon, XIcon } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { AssistantMessage, CompactPart, Control, FilePart, ImagePart, PendingRequest, UserMessage } from '@/lib/types/v3'
import { Attachment, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle, AttachmentTrigger } from '@/components/ui/attachment'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Marker, MarkerContent } from '@/components/ui/marker'
import { Message, MessageContent, MessageFooter, MessageHeader } from '@/components/ui/message'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Trace, TraceLine, TraceTitle } from '@/components/ui/trace'
import { openDesktopContextMenu, selectedPageText } from '@/lib/platform/context-menu'
import { isDesktopLocalTarget, openLocalPathContextMenu } from '@/lib/platform/local-file-actions'
import { blobUrlToBase64, isNativeMobileBridgeActive, nativeImageViewer } from '@/lib/mobile-embed/native-ui'
import { LocalFileOpenButton } from '@/components/workbench/local-file-actions'
import { useDeviceImageRevision } from '@/lib/attachments/previews'
import { cn } from '@/lib/utils'
import { resolveDevicePath, tildePath } from '@/lib/workbench/tree'
import { parseGroupPrompt } from '@/lib/workbench/group-prompt'
import { parseCompiledComposerPrompt } from '@/lib/workbench/composer-mentions'
import type { TimelineState } from '@/lib/timeline/store'
import { useThreadEnv } from './env'
import { InitialSnapshotIdsContext, Markdown, useIsInitialSnapshotMessage } from './markdown'
import { UserMessageContent } from './mention-pill'
import { DetailProvider, StepGroup, type DetailMode, type StepContext } from './steps'
import { formatBytes, formatTokens } from './text'
import { replyText, segmentsOf, TurnCache, userText, type Segment, type TurnData } from './turns'
import { LazyBlock, LazyTurn, ThreadScopeContext, threadMemory, useViewportWidthEpoch } from './virtual'

const EMPTY_STRING_SET = new Set<string>()

/** One scroller item (MessageScrollerItem on the web, a plain block in the document scroller). */
export type ThreadItem = React.ComponentType<{ id: string; anchor: boolean; children: React.ReactNode }>

/**
 * `showQueued`: draw messages waiting in control.queued at the end of the thread (the renderer: native has no queue
 * view yet). The web shows them in a Queue above the composer instead — Message Scroller re-anchors to the first
 * unhandled anchor when an item is swapped for another at the same count, which a queued bubble turning into a turn is.
 */
export function Thread({
  state,
  Item,
  showQueued = true,
  detail = 'normal',
}: {
  state: TimelineState
  Item: ThreadItem
  showQueued?: boolean
  /** 展开程度: how much of a turn's steps starts unfolded. */
  detail?: DetailMode
}) {
  const { t } = useI18n()
  const control = state.control
  // Turns whose items did not change keep their TurnData object, so their memoised components skip the update.
  const [cache] = useState(() => new TurnCache())
  // A message sent while a turn runs waits in control.queued (drawn below); its optimistic copy is not drawn twice.
  const turns = useMemo(() => {
    const queued = new Set(control?.queued.map((q) => q.client_msg_id))
    return cache.build(state.messages, queued.size ? state.outgoing.filter((o) => !queued.has(o.client_msg_id!)) : state.outgoing)
  }, [cache, state.messages, state.outgoing, control?.queued])
  const running = control?.state === 'running'
  // Changes only when a permission request does (rare): every turn re-renders then, never on a streamed push.
  const ctx = useMemo<StepContext>(
    () => ({
      requestsFor: (part, id) => {
        const forThis = (r: PendingRequest) => r.tool_call_id === part.id || r.message_id === id
        // The latest control is the truth: an answer it no longer lists is not shown (no client-side memory of it).
        const answered = (control?.answered ?? []).flatMap((a) => {
          const remembered = state.requests[a.request_id]
          if (remembered) {
            return forThis(remembered)
              ? [
                  {
                    request: remembered,
                    by: a.by,
                    by_platform: a.by_platform,
                    by_user_id: a.by_user_id,
                    by_user_name: a.by_user_name,
                    device: a.device,
                    option_id: a.option_id,
                  },
                ]
              : []
          }
          // After a page reload, historical answered items are keyed by the tool item ID without an in-memory pending copy.
          if (a.request_id === part.id || a.request_id === id) {
            return [
              {
                request: {
                  request_id: a.request_id,
                  message_id: id,
                  tool_call_id: part.id,
                  title: part.title,
                  options: [],
                },
                by: a.by,
                by_platform: a.by_platform,
                by_user_id: a.by_user_id,
                by_user_name: a.by_user_name,
                device: a.device,
                option_id: a.option_id,
              },
            ]
          }
          return []
        })
        return { pending: control?.pending.find(forThis), answered }
      },
      subagentSteps: new Map(),
    }),
    [control?.pending, control?.answered, state.requests],
  )
  const pendingControl = control?.pending
  const waiting = useMemo(
    () => (pendingControl?.length ? new Set(pendingControl.map((p) => p.message_id)) : EMPTY_STRING_SET),
    [pendingControl],
  )
  const isMobileEmbed =
    typeof document !== 'undefined' && document.documentElement.dataset.mobileEmbed === 'true'
  const rem = typeof document !== 'undefined' ? parseFloat(document.documentElement.style.fontSize) || 16 : 16
  // Measure the initial tail window eagerly so LazyTurn + inner LazyBlocks cache exact 0.01px heights
  // on initial load before off-screen turns dehydrate (eliminating mid-scroll estimate jumps).
  const initialNearTail = isMobileEmbed ? 24 : 20
  const sessionScope = state.session ? `${state.session.device?.id ?? ''}:${state.session.id}` : undefined
  return (
    <ThreadScopeContext.Provider value={sessionScope}>
    <InitialSnapshotIdsContext.Provider value={state.initialMessageIds}>
    <DetailProvider detail={detail}>
    <>
      {turns.map((t, i) => {
        const last = i === turns.length - 1
        const live = last && running
        const pinned = live || (waiting.size > 0 && t.items.some((m) => waiting.has(m.id)))
        const isInitialTail = i >= turns.length - initialNearTail
        // Mount newly prepended older turns eagerly on frame 0 across both Desktop/Web and mobile-embed
        // so `settle()` measures their exact real height in the same layout pass (eliminating blank
        // placeholder flashes and 1-frame-later IntersectionObserver height jumps).
        const isRecentlyPrepended =
          state.recentPrependedBeforeSeq !== undefined &&
          t.firstSeq < state.recentPrependedBeforeSeq
        return (
          <Item key={t.key} id={t.key} anchor={!!t.user}>
            <LazyTurn
              id={t.key}
              firstSeq={t.firstSeq}
              pinned={pinned}
              initiallyNear={isInitialTail || isRecentlyPrepended}
              estimate={threadMemory.heights.get(t.key) ?? estimateHeight(t, rem)}
            >
              <Turn
                turn={t}
                live={live}
                last={last}
                control={last ? control : null}
                ctx={ctx}
                eagerSegments={isRecentlyPrepended}
                eagerInitial={isInitialTail}
              />
            </LazyTurn>
          </Item>
        )
      })}
      {showQueued &&
        control?.queued.map((q) => (
        <Item key={`q-${q.client_msg_id}`} id={`q-${q.client_msg_id}`} anchor={false}>
          <QueuedUserTurn content={q.content} hint={t('conv.queuedHint')} />
        </Item>
      ))}
    </>
    </DetailProvider>
    </InitialSnapshotIdsContext.Provider>
    </ThreadScopeContext.Provider>
  )
}

/** A turn's height before it was ever drawn (rem-based, roughly): replaced by the measured height once drawn. */
function estimateHeight(t: TurnData, rem: number) {
  let h = t.user ? 6 + (t.user.parts.some((p) => p.type !== 'text') ? 12 : 0) : 0
  let group = false
  for (const m of t.items) {
    const p = m.role === 'assistant' ? m.parts[0] : null
    if (p?.type === 'text') {
      h += 3 + p.text.length / 18
      group = false
    } else if (!group) {
      h += 3
      group = true
    }
  }
  return Math.round((h + 3) * rem)
}

/** Rough pre-measure height for a single segment inside a long multi-segment turn. */
function estimateSegmentHeight(s: Segment, rem: number): number {
  if (s.kind === 'text') return Math.round((3 + Math.min(40, s.text.length / 24)) * rem)
  if (s.kind === 'steps') return Math.round((2.5 + Math.min(16, s.steps.length * 1.8)) * rem)
  if (s.kind === 'steer') {
    const len = userText(s.message).length
    const hasFiles = s.message.parts.some((p) => p.type !== 'text')
    return Math.round((4.5 + Math.min(16, len / 60) + (hasFiles ? 10 : 0)) * rem)
  }
  return Math.round(3 * rem)
}

/**
 * One turn. Memoised: a push changes one turn's TurnData, so only that turn re-renders. `control` is passed to the
 * last turn only (its working line and error).
 */
const Turn = memo(function Turn({
  turn,
  live,
  last,
  control,
  ctx,
  eagerSegments = false,
  eagerInitial = false,
}: {
  turn: TurnData
  live: boolean
  last: boolean
  control: Control | null
  ctx: StepContext
  eagerSegments?: boolean
  eagerInitial?: boolean
}) {
  const showReply = turn.items.length > 0 || live || (last && control?.state === 'error')
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {turn.user && <UserTurn message={turn.user} outgoing={turn.outgoing} />}
      {showReply && (
        <AgentTurn
          turn={turn}
          live={live}
          last={last}
          control={control}
          ctx={ctx}
          eagerSegments={eagerSegments}
          eagerInitial={eagerInitial}
        />
      )}
    </div>
  )
})

// ── The person's message ───────────────────────────────────────────────────────────────────────────────────────────

const MOBILE_USER_FOLD_TRIGGER_LINES = 6
const MOBILE_USER_FOLD_VISIBLE_LINES = 5
const DESKTOP_USER_FOLD_MAX_PX = 256
const DESKTOP_USER_FOLD_TRIGGER_PX = DESKTOP_USER_FOLD_MAX_PX + 16
const USER_SINGLE_LINE_HEIGHT_RATIO = 1.45

/** Exported for unit tests: synchronous frame-0 estimate of whether a user bubble starts as a single-line pill. */
export function estimateUserBubbleSingleLine(displayText: string, isMobileEmbed: boolean): boolean {
  if (!displayText || displayText.includes('\n')) return false
  return displayText.length <= (isMobileEmbed ? 14 : 28)
}

function measureTextElementLineHeight(el: HTMLElement, fallbackFontSize: number): number {
  const style = window.getComputedStyle(el)
  const parsedLH = parseFloat(style.lineHeight)
  const fontSize = parseFloat(style.fontSize) || fallbackFontSize
  return Number.isFinite(parsedLH) && parsedLH > 0 ? parsedLH : fontSize * 1.7
}

function QueuedUserTurn({ content, hint }: { content: string; hint: string }) {
  const { mentionOrigin } = useThreadEnv()
  const parsedMentions = useMemo(() => parseCompiledComposerPrompt(content, mentionOrigin), [content, mentionOrigin])
  const displayText = parsedMentions ? parsedMentions.displayText : content
  const isMobileEmbed =
    typeof document !== 'undefined' && document.documentElement.dataset.mobileEmbed === 'true'
  const hasExplicitNewline = displayText.includes('\n')
  const [singleLine, setSingleLine] = useState<boolean>(() =>
    estimateUserBubbleSingleLine(displayText, isMobileEmbed)
  )
  const textRef = useRef<HTMLDivElement | null>(null)
  const viewportWidthEpoch = useViewportWidthEpoch()

  useLayoutEffect(() => {
    if (!displayText || hasExplicitNewline) return
    const el = textRef.current
    if (!el) return
    const measure = () => {
      const lh = measureTextElementLineHeight(el, isMobileEmbed ? 16 : 15)
      const next = el.getBoundingClientRect().height <= lh * USER_SINGLE_LINE_HEIGHT_RATIO
      setSingleLine((prev) => (prev === next ? prev : next))
    }
    measure()
    if (isMobileEmbed || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [displayText, hasExplicitNewline, isMobileEmbed, viewportWidthEpoch])

  const isSingleLine = !hasExplicitNewline && singleLine

  return (
    <Message align="end">
      <MessageContent>
        <MessageHeader className="justify-end">{hint}</MessageHeader>
        <Bubble align="end" variant="outline">
          <BubbleContent
            data-user-bubble-shape={isSingleLine ? 'pill' : 'multiline'}
            className={cn(
              'px-4.5 py-2.5 text-reading whitespace-pre-wrap text-muted-foreground',
              isSingleLine ? 'rounded-full' : 'rounded-3xl'
            )}
          >
            <div ref={textRef}>
              <UserMessageContent text={content} parsed={parsedMentions} />
            </div>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  )
}

function UserTurn({
  message,
  outgoing,
  steer = false,
}: {
  message: UserMessage
  outgoing?: boolean
  steer?: boolean
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const text = userText(message)
  const group = useMemo(() => parseGroupPrompt(text), [text])
  const parsedMentions = useMemo(() => parseCompiledComposerPrompt(text, env.mentionOrigin), [text, env.mentionOrigin])
  const displayText = parsedMentions ? parsedMentions.displayText : text
  const isMobileEmbed =
    typeof document !== 'undefined' && document.documentElement.dataset.mobileEmbed === 'true'
  const hasExplicitNewline = displayText.includes('\n')
  // Desktop keeps character/newline heuristic AND measures rendered height so wrapped CJK / narrow-pane
  // messages exceeding max-h-64 (256px) fold cleanly too; mobile embed measures exact rendered lines
  // (> 6 rendered lines folds cleanly to 5 visible lines so long prompts never swallow the screen).
  const foldCacheKey = message.id
  const desktopHeuristicLong = !isMobileEmbed && (displayText.length > 900 || displayText.split('\n').length > 14)
  const [desktopMeasuredLong, setDesktopMeasuredLong] = useState<boolean>(() => {
    if (isMobileEmbed) return false
    return threadMemory.userFold.get(foldCacheKey)?.long ?? false
  })
  // Short messages (<= 100 chars and <= 4 explicit newlines) cannot wrap past 6 lines on any phone/tablet;
  // skipping DOM measurement & ResizeObserver eliminates forced synchronous layouts while scrolling.
  const newlineCount = isMobileEmbed ? displayText.split('\n').length - 1 : 0
  const mayNeedMobileFold = isMobileEmbed && (displayText.length > 100 || newlineCount >= 4)
  // Start clearly-long user prompts pre-collapsed on frame 0 (mirroring desktop's `desktopHeuristicLong`)
  // so prepending an older turn with a huge prompt never spikes `scrollHeight` by +5,000px on frame 0 and
  // collapses a frame later (which otherwise makes the browser clamp `scrollTop` straight to the bottom).
  const mobileHeuristicLong =
    mayNeedMobileFold && (displayText.length > 260 || newlineCount >= MOBILE_USER_FOLD_TRIGGER_LINES)
  const [mobileFoldMetrics, setMobileFoldMetrics] = useState<{ long: boolean; collapsedMaxPx: number }>(() => {
    if (!mayNeedMobileFold) return { long: false, collapsedMaxPx: 145 }
    return threadMemory.userFold.get(foldCacheKey) ?? { long: mobileHeuristicLong, collapsedMaxPx: 145 }
  })
  const [singleLine, setSingleLine] = useState<boolean>(() => {
    if (hasExplicitNewline) return false
    const cached = threadMemory.userSingleLine.get(foldCacheKey)
    if (cached !== undefined) return cached
    return estimateUserBubbleSingleLine(displayText, isMobileEmbed)
  })
  const textMeasureRef = useRef<HTMLDivElement | null>(null)
  const viewportWidthEpoch = useViewportWidthEpoch()
  const userExpandKey = `user-expand:${foldCacheKey}`
  // Persist manual expand/collapse across LazyTurn virtual unmounts so scrolling back up to an
  // expanded long prompt remounts at its exact expanded height instead of snapping back collapsed.
  const [expanded, setExpandedState] = useState<boolean>(() => threadMemory.opened.get(userExpandKey) ?? false)
  const setExpanded = (updater: boolean | ((prev: boolean) => boolean)) => {
    setExpandedState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      threadMemory.setOpened(userExpandKey, next)
      return next
    })
  }
  const expandedRef = useRef(expanded)
  useLayoutEffect(() => { expandedRef.current = expanded }, [expanded])

  useLayoutEffect(() => {
    const el = textMeasureRef.current
    if (!text || !el) return
    // The group notice owns its disclosure. Never apply the long-message clamp to it,
    // even if the same DOM node previously displayed a folded plain message.
    if (group) {
      el.style.maxHeight = ''
      el.style.overflow = ''
      return
    }
    const needsMobileSingleLineCheck =
      isMobileEmbed && !hasExplicitNewline && !threadMemory.userSingleLine.has(foldCacheKey)
    if (isMobileEmbed && !mayNeedMobileFold && !needsMobileSingleLineCheck) return
    const measure = () => {
      const lineHeight = measureTextElementLineHeight(el, isMobileEmbed ? 17 : 15)
      if (!hasExplicitNewline) {
        const nextSingleLine = el.getBoundingClientRect().height <= lineHeight * USER_SINGLE_LINE_HEIGHT_RATIO
        threadMemory.setUserSingleLine(foldCacheKey, nextSingleLine)
        setSingleLine((prev) => (prev === nextSingleLine ? prev : nextSingleLine))
      }
      if (isMobileEmbed) {
        if (!mayNeedMobileFold) return
        const isLong = el.scrollHeight > lineHeight * (MOBILE_USER_FOLD_TRIGGER_LINES + 0.35)
        const collapsedMaxPx = Math.ceil(lineHeight * MOBILE_USER_FOLD_VISIBLE_LINES)
        // Child `useLayoutEffect` runs BEFORE parent `EmbedChatView`'s `useLayoutEffect` (`settle()`).
        // Syncing `maxHeight`/`overflow` synchronously on the DOM node guarantees `settle()` reads the
        // exact final folded height on frame 0 even for borderline 6–7 line prompts.
        if (!expandedRef.current) {
          if (isLong) {
            el.style.maxHeight = `${collapsedMaxPx}px`
            el.style.overflow = 'hidden'
          } else {
            el.style.maxHeight = ''
            el.style.overflow = ''
          }
        } else {
          el.style.maxHeight = ''
          el.style.overflow = ''
        }
        const next = { long: isLong, collapsedMaxPx }
        threadMemory.setUserFold(foldCacheKey, next)
        setMobileFoldMetrics((prev) =>
          prev.long === isLong && Math.abs(prev.collapsedMaxPx - collapsedMaxPx) < 1
            ? prev
            : next
        )
      } else {
        const isLong = el.scrollHeight > DESKTOP_USER_FOLD_TRIGGER_PX
        const shouldFoldNow = !expandedRef.current && (desktopHeuristicLong || isLong)
        // Mirror mobile's synchronous DOM clamp so parent `MessageScroller.settle()` sees the exact
        // folded height on frame 0 (no 1-frame uncollapsed -> collapsed snap on wrapped CJK prompts).
        if (shouldFoldNow) {
          el.style.maxHeight = `${DESKTOP_USER_FOLD_MAX_PX}px`
          el.style.overflow = 'hidden'
        } else {
          el.style.maxHeight = ''
          el.style.overflow = ''
        }
        threadMemory.setUserFold(foldCacheKey, { long: isLong, collapsedMaxPx: DESKTOP_USER_FOLD_MAX_PX })
        setDesktopMeasuredLong((prev) => (prev === isLong ? prev : isLong))
      }
    }
    measure()
    if (isMobileEmbed && !mayNeedMobileFold) return
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [desktopHeuristicLong, expanded, foldCacheKey, group, hasExplicitNewline, isMobileEmbed, mayNeedMobileFold, text, viewportWidthEpoch])

  const long = !group && (isMobileEmbed ? mobileFoldMetrics.long : desktopHeuristicLong || desktopMeasuredLong)
  const isSingleLine = !group && !hasExplicitNewline && !long && singleLine
  const fromOtherUser = !outgoing && Boolean(env.isOtherUser?.(message.author, message.author_user_id))
  const align: 'start' | 'end' = fromOtherUser ? 'start' : 'end'
  const authorName =
    !fromOtherUser && !message.author && !message.author_platform && !message.author_user_id && !message.author_name
      ? null
      : env.whoIs
        ? env.whoIs(message.author ?? '', message.author_platform, message.author_user_id, message.author_name)
        : message.author && message.author !== env.me
          ? message.author
          : null
  const headerLabel = steer
    ? authorName
      ? `${authorName} · ${t('conv.steerLabel')}`
      : t('conv.steerLabel')
    : authorName
  const canRewind = !steer && !outgoing && message.rewindable && Boolean(env.rewind)
  const files = message.parts.filter((p): p is ImagePart | FilePart => p.type === 'image' || p.type === 'file')
  return (
    <Message
      align={align}
      className="group/user"
      data-steer={steer ? 'true' : undefined}
      data-collaborator={fromOtherUser ? 'true' : undefined}
    >
      <MessageContent>
        {headerLabel && (
          <MessageHeader className={align === 'end' ? 'justify-end' : 'justify-start'}>
            {headerLabel}
          </MessageHeader>
        )}
        {files.length > 0 && (
          <div
            className={cn(
              'flex max-w-[80%] flex-wrap gap-2',
              align === 'end' ? 'justify-end self-end' : 'justify-start self-start'
            )}
          >
            {files.map((f, i) => (
              <UserAttachment key={i} part={f} />
            ))}
          </div>
        )}
        {text && (
          <Bubble
            align={align}
            variant="muted"
            className={cn(outgoing && 'opacity-70')}
            onContextMenu={(e) => {
              const hasSelection = selectedPageText().length > 0
              openDesktopContextMenu(e, [
                hasSelection
                  ? { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy', role: 'copy' }
                  : null,
                hasSelection ? { type: 'separator' } : null,
                {
                  id: 'copy-message',
                  label: t('contextMenu.copyMessage'),
                  icon: 'copy',
                  onSelect: () => env.copy(displayText),
                },
                canRewind ? { type: 'separator' } : null,
                canRewind
                  ? {
                      id: 'rewind',
                      label: t('conv.rewindBefore'),
                      icon: 'undo',
                      onSelect: () => env.rewind!(message.id, message.files_restorable),
                    }
                  : null,
              ])
            }}
          >
            <BubbleContent
              data-user-bubble-shape={isSingleLine ? 'pill' : 'multiline'}
              className={cn(
                'px-4.5 py-2.5 text-reading whitespace-pre-wrap',
                isSingleLine ? 'rounded-full' : 'rounded-3xl'
              )}
            >
              <div
                ref={textMeasureRef}
                data-user-text-collapsed={!expanded && long ? 'true' : 'false'}
                className={cn(
                  !expanded &&
                    long &&
                    (isMobileEmbed
                      ? 'overflow-hidden [mask-image:linear-gradient(to_bottom,black_68%,transparent)]'
                      : 'max-h-64 overflow-hidden [mask-image:linear-gradient(to_bottom,black_72%,transparent)]')
                )}
                style={
                  !expanded && long && isMobileEmbed
                    ? { maxHeight: `${mobileFoldMetrics.collapsedMaxPx}px` }
                    : undefined
                }
              >
                <UserMessageContent
                  text={text}
                  parsed={parsedMentions}
                  group={group}
                  onOpenMention={env.openMention}
                  canOpenMention={env.canOpenMention}
                />
              </div>
            </BubbleContent>
          </Bubble>
        )}
        {long && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className={cn(
              'px-2 text-xs text-muted-foreground transition-colors hover:text-foreground',
              align === 'end' ? 'self-end' : 'self-start'
            )}
          >
            {expanded ? t('conv.collapse') : t('conv.expandUser', { count: displayText.length })}
          </button>
        )}
        <MessageFooter className="gap-0.5 transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/user:opacity-100 pointer-fine:focus-within:opacity-100">
          {outgoing ? (
            <span className="px-1 py-1.5">{t('conv.sending')}</span>
          ) : (
            <>
              {text && (
                <MessageAction label={t('conv.copy')} onClick={() => env.copy(displayText)}>
                  <CopyIcon />
                </MessageAction>
              )}
              {canRewind && (
                <MessageAction label={t('conv.rewindBefore')} onClick={() => env.rewind!(message.id, message.files_restorable)}>
                  <Undo2Icon />
                </MessageAction>
              )}
            </>
          )}
        </MessageFooter>
      </MessageContent>
    </Message>
  )
}

/** An image attachment's bytes: the host's immediate source (a local thumbnail), else read from the device once. */
function DeviceImage({
  part,
  refreshToken = 0,
  className,
}: {
  part: ImagePart
  refreshToken?: number
  className?: string
}) {
  const env = useThreadEnv()
  const resolvedPath = resolveDevicePath(part.path, env.sessionMeta?.cwd)
  const revRaw = useDeviceImageRevision(part.path)
  const revResolved = useDeviceImageRevision(resolvedPath !== part.path ? resolvedPath : null)
  const effectiveRefresh = refreshToken + (env.imageRefreshEpoch ?? 0) + Math.max(revRaw, revResolved)
  const immediate = env.imageSrc(
    part.path,
    part.mime,
    part.name,
    effectiveRefresh > 0 ? { cacheBust: effectiveRefresh } : undefined
  )
  const requestKey = `${part.path}::${part.mime}::${effectiveRefresh}`
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(null)
  useEffect(() => {
    if (immediate || !env.loadImage) return
    let alive = true
    const key = requestKey
    void env
      .loadImage(part.path, part.mime, refreshToken > 0 ? { force: true } : undefined)
      .then((url) => {
        if (alive) setLoaded({ key, url })
      })
    return () => {
      alive = false
    }
  }, [env, immediate, part.mime, part.path, refreshToken, requestKey])
  const src = immediate || (loaded?.key === requestKey ? loaded.url : null)
  if (!src) return <ImageIcon className="m-auto size-6 text-muted-foreground" />
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={part.name} loading="lazy" className={className} />
}

function UserAttachment({ part }: { part: ImagePart | FilePart }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const [zoomed, setZoomed] = useState(false)
  const [refreshToken, setRefreshToken] = useState(0)
  const resolvedPath = resolveDevicePath(part.path, env.sessionMeta?.cwd)
  const isLocalDesktop = isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice })
  const open = () => {
    env.haptic?.('light')
    env.open({ kind: 'file', path: part.path })
  }
  const triggerRefresh = () => {
    env.haptic?.('light')
    setRefreshToken((n) => n + 1)
  }
  if (part.type === 'image')
    return (
      <>
        <button
          type="button"
          title={part.name}
          aria-label={t('conv.openAttachment', { name: part.name })}
          onClick={() => {
            env.haptic?.('light')
            if (isNativeMobileBridgeActive()) {
              const immediate = env.imageSrc(
                part.path,
                part.mime,
                part.name,
                refreshToken > 0 ? { cacheBust: refreshToken } : undefined
              )
              if (immediate && immediate.startsWith('aa-app://')) {
                // Native host already cached this image in `NativeBlobStore`; skip Base64 round-trip completely.
                nativeImageViewer({ title: part.name, path: resolvedPath })
              } else if (immediate) {
                void blobUrlToBase64(immediate).then((dataBase64) => {
                  nativeImageViewer({
                    title: part.name,
                    path: resolvedPath,
                    ...(dataBase64 ? { dataBase64 } : {}),
                  })
                })
              } else if (env.loadImage) {
                void env.loadImage(part.path, part.mime).then(async (url) => {
                  if (url && url.startsWith('aa-app://')) {
                    nativeImageViewer({ title: part.name, path: resolvedPath })
                    return
                  }
                  const dataBase64 = url ? await blobUrlToBase64(url) : null
                  nativeImageViewer({
                    title: part.name,
                    path: resolvedPath,
                    ...(dataBase64 ? { dataBase64 } : {}),
                  })
                })
              } else {
                nativeImageViewer({ title: part.name, path: resolvedPath })
              }
              return
            }
            setZoomed(true)
          }}
          onContextMenu={(e) =>
            openLocalPathContextMenu(e, {
              path: resolvedPath,
              kind: 'file',
              isLocal: isLocalDesktop,
              t,
              buildEntries: (localEntries) => [
                {
                  id: 'open-attachment',
                  label: t('contextMenu.openFile'),
                  icon: 'file',
                  onSelect: open,
                },
                {
                  id: 'refresh-attachment',
                  label: t('common.refresh'),
                  icon: 'refresh',
                  onSelect: triggerRefresh,
                },
                ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
                { type: 'separator' },
                {
                  id: 'copy-path',
                  label: t('panel.copyPath'),
                  icon: 'copy',
                  onSelect: () => env.copy(part.path),
                },
                {
                  id: 'copy-name',
                  label: t('panel.copyName'),
                  icon: 'copy',
                  onSelect: () => env.copy(part.name),
                },
              ],
            })
          }
          className="flex size-28 overflow-hidden rounded-2xl bg-card focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        >
          <DeviceImage part={part} refreshToken={refreshToken} className="size-full object-cover" />
        </button>
        <Dialog open={zoomed} onOpenChange={setZoomed}>
          <DialogContent
            showCloseButton={false}
            className="flex max-h-[calc(100dvh-2rem)] w-[min(92vw,64rem)] max-w-[min(92vw,64rem)] flex-col gap-2 overflow-hidden p-2 sm:max-w-[min(92vw,64rem)]"
          >
            <DialogTitle className="sr-only">{part.name}</DialogTitle>
            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-[calc(var(--radius-card)-0.5rem)] bg-background/40">
              <DeviceImage
                part={part}
                refreshToken={refreshToken}
                className="block h-auto max-h-[calc(80dvh-3.5rem)] w-auto max-w-full object-contain"
              />
              <DialogClose
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('common.close')}
                    className="absolute top-2 right-2 z-10 rounded-full bg-popover/85 text-foreground shadow-sm ring-1 ring-border/60 backdrop-blur-md hover:bg-popover pointer-coarse:size-10"
                  />
                }
              >
                <XIcon />
              </DialogClose>
            </div>
            <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-1 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">
                {part.name} · {formatBytes(part.size)}
              </span>
              <div className="flex max-w-full shrink items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('common.refresh')}
                  title={t('common.refresh')}
                  onClick={triggerRefresh}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
                {isLocalDesktop && <LocalFileOpenButton path={resolvedPath} variant="ghost" />}
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={open}
                  className="min-w-0 max-w-full shrink sm:max-w-[55%]"
                >
                  <FileIcon className="shrink-0" />
                  <span className="min-w-0 truncate">{part.path.split(/[\\/]/).slice(-2).join('/')}</span>
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </>
    )
  return (
    <Attachment
      className="min-w-44 border-0 bg-card"
      onContextMenu={(e) =>
        openLocalPathContextMenu(e, {
          path: resolvedPath,
          kind: 'file',
          isLocal: isLocalDesktop,
          t,
          buildEntries: (localEntries) => [
            {
              id: 'open-attachment',
              label: t('contextMenu.openFile'),
              icon: 'file',
              onSelect: open,
            },
            ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
            { type: 'separator' },
            {
              id: 'copy-path',
              label: t('panel.copyPath'),
              icon: 'copy',
              onSelect: () => env.copy(part.path),
            },
            {
              id: 'copy-name',
              label: t('panel.copyName'),
              icon: 'copy',
              onSelect: () => env.copy(part.name),
            },
          ],
        })
      }
    >
      <AttachmentMedia>
        <FileIcon />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{part.name}</AttachmentTitle>
        <AttachmentDescription>
          {part.isFileRef && part.size === 0
            ? tildePath(part.path)
            : `${(part.name.split('.').pop() ?? '').toUpperCase()} · ${formatBytes(part.size)}`}
        </AttachmentDescription>
      </AttachmentContent>
      <AttachmentTrigger aria-label={t('conv.openAttachment', { name: part.name })} onClick={open} />
    </Attachment>
  )
}

// ── The agent's reply ──────────────────────────────────────────────────────────────────────────────────────────────

function AgentTurn({
  turn,
  live,
  last,
  control,
  ctx: base,
  eagerSegments = false,
  eagerInitial = false,
}: {
  turn: TurnData
  live: boolean
  last: boolean
  control: Control | null
  ctx: StepContext
  eagerSegments?: boolean
  eagerInitial?: boolean
}) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const segments = useMemo(() => segmentsOf(turn.items, turn.outgoingSteers), [turn.items, turn.outgoingSteers])
  const ctx = useMemo<StepContext>(() => ({ ...base, subagentSteps: turn.sub }), [base, turn.sub])
  const assistant = turn.items.filter((m): m is AssistantMessage => m.role === 'assistant')
  const lastItem = assistant.at(-1)
  const lastSegment = segments.at(-1)
  // Between items (the agent is working, nothing streams yet): one running line, like the patterns' "Thinking" — unless
  // the running step group's own line already says so.
  const idleWhileRunning = live && !assistant.some((m) => !m.done) && !control?.pending.some((p) => p.blocking !== false) && lastSegment?.kind !== 'steps'
  const text = useMemo(() => (live ? '' : replyText(turn.items)), [live, turn.items])
  const error = last && control?.state === 'error' ? (control.error ?? t('conv.turnFailed')) : null
  // How long the turn took, on its last step group once it is done (from its first item to its last).
  const span = !live && assistant.length > 1 ? new Date(lastItem!.created_at).getTime() - new Date(assistant[0].created_at).getTime() : 0
  const turnMs = span >= 1000 ? span : undefined
  const lastGroup = segments.findLast((s) => s.kind === 'steps')
  // The last reply can be asked for again (its prompt resent); a prompt with attachments cannot be resent as text.
  const canRegenerate = Boolean(
    env.regenerate && turn.user?.rewindable && !turn.outgoing && turn.user.parts.every((p) => p.type === 'text'),
  )
  const canExportContext = Boolean(last && env.exportContext)
  return (
    <Message
      onContextMenu={(e) => {
        const hasSelection = selectedPageText().length > 0
        openDesktopContextMenu(e, [
          hasSelection
            ? { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy', role: 'copy' }
            : null,
          hasSelection ? { type: 'separator' } : null,
          !live && text
            ? {
                id: 'copy-reply',
                label: t('contextMenu.copyMessage'),
                icon: 'copy',
                onSelect: () => env.copy(text),
              }
            : null,
          !live && last && canRegenerate
            ? {
                id: 'regenerate',
                label: t('conv.regenerate'),
                icon: 'refresh',
                onSelect: () => env.regenerate!(turn.user!.id),
              }
            : null,
          !live && env.fork && lastItem
            ? {
                id: 'fork',
                label: t('conv.forkHere'),
                icon: 'git-fork',
                onSelect: () => env.fork!(lastItem.id),
              }
            : null,
          !live && canExportContext
            ? {
                id: 'export-context',
                label: t('conv.exportContext'),
                icon: 'file',
                onSelect: () => env.exportContext!(),
              }
            : null,
        ])
      }}
    >
      <MessageContent className="gap-4">
        {segments.map((s, segIdx) => {
          const mountAllSegments = eagerSegments || (eagerInitial && segments.length <= 24)
          let content: React.ReactNode
          let segPinned = false
          let segAnchorable = true
          switch (s.kind) {
            case 'steps': {
              // The plan stays open for the whole turn (it is updated to the end); it does not keep a group running.
              const groupLive = live && (s === lastSegment || s.steps.some((m) => !m.done && m.parts[0].type !== 'plan'))
              segPinned =
                groupLive ||
                s.steps.some(
                  (m) =>
                    !m.done ||
                    (m.parts[0].type === 'tool' && Boolean(ctx.requestsFor(m.parts[0], m.id).pending)) ||
                    (m.parts[0].type === 'subagent' && m.parts[0].status === 'running'),
                )
              // When a step group virtualizes its own chunks (>10 steps), let its chunks serve as leaf scroll anchors.
              segAnchorable = s.steps.length <= 10
              content = (
                <Trace key={s.key}>
                  <StepGroup
                    steps={s.steps}
                    groupKey={s.key}
                    live={groupLive}
                    turnMs={s === lastGroup ? turnMs : undefined}
                    eager={mountAllSegments}
                    ctx={ctx}
                  />
                </Trace>
              )
              break
            }
            case 'text':
              segPinned = !s.message.done
              content = <TextBlock key={s.key} message={s.message} text={s.text} />
              break
            case 'compaction':
              segPinned = (s.message.parts[0] as CompactPart).status === 'running'
              content = <Compaction key={s.key} part={s.message.parts[0] as CompactPart} />
              break
            case 'steer': {
              content = <UserTurn key={s.key} message={s.message} steer outgoing={s.outgoing} />
              break
            }
          }
          const segId = `${turn.key}:seg:${s.key}`
          const virtualizeSegments = segments.length > 6
          const remPx = typeof document !== 'undefined' ? parseFloat(document.documentElement.style.fontSize) || 16 : 16
          return (
            <LazyBlock
              key={segId}
              id={segId}
              virtualize={virtualizeSegments}
              pinned={segPinned || (live && segIdx === segments.length - 1)}
              initiallyNear={mountAllSegments || !virtualizeSegments || segIdx < 2 || segIdx >= segments.length - 3}
              anchorable={segAnchorable}
              estimate={estimateSegmentHeight(s, remPx)}
            >
              {content}
            </LazyBlock>
          )
        })}
        {idleWhileRunning && (
          <Trace>
            <TraceLine status="running">
              <TraceTitle>{t('conv.working')}</TraceTitle>
            </TraceLine>
          </Trace>
        )}
        {lastItem?.interrupted && <p className="text-sm text-muted-foreground">{t('conv.stopped')}</p>}
        {error && (
          <div role="alert">
            <Bubble variant="destructive">
              <BubbleContent>{error}</BubbleContent>
            </Bubble>
          </div>
        )}
        {!live && (text || (last && canRegenerate) || canExportContext) && (
          <MessageFooter className="-ml-1.5 gap-0.5 px-0">
            {text && (
              <MessageAction label={t('conv.copy')} onClick={() => env.copy(text)}>
                <CopyIcon />
              </MessageAction>
            )}
            {last && canRegenerate && (
              <MessageAction label={t('conv.regenerate')} onClick={() => env.regenerate!(turn.user!.id)}>
                <RefreshCwIcon />
              </MessageAction>
            )}
            {env.fork && lastItem && (
              <MessageAction label={t('conv.forkHere')} onClick={() => env.fork!(lastItem.id)}>
                <GitForkIcon />
              </MessageAction>
            )}
            {canExportContext && (
              <MessageAction label={t('conv.exportContext')} onClick={() => env.exportContext!()}>
                <FileOutputIcon />
              </MessageAction>
            )}
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  )
}

/** Streamdown animates the words of each push in (and repairs unterminated Markdown) while the item streams. */
const TextBlock = memo(
  function TextBlock({ message, text }: { message: AssistantMessage; text: string }) {
    const isInitialSnapshot = useIsInitialSnapshotMessage(message.id)
    return (
      <Markdown streaming={!message.done} animate={!isInitialSnapshot}>
        {text}
      </Markdown>
    )
  },
  (a, b) => a.text === b.text && a.message.done === b.message.done && a.message.id === b.message.id,
)

function Compaction({ part }: { part: CompactPart }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const running = part.status === 'running'
  const failed = part.status === 'failed'
  const cancelled = part.status === 'cancelled'
  const saved =
    part.tokens_before && part.tokens_after
      ? ` · ${formatTokens(part.tokens_before)} → ${formatTokens(part.tokens_after)}`
      : part.compacted_tokens
        ? ` · ~${formatTokens(part.compacted_tokens)}`
        : part.tokens_before
          ? ` · ${formatTokens(part.tokens_before)}`
          : ''
  const title = running
    ? t('conv.compacting')
    : failed
      ? t('conv.compactFailed')
      : cancelled
        ? t('conv.stopped')
        : part.compacted_messages
          ? t('conv.compactedMessages', { count: String(part.compacted_messages), saved })
          : t('conv.compacted', { saved })
  if (running || cancelled || !part.summary) {
    return (
      <Marker variant="separator">
        <MarkerContent className={cn(running && 'shimmer', failed && 'text-destructive')}>
          {title}
        </MarkerContent>
      </Marker>
    )
  }
  // The summary written for the compacted part, folded away until asked for: one line, not a wall of text.
  return (
    <div className={cn('rounded-card border', failed ? 'border-destructive/30' : 'border-border')}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'flex min-h-9 w-full items-center gap-2 rounded-card px-3 py-2 text-left text-sm transition-colors hover:bg-surface-hover',
          failed ? 'text-destructive' : 'text-muted-foreground'
        )}
      >
        <ChevronRightIcon className={cn('size-4 shrink-0 transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 text-xs">
          {failed
            ? t(open ? 'conv.compactionErrorHide' : 'conv.compactionErrorShow')
            : t(open ? 'conv.compactionHide' : 'conv.compactionShow')}
        </span>
      </button>
      {open && (
        <div
          className={cn(
            'max-h-80 overflow-y-auto border-t px-3 py-2 text-muted-foreground',
            failed ? 'border-destructive/20' : 'border-border'
          )}
        >
          <Markdown>{part.summary}</Markdown>
        </div>
      )}
    </div>
  )
}

/** Message › Actions: a ghost icon button with its name as the tooltip. */
function MessageAction({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  const env = useThreadEnv()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            onClick={() => {
              env.haptic?.('light')
              onClick()
            }}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

