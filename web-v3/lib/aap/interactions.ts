// Single source of truth for AAP interaction / approval action semantics across
// timeline adaptation, inline confirmation markers, and the approval dock.
import type { PermissionOption, PermissionOptionKind } from "@/lib/types/v3"

const ALWAYS_RE = /\balways\b|always/i
const ALLOW_RE = /allow|approve/i
const DECLINE_RE = /deny|decline|reject|cancel/i

export function inferPermissionKind(id: string, tone?: string): PermissionOptionKind {
  const lower = id.toLowerCase()
  if (ALWAYS_RE.test(lower) && ALLOW_RE.test(lower)) {
    return "allow_always"
  }
  if (ALWAYS_RE.test(lower) && DECLINE_RE.test(lower)) {
    return "reject_always"
  }
  if (tone === "danger" || DECLINE_RE.test(lower)) {
    return "reject_once"
  }
  return "allow_once"
}

export function isDeclineAction(id: string, tone?: string): boolean {
  return inferPermissionKind(id, tone).startsWith("reject")
}

export function isAllowedOption(
  option: Pick<PermissionOption, "kind"> | undefined,
  optionId: string
): boolean {
  if (option) return option.kind.startsWith("allow")
  return !isDeclineAction(optionId)
}
