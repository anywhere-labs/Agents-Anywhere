"use client"

/**
 * Sidebar drag-and-drop state and ordering/mutation handlers for devices, projects, and sessions
 * (reordering, pinning, hiding with undo, mark-all-read, session rename, and clipboard copy).
 */

import { useState, type Dispatch, type SetStateAction } from "react"
import { toast } from "sonner"

import type { useI18n } from "@/components/i18n-provider"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import {
  canonicalOrderDeviceId,
  canonicalProjectOrderKey,
  canonicalSessionOrderKey,
  computeNextOrderWatermark,
  moveWithOrderState,
  type DropTarget,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import { toggleIn, type useLocalPrefs } from "@/lib/workbench/local-prefs"
import { sessionHref, sessionKey, type CrossDeviceProjectGroup } from "@/lib/workbench/tree"

import type { SidebarDragState } from "./shared"

type TranslateFn = ReturnType<typeof useI18n>["t"]
type SetLocalPrefsFn = ReturnType<typeof useLocalPrefs>[1]

export interface UseSidebarReorderOptions {
  pathname: string
  devices: DeviceRecord[]
  excludedDeviceIds: Set<string>
  canonicalDeviceMap: Map<string, string>
  sidebarOrder: SidebarOrderState
  tunnelManager: DeviceTunnelManager | null
  unreadSessions: SessionSummary[]
  isPinned: (s: SessionSummary) => boolean
  isSharedDeviceId: (id: string) => boolean
  go: (href: string) => void
  setPrefs: SetLocalPrefsFn
  patchLocalSessionMeta: (
    deviceId: string,
    sessionId: string,
    patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>
  ) => void
  refreshSessions: (deviceId?: string) => Promise<void>
  ensureDeviceProject: (
    deviceId: string,
    cwd: string,
    name?: string,
    insertAt?: "start" | "chronological" | "end"
  ) => Promise<ProjectRecordView>
  updateDeviceProject: (
    deviceId: string,
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean }
  ) => Promise<ProjectRecordView>
  reorderDeviceProject: (
    deviceId: string,
    projectId: string,
    prevId?: string | null,
    nextId?: string | null,
    orderedIds?: readonly string[]
  ) => Promise<ProjectRecordView>
  reorderDeviceSession: (
    deviceId: string,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null,
    orderedIds?: readonly string[]
  ) => Promise<void>
  commitSidebarOrder: (patch: SidebarOrderState) => void
  setDeviceSessionHidden: (
    deviceId: string,
    sessionId: string,
    hidden: boolean,
    opts?: { unpin?: boolean }
  ) => Promise<{ unhidParentProject?: ProjectRecordView }>
  renaming: { session: SessionSummary; title: string } | null
  setRenaming: Dispatch<SetStateAction<{ session: SessionSummary; title: string } | null>>
  t: TranslateFn
}

export function useSidebarReorder({
  pathname,
  devices,
  excludedDeviceIds,
  canonicalDeviceMap,
  sidebarOrder,
  tunnelManager,
  unreadSessions,
  isPinned,
  isSharedDeviceId,
  go,
  setPrefs,
  patchLocalSessionMeta,
  refreshSessions,
  ensureDeviceProject,
  updateDeviceProject,
  reorderDeviceProject,
  reorderDeviceSession,
  commitSidebarOrder,
  setDeviceSessionHidden,
  renaming,
  setRenaming,
  t,
}: UseSidebarReorderOptions) {
  const [dragState, setDragState] = useState<SidebarDragState>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)

  const copyText = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))
  }

  const togglePin = (s: SessionSummary) => {
    const nextPinned = !isPinned(s)
    setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(s), nextPinned) }))
    patchLocalSessionMeta(s.device_id, s.id, { pinned: nextPinned })
    const dev = devices.find((d) => d.id === s.device_id)
    if (tunnelManager && dev && dev.presence === "online") {
      void tunnelManager
        .setSessionPinned(dev, s.id, nextPinned)
        .catch(() => {
          void refreshSessions(s.device_id)
        })
    }
  }

  const markAllRead = async (targets: readonly SessionSummary[] = unreadSessions) => {
    if (!tunnelManager || targets.length === 0) return
    const failedDeviceIds = new Set<string>()
    const calls = targets.map((s) => {
      patchLocalSessionMeta(s.device_id, s.id, { unread: false })
      const dev = devices.find((d) => d.id === s.device_id)
      if (!dev || dev.presence !== "online") return Promise.resolve()
      return tunnelManager.markSessionRead(dev, s.id).catch(() => {
        failedDeviceIds.add(s.device_id)
      })
    })
    await Promise.all(calls)
    for (const failedDevId of failedDeviceIds) {
      void refreshSessions(failedDevId)
    }
  }

  const ensureProjectId = async (
    deviceId: string,
    project: { id?: string; cwd: string; name: string },
    insertAt?: "start" | "chronological" | "end"
  ): Promise<string> => {
    if (project.id) return project.id
    const created = await ensureDeviceProject(deviceId, project.cwd, project.name, insertAt)
    return created.id
  }

  const syncManualSortMode = (deviceId: string) => {
    if (!tunnelManager) return
    const cached = deviceInfoCache.get(tunnelManager, deviceId)
    if (cached.settings && cached.settings.sort_mode !== "manual") {
      deviceInfoCache.patchSettings(tunnelManager, deviceId, { ...cached.settings, sort_mode: "manual" })
    }
    const dev = devices.find((d) => d.id === deviceId)
    if (dev && dev.presence === "online") {
      void deviceInfoCache.load(tunnelManager, dev, true)
    }
  }

  const moveDevice = (fromIndex: number, toIndex: number) => {
    const visibleDeviceIds = devices.map((d) => canonicalOrderDeviceId(d))
    const nextPart = moveWithOrderState(
      sidebarOrder.devices,
      visibleDeviceIds,
      fromIndex,
      toIndex,
      computeNextOrderWatermark([])
    )
    if (!nextPart) return
    commitSidebarOrder({ devices: nextPart })
  }

  const moveProject = async (
    deviceId: string,
    list: readonly { id?: string; cwd: string; name: string; pinned?: boolean }[],
    fromIndex: number,
    toIndex: number
  ) => {
    if (isSharedDeviceId(deviceId)) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = Boolean(target.pinned)
    if (Boolean(list[toIndex]?.pinned) !== targetPinned) return
    const partition = list.filter((item) => Boolean(item.pinned) === targetPinned)
    const partFrom = partition.indexOf(target)
    const partTo = partition.indexOf(list[toIndex]!)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    try {
      const targetId = await ensureProjectId(deviceId, target, "chronological")
      const without = partition.filter((_, i) => i !== partFrom)
      const insertAt = Math.min(partTo, without.length)
      const prevProj = insertAt > 0 ? without[insertAt - 1]! : null
      const nextProj = insertAt < without.length ? without[insertAt]! : null
      const prevId = prevProj ? await ensureProjectId(deviceId, prevProj, "chronological") : null
      const nextId = nextProj ? await ensureProjectId(deviceId, nextProj, "chronological") : null
      const nextPartition = [...without.slice(0, insertAt), target, ...without.slice(insertAt)]
      const orderedIds: string[] = []
      for (const item of nextPartition) {
        if (item === target) orderedIds.push(targetId)
        else if (item === prevProj && prevId) orderedIds.push(prevId)
        else if (item === nextProj && nextId) orderedIds.push(nextId)
        else if (item.id) orderedIds.push(item.id)
      }
      await reorderDeviceProject(deviceId, targetId, prevId, nextId, orderedIds)
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveProjectInSection = async (
    sectionList: readonly CrossDeviceProjectGroup[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
  ) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= sectionList.length ||
      toIndex >= sectionList.length
    ) {
      return
    }
    const target = sectionList[fromIndex]!
    const targetPinned = Boolean(target.pinned)
    if (Boolean(sectionList[toIndex]?.pinned) !== targetPinned) return
    const partition = sectionList.filter((item) => Boolean(item.pinned) === targetPinned)
    const partFrom = partition.findIndex((item) => item.key === target.key)
    const partTo = partition.findIndex((item) => item.key === sectionList[toIndex]!.key)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return

    const isIsolatedDrillView = Boolean(
      opts?.isolatedDeviceId &&
        (isSharedDeviceId(opts.isolatedDeviceId) || excludedDeviceIds.has(opts.isolatedDeviceId))
    )

    // Always commit the unified `sidebarOrder` partition FIRST on Page 1 (regardless of how many
    // devices are currently online or filtered) so UI updates optimistically at 0ms and `set_sidebar_order`
    // lands on the device queue strictly before `reorder_project`.
    if (!isIsolatedDrillView) {
      const visibleKeys = partition.map((g) =>
        canonicalProjectOrderKey(g.deviceId, g.cwd, canonicalDeviceMap)
      )
      const watermark = computeNextOrderWatermark(partition.map((g) => g.updated_at))
      const currentPart = targetPinned ? sidebarOrder.pinned_projects : sidebarOrder.projects
      const nextPart = moveWithOrderState(currentPart, visibleKeys, partFrom, partTo, watermark)
      if (nextPart) {
        commitSidebarOrder(targetPinned ? { pinned_projects: nextPart } : { projects: nextPart })
      }
    }

    if (!target.deviceOnline || isSharedDeviceId(target.deviceId)) return
    const nextPartition = [...partition]
    const [moved] = nextPartition.splice(partFrom, 1)
    if (!moved) return
    nextPartition.splice(partTo, 0, moved)

    const prevSameDev = partition.filter((g) => g.deviceId === target.deviceId)
    const nextSameDev = nextPartition.filter((g) => g.deviceId === target.deviceId)
    const prevSameIdx = prevSameDev.findIndex((g) => g.key === target.key)
    const nextSameIdx = nextSameDev.findIndex((g) => g.key === target.key)
    if (prevSameIdx < 0 || nextSameIdx < 0 || prevSameIdx === nextSameIdx) return
    await moveProject(target.deviceId, prevSameDev, prevSameIdx, nextSameIdx)
  }

  const movePinnedSession = async (
    list: readonly SessionSummary[],
    fromIndex: number,
    toIndex: number,
    opts?: { isolatedDeviceId?: string }
  ) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= list.length ||
      toIndex >= list.length
    ) {
      return
    }
    const target = list[fromIndex]!
    const isIsolatedDrillView = Boolean(
      opts?.isolatedDeviceId &&
        (isSharedDeviceId(opts.isolatedDeviceId) || excludedDeviceIds.has(opts.isolatedDeviceId))
    )
    if (!isIsolatedDrillView) {
      const visibleKeys = list.map((s) =>
        canonicalSessionOrderKey(s.device_id, s.id, canonicalDeviceMap)
      )
      const watermark = computeNextOrderWatermark(list.map((s) => s.updated_at))
      const nextPart = moveWithOrderState(
        sidebarOrder.pinned_sessions,
        visibleKeys,
        fromIndex,
        toIndex,
        watermark
      )
      if (nextPart) {
        commitSidebarOrder({ pinned_sessions: nextPart })
      }
    }

    const devOnline = devices.find((d) => d.id === target.device_id)?.presence === "online"
    if (!devOnline || isSharedDeviceId(target.device_id) || !target.pinned) return

    const nextList = [...list]
    const [moved] = nextList.splice(fromIndex, 1)
    if (!moved) return
    nextList.splice(toIndex, 0, moved)

    const prevSameDev = list.filter((s) => s.device_id === target.device_id && s.pinned)
    const nextSameDev = nextList.filter((s) => s.device_id === target.device_id && s.pinned)
    const prevSameIdx = prevSameDev.findIndex((s) => s.id === target.id)
    const nextSameIdx = nextSameDev.findIndex((s) => s.id === target.id)
    if (prevSameIdx < 0 || nextSameIdx < 0 || prevSameIdx === nextSameIdx) return
    const prevId = nextSameIdx > 0 ? nextSameDev[nextSameIdx - 1]!.id : null
    const nextId = nextSameIdx < nextSameDev.length - 1 ? nextSameDev[nextSameIdx + 1]!.id : null
    try {
      await reorderDeviceSession(
        target.device_id,
        target.id,
        prevId,
        nextId,
        nextSameDev.map((s) => s.id)
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const moveSession = async (
    deviceId: string,
    list: SessionSummary[],
    fromIndex: number,
    toIndex: number
  ) => {
    if (isSharedDeviceId(deviceId)) return
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= list.length) return
    const target = list[fromIndex]!
    const targetPinned = isPinned(target)
    if (isPinned(list[toIndex]!) !== targetPinned) return
    const partition = list.filter((item) => isPinned(item) === targetPinned)
    const partFrom = partition.findIndex((item) => item.id === target.id)
    const partTo = partition.findIndex((item) => item.id === list[toIndex]!.id)
    if (partFrom < 0 || partTo < 0 || partFrom === partTo) return
    const without = partition.filter((_, i) => i !== partFrom)
    const insertAt = Math.min(partTo, without.length)
    const prevId = insertAt > 0 ? without[insertAt - 1]!.id : null
    const nextId = insertAt < without.length ? without[insertAt]!.id : null
    const nextPartition = [...without.slice(0, insertAt), target, ...without.slice(insertAt)]
    try {
      await reorderDeviceSession(
        deviceId,
        target.id,
        prevId,
        nextId,
        nextPartition.map((item) => item.id)
      )
      if (!targetPinned) syncManualSortMode(deviceId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const hideSession = async (target: SessionSummary) => {
    const wasPinned = isPinned(target)
    try {
      setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(target), false) }))
      await setDeviceSessionHidden(target.device_id, target.id, true, { unpin: wasPinned })
      if (pathname === sessionHref(target.device_id, target.id)) {
        go("/")
      }
      toast.success(t("conv.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void setDeviceSessionHidden(target.device_id, target.id, false)
              .then(() => toast.success(t("conv.unhiddenToast")))
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          },
        },
      })
    } catch (err) {
      if (wasPinned) {
        setPrefs((p) => ({ pins: toggleIn(p.pins, sessionKey(target), true) }))
      }
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const hideProject = async (project: CrossDeviceProjectGroup) => {
    try {
      const id = await ensureProjectId(project.deviceId, project, "chronological")
      const wasPinned = Boolean(project.pinned)
      await updateDeviceProject(project.deviceId, id, { pinned: false, archived: true })
      // Intentionally retain the project's key inside `sidebarOrder` so clicking Undo restores
      // it back to its exact original slot (slot-preserving merge keeps hidden entries inert).
      toast.success(t("projects.hiddenToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void updateDeviceProject(project.deviceId, id, {
              archived: false,
              ...(wasPinned ? { pinned: true } : {}),
            })
              .then(() => toast.success(t("device.unhiddenToast")))
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          },
        },
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const submitRename = async () => {
    if (!renaming || !tunnelManager) return
    const next = renaming.title.trim()
    const target = renaming.session
    const dev = devices.find((d) => d.id === target.device_id)
    setRenaming(null)
    if (!next || !dev || next === target.title) return
    patchLocalSessionMeta(target.device_id, target.id, { title: next })
    try {
      await tunnelManager.renameSession(dev, target.id, next)
    } catch (err) {
      patchLocalSessionMeta(target.device_id, target.id, { title: target.title })
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return {
    dragState,
    setDragState,
    dropTarget,
    setDropTarget,
    copyText,
    togglePin,
    markAllRead,
    ensureProjectId,
    moveDevice,
    moveProjectInSection,
    movePinnedSession,
    moveSession,
    hideSession,
    hideProject,
    submitRename,
  }
}
