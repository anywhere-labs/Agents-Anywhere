"use client"

// The agents of a device as its page shows them: read when the page shows them (and once they were changed here),
// followed while one is being installed, and searched for again on request. Kept by the page, so switching its tabs does
// not start over.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { mapGeneratedAgentToEntry, mapGeneratedInstallJob, type DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import type { AgentEntry, DeviceRecord, PluginHostStatus } from "@/lib/types/v3"
import { isInstalling, installNews, type InstallNews } from "@/lib/workbench/agents"
import { deviceInfoCache } from "@/lib/workbench/device-info"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** How often a running install is asked about: it reports nothing by itself. */
const INSTALL_POLL_MS = 2_000
const MAX_CACHED_DEVICES = 32

interface CachedDeviceAgents {
  deviceId: string
  managed: boolean
  entries: AgentEntry[]
  pluginHost?: PluginHostStatus | null
}

/**
 * Stale-while-revalidate cache of authoritative `listAgents` results per device.
 * Prevents reopening a device page from flashing back to partial `status.runtimes`
 * (which lack sleeping/disabled status & switches and caused visible row-height CLS).
 */
const deviceAgentsCache = new Map<string, CachedDeviceAgents>()

function writeDeviceAgentsCache(entry: CachedDeviceAgents): void {
  if (deviceAgentsCache.has(entry.deviceId)) {
    deviceAgentsCache.delete(entry.deviceId)
  }
  deviceAgentsCache.set(entry.deviceId, entry)
  if (deviceAgentsCache.size > MAX_CACHED_DEVICES) {
    const oldest = deviceAgentsCache.keys().next().value
    if (oldest !== undefined) deviceAgentsCache.delete(oldest)
  }
}

export function clearDeviceAgentsCache(deviceId?: string): void {
  if (deviceId) deviceAgentsCache.delete(deviceId)
  else deviceAgentsCache.clear()
}

/** What the Connector reports about an agent's process, on top of the entry's settings. */
function withLifecycle(entry: AgentEntry, info: AgentsListResponseAgentInfo): AgentEntry {
  return {
    ...entry,
    name: info.name,
    enabled: info.enabled,
    status: info.status,
    sleeping: info.sleeping,
    restart_required: info.restart_required,
    last_error: info.last_error,
    running: info.status === "running" && !info.sleeping ? 1 : 0,
    sessions: info.session_count,
    installed: info.installed,
    program: info.program ?? undefined,
    missing: info.missing ?? undefined,
    version: info.version,
    protocol: info.protocol,
    provider_id: info.provider_id,
    customized: info.customized,
    can_sign_out: info.can_sign_out,
    scratch_dirs: info.scratch_dirs,
    default_scratch_dirs: info.default_scratch_dirs,
    agy_app_data_dir: info.agy_app_data_dir,
    auto_title: info.auto_title,
    ...(info.kind === "builtin" || info.install_methods.length > 0
      ? {
          install: {
            ...entry.install,
            methods: info.install_methods.map((m) => ({
              id: m.id,
              command: m.command,
              available: m.available,
              ...(m.needs ? { needs: m.needs } : {}),
            })),
            ...(info.install_job !== undefined ? { job: mapGeneratedInstallJob(info.install_job) } : {}),
          },
        }
      : {}),
    ...(info.cc_switch_supported
      ? {
          cc_switch: {
            available: true,
            ...(info.provider_id ? { provider: { id: info.provider_id } } : {}),
          },
        }
      : { cc_switch: undefined }),
    usage: info.usage_supported || undefined,
    ...(info.icon_hash ? { icon_hash: info.icon_hash } : {}),
    ...(info.capabilities ? { capabilities: { ...info.capabilities } } : {}),
  }
}

export interface DeviceAgentsState {
  /** `null` until they were read. */
  entries: AgentEntry[] | null
  /** The Connector manages agents (an older one only reports them). */
  managed: boolean
  /** Error message when listing agents failed (e.g. tunnel open deadline exceeded). */
  error: string | null
  /** Plugin Host status & Safe Mode flag (owner-only; `null` for collaborators or older Connectors). */
  pluginHost: PluginHostStatus | null
  entryOf: (id: string) => AgentEntry | null
  load: () => Promise<void>
  /** Have the device look for installed agents again, wherever they were put. */
  search: () => Promise<void>
  /** An agent as a call just answered it: changed, or added. */
  put: (entry: AgentEntry) => void
  drop: (id: string) => void
}

export function useDeviceAgents({
  tunnelManager,
  device,
  deviceId,
  shown,
  onNews,
}: {
  tunnelManager: DeviceTunnelManager | null
  /** Must be referentially stable across presence heartbeats (see the device page). */
  device: TunnelDevice | null
  deviceId: string
  shown: boolean
  /** An agent was installed since it was last read, or its install failed. */
  onNews: (news: InstallNews) => void
}): DeviceAgentsState {
  const [list, setList] = useState<CachedDeviceAgents | null>(() => deviceAgentsCache.get(deviceId) ?? null)
  const [errorState, setErrorState] = useState<{ deviceId: string; message: string } | null>(null)
  const current = list?.deviceId === deviceId ? list : (deviceAgentsCache.get(deviceId) ?? null)
  const currentError = errorState?.deviceId === deviceId ? errorState.message : null
  const online = device?.presence === "online"

  useEffect(() => {
    if (list && list.deviceId === deviceId) {
      writeDeviceAgentsCache(list)
    }
  }, [deviceId, list])

  const tell = useRef(onNews)
  useEffect(() => {
    tell.current = onNews
  })
  const before = useRef<{ deviceId: string; entries: AgentEntry[] } | null>(null)
  useEffect(() => {
    if (!current?.managed) return
    const was = before.current
    before.current = { deviceId: current.deviceId, entries: current.entries }
    if (was?.deviceId !== current.deviceId) return
    for (const news of installNews(was.entries, current.entries)) tell.current(news)
  }, [current])

  const load = useCallback(async () => {
    if (!tunnelManager || !device || device.presence !== "online") return
    try {
      const res = await tunnelManager.listAgents(device)
      setErrorState((prev) => (prev?.deviceId === device.id ? null : prev))
      setList({ deviceId: device.id, managed: true, entries: res.agents, pluginHost: res.plugin_host ?? null })
    } catch (err) {
      const info = inspectRpcError(err)
      if (info.code === "method_not_found") {
        setErrorState((prev) => (prev?.deviceId === device.id ? null : prev))
        setList({ deviceId: device.id, managed: false, entries: [], pluginHost: null })
      } else {
        setErrorState({ deviceId: device.id, message: info.message })
      }
    }
  }, [device, tunnelManager])

  const search = useCallback(async () => {
    if (!tunnelManager || !device || device.presence !== "online") return
    try {
      const res = await tunnelManager.refreshAgents(device)
      setErrorState((prev) => (prev?.deviceId === device.id ? null : prev))
      setList({ deviceId: device.id, managed: true, entries: res.agents, pluginHost: res.plugin_host ?? null })
    } catch {
      // An older Connector just lists its agents.
      await load()
    }
  }, [device, load, tunnelManager])

  // Coming back from the terminal shows what was just installed there.
  useEffect(() => {
    if (!shown) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load, shown])

  // While the section is on screen, follow the Connector's own report of each agent: a switch answers `starting` and
  // the start finishes (or fails) later, without another read.
  useEffect(() => {
    if (!shown || !tunnelManager || !device || device.presence !== "online") return
    const abort = new AbortController()
    void (async () => {
      try {
        for await (const ev of tunnelManager.watchAgents(device, abort.signal)) {
          if (abort.signal.aborted) return
          setList((cur) => {
            const base = cur?.deviceId === deviceId ? cur : (deviceAgentsCache.get(deviceId) ?? null)
            if (!base) return cur
            if (ev.type === "snapshot") {
              const prevById = new Map(base.entries.map((e) => [e.id, e]))
              const nextEntries = (ev.agents ?? []).map((a) => {
                const existing = prevById.get(a.agent_id)
                return existing ? withLifecycle(existing, a) : mapGeneratedAgentToEntry(a)
              })
              return { ...base, entries: nextEntries }
            }
            const info = ev.agent
            if (!info) return base
            const exists = base.entries.some((e) => e.id === info.agent_id)
            return {
              ...base,
              entries: exists
                ? base.entries.map((e) => (e.id === info.agent_id ? withLifecycle(e, info) : e))
                : [...base.entries, mapGeneratedAgentToEntry(info)],
            }
          })
        }
      } catch {
        // A Connector without `watch` keeps the list it was read with.
      }
    })()
    return () => abort.abort()
  }, [device, deviceId, shown, tunnelManager])

  const installing = current?.entries.some((e) => isInstalling(e.install?.job)) ?? false
  useEffect(() => {
    if (!installing || !online || !tunnelManager || !device) return
    let alive = true
    let inFlight = false
    const tick = () => {
      if (!alive || inFlight || document.visibilityState === "hidden") return
      inFlight = true
      void tunnelManager
        .listAgents(device)
        .then((res) => {
          if (!alive) return
          setErrorState((prev) => (prev?.deviceId === device.id ? null : prev))
          setList({ deviceId: device.id, managed: true, entries: res.agents, pluginHost: res.plugin_host ?? null })
        })
        .catch((err) => {
          if (!alive) return
          const info = inspectRpcError(err)
          if (
            err instanceof PairingError ||
            err instanceof SessionExpiredError ||
            (err instanceof ControlApiError && (err.status === 401 || err.status === 403))
          ) {
            alive = false
            window.clearInterval(timer)
            setErrorState({ deviceId: device.id, message: info.message })
          }
        })
        .finally(() => {
          inFlight = false
        })
    }
    const timer = window.setInterval(tick, INSTALL_POLL_MS)
    document.addEventListener("visibilitychange", tick)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [device, installing, online, tunnelManager])

  // Keep `deviceInfoCache.status.runtimes` in sync with authoritative agent entries without firing a racy pre-RPC reload.
  useEffect(() => {
    if (!current?.managed || !tunnelManager) return
    deviceInfoCache.syncAgentEntries(tunnelManager, deviceId, current.entries, device)
  }, [current, device, deviceId, tunnelManager])

  const put = useCallback(
    (entry: AgentEntry) =>
      setList((cur) => {
        const base = cur?.deviceId === deviceId ? cur : (deviceAgentsCache.get(deviceId) ?? null)
        if (!base) return cur
        const known = base.entries.some((e) => e.id === entry.id)
        return { ...base, entries: known ? base.entries.map((e) => (e.id === entry.id ? entry : e)) : [...base.entries, entry] }
      }),
    [deviceId]
  )
  const drop = useCallback(
    (id: string) =>
      setList((cur) => {
        const base = cur?.deviceId === deviceId ? cur : (deviceAgentsCache.get(deviceId) ?? null)
        return base ? { ...base, entries: base.entries.filter((e) => e.id !== id) } : cur
      }),
    [deviceId]
  )

  return useMemo(
    () => ({
      entries: current?.entries ?? null,
      managed: current?.managed ?? true,
      error: currentError,
      pluginHost: current?.pluginHost ?? null,
      entryOf: (id: string) => current?.entries.find((e) => e.id === id) ?? null,
      load,
      search,
      put,
      drop,
    }),
    [current, currentError, drop, load, put, search]
  )
}
