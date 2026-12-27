// Independent dynamic Agent icon & name cache (`aa-v3-agent-icons` IndexedDB + in-memory store).
//
// Security & architectural invariants:
// - Uses its own standalone IndexedDB database `"aa-v3-agent-icons"` (store `"marks"`, key = `icon_hash`),
//   NEVER touching `lib/storage/idb.ts` / `"aa-v3-vault"` so `AA_MOBILE_EMBED=1` (`out-mobile`) builds cleanly.
// - Gracefully degrades to pure in-memory Maps under SSR or restricted WebViews without IndexedDB.
// - Re-validates every dynamic `AgentMark` geometry client-side BEFORE persisting to IDB or rendering:
//   viewBox = 4 finite numbers with w > 0 & h > 0, shapes <= 64, serialized bytes <= 8192,
//   path `d` matching `/^[0-9a-zA-Z.,\s+-]+$/`.
// - Exposes `subscribe` / `getSnapshot` (with `getServerSnapshot = () => 0` at callsites) and
//   `hydrateFromIdb()` (invoked inside `useEffect`) so SSR & Playwright stay 100% hydration-warning free.

import { AGENT_MARKS, type AgentMark } from "@/components/workbench/agent-marks"

const ICON_DB_NAME = "aa-v3-agent-icons"
const ICON_DB_VERSION = 1
const ICON_STORE_NAME = "marks"

export const MAX_CLIENT_MARK_SHAPES = 64
export const MAX_CLIENT_MARK_BYTES = 8_192
const MAX_BATCH_IDS = 64
const PATH_DATA_RE = /^[0-9a-zA-Z.,\s+-]+$/

type MarkShape = AgentMark["shapes"][number]

interface StoredMarkRow {
  hash: string
  mark: AgentMark
  updatedAt: number
}

export interface DynamicAgentRegistration {
  id: string
  name?: string
  iconHash?: string
}

export type FetchAgentIconsFn = (
  agentIds: readonly string[]
) => Promise<Record<string, { icon_hash: string; mark: AgentMark }>>

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength
  }
  return text.length * 2
}

/** Strict client-side secondary geometry validator run before both IDB persistence and SVG rendering. */
export function validateClientAgentMark(input: unknown): AgentMark | null {
  if (!input || typeof input !== "object") return null
  const candidate = input as { viewBox?: unknown; shapes?: unknown }
  if (typeof candidate.viewBox !== "string") return null
  const vbParts = candidate.viewBox
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
  if (vbParts.length !== 4 || vbParts.some((n) => !Number.isFinite(n))) return null
  const [x, y, w, h] = vbParts as [number, number, number, number]
  if (w <= 0 || h <= 0) return null

  if (!Array.isArray(candidate.shapes) || candidate.shapes.length === 0) return null
  if (candidate.shapes.length > MAX_CLIENT_MARK_SHAPES) return null

  const normalizedShapes: MarkShape[] = []
  for (const raw of candidate.shapes) {
    if (typeof raw === "string") {
      const d = raw.trim()
      if (!d || !PATH_DATA_RE.test(d)) return null
      normalizedShapes.push(d)
      continue
    }
    if (!raw || typeof raw !== "object") return null
    const obj = raw as { d?: unknown; evenOdd?: unknown; stroke?: unknown; opacity?: unknown }
    if (typeof obj.d !== "string") return null
    const d = obj.d.trim()
    if (!d || !PATH_DATA_RE.test(d)) return null
    if (obj.evenOdd !== undefined && obj.evenOdd !== true) return null
    if (
      obj.stroke !== undefined &&
      (typeof obj.stroke !== "number" || !Number.isFinite(obj.stroke) || obj.stroke <= 0 || obj.stroke > 64)
    ) {
      return null
    }
    if (
      obj.opacity !== undefined &&
      (typeof obj.opacity !== "number" || !Number.isFinite(obj.opacity) || obj.opacity <= 0 || obj.opacity > 1)
    ) {
      return null
    }
    if (!obj.evenOdd && obj.stroke === undefined && (obj.opacity === undefined || obj.opacity === 1)) {
      normalizedShapes.push(d)
    } else {
      normalizedShapes.push({
        d,
        ...(obj.evenOdd ? { evenOdd: true as const } : {}),
        ...(obj.stroke !== undefined ? { stroke: obj.stroke } : {}),
        ...(obj.opacity !== undefined && obj.opacity < 1 ? { opacity: obj.opacity } : {}),
      })
    }
  }

  const normalized: AgentMark = {
    viewBox: `${x} ${y} ${w} ${h}`,
    shapes: normalizedShapes,
  }
  if (utf8ByteLength(JSON.stringify(normalized)) > MAX_CLIENT_MARK_BYTES) {
    return null
  }
  return normalized
}

export function resolveStaticBuiltinMark(agent: string): AgentMark | undefined {
  const id = agent.trim().toLowerCase()
  if (!id) return undefined
  if (Object.hasOwn(AGENT_MARKS, id)) return AGENT_MARKS[id]
  if (id.startsWith("claude")) return AGENT_MARKS.claude
  if (id.startsWith("codebuddy") || id === "cbc") return AGENT_MARKS.codebuddy
  if (id.startsWith("codex")) return AGENT_MARKS.codex
  if (id.startsWith("antigravity") || id === "agy") return AGENT_MARKS.antigravity
  if (id.startsWith("dsh") || id === "deepseek" || id === "deepseekharness") return AGENT_MARKS.dsh
  if (id.startsWith("minimax") || id === "mcode") return AGENT_MARKS.minimax
  if (id.startsWith("omp") || id === "oh-my-pi" || id === "ohmypi") return AGENT_MARKS.omp
  if (id.startsWith("qoder")) return AGENT_MARKS.qoder
  if (id.startsWith("workbuddy") || id === "wb") return AGENT_MARKS.workbuddy
  if (id.startsWith("pi-")) return AGENT_MARKS.pi
  return undefined
}

function openIconDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(ICON_DB_NAME, ICON_DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(ICON_STORE_NAME)) {
          db.createObjectStore(ICON_STORE_NAME, { keyPath: "hash" })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export class AgentIconStore {
  private marksByHash = new Map<string, AgentMark>()
  private deviceAgentHash = new Map<string, string>()
  private agentHash = new Map<string, string>()
  private nameByAgent = new Map<string, string>()
  private listeners = new Set<() => void>()
  private rev = 0

  private dbPromise: Promise<IDBDatabase | null> | null = null
  private hydrated = false
  private hydrating: Promise<void> | null = null

  private pendingFetchByDevice = new Map<
    string,
    { ids: Set<string>; fetcher: FetchAgentIconsFn; scheduled: boolean }
  >()
  private inFlightHashes = new Set<string>()
  private inFlightDeviceAgents = new Set<string>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): number => this.rev

  private emit(): void {
    this.rev += 1
    for (const listener of this.listeners) {
      listener()
    }
  }

  private getDb(): Promise<IDBDatabase | null> {
    if (!this.dbPromise) {
      this.dbPromise = openIconDb()
    }
    return this.dbPromise
  }

  /** Trigger once inside a client `useEffect` (never during SSR) to hydrate cached icons from IndexedDB. */
  hydrateFromIdb(): Promise<void> {
    if (this.hydrated) return Promise.resolve()
    if (this.hydrating) return this.hydrating
    if (typeof indexedDB === "undefined") {
      this.hydrated = true
      return Promise.resolve()
    }
    this.hydrating = (async () => {
      try {
        const db = await this.getDb()
        if (!db) return
        const rows = await new Promise<StoredMarkRow[]>((resolve) => {
          try {
            const tx = db.transaction(ICON_STORE_NAME, "readonly")
            const req = tx.objectStore(ICON_STORE_NAME).getAll()
            req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as StoredMarkRow[]) : [])
            req.onerror = () => resolve([])
          } catch {
            resolve([])
          }
        })
        let changed = false
        for (const row of rows) {
          if (!row || typeof row.hash !== "string" || !row.hash) continue
          if (this.marksByHash.has(row.hash)) continue
          const valid = validateClientAgentMark(row.mark)
          if (!valid) continue
          this.marksByHash.set(row.hash, valid)
          changed = true
        }
        if (changed) this.emit()
      } finally {
        this.hydrated = true
        this.hydrating = null
      }
    })()
    return this.hydrating
  }

  private persistMarkToIdb(hash: string, mark: AgentMark): void {
    if (typeof indexedDB === "undefined") return
    void this.getDb().then((db) => {
      if (!db) return
      try {
        const tx = db.transaction(ICON_STORE_NAME, "readwrite")
        tx.objectStore(ICON_STORE_NAME).put({
          hash,
          mark,
          updatedAt: Date.now(),
        } satisfies StoredMarkRow)
      } catch {
        // Ignore quota / private-mode storage errors; in-memory cache stays active.
      }
    })
  }

  /** Store a validated mark directly (e.g. from `get_agent_icons` or tests). Returns false if invalid. */
  putMark(iconHash: string, rawMark: unknown, agentId?: string, deviceId?: string): boolean {
    const hash = iconHash.trim()
    if (!hash) return false
    const validated = validateClientAgentMark(rawMark)
    if (!validated) return false

    let changed = false
    if (!this.marksByHash.has(hash)) {
      this.marksByHash.set(hash, validated)
      this.persistMarkToIdb(hash, validated)
      changed = true
    }
    if (agentId) {
      const id = agentId.trim().toLowerCase()
      if (id) {
        if (this.agentHash.get(id) !== hash) {
          this.agentHash.set(id, hash)
          changed = true
        }
        if (deviceId) {
          const dk = `${deviceId}:${id}`
          if (this.deviceAgentHash.get(dk) !== hash) {
            this.deviceAgentHash.set(dk, hash)
            changed = true
          }
        }
      }
    }
    if (changed) this.emit()
    return true
  }

  /**
   * Register dynamic agent names & icon hashes reported by a device and schedule a batched,
   * deduplicated `get_agent_icons` fetch for any missing hashes.
   */
  registerAgents(
    deviceId: string,
    items: readonly DynamicAgentRegistration[],
    fetchIcons?: FetchAgentIconsFn
  ): void {
    let changed = false
    const missingForFetch: string[] = []

    for (const item of items) {
      const id = item.id.trim().toLowerCase()
      if (!id) continue
      const trimmedName = item.name?.trim()
      if (trimmedName && this.nameByAgent.get(id) !== trimmedName) {
        this.nameByAgent.set(id, trimmedName)
        changed = true
      }
      const hash = item.iconHash?.trim()
      if (!hash) continue
      const dk = `${deviceId}:${id}`
      if (this.deviceAgentHash.get(dk) !== hash) {
        this.deviceAgentHash.set(dk, hash)
        changed = true
      }
      if (this.agentHash.get(id) !== hash) {
        this.agentHash.set(id, hash)
        changed = true
      }
      if (
        fetchIcons &&
        !this.marksByHash.has(hash) &&
        !this.inFlightHashes.has(hash) &&
        !this.inFlightDeviceAgents.has(dk)
      ) {
        missingForFetch.push(item.id.trim())
      }
    }

    if (changed) this.emit()
    if (fetchIcons && missingForFetch.length > 0) {
      this.enqueueFetch(deviceId, missingForFetch, fetchIcons)
    }
  }

  private enqueueFetch(deviceId: string, agentIds: readonly string[], fetcher: FetchAgentIconsFn): void {
    let bucket = this.pendingFetchByDevice.get(deviceId)
    if (!bucket) {
      bucket = { ids: new Set(), fetcher, scheduled: false }
      this.pendingFetchByDevice.set(deviceId, bucket)
    } else {
      bucket.fetcher = fetcher
    }
    for (const id of agentIds) {
      bucket.ids.add(id)
    }
    if (bucket.scheduled) return
    bucket.scheduled = true

    queueMicrotask(() => {
      const active = this.pendingFetchByDevice.get(deviceId)
      if (!active) return
      this.pendingFetchByDevice.delete(deviceId)
      void this.flushDeviceFetch(deviceId, [...active.ids], active.fetcher)
    })
  }

  private async flushDeviceFetch(
    deviceId: string,
    agentIds: readonly string[],
    fetcher: FetchAgentIconsFn
  ): Promise<void> {
    if (typeof indexedDB !== "undefined" && !this.hydrated) {
      await this.hydrateFromIdb().catch(() => undefined)
    }

    const toRequest: string[] = []
    const trackedHashes: string[] = []
    const trackedKeys: string[] = []

    for (const rawId of agentIds) {
      const id = rawId.trim().toLowerCase()
      const dk = `${deviceId}:${id}`
      const hash = this.deviceAgentHash.get(dk) ?? this.agentHash.get(id)
      if (hash && (this.marksByHash.has(hash) || this.inFlightHashes.has(hash))) continue
      if (this.inFlightDeviceAgents.has(dk)) continue
      toRequest.push(rawId)
      this.inFlightDeviceAgents.add(dk)
      trackedKeys.push(dk)
      if (hash) {
        this.inFlightHashes.add(hash)
        trackedHashes.push(hash)
      }
    }

    if (toRequest.length === 0) return

    try {
      for (let i = 0; i < toRequest.length; i += MAX_BATCH_IDS) {
        const chunk = toRequest.slice(i, i + MAX_BATCH_IDS)
        const icons = await fetcher(chunk)
        let changed = false
        for (const [agentId, entry] of Object.entries(icons)) {
          if (!entry || typeof entry.icon_hash !== "string") continue
          const hash = entry.icon_hash.trim()
          if (!hash) continue
          const validated = validateClientAgentMark(entry.mark)
          if (!validated) continue
          const normId = agentId.trim().toLowerCase()
          const dk = `${deviceId}:${normId}`
          if (!this.marksByHash.has(hash)) {
            this.marksByHash.set(hash, validated)
            this.persistMarkToIdb(hash, validated)
            changed = true
          }
          if (this.deviceAgentHash.get(dk) !== hash) {
            this.deviceAgentHash.set(dk, hash)
            changed = true
          }
          if (this.agentHash.get(normId) !== hash) {
            this.agentHash.set(normId, hash)
            changed = true
          }
        }
        if (changed) this.emit()
      }
    } catch {
      // Older Connectors without `get_agent_icons` or transient offline failures gracefully fall back.
    } finally {
      for (const h of trackedHashes) this.inFlightHashes.delete(h)
      for (const dk of trackedKeys) this.inFlightDeviceAgents.delete(dk)
    }
  }

  resolveAgentMark(agentId: string, iconHash?: string, deviceId?: string): AgentMark | undefined {
    const explicitHash = iconHash?.trim()
    if (explicitHash) {
      const hit = this.marksByHash.get(explicitHash)
      if (hit) return hit
    }
    const id = agentId.trim().toLowerCase()
    if (id) {
      if (deviceId) {
        const deviceHash = this.deviceAgentHash.get(`${deviceId}:${id}`)
        if (deviceHash) {
          const hit = this.marksByHash.get(deviceHash)
          if (hit) return hit
        }
      }
      const latestHash = this.agentHash.get(id)
      if (latestHash) {
        const hit = this.marksByHash.get(latestHash)
        if (hit) return hit
      }
    }
    return resolveStaticBuiltinMark(agentId)
  }

  /** Returns the active loaded dynamic icon hash for an agent (if its mark is cached), or null. */
  resolveLoadedIconHash(agentId: string, iconHash?: string, deviceId?: string): string | null {
    const explicitHash = iconHash?.trim()
    if (explicitHash && this.marksByHash.has(explicitHash)) {
      return explicitHash
    }
    const id = agentId.trim().toLowerCase()
    if (!id) return null
    if (deviceId) {
      const deviceHash = this.deviceAgentHash.get(`${deviceId}:${id}`)
      if (deviceHash && this.marksByHash.has(deviceHash)) return deviceHash
    }
    const latestHash = this.agentHash.get(id)
    if (latestHash && this.marksByHash.has(latestHash)) return latestHash
    return null
  }

  resolveDynamicName(agentId: string): string | undefined {
    const id = agentId.trim().toLowerCase()
    return id ? this.nameByAgent.get(id) : undefined
  }

  /** @internal Reset in-memory state (for unit tests). */
  resetForTests(): void {
    this.marksByHash.clear()
    this.deviceAgentHash.clear()
    this.agentHash.clear()
    this.nameByAgent.clear()
    this.pendingFetchByDevice.clear()
    this.inFlightHashes.clear()
    this.inFlightDeviceAgents.clear()
    this.hydrated = false
    this.hydrating = null
    this.dbPromise = null
    this.emit()
  }
}

export const agentIconStore = new AgentIconStore()

export function resolveAgentMark(
  agentId: string,
  iconHash?: string,
  deviceId?: string
): AgentMark | undefined {
  return agentIconStore.resolveAgentMark(agentId, iconHash, deviceId)
}

export function resolveAgentIconHash(
  agentId: string,
  iconHash?: string,
  deviceId?: string
): string | null {
  return agentIconStore.resolveLoadedIconHash(agentId, iconHash, deviceId)
}

export function resolveDynamicAgentName(agentId: string): string | undefined {
  return agentIconStore.resolveDynamicName(agentId)
}
