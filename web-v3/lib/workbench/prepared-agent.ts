"use client"

// Inspects an agent's context (`aap.v1.Agents/inspect_context`) ahead of the first message on `/new`,
// so its selections (model, mode, thinking) and slash commands can be chosen before creating the session.
import { useEffect, useState } from "react"
import { DeadlineExceededError } from "meshcall/web"

import { inspectRpcError } from "@/lib/errors/rpc-error"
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
    const run = async () => {
      try {
        const prepared = await tunnelManager.prepareSession(device, { agent, ...(cwd ? { cwd } : {}) })
        if (cancelled) return
        setResult({ key, status: "ready", prepared })
      } catch (err) {
        if (cancelled) return
        // Still starting (a first download): ask again, which joins the start in progress.
        if (err instanceof DeadlineExceededError) {
          timer = window.setTimeout(() => void run(), 0)
          return
        }
        const info = inspectRpcError(err)
        if (info.code === "method_not_found" || info.aapCode === "unsupported_capability") {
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

/**
 * The options to show before the conversation exists: the prepared agent's, with the user's picks (and, for options
 * they have not touched here, what they last used with this agent on this device) in place of the agent's defaults.
 * Only values the agent offers are applied.
 */
export function withPicks(config: ConfigOption[], picks: Record<string, string>): ConfigOption[] {
  return config.map((o) => {
    const v = picks[o.id]
    return v !== undefined && v !== o.current && o.options.some((x) => x.value === v) ? { ...o, current: v } : o
  })
}

/** What create should change: the picks that differ from what the prepared agent already has. */
export function changedPicks(config: ConfigOption[], shown: ConfigOption[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const o of shown) {
    const was = config.find((x) => x.id === o.id)
    if (was && was.current !== o.current) out[o.id] = o.current
  }
  return out
}
