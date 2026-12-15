"use client"

// Lightweight client-side tracker for in-flight agent installations keyed by `${deviceId}:${agentId}`.
// Provides 0ms immediate feedback on click and keeps progress visible across dialog close/reopen
// even when connected to an older Connector that does not yet stream `AgentInfo.install_job`.
import { useEffect, useState, useSyncExternalStore } from "react"

export interface TrackedAgentInstall {
  deviceId: string
  agentId: string
  method: string
  startedAtMs: number
}

const activeInstalls = new Map<string, TrackedAgentInstall>()
const listeners = new Set<() => void>()
let snapshotVersion = 0

function emit(): void {
  snapshotVersion += 1
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // isolate subscriber errors
    }
  }
}

function keyOf(deviceId: string, agentId: string): string {
  return `${deviceId}:${agentId}`
}

export function markAgentInstallStarted(deviceId: string, agentId: string, method: string): void {
  activeInstalls.set(keyOf(deviceId, agentId), {
    deviceId,
    agentId,
    method,
    startedAtMs: Date.now(),
  })
  emit()
}

export function markAgentInstallFinished(deviceId: string, agentId: string): void {
  if (activeInstalls.delete(keyOf(deviceId, agentId))) {
    emit()
  }
}

export function getTrackedAgentInstall(deviceId: string | null | undefined, agentId: string | null | undefined): TrackedAgentInstall | null {
  if (!deviceId || !agentId) return null
  return activeInstalls.get(keyOf(deviceId, agentId)) ?? null
}

export function hasAnyTrackedAgentInstall(deviceId: string | null | undefined): boolean {
  if (!deviceId) return false
  for (const item of activeInstalls.values()) {
    if (item.deviceId === deviceId) return true
  }
  return false
}

export function resetAgentInstallTrackerForTests(): void {
  activeInstalls.clear()
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useTrackedAgentInstall(
  deviceId: string | null | undefined,
  agentId: string | null | undefined
): TrackedAgentInstall | null {
  useSyncExternalStore(
    subscribe,
    () => snapshotVersion,
    () => 0
  )
  return getTrackedAgentInstall(deviceId, agentId)
}

export function useAnyTrackedAgentInstall(deviceId: string | null | undefined): boolean {
  useSyncExternalStore(
    subscribe,
    () => snapshotVersion,
    () => 0
  )
  return hasAnyTrackedAgentInstall(deviceId)
}

/** Ticks once per second while `active` is true, returning elapsed whole seconds since `startedAtMs`. */
export function useInstallElapsedSeconds(active: boolean, startedAtMs: number | null | undefined): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const tick = () => setNowMs(Date.now())
    const init = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, 1_000)
    return () => {
      window.clearTimeout(init)
      window.clearInterval(timer)
    }
  }, [active, startedAtMs])
  if (!active || !startedAtMs || !Number.isFinite(startedAtMs)) return 0
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
}
