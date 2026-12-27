"use client"

// Docked `@` resource mention picker above the composer.
// Aggregates Sessions, Projects, Agents, Devices, and live-searched Files across connected devices.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  FileTextIcon,
  FolderIcon,
  FolderSearchIcon,
  ImageIcon,
  Loader2Icon,
  LockIcon,
  UsersIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { isDeviceEncrypted, resolveDeviceColor } from "@/components/workbench/device-status"
import { IMAGE_EXT } from "@/components/workbench/file-browser"
import { useSessionGroupMembership } from "@/lib/chat/chat-context"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type { ClientDeviceTrustRecord, DeviceRecord, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import type { ComposerGroupContext, ComposerMention, MentionKind } from "@/lib/workbench/composer-mentions"
import { buildGroupMemberMentionOptions, toComposerGroupContext } from "@/lib/workbench/group-mentions"
import { buildTemporarySessionContext, deviceInfoCache } from "@/lib/workbench/device-info"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  deviceProjects,
  explicitProjectCwdSet,
  filterVisibleSessions,
  formatProjectDisplayName,
  matchesQuery,
  resolveProjectCwd,
  tildePath,
} from "@/lib/workbench/tree"

export type MentionCategory = "all" | MentionKind

export interface MentionContext {
  /** Active conversation's device id (boosted in ranking & default target for file search). */
  deviceId?: string | null
  /** Active conversation's working directory (default root for file search). */
  cwd?: string | null
  /** Current session id (excluded from self-mention noise in the sessions list). */
  sessionId?: string | null
  /** True when inside the built-in Orches web assistant (uses MCP tool guidance instead of `orches` CLI). */
  isOrchesAssistant?: boolean
  /** Optional explicit group context (falls back automatically to `useSessionGroupMembership`). */
  groupContext?: ComposerGroupContext | null
}

export interface MentionOption {
  mention: ComposerMention
  meta?: string
  hint?: string
  /** Optional relative path or secondary line for files. */
  sub?: string
}

export interface MentionSection {
  kind: MentionKind
  items: { option: MentionOption; flatIndex: number }[]
}

interface FileEntryLite {
  name: string
  path: string
  is_dir: boolean
  size: number
}

// Short-lived cache for empty-query directory listings so opening `@` feels instantaneous.
const DIR_LIST_CACHE_TTL_MS = 30_000
const dirListCache = new Map<string, { at: number; entries: FileEntryLite[] }>()

const EMPTY_DEVICES: DeviceRecord[] = []
const EMPTY_SESSIONS: SessionSummary[] = []
const EMPTY_PROJECTS_MAP: Record<string, ProjectRecordView[]> = {}
const EMPTY_TRUSTS: Record<string, ClientDeviceTrustRecord> = {}
const EMPTY_FILE_ENTRIES: FileEntryLite[] = []
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

const CATEGORY_ORDER: readonly MentionCategory[] = ["all", "session", "project", "agent", "device", "file"]

function isImageFilename(name: string): boolean {
  return IMAGE_EXT.test(name)
}

function relativeToRoot(fullPath: string, root: string): string {
  const normRoot = root.replace(/[\\/]+$/, "")
  if (!normRoot || normRoot === "~") return tildePath(fullPath)
  if (fullPath.startsWith(`${normRoot}/`) || fullPath.startsWith(`${normRoot}\\`)) {
    return fullPath.slice(normRoot.length + 1)
  }
  return tildePath(fullPath)
}

function rankMatch(label: string, haystack: string, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  if (!matchesQuery(haystack, q)) return 0
  const lowLabel = label.toLowerCase()
  if (lowLabel === q) return 4
  if (lowLabel.startsWith(q)) return 3
  if (lowLabel.includes(q)) return 2
  return 1
}

export interface MentionCandidatesResult {
  hasWorkbench: boolean
  hasGroupMembers: boolean
  items: MentionOption[]
  sections: MentionSection[]
  fileSearchLoading: boolean
  fileSearchError: string | null
  reachableDevices: DeviceRecord[]
  activeFileDevice: DeviceRecord | null
  effectiveFileCwd: string
}

interface MentionWorkbenchSnapshot {
  devices: DeviceRecord[]
  rawSessions: SessionSummary[]
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  deviceTrusts: Record<string, ClientDeviceTrustRecord>
  deviceColors: Record<string, string> | undefined
  infoVersion: number
}

export function useMentionCandidates({
  open,
  query,
  category,
  fileDeviceId,
  context,
}: {
  open: boolean
  query: string
  category: MentionCategory
  fileDeviceId: string | null
  context?: MentionContext
}): MentionCandidatesResult {
  const { t, locale } = useI18n()
  const workbench = useOptionalWorkbench()
  const liveInfoVersion = useSyncExternalStore(
    deviceInfoCache.subscribe,
    deviceInfoCache.version,
    deviceInfoCache.version
  )

  const liveDevices = workbench?.devices ?? EMPTY_DEVICES
  const liveRawSessions = workbench?.sessions ?? EMPTY_SESSIONS
  const liveDeviceProjectsMap = workbench?.deviceProjectsMap ?? EMPTY_PROJECTS_MAP
  const liveDeviceTrusts = workbench?.deviceTrusts ?? EMPTY_TRUSTS
  const liveDeviceColors = workbench?.preferences?.deviceColors
  const tunnelManager = workbench?.tunnelManager ?? null
  const isLocalDevice = workbench?.isLocalDevice
  const [prefs] = useLocalPrefs(workbench?.activeAccount?.accountId)
  const localPins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const contextDeviceId = context?.deviceId ?? null
  const contextCwd = context?.cwd ?? null
  const contextSessionId = context?.sessionId ?? null
  const liveGroupMembership = useSessionGroupMembership(contextDeviceId, contextSessionId)
  const resolvedGroupContext = useMemo(
    () => context?.groupContext ?? toComposerGroupContext(liveGroupMembership),
    [context?.groupContext, liveGroupMembership]
  )
  const hasGroupMembers = Boolean(resolvedGroupContext && resolvedGroupContext.members.length > 0)

  // Freeze non-file workbench lists while the `@` popover is open so live status heartbeats,
  // running agent turns, and `updated_at` ticks never re-sort or re-render options under the user's keyboard.
  // Refresh the snapshot each time the menu transitions from closed -> open (or once if opened before cold-boot hydration).
  const [frozen, setFrozen] = useState<{ open: boolean; snap: MentionWorkbenchSnapshot }>(() => ({
    open,
    snap: {
      devices: liveDevices,
      rawSessions: liveRawSessions,
      deviceProjectsMap: liveDeviceProjectsMap,
      deviceTrusts: liveDeviceTrusts,
      deviceColors: liveDeviceColors,
      infoVersion: liveInfoVersion,
    },
  }))
  const shouldRefreshSnapshot =
    open !== frozen.open ||
    (open && frozen.snap.devices.length === 0 && liveDevices.length > 0)
  const effectiveSnap: MentionWorkbenchSnapshot = shouldRefreshSnapshot
    ? {
        devices: liveDevices,
        rawSessions: liveRawSessions,
        deviceProjectsMap: liveDeviceProjectsMap,
        deviceTrusts: liveDeviceTrusts,
        deviceColors: liveDeviceColors,
        infoVersion: liveInfoVersion,
      }
    : frozen.snap
  if (shouldRefreshSnapshot) {
    setFrozen({ open, snap: effectiveSnap })
  }

  const devices = open ? effectiveSnap.devices : liveDevices
  const rawSessions = open ? effectiveSnap.rawSessions : liveRawSessions
  const deviceProjectsMap = open ? effectiveSnap.deviceProjectsMap : liveDeviceProjectsMap
  const deviceTrusts = open ? effectiveSnap.deviceTrusts : liveDeviceTrusts
  const deviceColors = open ? effectiveSnap.deviceColors : liveDeviceColors
  const infoVersion = open ? effectiveSnap.infoVersion : liveInfoVersion

  // Online devices we can safely query for files/status without triggering pairing errors.
  const reachableDevices = useMemo(() => {
    return devices
      .filter((d) => {
        if (d.presence !== "online") return false
        const encrypted = isDeviceEncrypted(d, deviceTrusts[d.id])
        if (!encrypted) return true
        return Boolean(deviceTrusts[d.id] || d.is_local || isLocalDevice?.(d.id))
      })
      .toSorted((a, b) => {
        if (a.id === contextDeviceId) return -1
        if (b.id === contextDeviceId) return 1
        return a.name.localeCompare(b.name)
      })
  }, [contextDeviceId, deviceTrusts, devices, isLocalDevice])

  // Lazily hydrate cached device statuses (runtimes & colors) for reachable online devices once opened.
  // Keyed on primitive device IDs so object identity churn never re-triggers the effect.
  const reachableDevicesRef = useRef(reachableDevices)
  useIsomorphicLayoutEffect(() => {
    reachableDevicesRef.current = reachableDevices
  }, [reachableDevices])
  const reachableIdsKey = reachableDevices.map((d) => d.id).join("\0")
  useEffect(() => {
    if (!open || !tunnelManager || !reachableIdsKey) return
    for (const d of reachableDevicesRef.current) {
      if (!deviceInfoCache.get(tunnelManager, d.id).status) {
        void deviceInfoCache.load(tunnelManager, d)
      }
    }
  }, [open, reachableIdsKey, tunnelManager])

  const activeFileDevice = useMemo(() => {
    if (fileDeviceId) {
      const explicit = reachableDevices.find((d) => d.id === fileDeviceId)
      if (explicit) return explicit
    }
    if (contextDeviceId) {
      const current = reachableDevices.find((d) => d.id === contextDeviceId)
      if (current) return current
    }
    return reachableDevices[0] ?? null
  }, [contextDeviceId, fileDeviceId, reachableDevices])

  const tempContext = useMemo(() => {
    void infoVersion
    return buildTemporarySessionContext(
      devices.map((d) => d.id),
      tunnelManager
    )
  }, [devices, infoVersion, tunnelManager])

  const sessions = useMemo(
    () => filterVisibleSessions(rawSessions, deviceProjectsMap, { tempContext, localPins }),
    [deviceProjectsMap, localPins, rawSessions, tempContext]
  )

  const effectiveFileCwd = useMemo(() => {
    void infoVersion
    if (!activeFileDevice) return "~"
    if (activeFileDevice.id === contextDeviceId && contextCwd?.trim()) {
      return contextCwd.trim()
    }
    const devSessions = sessions.filter((s) => s.device_id === activeFileDevice.id)
    const projs = deviceProjects(
      devSessions,
      [],
      deviceProjectsMap[activeFileDevice.id] ?? [],
      tempContext,
      { deviceId: activeFileDevice.id }
    )
    if (projs[0]?.cwd) return projs[0].cwd
    const cachedCwd = tunnelManager ? deviceInfoCache.get(tunnelManager, activeFileDevice.id).status?.cwd : null
    return cachedCwd || "~"
  }, [activeFileDevice, contextCwd, contextDeviceId, deviceProjectsMap, infoVersion, sessions, tempContext, tunnelManager])

  // Live file listing / search on `activeFileDevice` under `effectiveFileCwd`.
  const wantsFiles = open && (category === "all" || category === "file")
  const trimmedQuery = query.trim()
  const fileSearchKey =
    wantsFiles && tunnelManager && activeFileDevice
      ? `${activeFileDevice.id}\0${effectiveFileCwd}\0${trimmedQuery}`
      : null

  const [fileState, setFileState] = useState<{
    key: string | null
    entries: FileEntryLite[]
    error: string | null
  }>({ key: null, entries: EMPTY_FILE_ENTRIES, error: null })
  const fileReqSeqRef = useRef(0)

  const activeFileDeviceRef = useRef<DeviceRecord | null>(activeFileDevice)
  useIsomorphicLayoutEffect(() => {
    activeFileDeviceRef.current = activeFileDevice
  }, [activeFileDevice])

  useEffect(() => {
    const dev = activeFileDeviceRef.current
    if (!fileSearchKey || !tunnelManager || !dev) return

    const seq = ++fileReqSeqRef.current
    const cwd = effectiveFileCwd
    const key = fileSearchKey
    let cancelled = false

    const run = async () => {
      if (!trimmedQuery) {
        const cacheKey = `${dev.id}:${cwd}`
        const cached = dirListCache.get(cacheKey)
        if (cached && Date.now() - cached.at < DIR_LIST_CACHE_TTL_MS) {
          if (!cancelled && fileReqSeqRef.current === seq) {
            setFileState({ key, entries: cached.entries, error: null })
          }
          return
        }
        try {
          const res = await tunnelManager.listDirs(dev, cwd, false)
          if (cancelled || fileReqSeqRef.current !== seq) return
          const sorted = res.entries
            .toSorted((a, b) => Number(a.is_dir) - Number(b.is_dir) || a.name.localeCompare(b.name))
            .slice(0, 30)
            .map((e) => ({ name: e.name, path: e.path, is_dir: e.is_dir, size: e.size }))
          dirListCache.set(cacheKey, { at: Date.now(), entries: sorted })
          setFileState({ key, entries: sorted, error: null })
        } catch (err) {
          if (cancelled || fileReqSeqRef.current !== seq) return
          setFileState({ key, entries: EMPTY_FILE_ENTRIES, error: err instanceof Error ? err.message : String(err) })
        }
        return
      }

      try {
        const res = await tunnelManager.searchFiles(dev, cwd, trimmedQuery)
        if (cancelled || fileReqSeqRef.current !== seq) return
        setFileState({ key, entries: res.entries.slice(0, 30), error: null })
      } catch (err) {
        if (cancelled || fileReqSeqRef.current !== seq) return
        setFileState({ key, entries: EMPTY_FILE_ENTRIES, error: err instanceof Error ? err.message : String(err) })
      }
    }

    const timer = window.setTimeout(() => void run(), trimmedQuery ? 160 : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [effectiveFileCwd, fileSearchKey, trimmedQuery, tunnelManager])

  const fileEntries = fileSearchKey && fileState.key === fileSearchKey ? fileState.entries : EMPTY_FILE_ENTRIES
  const fileSearchLoading = Boolean(fileSearchKey && fileState.key !== fileSearchKey)
  const fileSearchError = fileSearchKey && fileState.key === fileSearchKey ? fileState.error : null

  const hasWorkbench = Boolean(workbench)
  // Build ranked sections for all 5 resource types.
  const { items, sections } = useMemo(() => {
    void infoVersion
    if (!hasWorkbench || !open) {
      return { items: [] as MentionOption[], sections: [] as MentionSection[] }
    }

    const deviceMap = new Map<string, DeviceRecord>()
    const deviceColorMap = new Map<string, string | null>()
    const deviceEncryptedMap = new Map<string, boolean>()
    const projectNameByKey = new Map<string, string>()
    const explicitManualByDevice = new Map<string, ReadonlySet<string>>()

    for (const d of devices) {
      deviceMap.set(d.id, d)
      const cached = tunnelManager ? deviceInfoCache.get(tunnelManager, d.id) : null
      deviceColorMap.set(d.id, d.color ?? cached?.settings?.device_color ?? deviceColors?.[d.id] ?? null)
      deviceEncryptedMap.set(d.id, isDeviceEncrypted(d, deviceTrusts[d.id]))
      const records = deviceProjectsMap[d.id] ?? []
      explicitManualByDevice.set(d.id, explicitProjectCwdSet(records))
      for (const rec of records) {
        if (!rec.archived && rec.cwd && rec.name) {
          projectNameByKey.set(`${d.id}:${rec.cwd}`, rec.name)
        }
      }
    }

    const q = trimmedQuery
    const allMode = category === "all"
    const limitFor = (kind: MentionKind) => {
      if (!allMode) return 30
      if (q) return 6
      return kind === "agent" || kind === "device" ? 3 : 4
    }

    const byKind: Record<MentionKind, MentionOption[]> = {
      group_member: [],
      session: [],
      project: [],
      agent: [],
      device: [],
      file: [],
    }

    // 0. Same-group members ("This Group" tab)
    if (hasGroupMembers && (allMode || category === "group_member")) {
      byKind.group_member = buildGroupMemberMentionOptions(
        resolvedGroupContext,
        q,
        limitFor("group_member"),
        t("groups.leaderBadge")
      )
    }

    // 1. Sessions
    if (allMode || category === "session") {
      const scored: { score: number; updated: string; opt: MentionOption }[] = []
      for (const s of sessions) {
        if (contextDeviceId && contextSessionId && s.device_id === contextDeviceId && s.id === contextSessionId) {
          continue
        }
        const dev = deviceMap.get(s.device_id)
        const devName = dev?.name ?? s.device_id
        const runtimes = tunnelManager ? (deviceInfoCache.get(tunnelManager, s.device_id).status?.runtimes ?? []) : []
        const aName = agentLabel(s.agent, runtimes)
        const title = s.title || t("wb.untitled")
        const projectCwd = resolveProjectCwd(s.cwd, {
          deviceId: s.device_id,
          agent: s.agent,
          tempContext,
          explicitManualCwds: explicitManualByDevice.get(s.device_id),
        })
        const projDisplay = projectCwd
          ? formatProjectDisplayName(
              projectCwd,
              projectNameByKey.get(`${s.device_id}:${projectCwd}`),
              t("newConv.homeDirectory")
            )
          : null
        const haystack = `${title} ${aName} ${s.agent} ${devName} ${projDisplay ?? ""} ${s.cwd ?? ""} ${s.id}`
        const score = rankMatch(title, haystack, q)
        if (score === 0) continue
        const meta = projDisplay ? `${aName} · ${devName} · ${projDisplay}` : `${aName} · ${devName}`
        scored.push({
          score: score + (s.device_id === contextDeviceId ? 0.25 : 0),
          updated: s.updated_at,
          opt: {
            mention: {
              kind: "session",
              key: `session:${s.device_id}:${s.id}`,
              label: title,
              deviceId: s.device_id,
              deviceName: devName,
              deviceColor: deviceColorMap.get(s.device_id),
              deviceEncrypted: deviceEncryptedMap.get(s.device_id),
              sessionId: s.id,
              agent: s.agent,
              agentName: aName,
              cwd: s.cwd || undefined,
            },
            meta,
            hint: shortAgo(s.updated_at, locale),
          },
        })
      }
      scored.sort((a, b) => b.score - a.score || b.updated.localeCompare(a.updated))
      byKind.session = scored.slice(0, limitFor("session")).map((x) => x.opt)
    }

    // 2. Projects
    if (allMode || category === "project") {
      const scored: { score: number; order: number; opt: MentionOption }[] = []
      let order = 0
      for (const d of devices) {
        const devSessions = sessions.filter((s) => s.device_id === d.id)
        const projs = deviceProjects(
          devSessions,
          [],
          deviceProjectsMap[d.id] ?? [],
          tempContext,
          { deviceId: d.id }
        )
        for (const proj of projs) {
          const label = formatProjectDisplayName(proj.cwd, proj.name, t("newConv.homeDirectory"))
          const haystack = `${label} ${proj.cwd} ${d.name} project`
          const score = rankMatch(label, haystack, q)
          if (score === 0) continue
          scored.push({
            score: score + (d.id === contextDeviceId ? 0.25 : 0) + (proj.pinned ? 0.1 : 0),
            order: order++,
            opt: {
              mention: {
                kind: "project",
                key: `project:${d.id}:${proj.cwd}`,
                label,
                deviceId: d.id,
                deviceName: d.name,
                deviceColor: deviceColorMap.get(d.id),
                deviceEncrypted: deviceEncryptedMap.get(d.id),
                cwd: proj.cwd,
              },
              meta: `${d.name} · ${tildePath(proj.cwd)}`,
            },
          })
        }
      }
      scored.sort((a, b) => b.score - a.score || a.order - b.order)
      byKind.project = scored.slice(0, limitFor("project")).map((x) => x.opt)
    }

    // 3. Agents
    if (allMode || category === "agent") {
      const scored: { score: number; label: string; opt: MentionOption }[] = []
      for (const d of devices) {
        const runtimes = tunnelManager ? (deviceInfoCache.get(tunnelManager, d.id).status?.runtimes ?? []) : []
        const installedIds = runtimes.map((r) => r.id)
        const seenIds = sessions.filter((s) => s.device_id === d.id).map((s) => s.agent)
        const agentIds = new Set([...installedIds, ...seenIds])
        for (const aid of agentIds) {
          const aName = agentLabel(aid, runtimes)
          const haystack = `${aName} ${aid} ${d.name} agent`
          const score = rankMatch(aName, haystack, q)
          if (score === 0) continue
          scored.push({
            score: score + (d.id === contextDeviceId ? 0.25 : 0) + (d.presence === "online" ? 0.1 : 0),
            label: aName,
            opt: {
              mention: {
                kind: "agent",
                key: `agent:${d.id}:${aid}`,
                label: devices.length > 1 ? `${aName} · ${d.name}` : aName,
                deviceId: d.id,
                deviceName: d.name,
                deviceColor: deviceColorMap.get(d.id),
                deviceEncrypted: deviceEncryptedMap.get(d.id),
                agentId: aid,
                agentName: aName,
              },
              meta: d.name,
              hint: d.presence === "online" ? undefined : t("devices.offline"),
            },
          })
        }
      }
      scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
      byKind.agent = scored.slice(0, limitFor("agent")).map((x) => x.opt)
    }

    // 4. Devices
    if (allMode || category === "device") {
      const scored: { score: number; name: string; opt: MentionOption }[] = []
      for (const d of devices) {
        const encrypted = Boolean(deviceEncryptedMap.get(d.id))
        const haystack = `${d.name} ${d.id} ${d.platform} device`
        const score = rankMatch(d.name, haystack, q)
        if (score === 0) continue
        scored.push({
          score: score + (d.id === contextDeviceId ? 0.25 : 0) + (d.presence === "online" ? 0.15 : 0),
          name: d.name,
          opt: {
            mention: {
              kind: "device",
              key: `device:${d.id}`,
              label: d.name,
              deviceId: d.id,
              deviceName: d.name,
              deviceColor: deviceColorMap.get(d.id),
              deviceEncrypted: encrypted,
              platform: d.platform,
              presence: d.presence === "online" ? "online" : "offline",
            },
            meta: encrypted
              ? `${d.presence === "online" ? t("devices.online") : t("devices.offline")} · ${t("composer.mentionEncrypted")}`
              : d.presence === "online"
                ? t("devices.online")
                : t("devices.offline"),
          },
        })
      }
      scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      byKind.device = scored.slice(0, limitFor("device")).map((x) => x.opt)
    }

    // 5. Files
    if ((allMode || category === "file") && activeFileDevice) {
      const dev = activeFileDevice
      const devColor = deviceColorMap.get(dev.id)
      const devEncrypted = Boolean(deviceEncryptedMap.get(dev.id))
      const showDevHint = Boolean(contextDeviceId && dev.id !== contextDeviceId) || devices.length > 1
      byKind.file = fileEntries.slice(0, limitFor("file")).map((entry) => ({
        mention: {
          kind: "file",
          key: `file:${dev.id}:${entry.path}`,
          label: entry.name,
          deviceId: dev.id,
          deviceName: dev.name,
          deviceColor: devColor,
          deviceEncrypted: devEncrypted,
          path: entry.path,
          isDir: entry.is_dir,
        },
        meta: relativeToRoot(entry.path, effectiveFileCwd),
        hint: showDevHint ? dev.name : undefined,
      }))
    }

    const kindOrder: readonly MentionKind[] =
      category === "all"
        ? hasGroupMembers
          ? ["group_member", "session", "project", "agent", "device", "file"]
          : ["session", "project", "agent", "device", "file"]
        : [category]

    const builtSections: MentionSection[] = []
    const flat: MentionOption[] = []
    for (const kind of kindOrder) {
      const list = byKind[kind]
      if (list.length === 0) continue
      const mapped = list.map((option) => {
        const flatIndex = flat.length
        flat.push(option)
        return { option, flatIndex }
      })
      builtSections.push({ kind, items: mapped })
    }

    return { items: flat, sections: builtSections }
  }, [
    activeFileDevice,
    category,
    contextDeviceId,
    contextSessionId,
    deviceColors,
    deviceProjectsMap,
    deviceTrusts,
    devices,
    effectiveFileCwd,
    fileEntries,
    hasGroupMembers,
    hasWorkbench,
    infoVersion,
    locale,
    open,
    resolvedGroupContext,
    sessions,
    t,
    tempContext,
    trimmedQuery,
    tunnelManager,
  ])

  return {
    hasWorkbench: Boolean(workbench),
    hasGroupMembers,
    items,
    sections,
    fileSearchLoading,
    fileSearchError,
    reachableDevices,
    activeFileDevice,
    effectiveFileCwd,
  }
}

export function MentionPicker({
  open,
  query,
  category,
  onCategoryChange,
  candidates,
  activeIndex,
  onActiveIndexChange,
  onPick,
  onSelectFileDevice,
  onBrowseFiles,
}: {
  open: boolean
  query: string
  category: MentionCategory
  onCategoryChange: (cat: MentionCategory) => void
  candidates: MentionCandidatesResult
  activeIndex: number
  onActiveIndexChange: (index: number) => void
  onPick: (mention: ComposerMention) => void
  onSelectFileDevice: (deviceId: string) => void
  onBrowseFiles?: (device: DeviceRecord, cwd: string) => void
}) {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (!open) {
      lastPointerRef.current = null
      return
    }
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mention-index="${activeIndex}"]`)
    el?.scrollIntoView({ block: "nearest" })
  }, [activeIndex, open])

  if (!open || !candidates.hasWorkbench) return null

  const visibleCategories: readonly MentionCategory[] = candidates.hasGroupMembers
    ? ["group_member", ...CATEGORY_ORDER]
    : CATEGORY_ORDER

  const categoryLabel = (cat: MentionCategory): string => {
    switch (cat) {
      case "group_member":
        return t("composer.mentionGroupMembers")
      case "all":
        return t("composer.mentionAll")
      case "session":
        return t("composer.mentionSessions")
      case "project":
        return t("composer.mentionProjects")
      case "agent":
        return t("composer.mentionAgents")
      case "device":
        return t("composer.mentionDevices")
      case "file":
        return t("composer.mentionFiles")
    }
  }

  const showFileSubbar = category === "file" && candidates.reachableDevices.length > 0 && candidates.activeFileDevice

  return (
    <div
      role="listbox"
      aria-label={t("composer.mentions")}
      data-slot="composer-mention-picker"
      className="aa-dock-entry absolute inset-x-4 bottom-full z-30 -mb-px overflow-hidden rounded-t-2xl rounded-b-none border border-b-0 border-input bg-card/90 backdrop-blur-xl backdrop-saturate-150 sm:inset-x-6 dark:bg-card/90"
    >
      {/* Category tabs + keyboard hint */}
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 sm:px-3">
        <div
          role="tablist"
          aria-label={t("composer.mentions")}
          className="no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        >
          {visibleCategories.map((cat) => {
            const active = category === cat
            return (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={active}
                data-mention-tab={cat}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onCategoryChange(cat)}
                className={cn(
                  "shrink-0 rounded-full px-2.5 py-1 text-xs transition-colors",
                  active
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:bg-surface-hover/60 hover:text-foreground"
                )}
              >
                {categoryLabel(cat)}
              </button>
            )
          })}
        </div>
        <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">↑↓ · Enter · Esc</span>
      </div>

      {/* File device scope selector & browse action when in Files tab */}
      {showFileSubbar && candidates.activeFileDevice && (
        <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-surface-raised/40 px-3 py-1.5 text-xs">
          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
            {candidates.reachableDevices.length > 1 ? (
              candidates.reachableDevices.map((d) => {
                const selected = d.id === candidates.activeFileDevice?.id
                const swatch = resolveDeviceColor(d.id, d.color)
                return (
                  <button
                    key={d.id}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onSelectFileDevice(d.id)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 transition-colors",
                      selected
                        ? "bg-secondary font-medium text-foreground"
                        : "text-muted-foreground hover:bg-surface-hover/60 hover:text-foreground"
                    )}
                  >
                    <span className={cn("size-1.5 rounded-full", swatch.dotClass)} aria-hidden="true" />
                    <span className="max-w-28 truncate">{d.name}</span>
                  </button>
                )
              })
            ) : (
              <span className="truncate font-mono text-muted-foreground">
                {tildePath(candidates.effectiveFileCwd)}
              </span>
            )}
          </div>
          {onBrowseFiles && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onBrowseFiles(candidates.activeFileDevice!, candidates.effectiveFileCwd)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium text-foreground-secondary transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              <FolderSearchIcon className="size-3.5" aria-hidden="true" />
              <span>{t("composer.mentionBrowseFiles")}</span>
            </button>
          )}
        </div>
      )}

      {/* Result list */}
      <div
        ref={listRef}
        className="max-h-[min(19rem,46dvh)] overflow-y-auto overscroll-contain py-1"
      >
        {candidates.sections.map((section) => (
          <div key={section.kind} className="not-first:mt-1">
            {category === "all" && (
              <div className="flex items-center justify-between px-3.5 pt-1.5 pb-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {categoryLabel(section.kind)}
                </span>
                {section.kind === "file" && candidates.activeFileDevice && onBrowseFiles && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onBrowseFiles(candidates.activeFileDevice!, candidates.effectiveFileCwd)}
                    className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <FolderSearchIcon className="size-3" aria-hidden="true" />
                    <span>{t("composer.mentionBrowseFiles")}</span>
                  </button>
                )}
              </div>
            )}
            {section.items.map(({ option, flatIndex }) => {
              const selected = flatIndex === activeIndex
              const m = option.mention
              const swatch = resolveDeviceColor(m.deviceId, m.deviceColor)
              return (
                <button
                  key={m.key}
                  id={`composer-mention-opt-${flatIndex}`}
                  type="button"
                  role="option"
                  data-mention-index={flatIndex}
                  data-mention-kind={m.kind}
                  aria-selected={selected}
                  onMouseDown={(e) => e.preventDefault()}
                  onPointerMove={(e) => {
                    const last = lastPointerRef.current
                    if (last && last.x === e.clientX && last.y === e.clientY) return
                    lastPointerRef.current = { x: e.clientX, y: e.clientY }
                    if (flatIndex !== activeIndex) onActiveIndexChange(flatIndex)
                  }}
                  onClick={() => onPick(m)}
                  className={cn(
                    "flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors",
                    selected ? "bg-surface-hover/85 text-foreground" : "text-foreground hover:bg-surface-hover/55"
                  )}
                >
                  <span className="relative flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                    {m.kind === "group_member" ? (
                      m.memberKind === "agent" && m.agent ? (
                        <>
                          <AgentIcon agent={m.agent} name={m.agentName} className="size-4 text-foreground/85" />
                          <span
                            className={cn(
                              "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                              swatch.dotClass
                            )}
                            aria-hidden="true"
                          />
                        </>
                      ) : (
                        <UsersIcon className="size-4 text-foreground/80" aria-hidden="true" />
                      )
                    ) : m.kind === "session" ? (
                      <>
                        <AgentIcon agent={m.agent} name={m.agentName} className="size-4 text-foreground/85" />
                        <span
                          className={cn(
                            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                            swatch.dotClass
                          )}
                          aria-hidden="true"
                        />
                      </>
                    ) : m.kind === "agent" ? (
                      <>
                        <AgentIcon agent={m.agentId} name={m.agentName} className="size-4 text-foreground/85" />
                        <span
                          className={cn(
                            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                            swatch.dotClass
                          )}
                          aria-hidden="true"
                        />
                      </>
                    ) : m.kind === "project" ? (
                      <>
                        <FolderIcon className="size-4 text-foreground/80" aria-hidden="true" />
                        <span
                          className={cn(
                            "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-card",
                            swatch.dotClass
                          )}
                          aria-hidden="true"
                        />
                      </>
                    ) : m.kind === "device" ? (
                      m.deviceEncrypted ? (
                        <LockIcon className="size-3.5 text-foreground/80" aria-hidden="true" />
                      ) : (
                        <span
                          className={cn(
                            "size-2 rounded-full",
                            m.presence === "offline" ? "bg-muted-foreground/50" : swatch.dotClass
                          )}
                          aria-hidden="true"
                        />
                      )
                    ) : m.isDir ? (
                      <FolderIcon className="size-4 text-foreground/80" aria-hidden="true" />
                    ) : isImageFilename(m.label) ? (
                      <ImageIcon className="size-4 text-foreground/80" aria-hidden="true" />
                    ) : (
                      <FileTextIcon className="size-4 text-foreground/80" aria-hidden="true" />
                    )}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {m.kind === "agent" ? m.agentName : m.label}
                    </span>
                    {option.meta && (
                      <span className="block truncate text-xs text-muted-foreground">{option.meta}</span>
                    )}
                  </span>

                  {option.hint && (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{option.hint}</span>
                  )}
                </button>
              )
            })}
          </div>
        ))}

        {/* Loading indicator when searching files */}
        {candidates.fileSearchLoading && (category === "file" || candidates.items.length === 0) && (
          <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            <span>{t("composer.mentionSearchingFiles")}</span>
          </div>
        )}

        {/* File search error when specifically on Files tab */}
        {category === "file" && !candidates.fileSearchLoading && candidates.fileSearchError && candidates.items.length === 0 && (
          <div className="px-3.5 py-2.5 text-xs text-muted-foreground">
            {t("composer.mentionFileSearchFailed")}
          </div>
        )}

        {/* Empty state (distinguished from loading and error) */}
        {candidates.items.length === 0 && !candidates.fileSearchLoading && !(category === "file" && candidates.fileSearchError) && (
          <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-xs text-muted-foreground">
            <span>
              {query.trim()
                ? t("composer.mentionNoResults", { query: query.trim() })
                : category === "file" && !candidates.activeFileDevice
                  ? t("composer.mentionNoOnlineDevice")
                  : t("composer.mentionEmpty")}
            </span>
            {candidates.activeFileDevice && onBrowseFiles && (category === "file" || category === "all") && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onBrowseFiles(candidates.activeFileDevice!, candidates.effectiveFileCwd)}
                className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
              >
                <FolderSearchIcon className="size-3.5" aria-hidden="true" />
                <span>{t("composer.mentionBrowseFiles")}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
