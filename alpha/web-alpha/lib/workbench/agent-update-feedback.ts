/** Presentation & state helpers for built-in agent update and restart results (shared by device list, store, and settings dialog). */

import type { MessageKey } from "@/lib/i18n"
import type {
  AgentEntry,
  AgentUpdateInfo,
  AgentUpdateOutcome,
  UpdateAgentPackageResult,
} from "@/lib/types/v3"

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string

const SEMVER_EXACT_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u
const DATE_BUILD_HASH_RE = /^v?(20\d{2})\.(\d{1,2})\.(\d{1,2})-([0-9a-f]{6,40})$/iu

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_EXACT_RE.exec(version.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".").filter(Boolean) : [],
  }
}

function isDateBuildHashVersion(version: string): boolean {
  const match = DATE_BUILD_HASH_RE.exec(version.trim())
  if (!match) return false
  const month = Number(match[2])
  const day = Number(match[3])
  return month >= 1 && month <= 12 && day >= 1 && day <= 31
}

/**
 * Returns true when `a` and `b` share the exact same `YYYY.MM.DD` date core and carry distinct
 * non-ordered build hashes (such as Cursor CLI `2026.12.17-deadbee` vs `2026.12.17-99da7c2`),
 * matching Connector's `agent-updater.ts` rule so git short hashes are never compared
 * lexicographically as SemVer prereleases.
 */
function isSameDateDifferentBuildHash(
  a: string,
  b: string,
  agentId?: string | null
): boolean {
  const ta = a.trim()
  const tb = b.trim()
  if (ta === tb) return false
  const pa = parseSemver(ta)
  const pb = parseSemver(tb)
  if (!pa || !pb) return false
  if (pa.major !== pb.major || pa.minor !== pb.minor || pa.patch !== pb.patch) {
    return false
  }
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) {
    return false
  }
  if (pa.prerelease.join(".") === pb.prerelease.join(".")) {
    return false
  }
  if (agentId === "cursor") {
    return true
  }
  return isDateBuildHashVersion(ta) && isDateBuildHashVersion(tb)
}

/**
 * Returns true when `observed` is a confirmed downgrade relative to `previous`.
 * Same-date build-hash releases (e.g. Cursor `2026.12.17-deadbee` -> `2026.12.17-99da7c2`)
 * are never treated as downgrades based on lexicographic git-hash order, while real date
 * regressions (`2026.12.18-abc` -> `2026.12.17-fff`) and SemVer regressions (`2.0.0` -> `1.9.0`)
 * remain classified as downgrades.
 */
function isVersionDowngrade(
  observed: string | null,
  previous: string | null,
  agentId?: string | null
): boolean {
  if (!observed || !previous) return false
  if (isSameDateDifferentBuildHash(observed, previous, agentId)) {
    return false
  }
  return compareSemver(observed, previous) === -1
}

/**
 * Returns true when `observed` is still behind `latest`, mirroring Connector `agent-updater.ts`:
 * - Strictly older SemVer / older date (`compareSemver(observed, latest) === -1`) -> behind.
 * - Same-date build-hash version whose build hash still differs from `latest` -> behind.
 * - Exact match (`observed === latest` or `compareSemver === 0`) -> not behind.
 */
function isVersionBehindLatest(
  observed: string | null,
  latest: string | null,
  agentId?: string | null
): boolean {
  if (!observed || !latest) return false
  if (isSameDateDifferentBuildHash(observed, latest, agentId)) {
    return true
  }
  return compareSemver(observed, latest) === -1
}

/**
 * Standard SemVer 2.0.0 comparison (`-1` if `a < b`, `0` if equal, `1` if `a > b`),
 * returning `null` if either string cannot be parsed as SemVer.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/u.test(ia) ? Number(ia) : null
    const nb = /^\d+$/u.test(ib) ? Number(ib) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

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
  const prevVersion = result.previous_version?.trim() || null
  const restartError = result.restart_error?.trim() || null
  const isDowngrade = isVersionDowngrade(version, prevVersion, result.agent_id)

  if (result.installed === false) {
    return { outcome: "failed", version: null, restartError }
  }

  if (result.outcome !== undefined) {
    if (result.outcome === "failed" || result.outcome === "unchanged") {
      return { outcome: result.outcome, version, restartError }
    }
    if (result.state === "failed" || isDowngrade) {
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
    return { outcome: "unverified", version, restartError }
  }

  // Legacy Connector fallback (`outcome` omitted):
  if (result.state === "failed" || isDowngrade) {
    return { outcome: "failed", version, restartError }
  }
  if (version) {
    return { outcome: "updated", version, restartError }
  }
  return { outcome: "unverified", version: null, restartError }
}

/**
 * Applies an `UpdateAgentPackageResult` to the cached `AgentUpdateInfo` honestly:
 * - `updated` / `up_to_date`: updates `current_version` using the real observed version only,
 *   and preserves `status: "update_available"` / `update_available: true` whenever the post-update
 *   version is still strictly older than `prevInfo.latest_version`.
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
    const knownLatest = prevInfo?.latest_version?.trim() || null
    const cmpToLatest = realVersion && knownLatest ? compareSemver(realVersion, knownLatest) : null
    const sameDateDiffHash = Boolean(
      realVersion && knownLatest && isSameDateDifferentBuildHash(realVersion, knownLatest, result.agent_id)
    )
    const stillBehind =
      resolved.outcome === "up_to_date"
        ? cmpToLatest === -1 && !sameDateDiffHash
        : isVersionBehindLatest(realVersion, knownLatest, result.agent_id)
    const nextLatest = stillBehind
      ? knownLatest
      : cmpToLatest === 0
        ? knownLatest
        : (realVersion ?? knownLatest)
    return {
      agent_id: result.agent_id,
      supported: prevInfo?.supported ?? true,
      status: stillBehind ? "update_available" : "up_to_date",
      current_version: realVersion,
      latest_version: nextLatest,
      update_available: stillBehind,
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
    const observedVersion = resolved.version ?? prevInfo.current_version ?? result.previous_version ?? null
    return {
      ...prevInfo,
      status: prevInfo.status === "up_to_date" ? "error" : prevInfo.status,
      current_version: observedVersion,
      update_available: prevInfo.status === "up_to_date" ? false : prevInfo.update_available,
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

  // `failed` (including `installed === false` and version downgrades):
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
  const observedVersion = resolved.version ?? prevInfo.current_version ?? result.previous_version ?? null
  const knownLatest = prevInfo.latest_version?.trim() || null
  const stillBehind = isVersionBehindLatest(observedVersion, knownLatest, result.agent_id)
  const nextStatus = stillBehind
    ? "update_available"
    : prevInfo.status === "up_to_date"
      ? "error"
      : prevInfo.status
  const nextUpdateAvailable = stillBehind
    ? true
    : prevInfo.status === "up_to_date"
      ? false
      : prevInfo.update_available
  return {
    ...prevInfo,
    status: nextStatus,
    current_version: observedVersion,
    update_available: nextUpdateAvailable,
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
