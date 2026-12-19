"use client"

import { useSyncExternalStore } from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, AgentUpdateInfo, DeviceRecord, UpdateAgentPackageResult } from "@/lib/types/v3"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export interface DeviceAgentUpdatesSnapshot {
  updates: Record<string, AgentUpdateInfo>
  checkingAll: boolean
  checkingAgentIds: Record<string, boolean>
  updatingAgentIds: Record<string, boolean>
  lastError: string | null
  checkedOnce: boolean
}

const EMPTY_SNAPSHOT: DeviceAgentUpdatesSnapshot = {
  updates: {},
  checkingAll: false,
  checkingAgentIds: {},
  updatingAgentIds: {},
  lastError: null,
  checkedOnce: false,
}

class AgentUpdatesStore {
  private readonly snapshots = new Map<string, DeviceAgentUpdatesSnapshot>()
  private readonly listeners = new Set<() => void>()
  private readonly inflightAll = new Map<string, Promise<AgentUpdateInfo[]>>()
  private readonly inflightOne = new Map<string, Promise<AgentUpdateInfo | null>>()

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

  getSnapshot(deviceId: string | null | undefined): DeviceAgentUpdatesSnapshot {
    if (!deviceId) return EMPTY_SNAPSHOT
    return this.snapshots.get(deviceId) ?? EMPTY_SNAPSHOT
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

    this.patch(key, (prev) => ({ ...prev, checkingAll: true, lastError: null }))
    const run = tunnelManager
      .checkAgentUpdates(device, { force })
      .then((list) => {
        this.patch(key, (prev) => {
          const merged = { ...prev.updates }
          for (const item of list) {
            merged[item.agent_id] = item
          }
          return {
            ...prev,
            updates: merged,
            checkingAll: false,
            lastError: null,
            checkedOnce: true,
          }
        })
        return list
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.patch(key, (prev) => ({
          ...prev,
          checkingAll: false,
          lastError: message,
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
    const key = `${device.id}:${agentId}`
    const existing = this.inflightOne.get(key)
    if (existing && !force) return existing

    this.patch(device.id, (prev) => ({
      ...prev,
      checkingAgentIds: { ...prev.checkingAgentIds, [agentId]: true },
    }))

    const run = tunnelManager
      .checkAgentUpdates(device, { agentId, force })
      .then((list) => {
        const found = list.find((item) => item.agent_id === agentId) ?? list[0] ?? null
        this.patch(device.id, (prev) => {
          const nextChecking = { ...prev.checkingAgentIds }
          delete nextChecking[agentId]
          return {
            ...prev,
            checkingAgentIds: nextChecking,
            updates: found ? { ...prev.updates, [agentId]: found } : prev.updates,
          }
        })
        return found
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.patch(device.id, (prev) => {
          const nextChecking = { ...prev.checkingAgentIds }
          delete nextChecking[agentId]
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
    this.patch(device.id, (prev) => ({
      ...prev,
      updatingAgentIds: { ...prev.updatingAgentIds, [agentId]: true },
    }))
    try {
      const outcome = await tunnelManager.updateAgentPackage(device, agentId)
      this.patch(device.id, (prev) => {
        const nextUpdating = { ...prev.updatingAgentIds }
        delete nextUpdating[agentId]
        const nextUpdates = { ...prev.updates }
        if (outcome.result.state === "succeeded") {
          const prevInfo = nextUpdates[agentId]
          const nextVer = outcome.result.version ?? prevInfo?.latest_version ?? prevInfo?.current_version ?? null
          nextUpdates[agentId] = {
            agent_id: agentId,
            supported: true,
            status: "up_to_date",
            current_version: nextVer,
            latest_version: nextVer,
            update_available: false,
            can_update: prevInfo?.can_update ?? true,
            update_method: prevInfo?.update_method ?? null,
            update_command: prevInfo?.update_command ?? null,
            ...(prevInfo?.update_managed_by ? { update_managed_by: prevInfo.update_managed_by } : {}),
            checked_at: new Date().toISOString(),
            cached: false,
            error: null,
          }
        }
        return {
          ...prev,
          updatingAgentIds: nextUpdating,
          updates: nextUpdates,
        }
      })
      return outcome
    } catch (err) {
      this.patch(device.id, (prev) => {
        const nextUpdating = { ...prev.updatingAgentIds }
        delete nextUpdating[agentId]
        return { ...prev, updatingAgentIds: nextUpdating }
      })
      throw err
    }
  }

  clearDevice(deviceId: string): void {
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
