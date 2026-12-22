"use client"

// Structured inline-pill contentEditable editor for the composer.
// Keeps the editable DOM imperatively synchronized (React never renders children inside the contentEditable
// surface) so browser editing, CJK IME composition, undo/redo, and atomic pill deletion never conflict with
// React reconciliation.
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type * as React from "react"

import { AGENT_MARKS, type AgentMark } from "@/components/workbench/agent-marks"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import {
  detectAtTrigger,
  detectSlashTrigger,
  hasComposerContent,
  mentionTooltip,
  normalizeSegments,
  segmentsEqual,
  type ComposerMention,
  type ComposerSegment,
} from "@/lib/workbench/composer-mentions"

const SVG_NS = "http://www.w3.org/2000/svg"
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export interface ActiveAtTrigger {
  query: string
}

export interface ActiveSlashTrigger {
  /** Typed after the `/`, possibly empty. */
  query: string
  /** Nothing but whitespace comes before the `/`: the message itself starts with this command. */
  leading: boolean
}

export interface MentionEditorHandle {
  focus: () => void
  focusEnd: () => void
  /** Replace the active `@query` (or saved trigger / end) with a mention pill and restore caret cleanly. */
  replaceActiveTrigger: (mention: ComposerMention) => void
  /** Insert `@` at the current caret (or end) to trigger the mention picker from the `+` menu. */
  insertAtTrigger: () => void
  /** Snapshot the current `@` trigger or caret before opening a modal dialog (e.g. file browser). */
  saveCaretSnapshot: () => void
  /** Replace the active `/query` word (also the name characters after the caret) with `/name ` and keep typing. */
  replaceActiveSlashTrigger: (name: string) => boolean
}

interface DomAtTrigger {
  query: string
  startNode: Text
  startOffset: number
  endNode: Text
  endOffset: number
}

interface SavedInsertionPoint {
  /** Exact DOM range snapshot when focus is about to leave for a modal dialog. */
  range: Range | null
  /** Fallback text offset if the range becomes detached. */
  wasTrigger: boolean
}

function resolveAgentMark(agent: string): AgentMark | undefined {
  const id = agent.toLowerCase()
  if (Object.hasOwn(AGENT_MARKS, id)) return AGENT_MARKS[id]
  if (id.startsWith("claude")) return AGENT_MARKS.claude
  if (id.startsWith("codex")) return AGENT_MARKS.codex
  if (id.startsWith("antigravity") || id === "agy") return AGENT_MARKS.antigravity
  if (id.startsWith("dsh") || id === "deepseek" || id === "deepseekharness") return AGENT_MARKS.dsh
  if (id.startsWith("minimax") || id === "mcode") return AGENT_MARKS.minimax
  if (id.startsWith("omp") || id === "oh-my-pi" || id === "ohmypi") return AGENT_MARKS.omp
  if (id.startsWith("workbuddy") || id === "wb") return AGENT_MARKS.workbuddy
  if (id.startsWith("pi-")) return AGENT_MARKS.pi
  return undefined
}

function createSvgIcon(viewBox: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", viewBox)
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("class", className)
  return svg
}

function createLucidePathSvg(paths: readonly string[], className: string): SVGSVGElement {
  const svg = createSvgIcon("0 0 24 24", className)
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path")
    p.setAttribute("d", d)
    svg.appendChild(p)
  }
  return svg
}

function createAgentMarkSvg(agent: string, name: string, className: string): SVGSVGElement {
  const mark = resolveAgentMark(agent)
  if (mark) {
    const svg = createSvgIcon(mark.viewBox, className)
    svg.setAttribute("fill", "currentColor")
    for (const shape of mark.shapes) {
      const p = document.createElementNS(SVG_NS, "path")
      if (typeof shape === "string") {
        p.setAttribute("d", shape)
      } else {
        p.setAttribute("d", shape.d)
        if (shape.evenOdd) p.setAttribute("fill-rule", "evenodd")
        if (shape.opacity !== undefined) p.setAttribute("opacity", String(shape.opacity))
        if (shape.stroke) {
          p.setAttribute("fill", "none")
          p.setAttribute("stroke", "currentColor")
          p.setAttribute("stroke-width", String(shape.stroke))
          p.setAttribute("stroke-linecap", "round")
          p.setAttribute("stroke-linejoin", "round")
        }
      }
      svg.appendChild(p)
    }
    return svg
  }
  const svg = createSvgIcon("0 0 24 24", className)
  const rect = document.createElementNS(SVG_NS, "rect")
  rect.setAttribute("x", "1.5")
  rect.setAttribute("y", "1.5")
  rect.setAttribute("width", "21")
  rect.setAttribute("height", "21")
  rect.setAttribute("rx", "6")
  rect.setAttribute("fill", "none")
  rect.setAttribute("stroke", "currentColor")
  rect.setAttribute("stroke-width", "2")
  svg.appendChild(rect)
  const text = document.createElementNS(SVG_NS, "text")
  text.setAttribute("x", "12")
  text.setAttribute("y", "16.6")
  text.setAttribute("text-anchor", "middle")
  text.setAttribute("font-size", "13")
  text.setAttribute("font-weight", "600")
  text.setAttribute("fill", "currentColor")
  text.textContent = (name || agent).trim().charAt(0).toUpperCase() || "?"
  svg.appendChild(text)
  return svg
}

const FOLDER_PATHS = [
  "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
]
const FILE_TEXT_PATHS = [
  "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
  "M14 2v4a2 2 0 0 0 2 2h4",
  "M10 9H8",
  "M16 13H8",
  "M16 17H8",
]
const LOCK_PATHS = [
  "M7 11V7a5 5 0 0 1 10 0v4",
  "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
]
const X_PATHS = ["M18 6 6 18", "m6 6 12 12"]

/** Build an atomic, non-editable inline pill DOM element styled purely with semantic Anywhere UI tokens. */
function createMentionPillElement(
  mention: ComposerMention,
  uid: string,
  removeAriaLabel: string
): HTMLSpanElement {
  const pill = document.createElement("span")
  pill.contentEditable = "false"
  pill.dataset.mentionUid = uid
  pill.dataset.mentionKind = mention.kind
  pill.dataset.mentionKey = mention.key
  pill.dataset.slot = "composer-mention-pill"
  pill.title = mentionTooltip(mention)
  pill.className =
    "mx-0.5 inline-flex max-w-[16rem] items-center gap-1 rounded-md border border-border/75 bg-secondary/75 px-1.5 py-px align-[-0.125em] text-[0.9em] leading-[1.35] font-medium text-foreground select-none transition-colors hover:bg-secondary dark:border-border/60 dark:bg-secondary/65"

  const swatch = resolveDeviceColor(mention.deviceId, mention.deviceColor)
  const iconWrap = document.createElement("span")
  iconWrap.className = "relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
  iconWrap.setAttribute("aria-hidden", "true")

  if (mention.kind === "session") {
    iconWrap.appendChild(createAgentMarkSvg(mention.agent, mention.agentName, "size-3.5 shrink-0 text-foreground/85"))
    const dot = document.createElement("span")
    dot.className = cn(
      "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-secondary",
      swatch.dotClass
    )
    iconWrap.appendChild(dot)
  } else if (mention.kind === "agent") {
    iconWrap.appendChild(createAgentMarkSvg(mention.agentId, mention.agentName, "size-3.5 shrink-0 text-foreground/85"))
    const dot = document.createElement("span")
    dot.className = cn(
      "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-secondary",
      swatch.dotClass
    )
    iconWrap.appendChild(dot)
  } else if (mention.kind === "project") {
    iconWrap.appendChild(createLucidePathSvg(FOLDER_PATHS, "size-3.5 shrink-0 text-foreground/80"))
    const dot = document.createElement("span")
    dot.className = cn(
      "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-secondary",
      swatch.dotClass
    )
    iconWrap.appendChild(dot)
  } else if (mention.kind === "device") {
    if (mention.deviceEncrypted) {
      iconWrap.appendChild(createLucidePathSvg(LOCK_PATHS, "size-3 shrink-0 text-foreground/80"))
    } else {
      const dot = document.createElement("span")
      dot.className = cn(
        "size-2 rounded-full",
        mention.presence === "offline" ? "bg-muted-foreground/50" : swatch.dotClass
      )
      iconWrap.appendChild(dot)
    }
  } else {
    iconWrap.appendChild(
      createLucidePathSvg(mention.isDir ? FOLDER_PATHS : FILE_TEXT_PATHS, "size-3.5 shrink-0 text-foreground/80")
    )
  }
  pill.appendChild(iconWrap)

  const labelEl = document.createElement("span")
  labelEl.className = "min-w-0 truncate"
  labelEl.textContent = mention.label
  pill.appendChild(labelEl)

  const removeBtn = document.createElement("button")
  removeBtn.type = "button"
  removeBtn.tabIndex = -1
  removeBtn.dataset.mentionRemove = uid
  removeBtn.setAttribute("aria-label", removeAriaLabel)
  removeBtn.className =
    "-mr-0.5 inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/75 transition-colors hover:bg-foreground/10 hover:text-foreground"
  removeBtn.appendChild(createLucidePathSvg(X_PATHS, "size-2.5"))
  pill.appendChild(removeBtn)

  return pill
}

function isMentionPillNode(node: Node | null): node is HTMLSpanElement {
  return Boolean(node && node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).hasAttribute("data-mention-uid"))
}

function isSentinelBr(node: Node | null): boolean {
  return Boolean(
    node &&
      node.nodeType === Node.ELEMENT_NODE &&
      (node as HTMLElement).tagName === "BR" &&
      (node as HTMLElement).hasAttribute("data-aa-sentinel")
  )
}

/** Serialize the live contentEditable DOM tree back into normalized `ComposerSegment[]`. */
function readSegmentsFromDom(
  root: HTMLElement,
  mentionsByUid: ReadonlyMap<string, ComposerMention>
): ComposerSegment[] {
  const out: ComposerSegment[] = []

  const walk = (parent: Node) => {
    const children = parent.childNodes
    for (let i = 0; i < children.length; i++) {
      const node = children[i]!
      if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.nodeValue ?? "").replace(/\u200B/g, "")
        if (text) out.push({ type: "text", text })
        continue
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue
      const el = node as HTMLElement
      const uid = el.getAttribute("data-mention-uid")
      if (uid) {
        const mention = mentionsByUid.get(uid)
        if (mention) out.push({ type: "mention", mention })
        continue
      }
      if (el.tagName === "BR") {
        if (el.hasAttribute("data-aa-sentinel")) continue
        // Browsers often leave a single trailing <br> in an otherwise empty editor or empty block.
        const isOnlyChild = children.length === 1
        if (isOnlyChild && parent === root) continue
        out.push({ type: "text", text: "\n" })
        continue
      }
      if (el.tagName === "DIV" || el.tagName === "P") {
        if (out.length > 0) {
          const prev = out[out.length - 1]
          if (!prev || prev.type !== "text" || !prev.text.endsWith("\n")) {
            out.push({ type: "text", text: "\n" })
          }
        }
        // An empty <div><br></div> represents a single blank line; the newline above already accounts for it.
        if (el.childNodes.length === 1 && el.firstChild?.nodeType === Node.ELEMENT_NODE && (el.firstChild as HTMLElement).tagName === "BR") {
          continue
        }
        walk(el)
        continue
      }
      walk(el)
    }
  }

  walk(root)
  return normalizeSegments(out)
}

function ensureTrailingSentinel(root: HTMLElement) {
  // Remove stale sentinels anywhere inside root first.
  const sentinels = root.querySelectorAll("br[data-aa-sentinel]")
  sentinels.forEach((s) => s.remove())

  // Walk backward skipping empty text nodes that browsers leave after splitting nodes.
  let last: ChildNode | null = root.lastChild
  while (last && last.nodeType === Node.TEXT_NODE && !(last.nodeValue ?? "").length) {
    last = last.previousSibling
  }
  if (last && last.nodeType === Node.TEXT_NODE && (last.nodeValue ?? "").endsWith("\n")) {
    const br = document.createElement("br")
    br.dataset.aaSentinel = "true"
    root.appendChild(br)
  }
}

function setCaretAtEnd(root: HTMLElement) {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  const last = root.lastChild
  if (!last) {
    range.setStart(root, 0)
  } else if (isSentinelBr(last)) {
    const prev = last.previousSibling
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      range.setStart(prev, (prev.nodeValue ?? "").length)
    } else {
      range.setStart(root, Math.max(0, root.childNodes.length - 1))
    }
  } else if (last.nodeType === Node.TEXT_NODE) {
    range.setStart(last, (last.nodeValue ?? "").length)
  } else {
    range.setStartAfter(last)
  }
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
}

function setCaretInNode(node: Node, offset: number) {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  if (node.nodeType === Node.TEXT_NODE) {
    const max = (node.nodeValue ?? "").length
    range.setStart(node, Math.max(0, Math.min(offset, max)))
  } else {
    const max = node.childNodes.length
    range.setStart(node, Math.max(0, Math.min(offset, max)))
  }
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
}

/**
 * Inspect the collapsed selection inside `root` to locate an active `@query` run immediately before the caret.
 * Walks across contiguous sibling `Text` nodes within the same line, stopping at any pill or `<br>` / block break.
 */
function findActiveTriggerInDom(
  root: HTMLElement,
  detect: (lineRun: string) => { start: number; query: string } | null = detectAtTrigger
): DomAtTrigger | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null
  const anchorNode = sel.anchorNode
  if (!anchorNode || !root.contains(anchorNode)) return null
  if (
    anchorNode.nodeType === Node.ELEMENT_NODE &&
    (anchorNode as HTMLElement).closest("[data-mention-uid]")
  ) {
    return null
  }
  if (
    anchorNode.nodeType === Node.TEXT_NODE &&
    anchorNode.parentElement?.closest("[data-mention-uid]")
  ) {
    return null
  }

  // Collect contiguous text nodes ending at the caret.
  const chunks: { node: Text; text: string; lengthInRun: number }[] = []
  let endNode: Text | null = null
  let endOffset = 0

  if (anchorNode.nodeType === Node.TEXT_NODE) {
    const tNode = anchorNode as Text
    const slice = (tNode.nodeValue ?? "").slice(0, sel.anchorOffset)
    endNode = tNode
    endOffset = sel.anchorOffset
    chunks.unshift({ node: tNode, text: slice, lengthInRun: slice.length })
    let prev = tNode.previousSibling
    while (prev && prev.nodeType === Node.TEXT_NODE) {
      const pt = prev as Text
      const val = pt.nodeValue ?? ""
      chunks.unshift({ node: pt, text: val, lengthInRun: val.length })
      prev = prev.previousSibling
    }
  } else if (anchorNode.nodeType === Node.ELEMENT_NODE) {
    const container = anchorNode as HTMLElement
    let idx = sel.anchorOffset - 1
    while (idx >= 0) {
      const child = container.childNodes[idx]
      if (!child || child.nodeType !== Node.TEXT_NODE) break
      const pt = child as Text
      const val = pt.nodeValue ?? ""
      if (!endNode) {
        endNode = pt
        endOffset = val.length
      }
      chunks.unshift({ node: pt, text: val, lengthInRun: val.length })
      idx -= 1
    }
  }

  if (!endNode || chunks.length === 0) return null

  // Combine contiguous text run (stopping after the last newline so multi-line text works cleanly).
  const fullRun = chunks.map((c) => c.text).join("")
  const lastNewline = fullRun.lastIndexOf("\n")
  const lineRun = lastNewline >= 0 ? fullRun.slice(lastNewline + 1) : fullRun
  const lineStartInRun = lastNewline >= 0 ? lastNewline + 1 : 0

  const match = detect(lineRun)
  if (!match) return null

  const targetStartInRun = lineStartInRun + match.start
  let cursor = 0
  for (const chunk of chunks) {
    const nextCursor = cursor + chunk.lengthInRun
    if (targetStartInRun <= nextCursor) {
      return {
        query: match.query,
        startNode: chunk.node,
        startOffset: targetStartInRun - cursor,
        endNode,
        endOffset,
      }
    }
    cursor = nextCursor
  }

  return null
}

/** Only whitespace (no text, no pill) comes before `node`/`offset` in the editor. */
function isLeadingPosition(root: HTMLElement, node: Node, offset: number): boolean {
  const range = document.createRange()
  range.setStart(root, 0)
  range.setEnd(node, offset)
  if (range.toString().trim() !== "") return false
  return !range.cloneContents().querySelector("[data-mention-uid]")
}

/** Locate an active `/query` command word right before the caret (see `detectSlashTrigger`). */
function findActiveSlashTriggerInDom(root: HTMLElement): (DomAtTrigger & { leading: boolean }) | null {
  const trigger = findActiveTriggerInDom(root, detectSlashTrigger)
  if (!trigger) return null
  return { ...trigger, leading: isLeadingPosition(root, trigger.startNode, trigger.startOffset) }
}

/** Find a mention pill immediately before or after a collapsed caret for atomic Backspace / Delete. */
function findAdjacentPill(root: HTMLElement, direction: "before" | "after"): HTMLSpanElement | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null
  const anchorNode = sel.anchorNode
  if (!anchorNode || !root.contains(anchorNode)) return null

  if (direction === "before") {
    if (anchorNode.nodeType === Node.TEXT_NODE) {
      if (sel.anchorOffset > 0) return null
      let prev = anchorNode.previousSibling
      while (prev && prev.nodeType === Node.TEXT_NODE && !(prev.nodeValue ?? "").length) {
        prev = prev.previousSibling
      }
      return isMentionPillNode(prev) ? prev : null
    }
    if (anchorNode.nodeType === Node.ELEMENT_NODE) {
      const container = anchorNode as HTMLElement
      let idx = sel.anchorOffset - 1
      while (idx >= 0) {
        const child = container.childNodes[idx]!
        if (child.nodeType === Node.TEXT_NODE && !(child.nodeValue ?? "").length) {
          idx -= 1
          continue
        }
        return isMentionPillNode(child) ? child : null
      }
    }
    return null
  }

  // direction === "after"
  if (anchorNode.nodeType === Node.TEXT_NODE) {
    const len = (anchorNode.nodeValue ?? "").length
    if (sel.anchorOffset < len) return null
    let next = anchorNode.nextSibling
    while (next && next.nodeType === Node.TEXT_NODE && !(next.nodeValue ?? "").length) {
      next = next.nextSibling
    }
    return isMentionPillNode(next) ? next : null
  }
  if (anchorNode.nodeType === Node.ELEMENT_NODE) {
    const container = anchorNode as HTMLElement
    let idx = sel.anchorOffset
    while (idx < container.childNodes.length) {
      const child = container.childNodes[idx]!
      if (child.nodeType === Node.TEXT_NODE && !(child.nodeValue ?? "").length) {
        idx += 1
        continue
      }
      return isMentionPillNode(child) ? child : null
    }
  }
  return null
}

const ASCII_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/

export interface MentionEditorProps {
  segments: ComposerSegment[]
  onSegmentsChange: (segments: ComposerSegment[]) => void
  onAtTriggerChange: (trigger: ActiveAtTrigger | null) => void
  /** The `/command` word at the caret, anywhere in the message (so several commands can be completed). */
  onSlashTriggerChange?: (trigger: ActiveSlashTrigger | null) => void
  onKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void
  onPasteFiles?: (dataTransfer: DataTransfer) => boolean
  removeMentionLabel: (label: string) => string
  disabled?: boolean
  autoFocus?: boolean
  placeholder?: string
  ariaLabel?: string
  ariaHasPopup?: React.AriaAttributes["aria-haspopup"]
  ariaExpanded?: boolean
  ariaActiveDescendant?: string
  enterKeyHint?: React.HTMLAttributes<HTMLDivElement>["enterKeyHint"]
  className?: string
}

export const MentionEditor = forwardRef<MentionEditorHandle, MentionEditorProps>(function MentionEditor(
  {
    segments,
    onSegmentsChange,
    onAtTriggerChange,
    onSlashTriggerChange,
    onKeyDown,
    onPasteFiles,
    removeMentionLabel,
    disabled = false,
    autoFocus = false,
    placeholder,
    ariaLabel,
    ariaHasPopup,
    ariaExpanded,
    ariaActiveDescendant,
    enterKeyHint,
    className,
  },
  ref
) {
  const editorRef = useRef<HTMLDivElement>(null)
  const mentionsByUidRef = useRef<Map<string, ComposerMention>>(new Map())
  const uidSeqRef = useRef(0)
  const lastDomSegmentsRef = useRef<ComposerSegment[] | null>(null)
  const activeTriggerRef = useRef<DomAtTrigger | null>(null)
  const lastEmittedTriggerQueryRef = useRef<string | null>(null)
  const activeSlashTriggerRef = useRef<(DomAtTrigger & { leading: boolean }) | null>(null)
  const lastEmittedSlashKeyRef = useRef<string | null>(null)
  const savedPointRef = useRef<SavedInsertionPoint | null>(null)
  const composingRef = useRef(false)
  const [composing, setComposing] = useState(false)

  const syncDomFromSegments = useCallback(
    (nextSegments: readonly ComposerSegment[]) => {
      const root = editorRef.current
      if (!root) return
      const nextMap = new Map<string, ComposerMention>()
      const frag = document.createDocumentFragment()
      const normalized = normalizeSegments(nextSegments)

      for (let i = 0; i < normalized.length; i++) {
        const seg = normalized[i]!
        if (seg.type === "text") {
          frag.appendChild(document.createTextNode(seg.text))
        } else {
          // Ensure an editable text node sits before a leading pill or between adjacent pills for smooth caret placement.
          const prev = normalized[i - 1]
          if (!prev || prev.type === "mention") {
            frag.appendChild(document.createTextNode(""))
          }
          uidSeqRef.current += 1
          const uid = `m_${uidSeqRef.current}`
          nextMap.set(uid, seg.mention)
          frag.appendChild(createMentionPillElement(seg.mention, uid, removeMentionLabel(seg.mention.label)))
          if (i === normalized.length - 1) {
            frag.appendChild(document.createTextNode(""))
          }
        }
      }

      mentionsByUidRef.current = nextMap
      root.replaceChildren(frag)
      ensureTrailingSentinel(root)
      lastDomSegmentsRef.current = normalized
    },
    [removeMentionLabel]
  )

  const emitAtTrigger = useCallback(
    (next: DomAtTrigger | null, force = false) => {
      activeTriggerRef.current = next
      const nextQuery = next ? next.query : null
      if (!force && lastEmittedTriggerQueryRef.current === nextQuery) return
      lastEmittedTriggerQueryRef.current = nextQuery
      onAtTriggerChange(next ? { query: next.query } : null)
    },
    [onAtTriggerChange]
  )

  const emitSlashTrigger = useCallback(
    (next: (DomAtTrigger & { leading: boolean }) | null) => {
      activeSlashTriggerRef.current = next
      const key = next ? `${next.leading ? "^" : "~"}${next.query}` : null
      if (lastEmittedSlashKeyRef.current === key) return
      lastEmittedSlashKeyRef.current = key
      onSlashTriggerChange?.(next ? { query: next.query, leading: next.leading } : null)
    },
    [onSlashTriggerChange]
  )

  const refreshTriggerFromDom = useCallback(() => {
    const root = editorRef.current
    if (!root || composingRef.current) return
    emitAtTrigger(findActiveTriggerInDom(root))
    emitSlashTrigger(findActiveSlashTriggerInDom(root))
  }, [emitAtTrigger, emitSlashTrigger])

  const emitDomState = useCallback(
    (recomputeTrigger = true) => {
      const root = editorRef.current
      if (!root) return
      ensureTrailingSentinel(root)
      const next = readSegmentsFromDom(root, mentionsByUidRef.current)
      lastDomSegmentsRef.current = next
      onSegmentsChange(next)
      if (recomputeTrigger) {
        refreshTriggerFromDom()
      }
    },
    [onSegmentsChange, refreshTriggerFromDom]
  )

  // Synchronize external segment changes (draft switches, inject, command completion, submit clear) into DOM.
  useIsomorphicLayoutEffect(() => {
    const normalized = normalizeSegments(segments)
    if (lastDomSegmentsRef.current && segmentsEqual(normalized, lastDomSegmentsRef.current)) {
      return
    }
    syncDomFromSegments(normalized)
    emitAtTrigger(null)
    emitSlashTrigger(null)
  }, [segments, syncDomFromSegments, emitAtTrigger, emitSlashTrigger])

  useEffect(() => {
    if (!autoFocus || disabled) return
    const frame = requestAnimationFrame(() => {
      const root = editorRef.current
      if (!root) return
      root.focus()
      setCaretAtEnd(root)
    })
    return () => cancelAnimationFrame(frame)
  }, [autoFocus, disabled])

  const insertPillReplacingRange = useCallback(
    (range: Range | null, mention: ComposerMention) => {
      const root = editorRef.current
      if (!root || disabled) return

      uidSeqRef.current += 1
      const uid = `m_${uidSeqRef.current}`
      mentionsByUidRef.current.set(uid, mention)
      const pill = createMentionPillElement(mention, uid, removeMentionLabel(mention.label))

      root.focus()
      let targetRange = range
      if (targetRange && !root.contains(targetRange.commonAncestorContainer)) {
        targetRange = null
      }

      if (!targetRange) {
        const sel = window.getSelection()
        if (sel && sel.rangeCount > 0 && root.contains(sel.anchorNode)) {
          targetRange = sel.getRangeAt(0).cloneRange()
        } else {
          targetRange = document.createRange()
          const last = root.lastChild
          if (last && isSentinelBr(last)) {
            targetRange.setStartBefore(last)
          } else {
            targetRange.selectNodeContents(root)
            targetRange.collapse(false)
          }
        }
      }

      // If caret happens to be inside an existing pill, jump right after it.
      const ancestorEl =
        targetRange.startContainer.nodeType === Node.ELEMENT_NODE
          ? (targetRange.startContainer as HTMLElement)
          : targetRange.startContainer.parentElement
      const insidePill = ancestorEl?.closest("[data-mention-uid]")
      if (insidePill) {
        targetRange.setStartAfter(insidePill)
        targetRange.collapse(true)
      }

      targetRange.deleteContents()

      // Check whether the character immediately following the insertion point is already whitespace.
      let nextCharIsWhitespace = false
      if (targetRange.endContainer.nodeType === Node.TEXT_NODE) {
        const after = (targetRange.endContainer.nodeValue ?? "").slice(targetRange.endOffset)
        nextCharIsWhitespace = /^\s/.test(after)
      } else if (targetRange.endContainer.nodeType === Node.ELEMENT_NODE) {
        const nextNode = targetRange.endContainer.childNodes[targetRange.endOffset]
        if (nextNode && nextNode.nodeType === Node.TEXT_NODE) {
          nextCharIsWhitespace = /^\s/.test(nextNode.nodeValue ?? "")
        }
      }

      const trailingSpace = document.createTextNode(nextCharIsWhitespace ? "" : " ")
      const frag = document.createDocumentFragment()
      frag.appendChild(pill)
      frag.appendChild(trailingSpace)
      targetRange.insertNode(frag)

      // Move caret right after the trailing space so user can keep typing seamlessly.
      setCaretInNode(trailingSpace, trailingSpace.data.length)
      savedPointRef.current = null
      emitAtTrigger(null)
      emitDomState(false)
    },
    [disabled, emitAtTrigger, emitDomState, removeMentionLabel]
  )

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        editorRef.current?.focus()
      },
      focusEnd: () => {
        const root = editorRef.current
        if (!root) return
        root.focus()
        setCaretAtEnd(root)
      },
      saveCaretSnapshot: () => {
        const root = editorRef.current
        if (!root) return
        const trigger = activeTriggerRef.current ?? findActiveTriggerInDom(root)
        if (trigger && root.contains(trigger.startNode) && root.contains(trigger.endNode)) {
          const range = document.createRange()
          range.setStart(trigger.startNode, trigger.startOffset)
          range.setEnd(trigger.endNode, trigger.endOffset)
          savedPointRef.current = { range, wasTrigger: true }
          return
        }
        const sel = window.getSelection()
        if (sel && sel.rangeCount > 0 && root.contains(sel.anchorNode)) {
          savedPointRef.current = { range: sel.getRangeAt(0).cloneRange(), wasTrigger: false }
          return
        }
        savedPointRef.current = { range: null, wasTrigger: false }
      },
      replaceActiveSlashTrigger: (name: string) => {
        const root = editorRef.current
        if (!root || disabled) return false
        const trigger = activeSlashTriggerRef.current ?? findActiveSlashTriggerInDom(root)
        if (!trigger || !root.contains(trigger.startNode) || !root.contains(trigger.endNode)) return false
        // Also take the rest of the name after the caret ("/co|mpact" → the whole word).
        const after = (trigger.endNode.nodeValue ?? "").slice(trigger.endOffset)
        const tail = /^[\w:.-]*/.exec(after)?.[0].length ?? 0
        const nextIsSpace = /^\s/.test(after.slice(tail))
        const range = document.createRange()
        range.setStart(trigger.startNode, trigger.startOffset)
        range.setEnd(trigger.endNode, trigger.endOffset + tail)
        root.focus()
        range.deleteContents()
        const node = document.createTextNode(nextIsSpace ? `/${name}` : `/${name} `)
        range.insertNode(node)
        // With a space already after the word, step over it so typing continues after the command.
        const nextSibling = node.nextSibling
        if (nextIsSpace && nextSibling?.nodeType === Node.TEXT_NODE) setCaretInNode(nextSibling, 1)
        else setCaretInNode(node, node.data.length)
        emitSlashTrigger(null)
        emitDomState(false)
        return true
      },
      replaceActiveTrigger: (mention: ComposerMention) => {
        const root = editorRef.current
        if (!root || disabled) return
        const trigger = activeTriggerRef.current ?? findActiveTriggerInDom(root)
        if (trigger && root.contains(trigger.startNode) && root.contains(trigger.endNode)) {
          const range = document.createRange()
          range.setStart(trigger.startNode, trigger.startOffset)
          range.setEnd(trigger.endNode, trigger.endOffset)
          insertPillReplacingRange(range, mention)
          return
        }
        if (savedPointRef.current?.range && root.contains(savedPointRef.current.range.commonAncestorContainer)) {
          insertPillReplacingRange(savedPointRef.current.range, mention)
          return
        }
        insertPillReplacingRange(null, mention)
      },
      insertAtTrigger: () => {
        const root = editorRef.current
        if (!root || disabled) return
        root.focus()
        const existing = findActiveTriggerInDom(root)
        if (existing) {
          emitAtTrigger(existing, true)
          return
        }
        const sel = window.getSelection()
        let range: Range
        if (sel && sel.rangeCount > 0 && root.contains(sel.anchorNode)) {
          range = sel.getRangeAt(0).cloneRange()
        } else {
          setCaretAtEnd(root)
          const fresh = window.getSelection()
          if (fresh && fresh.rangeCount > 0) {
            range = fresh.getRangeAt(0).cloneRange()
          } else {
            range = document.createRange()
            range.selectNodeContents(root)
            range.collapse(false)
          }
        }
        // Prefix with a space if immediately after an ASCII email-local char so `@` always opens the picker.
        let needLeadingSpace = false
        if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset > 0) {
          const prevChar = (range.startContainer.nodeValue ?? "")[range.startOffset - 1] ?? ""
          needLeadingSpace = ASCII_EMAIL_LOCAL_CHAR.test(prevChar)
        }
        range.deleteContents()
        const node = document.createTextNode(needLeadingSpace ? " @" : "@")
        range.insertNode(node)
        setCaretInNode(node, node.data.length)
        emitDomState(true)
      },
    }),
    [disabled, emitAtTrigger, emitDomState, emitSlashTrigger, insertPillReplacingRange]
  )

  const insertPlainTextAtSelection = useCallback(
    (rawText: string) => {
      const root = editorRef.current
      if (!root || disabled) return
      const text = rawText.replace(/\r\n?/g, "\n")
      const sel = window.getSelection()
      let range: Range
      if (sel && sel.rangeCount > 0 && root.contains(sel.anchorNode)) {
        range = sel.getRangeAt(0)
      } else {
        setCaretAtEnd(root)
        const fresh = window.getSelection()
        if (!fresh || fresh.rangeCount === 0) return
        range = fresh.getRangeAt(0)
      }
      if (!range.collapsed) {
        range.deleteContents()
      }
      if (range.startContainer.nodeType === Node.TEXT_NODE) {
        const tNode = range.startContainer as Text
        const offset = range.startOffset
        tNode.insertData(offset, text)
        setCaretInNode(tNode, offset + text.length)
      } else {
        const textNode = document.createTextNode(text)
        range.insertNode(textNode)
        setCaretInNode(textNode, textNode.data.length)
      }
      emitDomState(true)
    },
    [disabled, emitDomState]
  )

  const removePillNode = useCallback(
    (pill: HTMLSpanElement) => {
      const root = editorRef.current
      if (!root || disabled) return
      const uid = pill.getAttribute("data-mention-uid")
      const parent = pill.parentNode
      if (!parent) return

      // Remember caret placement right where the pill was.
      const prev = pill.previousSibling
      const next = pill.nextSibling
      pill.remove()
      if (uid) mentionsByUidRef.current.delete(uid)

      root.focus()
      if (prev && prev.nodeType === Node.TEXT_NODE) {
        setCaretInNode(prev, (prev.nodeValue ?? "").length)
      } else if (next && next.nodeType === Node.TEXT_NODE) {
        setCaretInNode(next, 0)
      } else {
        setCaretAtEnd(root)
      }
      emitDomState(true)
    },
    [disabled, emitDomState]
  )

  const isEmpty = !hasComposerContent(segments) && !composing

  return (
    <div className="relative flex w-full min-w-0 flex-1">
      {isEmpty && placeholder && (
        <div
          aria-hidden="true"
          data-slot="composer-placeholder"
          className="pointer-events-none absolute inset-0 truncate px-4 pt-3.5 pb-1 text-reading leading-relaxed text-muted-foreground select-none pointer-coarse:text-reading"
        >
          {placeholder}
        </div>
      )}
      <div
        ref={editorRef}
        role={ariaExpanded ? "combobox" : "textbox"}
        aria-multiline="true"
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        aria-haspopup={ariaHasPopup}
        aria-expanded={ariaExpanded ? true : undefined}
        aria-autocomplete={ariaExpanded ? "list" : undefined}
        aria-activedescendant={ariaExpanded ? ariaActiveDescendant : undefined}
        data-slot="input-group-control"
        data-composer-editor=""
        contentEditable={!disabled}
        enterKeyHint={enterKeyHint}
        suppressContentEditableWarning
        spellCheck
        className={cn(
          "max-h-60 min-h-12 w-full flex-1 overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-4 pt-3.5 pb-1 text-reading leading-relaxed text-foreground outline-none pointer-coarse:text-reading",
          disabled && "cursor-not-allowed opacity-50",
          className
        )}
        onCompositionStart={() => {
          composingRef.current = true
          setComposing(true)
        }}
        onCompositionEnd={() => {
          composingRef.current = false
          setComposing(false)
          emitDomState(true)
        }}
        onInput={() => {
          if (composingRef.current) return
          emitDomState(true)
        }}
        onKeyUp={(e) => {
          if (composingRef.current) return
          // Do not re-evaluate the `@` trigger when releasing menu navigation, confirm, dismiss, or modifier keys.
          if (
            e.key === "ArrowUp" ||
            e.key === "ArrowDown" ||
            e.key === "Enter" ||
            e.key === "Tab" ||
            e.key === "Escape" ||
            e.key === "Shift" ||
            e.key === "Control" ||
            e.key === "Alt" ||
            e.key === "Meta"
          ) {
            return
          }
          refreshTriggerFromDom()
        }}
        onMouseDown={(e) => {
          const target = e.target as HTMLElement | null
          if (target?.closest("[data-mention-remove]")) {
            // Keep focus inside the editor when clicking the pill's inline × button.
            e.preventDefault()
          }
        }}
        onClick={(e) => {
          const target = e.target as HTMLElement | null
          const removeBtn = target?.closest<HTMLElement>("[data-mention-remove]")
          if (removeBtn) {
            e.preventDefault()
            const pill = removeBtn.closest<HTMLSpanElement>("[data-mention-uid]")
            if (pill) removePillNode(pill)
            return
          }
          if (!composingRef.current) {
            refreshTriggerFromDom()
          }
        }}
        onPaste={(e) => {
          if (disabled) return
          if (onPasteFiles && onPasteFiles(e.clipboardData)) {
            e.preventDefault()
            return
          }
          e.preventDefault()
          const plain = e.clipboardData.getData("text/plain")
          if (plain) insertPlainTextAtSelection(plain)
        }}
        onKeyDown={(e) => {
          if (disabled) return
          // Safari ends composition before the confirming Enter keydown (keyCode 229).
          if (isImeComposing(e) || composingRef.current) return

          // Delegate menu / submit / Escape shortcuts to Composer first.
          onKeyDown?.(e)
          if (e.defaultPrevented) return

          // Shift+Enter inserts a clean `\n` instead of browser-specific <div>/<p> wrappers.
          if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault()
            insertPlainTextAtSelection("\n")
            return
          }

          // Atomic deletion of inline mention pills on Backspace / Delete.
          if (e.key === "Backspace" && editorRef.current) {
            const pill = findAdjacentPill(editorRef.current, "before")
            if (pill) {
              e.preventDefault()
              removePillNode(pill)
              return
            }
          }
          if (e.key === "Delete" && editorRef.current) {
            const pill = findAdjacentPill(editorRef.current, "after")
            if (pill) {
              e.preventDefault()
              removePillNode(pill)
              return
            }
          }
        }}
      />
    </div>
  )
})
