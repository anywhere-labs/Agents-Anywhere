"use client"

// Inspects an agent's context (`aap.v1.Agents/inspect_context`) ahead of the first message on `/new`,
// so its selections (model, mode, thinking) and slash commands can be chosen before creating the session.
import { useEffect, useMemo, useState } from "react"

import type { SelectionValue } from "@/lib/aap/web-client"
import { inspectRpcError, isDeadlineExceeded, isMethodNotFound } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { ConfigOption, DeviceRecord, PreparedAgent } from "@/lib/types/v3"
import { signInNeeded, type SignInNeeded } from "@/lib/workbench/sign-in"

export type PrepareState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "ready"; prepared: PreparedAgent }
  /** The Connector predates context inspection: options appear once the conversation has started. */
  | { status: "unsupported" }
  | { status: "failed"; reason: string; message: string; signIn: SignInNeeded | null }

export type KeyedPrepareResult = PrepareState & {
  baseKey: string
  draftKey: string
  baselineConfig?: ConfigOption[]
}

/**
 * Merges a freshly prepared context into the keyed hook state.
 * Keeps `baselineConfig` from the first ready response for a `baseKey` so subsequent
 * `draft_selections` refreshes do not erase what the user changed from the initial defaults.
 */
export function mergePreparedSuccess(
  prev: KeyedPrepareResult | null,
  baseKey: string,
  draftKey: string,
  prepared: PreparedAgent
): KeyedPrepareResult {
  return {
    baseKey,
    draftKey,
    status: "ready",
    prepared,
    baselineConfig:
      prev && prev.baseKey === baseKey && prev.baselineConfig
        ? prev.baselineConfig
        : prepared.config,
  }
}

/**
 * Merges a prepare error into the keyed hook state.
 * If this `baseKey` is already `ready` (i.e. a background `draft_selections` refresh failed transiently),
 * retain the previous ready state instead of kicking the composer out into a failed screen.
 */
export function mergePreparedFailure(
  prev: KeyedPrepareResult | null,
  next: KeyedPrepareResult
): KeyedPrepareResult {
  return prev && prev.baseKey === next.baseKey && prev.status === "ready" ? prev : next
}

/** Deterministic key for `draft_selections` so effect re-runs only when the actual values change. */
export function serializeDraftSelections(
  draftSelections?: Record<string, SelectionValue> | null
): string {
  if (!draftSelections) return ""
  const entries = Object.entries(draftSelections).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return ""
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(entries)
}

export function usePreparedAgent({
  tunnelManager,
  device,
  agent,
  cwd,
  draftSelections,
  enabled,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> | null
  agent: string | null
  cwd: string | null
  draftSelections?: Record<string, SelectionValue> | null
  enabled: boolean
}): { state: PrepareState; baselineConfig: ConfigOption[] | null; refreshing: boolean; retry: () => void } {
  // A retry is a new baseKey, so the page shows "starting" again until it answers.
  // Changing only `draftSelections` refreshes in the background without flashing back to "starting",
  // letting dependent options (such as model-specific thinking/effort levels) recompute cleanly.
  const [attempt, setAttempt] = useState(0)
  const baseKey =
    enabled && tunnelManager && device && agent ? `${device.id}|${agent}|${cwd ?? ""}#${attempt}` : null
  const draftKey = serializeDraftSelections(draftSelections)
  const stableDraft = useMemo<Record<string, SelectionValue> | undefined>(() => {
    if (!draftKey) return undefined
    const entries = JSON.parse(draftKey) as [string, SelectionValue][]
    return Object.fromEntries(entries)
  }, [draftKey])
  const [result, setResult] = useState<KeyedPrepareResult | null>(null)

  useEffect(() => {
    if (!baseKey || !tunnelManager || !device || !agent) return
    let cancelled = false
    let timer: number | undefined
    let deadlineRetries = 0
    const MAX_DEADLINE_RETRIES = 25
    const run = async () => {
      try {
        const prepared = await tunnelManager.prepareSession(device, {
          agent,
          ...(cwd ? { cwd } : {}),
          ...(stableDraft ? { draft_selections: stableDraft } : {}),
        })
        if (cancelled) return
        setResult((prev) => mergePreparedSuccess(prev, baseKey, draftKey, prepared))
      } catch (err) {
        if (cancelled) return
        // Still starting (a first download): ask again with bounded backoff, joining the start in progress.
        if (isDeadlineExceeded(err) && deadlineRetries < MAX_DEADLINE_RETRIES) {
          deadlineRetries += 1
          const delayMs = Math.min(5_000, 500 * 2 ** Math.min(deadlineRetries - 1, 3))
          timer = window.setTimeout(() => void run(), delayMs)
          return
        }
        const info = inspectRpcError(err)
        if (isMethodNotFound(err) || info.aapCode === "unsupported_capability") {
          setResult((prev) => mergePreparedFailure(prev, { baseKey, draftKey, status: "unsupported" }))
          return
        }
        setResult((prev) =>
          mergePreparedFailure(prev, {
            baseKey,
            draftKey,
            status: "failed",
            reason: info.reason ?? info.aapCode ?? info.code ?? "error",
            message: info.message,
            signIn: signInNeeded(err),
          })
        )
      }
    }
    void run()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [agent, baseKey, cwd, device, draftKey, stableDraft, tunnelManager])

  const matching = baseKey && result?.baseKey === baseKey ? result : null
  const state: PrepareState = !baseKey ? { status: "idle" } : matching ? matching : { status: "starting" }
  const refreshing = Boolean(baseKey && matching?.status === "ready" && matching.draftKey !== draftKey)
  const baselineConfig =
    matching?.status === "ready" ? (matching.baselineConfig ?? matching.prepared.config) : null
  return { state, baselineConfig, refreshing, retry: () => setAttempt((n) => n + 1) }
}

const DEPENDENT_EFFORT_IDS = new Set(["effort", "reasoning_effort", "thought_level", "thinking"])
const DEPENDENT_EFFORT_CATEGORIES = new Set(["effort", "thought_level", "reasoning"])

/**
 * Updates ephemeral `/new` draft selections; changing `model` clears stale dependent effort/thinking picks
 * so the background `inspect_context` refresh computes the new model's real default reasoning level cleanly.
 */
export function applyDraftPick(
  prev: Record<string, SelectionValue>,
  id: string,
  value: SelectionValue,
  config: readonly ConfigOption[] = []
): Record<string, SelectionValue> {
  const next: Record<string, SelectionValue> = { ...prev, [id]: value }
  const opt = config.find((o) => o.id === id)
  const isModel = opt ? opt.category === "model" || opt.id === "model" : id === "model"
  if (isModel) {
    for (const key of Object.keys(next)) {
      if (key === id) continue
      const candidate = config.find((o) => o.id === key)
      if (
        DEPENDENT_EFFORT_IDS.has(key) ||
        (candidate?.category && DEPENDENT_EFFORT_CATEGORIES.has(candidate.category))
      ) {
        delete next[key]
      }
    }
  }
  return next
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * The options to show before the conversation exists: the prepared agent's, with the user's picks (and, for options
 * they have not touched here, what they last used with this agent on this device) in place of the agent's defaults.
 * Supports single, multi, and toggle selections; only values the agent offers are applied.
 */
export function withPicks(
  config: ConfigOption[],
  picks: Record<string, SelectionValue>
): ConfigOption[] {
  return config.map((o) => {
    if (o.disabled) return o
    const v = picks[o.id]
    if (v === undefined) return o
    if (o.kind === "multi") {
      if (!Array.isArray(v)) return o
      const allowed = new Set(o.options.map((x) => x.value))
      const filtered = v.filter((item) => allowed.has(item))
      const prev = o.values ?? (o.current ? [o.current] : [])
      return arraysEqual(filtered, prev)
        ? o
        : { ...o, values: filtered, current: filtered.join(",") }
    }
    if (o.kind === "toggle") {
      const boolVal =
        typeof v === "boolean"
          ? v
          : v === "true"
            ? true
            : v === "false"
              ? false
              : null
      if (boolVal === null) return o
      const nextCurrent = boolVal ? "true" : "false"
      return nextCurrent !== o.current ? { ...o, current: nextCurrent } : o
    }
    if (typeof v !== "string") return o
    return v !== o.current && o.options.some((x) => x.value === v) ? { ...o, current: v } : o
  })
}

/** What create should change: picks that differ from baseline, appeared dynamically, or were explicitly picked. */
export function changedPicks(
  config: ConfigOption[],
  shown: ConfigOption[],
  explicitPicks?: Record<string, SelectionValue>
): Record<string, SelectionValue> {
  const out: Record<string, SelectionValue> = {}
  for (const o of shown) {
    if (o.disabled) continue
    const was = config.find((x) => x.id === o.id)
    const explicit =
      explicitPicks !== undefined && Object.prototype.hasOwnProperty.call(explicitPicks, o.id)
    if (o.kind === "multi") {
      const prev = was ? (was.values ?? (was.current ? [was.current] : [])) : null
      const next = o.values ?? (o.current ? [o.current] : [])
      if (explicit || !prev || !arraysEqual(prev, next)) out[o.id] = next
    } else if (o.kind === "toggle") {
      if (explicit || !was || was.current !== o.current) out[o.id] = o.current === "true"
    } else if (explicit || !was || was.current !== o.current) {
      if (o.current || o.options.some((x) => x.value === o.current)) out[o.id] = o.current
    }
  }
  return out
}
