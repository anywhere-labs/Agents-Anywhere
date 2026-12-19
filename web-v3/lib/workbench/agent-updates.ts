"use client"

import { useSyncExternalStore } from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, AgentUpdateInfo, DeviceRecord, UpdateAgentPackageResult } from "@/lib/types/v3"
import { applyAgentUpdateResult } from "@/lib/workbench/agent-update-feedback"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** Matches the Connector's 6-hour device-side update cache TTL so long-lived tabs eventually re-check. */
export const AGENT_UPDATES_TTL_MS = 6 * 60 * 60 * 1000

export interface DeviceAgentUpdatesSnapshot {
  updates: Record<string, AgentUpdateInfo>
  checkingAll: boolean
  checkingAgentIds: Record<string, boolean>
  updatingAgentIds: Record<string, boolean>
  lastError: string | null
  /** Epoch ms of the last full device check completion (null = never checked or cleared). */
  checkedAt: number | null
  /** Derived backward-compatible flag (`checkedAt !== null`). */
  checkedOnce: boolean
}

const EMPTY_SNAPSHOT: DeviceAgentUpdatesSnapshot = {
  updates: {},
  checkingAll: false,
  checkingAgentIds: {},
  updatingAgentIds: {},
  lastError: null,
  checkedAt: null,
  checkedOnce: false,
}

/**
 * Returns true when a silent background device-wide update check should run (never checked yet,
 * or the cached check timestamp has exceeded `ttlMs`), while not already checking.
 */
export function isAgentUpdatesCheckDue(
  snapshot: Pick<DeviceAgentUpdatesSnapshot, "checkedAt" | "checkingAll">,
  nowMs: number = Date.now(),
  ttlMs: number = AGENT_UPDATES_TTL_MS
): boolean {
  if (snapshot.checkingAll) return false
  if (snapshot.checkedAt === null) return true
  return nowMs - snapshot.checkedAt >= ttlMs
}

class AgentUpdatesStore {
  private readonly snapshots = new Map<string, DeviceAgentUpdatesSnapshot>()
  private readonly listeners = new Set<() => void>()
  private readonly inflightAll = new Map<string, Promise<AgentUpdateInfo[]>>()
  private readonly inflightOne = new Map<string, Promise<AgentUpdateInfo | null>>()

  /** Monotonic request sequence across all check/update/clear operations. */
  private seqCounter = 0
  /** Highest committed sequence per `${deviceId}:${agentId}` so slower older bulk/single checks never clobber newer info. */
  private readonly committedAgentSeq = new Map<string, number>()
  /** Highest committed bulk check sequence per deviceId. */
  private readonly committedBulkSeq = new Map<string, number>()
  /** Latest started bulk check sequence per deviceId (guards clearing `checkingAll`). */
  private readonly latestBulkReqSeq = new Map<string, number>()
  /** Latest started single-agent check sequence per `${deviceId}:${agentId}` (guards clearing `checkingAgentIds`). */
  private readonly latestOneReqSeq = new Map<string, number>()
  /** Latest started update sequence per `${deviceId}:${agentId}` (guards clearing `updatingAgentIds` & overlapping updates). */
  private readonly latestUpdateReqSeq = new Map<string, number>()
  /** Sequence at which `clearDevice` was last called for a deviceId. */
  private readonly deviceClearSeq = new Map<string, number>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }

  private agentKey(deviceId: string, agentId: string): string {
    return `${deviceId}:${agentId}`
  }

  getSnapshot(deviceId: string | null | undefined): DeviceAgentUpdatesSnapshot {
    if (!deviceId) return EMPTY_SNAPSHOT
    return this.snapshots.get(deviceId) ?? EMPTY_SNAPSHOT
  }

  isCheckDue(
    deviceId: string | null | undefined,
    nowMs: number = Date.now(),
    ttlMs: number = AGENT_UPDATES_TTL_MS
  ): boolean {
    if (!deviceId) return false
    return isAgentUpdatesCheckDue(this.getSnapshot(deviceId), nowMs, ttlMs)
  }

  private patch(deviceId: string, updater: (prev: DeviceAgentUpdatesSnapshot) => DeviceAgentUpdatesSnapshot): void {
    const prev = this.snapshots.get(deviceId) ?? EMPTY_SNAPSHOT
    const next = updater(prev)
    if (next === prev) return
    this.snapshots.set(deviceId, next)
    this.emit()
  }

  async checkDevice(
    tunnelManager: DeviceTunnelManager,
    device: TunnelDevice,
    options?: { force?: boolean }
  ): Promise<AgentUpdateInfo[]> {
    const force = Boolean(options?.force)
    const key = device.id
    const existing = this.inflightAll.get(key)
    if (existing && !force) return existing

    const reqSeq = ++this.seqCounter
    this.latestBulkReqSeq.set(key, reqSeq)

    this.patch(key, (prev) => ({ ...prev, checkingAll: true, lastError: null }))
    const run = tunnelManager
      .checkAgentUpdates(device, { force })
      .then((list) => {
        const isLatestBulk = this.latestBulkReqSeq.get(key) === reqSeq
        const clearSeq = this.deviceClearSeq.get(key) ?? 0
        const prevBulkCommit = this.committedBulkSeq.get(key) ?? 0
        if (reqSeq < clearSeq || reqSeq < prevBulkCommit) {
          if (isLatestBulk) {
            this.patch(key, (prev) => ({ ...prev, checkingAll: false }))
          }
          return list
        }
        this.committedBulkSeq.set(key, reqSeq)

        const completedAt = Date.now()
        this.patch(key, (prev) => {
          const nextUpdates: Record<string, AgentUpdateInfo> = {}

          // Preserve any per-agent record written by a newer single-agent check or runUpdate
          // (committedAgentSeq > reqSeq), while dropping stale cached records omitted by this full check
          // (including when the full check returns an empty array `[]`).
          for (const [agentId, existingInfo] of Object.entries(prev.updates)) {
            const committed = this.committedAgentSeq.get(this.agentKey(key, agentId)) ?? 0
            if (committed > reqSeq) {
              nextUpdates[agentId] = existingInfo
            }
          }

          for (const item of list) {
            const aKey = this.agentKey(key, item.agent_id)
            const committed = this.committedAgentSeq.get(aKey) ?? 0
            if (committed > reqSeq) continue
            nextUpdates[item.agent_id] = item
            this.committedAgentSeq.set(aKey, reqSeq)
          }

          return {
            ...prev,
            updates: nextUpdates,
            checkingAll: isLatestBulk ? false : prev.checkingAll,
            lastError: null,
            checkedAt: completedAt,
            checkedOnce: true,
          }
        })
        return list
      })
      .catch((err) => {
        const isLatestBulk = this.latestBulkReqSeq.get(key) === reqSeq
        const clearSeq = this.deviceClearSeq.get(key) ?? 0
        if (reqSeq < clearSeq) {
          return []
        }
        const message = err instanceof Error ? err.message : String(err)
        const completedAt = Date.now()
        this.patch(key, (prev) => ({
          ...prev,
          checkingAll: isLatestBulk ? false : prev.checkingAll,
          lastError: isLatestBulk ? message : prev.lastError,
          checkedAt: prev.checkedAt ?? completedAt,
          checkedOnce: true,
        }))
        return []
      })
      .finally(() => {
        if (this.inflightAll.get(key) === run) {
          this.inflightAll.delete(key)
        }
      })

    this.inflightAll.set(key, run)
    return run
  }

  async checkOne(
    tunnelManager: DeviceTunnelManager,
    device: TunnelDevice,
    agentId: string,
    options?: { force?: boolean }
  ): Promise<AgentUpdateInfo | null> {
    const force = Boolean(options?.force)
    const key = this.agentKey(device.id, agentId)
    const existing = this.inflightOne.get(key)
    if (existing && !force) return existing

    const reqSeq = ++this.seqCounter
    this.latestOneReqSeq.set(key, reqSeq)

    this.patch(device.id, (prev) => ({
      ...prev,
      checkingAgentIds: { ...prev.checkingAgentIds, [agentId]: true },
    }))

    const run = tunnelManager
      .checkAgentUpdates(device, { agentId, force })
      .then((list) => {
        const found = list.find((item) => item.agent_id === agentId) ?? list[0] ?? null
        const isLatestOne = this.latestOneReqSeq.get(key) === reqSeq
        const clearSeq = this.deviceClearSeq.get(device.id) ?? 0
        if (reqSeq < clearSeq) {
          return found
        }
        const committedAgent = this.committedAgentSeq.get(key) ?? 0
        const committedBulk = this.committedBulkSeq.get(device.id) ?? 0
        const canCommit = reqSeq >= Math.max(committedAgent, committedBulk, clearSeq)

        if (canCommit && found) {
          this.committedAgentSeq.set(key, reqSeq)
        }
        if (!isLatestOne && !(canCommit && found)) {
          return found
        }

        this.patch(device.id, (prev) => {
          const nextChecking = isLatestOne ? { ...prev.checkingAgentIds } : prev.checkingAgentIds
          if (isLatestOne) delete nextChecking[agentId]
          return {
            ...prev,
            checkingAgentIds: nextChecking,
            updates: canCommit && found ? { ...prev.updates, [agentId]: found } : prev.updates,
          }
        })
        return found
      })
      .catch((err) => {
        const isLatestOne = this.latestOneReqSeq.get(key) === reqSeq
        const clearSeq = this.deviceClearSeq.get(device.id) ?? 0
        if (reqSeq < clearSeq) {
          return null
        }
        const committedAgent = this.committedAgentSeq.get(key) ?? 0
        const committedBulk = this.committedBulkSeq.get(device.id) ?? 0
        const canCommit = reqSeq >= Math.max(committedAgent, committedBulk, clearSeq)
        if (!isLatestOne && !canCommit) {
          return null
        }
        const message = err instanceof Error ? err.message : String(err)

        this.patch(device.id, (prev) => {
          const nextChecking = isLatestOne ? { ...prev.checkingAgentIds } : prev.checkingAgentIds
          if (isLatestOne) delete nextChecking[agentId]
          if (!canCommit) {
            return { ...prev, checkingAgentIds: nextChecking }
          }
          this.committedAgentSeq.set(key, reqSeq)
          const prevInfo = prev.updates[agentId]
          return {
            ...prev,
            checkingAgentIds: nextChecking,
            updates: {
              ...prev.updates,
              [agentId]: {
                agent_id: agentId,
                supported: prevInfo?.supported ?? true,
                status: "error",
                current_version: prevInfo?.current_version ?? null,
                latest_version: prevInfo?.latest_version ?? null,
                update_available: prevInfo?.update_available ?? false,
                can_update: prevInfo?.can_update ?? false,
                update_method: prevInfo?.update_method ?? null,
                update_command: prevInfo?.update_command ?? null,
                ...(prevInfo?.update_managed_by ? { update_managed_by: prevInfo.update_managed_by } : {}),
                checked_at: new Date().toISOString(),
                cached: false,
                error: message,
              },
            },
          }
        })
        return null
      })
      .finally(() => {
        if (this.inflightOne.get(key) === run) {
          this.inflightOne.delete(key)
        }
      })

    this.inflightOne.set(key, run)
    return run
  }

  async runUpdate(
    tunnelManager: DeviceTunnelManager,
    device: TunnelDevice,
    agentId: string
  ): Promise<{ result: UpdateAgentPackageResult; entry: AgentEntry | null }> {
    const aKey = this.agentKey(device.id, agentId)
    const startSeq = ++this.seqCounter
    this.latestUpdateReqSeq.set(aKey, startSeq)
    this.patch(device.id, (prev) => ({
      ...prev,
      updatingAgentIds: { ...prev.updatingAgentIds, [agentId]: true },
    }))
    try {
      const outcome = await tunnelManager.updateAgentPackage(device, agentId)
      const clearSeq = this.deviceClearSeq.get(device.id) ?? 0
      if (startSeq < clearSeq) {
        return outcome
      }
      const isLatestUpdate = this.latestUpdateReqSeq.get(aKey) === startSeq
      if (!isLatestUpdate) {
        return outcome
      }
      const commitSeq = ++this.seqCounter
      this.committedAgentSeq.set(aKey, commitSeq)
      this.patch(device.id, (prev) => {
        const nextUpdating = { ...prev.updatingAgentIds }
        delete nextUpdating[agentId]
        const nextUpdates = { ...prev.updates }
        const applied = applyAgentUpdateResult(nextUpdates[agentId], outcome.result)
        if (applied) {
          nextUpdates[agentId] = applied
        }
        return {
          ...prev,
          updatingAgentIds: nextUpdating,
          updates: nextUpdates,
        }
      })
      return outcome
    } catch (err) {
      const clearSeq = this.deviceClearSeq.get(device.id) ?? 0
      const isLatestUpdate = this.latestUpdateReqSeq.get(aKey) === startSeq
      if (startSeq >= clearSeq && isLatestUpdate) {
        this.patch(device.id, (prev) => {
          if (!(agentId in prev.updatingAgentIds)) return prev
          const nextUpdating = { ...prev.updatingAgentIds }
          delete nextUpdating[agentId]
          return { ...prev, updatingAgentIds: nextUpdating }
        })
      }
      throw err
    }
  }

  clearDevice(deviceId: string): void {
    const clearSeq = ++this.seqCounter
    this.deviceClearSeq.set(deviceId, clearSeq)
    this.committedBulkSeq.delete(deviceId)
    this.latestBulkReqSeq.delete(deviceId)
    this.inflightAll.delete(deviceId)
    const prefix = `${deviceId}:`
    for (const k of this.committedAgentSeq.keys()) {
      if (k.startsWith(prefix)) this.committedAgentSeq.delete(k)
    }
    for (const k of this.latestOneReqSeq.keys()) {
      if (k.startsWith(prefix)) this.latestOneReqSeq.delete(k)
    }
    for (const k of this.latestUpdateReqSeq.keys()) {
      if (k.startsWith(prefix)) this.latestUpdateReqSeq.delete(k)
    }
    for (const k of this.inflightOne.keys()) {
      if (k.startsWith(prefix)) this.inflightOne.delete(k)
    }
    if (this.snapshots.delete(deviceId)) {
      this.emit()
    }
  }
}

export const agentUpdatesStore = new AgentUpdatesStore()

export function useDeviceAgentUpdates(deviceId: string | null | undefined): DeviceAgentUpdatesSnapshot {
  return useSyncExternalStore(
    agentUpdatesStore.subscribe,
    () => agentUpdatesStore.getSnapshot(deviceId),
    () => EMPTY_SNAPSHOT
  )
}
