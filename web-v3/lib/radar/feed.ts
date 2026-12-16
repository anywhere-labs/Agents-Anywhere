"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"

import type { SessionMergeState } from "@/lib/mesh/session-merge"
import { useWorkbench, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import { isCloudRelayedLanDevice, type DeviceRecord, type SessionSummary } from "@/lib/types/v3"
import { isRemoteEncryptedDevice, projectName } from "@/lib/workbench/tree"

import { radarKey, type Source, type Status, type Team, type Watch } from "./model"
import { EMPTY_RADAR_SLOTS, getRadarSlotPool, sameSlotTarget, type SlotTarget } from "./slots"

type FeedDevices = Pick<WorkbenchContextValue,
  "devices" | "meshConnected" | "deviceTrusts" | "encryptedMeshStates" | "isLocalDevice" |
  "radarSummaryDisconnected" | "radarLocalSummariesReady" | "radarLocalDeviceIds">
const EMPTY_SOURCES: Source[] = []
const EMPTY_TEAMS: Record<string, Team> = {}
const NO_TARGETS: SlotTarget[] = []
const offlineSubscribe = () => () => {}
const emptySnapshot = () => EMPTY_RADAR_SLOTS

function nativeStatus(session: SessionSummary, reachable: boolean): Status {
  if (!reachable || session.state === "disconnected") return "offline"
  if (session.state === "waiting" || session.state === "running" || session.state === "error") return session.state
  return session.unread ? "unread" : "idle"
}

function deviceReachable(device: DeviceRecord, input: FeedDevices): boolean {
  if (device.presence !== "online") return false
  if (device.is_local || input.isLocalDevice(device.id)) return true
  // A local LAN peer's presence is independent of the cloud control plane; a cloud relay is not.
  if (device.is_lan && !isCloudRelayedLanDevice(device)) return true
  const trust = input.deviceTrusts[device.id]
  if (isRemoteEncryptedDevice(device, { hasTrust: Boolean(trust) })) {
    // Radar does not activate the encrypted tunnel or bypass existing pin/pairing checks.
    return device.mode_hint === "encrypted" && Boolean(trust) && input.encryptedMeshStates[device.id]?.status === "ready"
  }
  return input.meshConnected
}

/** Use the native summary slice directly: the merged UI list may overlay first-message title previews. */
export function radarSources(input: FeedDevices, mergeState: SessionMergeState): Source[] {
  const sources: Source[] = []
  for (const device of input.devices) {
    const local = Boolean(device.is_local || input.isLocalDevice(device.id))
    if (local ? input.radarLocalSummariesReady !== true : input.radarLocalDeviceIds?.has(device.id)) continue
    const slice = mergeState.byDevice[device.id]
    if (!slice) continue
    const reachable = deviceReachable(device, input) && !input.radarSummaryDisconnected?.has(device.id) && slice.status === "ok" && !slice.stale
    for (const session of slice.sessions) {
      if (session.device_id !== device.id || !session.id || session.hidden || session.archived) continue
      const updated = Date.parse(session.updated_at)
      const title = session.title?.trim() ?? ""
      const name = device.name?.trim() ?? ""
      sources.push({
        key: radarKey(device.id, session.id),
        deviceId: device.id,
        sessionId: session.id,
        device: name === device.id ? "" : name,
        title: title === session.id ? "" : title,
        project: session.cwd ? projectName(session.cwd) : "",
        status: nativeStatus(session, reachable),
        unread: session.unread === true,
        updated: Number.isFinite(updated) ? updated : 0,
      })
    }
  }
  return sources
}

/** Only explicitly followed, observable sessions on a reachable device are eligible. */
export function radarSlotTargets(sources: readonly Source[], devices: readonly DeviceRecord[], watches: readonly Watch[]): SlotTarget[] {
  const byKey = new Map(sources.filter((s) => s.status !== "offline").map((s) => [s.key, s]))
  const byDevice = new Map(devices.map((d) => [d.id, d]))
  const seen = new Set<string>()
  const targets: SlotTarget[] = []
  for (const watch of watches) {
    const source = byKey.get(watch.key)
    if (!source || seen.has(watch.key)) continue
    const device = byDevice.get(source.deviceId)
    if (device?.presence !== "online") continue
    seen.add(watch.key)
    targets.push({ key: watch.key, device, sessionId: source.sessionId, active: source.status === "running" || source.status === "waiting" })
  }
  return targets
}

export function useRadarFeed(watches: Watch[], swarm: boolean): { sources: Source[]; teams: Record<string, Team> } {
  const input = useWorkbench()
  const {
    mergeState, devices, sessionSummariesReady, tunnelManager, meshConnected, deviceTrusts, encryptedMeshStates,
    isLocalDevice, radarSummaryDisconnected, radarLocalSummariesReady, radarLocalDeviceIds,
  } = input
  const available = Boolean(sessionSummariesReady && tunnelManager)
  const sources = useMemo(() => available
    ? radarSources({
        devices, meshConnected, deviceTrusts, encryptedMeshStates, isLocalDevice,
        radarSummaryDisconnected, radarLocalSummariesReady, radarLocalDeviceIds,
      }, mergeState)
    : EMPTY_SOURCES,
  [available, devices, meshConnected, deviceTrusts, encryptedMeshStates, isLocalDevice, mergeState,
    radarSummaryDisconnected, radarLocalSummariesReady, radarLocalDeviceIds])
  const pool = available && swarm && tunnelManager ? getRadarSlotPool(tunnelManager) : undefined
  const [consumer] = useState(() => Symbol("radar-slots"))
  const targets = useMemo(() => pool ? radarSlotTargets(sources, devices, watches) : NO_TARGETS, [pool, sources, devices, watches])
  const snapshot = useSyncExternalStore(pool?.subscribe ?? offlineSubscribe, pool?.getSnapshot ?? emptySnapshot, emptySnapshot)

  useEffect(() => {
    if (!pool) return
    return () => pool.setTargets(consumer, NO_TARGETS)
  }, [pool, consumer])
  useEffect(() => {
    pool?.setTargets(consumer, targets)
  }, [pool, consumer, targets])

  const teams = useMemo(() => {
    if (!snapshot.size || !targets.length) return EMPTY_TEAMS
    const teams: Record<string, Team> = {}
    for (const target of targets) {
      const received = snapshot.get(target.key)
      if (received && sameSlotTarget(target, received.target)) teams[target.key] = received.team
    }
    return teams
  }, [snapshot, targets])
  return { sources, teams }
}
