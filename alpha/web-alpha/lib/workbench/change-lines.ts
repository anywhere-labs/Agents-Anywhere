import { PREVIEW_HIGHLIGHT_MAX_LINES } from "./file-preview-utils"
import type { DiffLine } from "./unified-diff"

export type Range = [number, number]
export type CodeLine = {
  index: number
  old?: number
  now?: number
  ranges?: Range[]
} & DiffLine

export type CodeRow = {
  block: number
  left?: CodeLine
  right?: CodeLine
  gap?: number
}

// A bounded token LCS keeps unchanged words between two edits unmarked. Narrow each
// unmatched run to the exact shared prefix/suffix, including changes within a number.
export function wordChanges(a: string, b: string) {
  const left: Range[] = [],
    right: Range[] = []
  function mark(x: number, endX: number, y: number, endY: number) {
    while (x < endX && y < endY && a[x] === b[y]) {
      x++
      y++
    }
    while (endX > x && endY > y && a[endX - 1] === b[endY - 1]) {
      endX--
      endY--
    }
    if (x < endX) left.push([x, endX])
    if (y < endY) right.push([y, endY])
  }
  if (a.length + b.length > 4000 || a === b) return { left, right }
  const words = /[\p{L}\p{N}_$]+|\s+|./gu
  const m = a.match(words) ?? [],
    n = b.match(words) ?? []
  if (m.length * n.length > 4096) {
    mark(0, a.length, 0, b.length)
    return { left, right }
  }
  const width = n.length + 1
  const lengths = new Uint16Array((m.length + 1) * width)
  for (let i = m.length - 1; i >= 0; i--) {
    for (let j = n.length - 1; j >= 0; j--) {
      const k = i * width + j
      lengths[k] = m[i] === n[j] ? 1 + lengths[k + 1 + width] : Math.max(lengths[k + 1], lengths[k + width])
    }
  }
  let i = 0,
    j = 0,
    x = 0,
    y = 0,
    startX = 0,
    startY = 0
  while (i < m.length && j < n.length) {
    const k = i * width + j
    if (m[i] === n[j]) {
      mark(startX, x, startY, y)
      x += m[i++].length
      y += n[j++].length
      startX = x
      startY = y
    } else if (lengths[k + width] >= lengths[k + 1]) x += m[i++].length
    else y += n[j++].length
  }
  mark(startX, a.length, startY, b.length)
  return { left, right }
}

export function codeRows(lines: DiffLine[], split: boolean, fresh: boolean) {
  const rows: CodeRow[] = []
  const starts: number[] = []
  let old = 0,
    now = 0,
    block = -1
  let removed: CodeLine[] = [],
    added: CodeLine[] = []
  function flush() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      const left = removed[i],
        right = added[i]
      if (left && right && lines.length <= PREVIEW_HIGHLIGHT_MAX_LINES) {
        const ranges = wordChanges(left.text, right.text)
        left.ranges = ranges.left
        right.ranges = ranges.right
      }
      if (split) rows.push({ block, left, right })
    }
    if (!split) {
      for (const left of removed) rows.push({ block, left })
      for (const right of added) rows.push({ block, right })
    }
    removed = []
    added = []
  }
  lines.forEach((line, index) => {
    if (line.kind === "hunk") {
      flush()
      block = starts.push(rows.length) - 1
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line.text)
      const previous = now || 1
      old = Number(match?.[1]) || 0
      now = Number(match?.[2]) || 0
      const gap = now - previous
      if (!fresh && (!match || gap > 0 || block > 0)) rows.push({ block, gap: match ? Math.max(0, gap) : 0 })
      return
    }
    if (block < 0) block = starts.push(0) - 1
    const row: CodeLine = { ...line, index }
    if (old && line.kind !== "add") row.old = old++
    if (now && line.kind !== "del") row.now = now++
    if (line.kind === "del") {
      if (added.length) flush()
      removed.push(row)
    } else if (line.kind === "add") added.push(row)
    else {
      flush()
      rows.push({ block, left: split ? row : undefined, right: row })
    }
  })
  flush()
  return { rows, starts }
}
