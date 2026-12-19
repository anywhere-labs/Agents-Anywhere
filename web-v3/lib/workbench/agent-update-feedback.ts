/** Presentation & state helpers for built-in agent update and restart results (shared by device list, store, and settings dialog). */

import type { MessageKey } from "@/lib/i18n"
import type {
  AgentEntry,
  AgentUpdateInfo,
  AgentUpdateOutcome,
  UpdateAgentPackageResult,
} from "@/lib/types/v3"

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string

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

export interface ResolvedAgentUpdateOutcome {
  outcome: AgentUpdateOutcome
  version: string | null
  restartError: string | null
}

/**
 * Single source of truth for classifying `UpdateAgentResponse` across both modern Connectors
 * (emitting `outcome`, `installed`, `restart_error`) and legacy Connectors (where those fields
 * are `undefined`). Never fabricates `latest_version` when the post-update version is absent.
 */
export function resolveAgentUpdateOutcome(result: UpdateAgentPackageResult): ResolvedAgentUpdateOutcome {
  const version = result.version?.trim() || null
  const restartError = result.restart_error?.trim() || null

  if (result.installed === false) {
    return { outcome: "failed", version: null, restartError }
  }

  if (result.outcome !== undefined) {
    if (result.outcome === "failed" || result.outcome === "unchanged") {
      return { outcome: result.outcome, version, restartError }
    }
    if (result.state === "failed") {
      return { outcome: "failed", version, restartError }
    }
    if (result.outcome === "updated") {
      if (!version) {
        return { outcome: "unverified", version: null, restartError }
      }
      return { outcome: "updated", version, restartError }
    }
    if (result.outcome === "up_to_date") {
      return { outcome: "up_to_date", version, restartError }
    }
    return { outcome: "unverified", version: null, restartError }
  }

  // Legacy Connector fallback (`outcome` omitted):
  if (result.state === "failed") {
    return { outcome: "failed", version, restartError }
  }
  if (version) {
    return { outcome: "updated", version, restartError }
  }
  return { outcome: "unverified", version: null, restartError }
}

/**
 * Applies an `UpdateAgentPackageResult` to the cached `AgentUpdateInfo` honestly:
 * - `updated` / `up_to_date`: updates `current_version` using the real observed version only.
 * - `unverified`: NEVER fabricates `latest_version` or flips status to `up_to_date`.
 * - `unchanged` / `failed`: keeps honest non-up-to-date status and surfaces failure detail.
 */
export function applyAgentUpdateResult(
  prevInfo: AgentUpdateInfo | undefined,
  result: UpdateAgentPackageResult,
  nowIso: string = new Date().toISOString()
): AgentUpdateInfo | undefined {
  const resolved = resolveAgentUpdateOutcome(result)

  if (resolved.outcome === "updated" || resolved.outcome === "up_to_date") {
    const realVersion =
      resolved.version ??
      (resolved.outcome === "up_to_date" ? (prevInfo?.current_version ?? null) : null)
    return {
      agent_id: result.agent_id,
      supported: prevInfo?.supported ?? true,
      status: "up_to_date",
      current_version: realVersion,
      latest_version: realVersion ?? prevInfo?.latest_version ?? null,
      update_available: false,
      can_update: prevInfo?.can_update ?? true,
      update_method: prevInfo?.update_method ?? null,
      update_command: prevInfo?.update_command ?? null,
      ...(prevInfo?.update_managed_by ? { update_managed_by: prevInfo.update_managed_by } : {}),
      checked_at: nowIso,
      cached: false,
      error: null,
    }
  }

  if (resolved.outcome === "unverified") {
    if (!prevInfo) return undefined
    return {
      ...prevInfo,
      current_version: prevInfo.current_version ?? result.previous_version ?? null,
      checked_at: nowIso,
      cached: false,
      error: null,
    }
  }

  const failureDetail = summarizeUpdateFailure(result)

  if (resolved.outcome === "unchanged") {
    if (!prevInfo) {
      return {
        agent_id: result.agent_id,
        supported: true,
        status: "error",
        current_version: resolved.version ?? result.previous_version ?? null,
        latest_version: null,
        update_available: false,
        can_update: false,
        update_method: null,
        update_command: null,
        checked_at: nowIso,
        cached: false,
        error: failureDetail,
      }
    }
    return {
      ...prevInfo,
      status: prevInfo.status === "up_to_date" ? "error" : prevInfo.status,
      current_version: resolved.version ?? prevInfo.current_version ?? result.previous_version ?? null,
      update_available: prevInfo.status === "up_to_date" ? false : prevInfo.update_available,
      checked_at: nowIso,
      cached: false,
      error: failureDetail,
    }
  }

  // `failed` (including `installed === false`):
  if (!prevInfo) return undefined
  if (result.installed === false) {
    return {
      ...prevInfo,
      status: "error",
      current_version: null,
      update_available: false,
      checked_at: nowIso,
      cached: false,
      error: failureDetail,
    }
  }
  return {
    ...prevInfo,
    checked_at: nowIso,
    cached: false,
    error: failureDetail,
  }
}

export interface AgentUpdateFeedback {
  level: "success" | "warning" | "error"
  outcome: AgentUpdateOutcome
  message: string
  showLogByDefault: boolean
}

/**
 * Formats user-facing feedback for an update attempt (shared by `DeviceAgents` and `AgentSettingsDialog`).
 */
export function describeAgentUpdateFeedback(
  result: UpdateAgentPackageResult,
  agentName: string,
  t: TranslateFn,
  failureSummary?: string | null
): AgentUpdateFeedback {
  const resolved = resolveAgentUpdateOutcome(result)

  if (resolved.outcome === "updated" && resolved.version) {
    if (resolved.restartError) {
      return {
        level: "warning",
        outcome: "updated",
        message: t("agent.updateSuccessRestartFailed", {
          agent: agentName,
          version: resolved.version,
          error: resolved.restartError,
        }),
        showLogByDefault: false,
      }
    }
    return {
      level: "success",
      outcome: "updated",
      message: result.restarted
        ? t("agent.updateSuccessRestarted", { agent: agentName, version: resolved.version })
        : t("agent.updateSuccess", { agent: agentName, version: resolved.version }),
      showLogByDefault: false,
    }
  }

  if (resolved.outcome === "up_to_date") {
    if (resolved.restartError) {
      return {
        level: "warning",
        outcome: "up_to_date",
        message: t("agent.updateAlreadyUpToDateRestartFailed", {
          agent: agentName,
          error: resolved.restartError,
        }),
        showLogByDefault: false,
      }
    }
    return {
      level: "success",
      outcome: "up_to_date",
      message: resolved.version
        ? t("agent.updateAlreadyUpToDate", { agent: agentName, version: resolved.version })
        : t("agent.updateAlreadyUpToDateNoVersion", { agent: agentName }),
      showLogByDefault: false,
    }
  }

  if (resolved.outcome === "unverified") {
    if (resolved.restartError) {
      return {
        level: "warning",
        outcome: "unverified",
        message: t("agent.updateUnverifiedRestartFailed", {
          agent: agentName,
          error: resolved.restartError,
        }),
        showLogByDefault: false,
      }
    }
    return {
      level: "warning",
      outcome: "unverified",
      message: t("agent.updateUnverified", { agent: agentName }),
      showLogByDefault: false,
    }
  }

  const detail = failureSummary !== undefined ? failureSummary : summarizeUpdateFailure(result)
  return {
    level: "error",
    outcome: resolved.outcome,
    message: detail
      ? t("agent.updateFailedBecause", { error: detail })
      : t("agent.updateFailed", { code: result.exit_code ?? "?" }),
    showLogByDefault: true,
  }
}

export type AgentRestartInspection =
  | { ok: true; error: null }
  | { ok: false; error: string | null }

/**
 * Inspects the runtime entry returned by `restartAgent` so callers never show a misleading
 * "Restarted" toast when the agent ended up in `status === "error"` or carries a `last_error`.
 */
export function inspectAgentRestartResult(
  entry: Pick<AgentEntry, "status" | "last_error"> | null | undefined
): AgentRestartInspection {
  const errText = entry?.last_error?.trim() || null
  if (entry?.status === "error" || errText !== null) {
    return { ok: false, error: errText }
  }
  return { ok: true, error: null }
}
