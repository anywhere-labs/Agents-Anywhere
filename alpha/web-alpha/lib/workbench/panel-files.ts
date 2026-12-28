import type { Message, PlanEntry, Control } from "@/lib/types/v3"
import type { GitStatusResult } from "@/lib/mesh/tunnel/types"
import type { DiffFile } from "./unified-diff"
import type { RecentFile } from "./recent-files"
import { canonicalFileTabPathKey, isAbsoluteDevicePath, resolveDevicePath } from "./tree"

export type EditSummary = Pick<DiffFile, "path" | "additions" | "deletions" | "status">
export const isLocalPage = (path?: string) => !!path && /\.html?$/i.test(path)
export const fileKey = (path: string, cwd?: string) => canonicalFileTabPathKey(resolveDevicePath(path, cwd))

export function shortPath(path: string, cwd?: string) {
  if (!cwd) return path
  const root = fileKey(cwd).replace(/\/$/, "")
  const resolved = resolveDevicePath(path, cwd)
  return fileKey(resolved).startsWith(root + "/") ? resolved.replace(/\\/g, "/").slice(root.length + 1) : path
}

export type FolderRequest = { path: string; nonce: number }

// Older devices match names only. Never turn a search into navigation outside the current root.
export function nestedFileQuery(root: string, query: string) {
  const parts = query.replaceAll("\\", "/").replace(/^\.\//, "").split("/")
  const name = parts.pop()
  if (
    !name ||
    !parts.length ||
    parts.some((part) => !part.trim() || part.trim() === ".." || part.includes(":"))
  )
    return
  const dir = parts.join("/")
  if (isAbsoluteDevicePath(dir)) return
  return { folder: resolveDevicePath(dir, root), name }
}

export function latestPlan(messages: Message[]): PlanEntry[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j]
      if (p.type === "plan") return p.entries
    }
  }
  return []
}

// No completion is inferred from having output, a quiet connection or an empty plan.
export function panelProgress(
  plan: PlanEntry[],
  control: Control | null,
  edits: readonly EditSummary[],
  recent: RecentFile[],
  cwd?: string,
  hasLiveWork = false
) {
  const done = plan.filter((e) => e.status === "completed").length
  const complete = plan.length > 0 && done === plan.length
  const settled =
    control?.state === "idle" &&
    !hasLiveWork &&
    !control.pending?.length &&
    !control.queued?.length &&
    (!control.load || control.load.state === "ready") &&
    (!plan.length || complete)
  const changed = edits.filter((e) => e.status !== "deleted")
  const output = settled
    ? (
        changed.find((e) => isLocalPage(e.path)) ??
        changed.find((e) => /\.(?:md|markdown|png|webp|jpg|jpeg|gif|pdf)$/i.test(e.path))
      )?.path
    : undefined
  const rest = recent.filter((f) => !output || fileKey(f.path, cwd) !== fileKey(output, cwd))
  return {
    done,
    complete,
    output,
    rest,
    current: plan.find((e) => e.status === "in_progress") ?? plan.find((e) => e.status === "pending"),
  }
}

export function gitLabels(git: GitStatusResult, cwd: string) {
  const labels = new Map<string, "staged" | "modified" | "untracked" | "conflicted">()
  for (const kind of ["staged", "untracked", "modified", "conflicted"] as const) {
    for (const p of git[kind] ?? []) labels.set(fileKey(p, cwd), kind)
  }
  return labels
}
