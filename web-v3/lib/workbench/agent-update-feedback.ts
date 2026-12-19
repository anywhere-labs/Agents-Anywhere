/** Presentation helpers for built-in agent update results (shared by the device list and settings dialog). */

import type { MessageKey } from "@/lib/i18n"
import type { UpdateAgentPackageResult } from "@/lib/types/v3"

/** Localized guidance key for an installation whose updates are owned by a desktop app. */
export function updateManagedByMessageKey(managedBy: string | null | undefined): MessageKey | null {
  switch (managedBy) {
    case "chatgpt_app":
      return "agent.updateManagedByChatGPT"
    case "codex_app":
      return "agent.updateManagedByCodex"
    default:
      return null
  }
}

/**
 * Picks the most actionable single line of a failed update: the connector's `error` when present,
 * otherwise the first meaningful line of the updater output (stderr/stdout), so the UI can explain
 * failures such as Codex's `Could not detect the Codex installation method` instead of only an exit code.
 */
export function summarizeUpdateFailure(
  result: Pick<UpdateAgentPackageResult, "error" | "output"> | null | undefined
): string | null {
  if (!result) return null
  const raw = result.error?.trim() || result.output
  if (!raw) return null
  const lines = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\(?exit(?: code)?\s*\d+\)?$/iu.test(line))
  const first = lines[0] ?? null
  if (!first) return null
  return first.length > 200 ? `${first.slice(0, 199)}…` : first
}
