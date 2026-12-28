import { diffCounts, isUnifiedDiffPatch, lineDiff } from "@/components/conversation/diff"
import type { Message } from "@/lib/types/v3"
import { parseUnifiedDiff, type DiffFile } from "@/lib/workbench/unified-diff"

/** The edits this conversation's tool calls made, per file (from ToolPart.diffs). */
export function conversationEdits(messages: Message[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>()
  for (const m of messages) {
    if (m.role !== "assistant") continue
    for (const part of m.parts) {
      if (part.type !== "tool") continue
      for (const d of part.diffs ?? []) {
        if (isUnifiedDiffPatch(d.old_text, d.new_text)) {
          const parsed = parseUnifiedDiff(d.new_text)
          if (parsed.length > 0) {
            for (const pf of parsed) {
              const key = pf.path || d.path
              const file = byPath.get(key) ?? {
                path: key,
                status: pf.status,
                additions: 0,
                deletions: 0,
                lines: [],
              }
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
        file.lines.push({ kind: "hunk", text: "@@ " + part.title })
        for (const row of rows) file.lines.push(row)
        byPath.set(d.path, file)
      }
    }
  }
  return [...byPath.values()]
}
