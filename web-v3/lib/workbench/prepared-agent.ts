"use client"

// Inspects an agent's context (`aap.v1.Agents/inspect_context`) ahead of the first message on `/new`,
// so its selections (model, mode, thinking) and slash commands can be chosen before creating the session.
import { useEffect, useState } from "react"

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

type Keyed = PrepareState & { key: string }

export function usePreparedAgent({
  tunnelManager,
  device,
  agent,
  cwd,
  enabled,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> | null
  agent: string | null
  cwd: string | null
  enabled: boolean
}): { state: PrepareState; retry: () => void } {
  // A retry is a new key, so the page shows "starting" again until it answers.
  const [attempt, setAttempt] = useState(0)
  const key = enabled && tunnelManager && device && agent ? `${device.id}|${agent}|${cwd ?? ""}#${attempt}` : null
  const [result, setResult] = useState<Keyed | null>(null)

  useEffect(() => {
    if (!key || !tunnelManager || !device || !agent) return
    let cancelled = false
    let timer: number | undefined
    let deadlineRetries = 0
    const MAX_DEADLINE_RETRIES = 25
    const run = async () => {
      try {
        const prepared = await tunnelManager.prepareSession(device, { agent, ...(cwd ? { cwd } : {}) })
        if (cancelled) return
        setResult({ key, status: "ready", prepared })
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
          setResult({ key, status: "unsupported" })
          return
        }
        setResult({
          key,
          status: "failed",
          reason: info.reason ?? info.aapCode ?? info.code ?? "error",
          message: info.message,
          signIn: signInNeeded(err),
        })
      }
    }
    void run()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [agent, cwd, device, key, tunnelManager])

  const state: PrepareState = !key ? { status: "idle" } : result?.key === key ? result : { status: "starting" }
  return { state, retry: () => setAttempt((n) => n + 1) }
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

/** What create should change: the picks that differ from what the prepared agent already has. */
export function changedPicks(
  config: ConfigOption[],
  shown: ConfigOption[]
): Record<string, SelectionValue> {
  const out: Record<string, SelectionValue> = {}
  for (const o of shown) {
    const was = config.find((x) => x.id === o.id)
    if (!was) continue
    if (o.kind === "multi") {
      const prev = was.values ?? (was.current ? [was.current] : [])
      const next = o.values ?? (o.current ? [o.current] : [])
      if (!arraysEqual(prev, next)) out[o.id] = next
    } else if (o.kind === "toggle") {
      if (was.current !== o.current) out[o.id] = o.current === "true"
    } else if (was.current !== o.current) {
      out[o.id] = o.current
    }
  }
  return out
}
