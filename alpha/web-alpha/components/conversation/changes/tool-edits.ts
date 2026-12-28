import { useMemo } from "react"
import { diffCounts, isUnifiedDiffPatch, lineDiff } from "@/components/conversation/diff"
import type { Message, ToolPart } from "@/lib/types/v3"
import { parseUnifiedDiff, type DiffFile } from "@/lib/workbench/unified-diff"

type Edit = NonNullable<ToolPart["diffs"]>[number] & { title: string }

function inputs(messages: readonly Message[]) {
  const edits: Edit[] = []
  for (const m of messages) {
    if (m.role !== "assistant") continue
    for (const part of m.parts) {
      if (part.type !== "tool") continue
      for (const { path, old_text, new_text } of part.diffs ?? []) {
        edits.push({ path, old_text, new_text, title: part.title })
      }
    }
  }
  return edits
}

/** Compare the ordered tool inputs before parsing patches or computing the LCS.
 * Keep one snapshot per mounted panel, without retaining the rest of its messages. */
function createSelector() {
  let previous: Edit[] = []
  let result: DiffFile[] = []
  return (messages?: readonly Message[]) => {
    const next = messages ? inputs(messages) : []
    if (
      next.length !== previous.length ||
      next.some((edit, i) => {
        const prev = previous[i]
        return (
          prev.path !== edit.path ||
          prev.old_text !== edit.old_text ||
          prev.new_text !== edit.new_text ||
          prev.title !== edit.title
        )
      })
    ) {
      result = mergeEdits(next)
      previous = next
    }
    return result
  }
}

export function useConversationEdits(messages?: readonly Message[]) {
  const select = useMemo(() => createSelector(), [])
  return useMemo(() => select(messages), [messages, select])
}

export function conversationEdits(messages: readonly Message[]): DiffFile[] {
  return mergeEdits(inputs(messages))
}

function mergeEdits(edits: Edit[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>()
  for (const d of edits) {
    if (isUnifiedDiffPatch(d.old_text, d.new_text)) {
      const parsed = parseUnifiedDiff(d.new_text)
      if (parsed.length > 0) {
        for (const pf of parsed) {
          const key = pf.path || d.path
          const file: DiffFile = byPath.get(key) ?? {
            path: key,
            status: pf.status,
            additions: 0,
            deletions: 0,
            lines: [],
          }
          if (pf.from) file.from ??= pf.from
          file.additions += pf.additions
          file.deletions += pf.deletions
          for (const line of pf.lines) file.lines.push(line)
          byPath.set(key, file)
        }
        continue
      }
    }
    const rows = lineDiff(d.old_text ?? "", d.new_text)
    const counts = diffCounts(rows)
    const file = byPath.get(d.path) ?? {
      path: d.path,
      status: d.old_text == null ? ("added" as const) : ("modified" as const),
      additions: 0,
      deletions: 0,
      lines: [],
    }
    file.additions += counts.additions
    file.deletions += counts.deletions
    file.lines.push({ kind: "hunk", text: "@@ " + d.title })
    for (const row of rows) file.lines.push(row)
    byPath.set(d.path, file)
  }
  return [...byPath.values()]
}
