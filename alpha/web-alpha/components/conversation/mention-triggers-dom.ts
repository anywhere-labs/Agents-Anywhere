// Where the caret is in the mention editor's DOM: the `@query` or `/command` word being typed right before it, and
// replacing that word. Pure DOM helpers; `mention-editor.tsx` owns the editor's state.
import { detectAtTrigger, detectSlashTrigger } from "@/lib/workbench/composer-mentions"

export interface DomAtTrigger {
  query: string
  startNode: Text
  startOffset: number
  endNode: Text
  endOffset: number
}

/** An active `/command` word; `leading`: nothing but whitespace comes before it. */
export type DomSlashTrigger = DomAtTrigger & { leading: boolean }

export function setCaretInNode(node: Node, offset: number) {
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
export function findActiveTriggerInDom(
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
export function findActiveSlashTriggerInDom(root: HTMLElement): DomSlashTrigger | null {
  const trigger = findActiveTriggerInDom(root, detectSlashTrigger)
  if (!trigger) return null
  return { ...trigger, leading: isLeadingPosition(root, trigger.startNode, trigger.startOffset) }
}

/** Replace the `/query` word of `trigger` (also the name characters after the caret) with `/name ` and put the caret after it. */
export function replaceSlashWord(trigger: DomAtTrigger, name: string): void {
  // Also take the rest of the name after the caret ("/co|mpact" → the whole word).
  const after = (trigger.endNode.nodeValue ?? "").slice(trigger.endOffset)
  const tail = /^[\w:.-]*/.exec(after)?.[0].length ?? 0
  const nextIsSpace = /^\s/.test(after.slice(tail))
  const range = document.createRange()
  range.setStart(trigger.startNode, trigger.startOffset)
  range.setEnd(trigger.endNode, trigger.endOffset + tail)
    range.deleteContents()
  const node = document.createTextNode(nextIsSpace ? `/${name}` : `/${name} `)
  range.insertNode(node)
  // With a space already after the word, step over it so typing continues after the command.
  const nextSibling = node.nextSibling
  if (nextIsSpace && nextSibling?.nodeType === Node.TEXT_NODE) setCaretInNode(nextSibling, 1)
  else setCaretInNode(node, node.data.length)
}
