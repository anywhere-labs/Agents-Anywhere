/**
 * React-free `SlotRegistry` and Cordis v4 `SlotRegistryService` (`"slots"`).
 *
 * Guarantees:
 * - Zero React dependency so slot resolution, priority shadowing, ordering, and Fiber teardown
 *   are 100% unit-testable in plain Node/Vitest.
 * - Per-slot cached immutable snapshots (`getEntries(name)`) + per-slot subscribers so React
 *   `useSyncExternalStore` re-renders ONLY outlets whose slot actually changed.
 * - `SlotRegistryService` uses TypeScript `private _` (NEVER ES `#private` fields) to remain
 *   100% compatible with Cordis v4 `Service` proxies.
 */

import type { ComponentType } from "react"

import { Context, Service } from "cordis"

import type {
  ChainSlotName,
  KeyedSlotName,
  ResolvedSlotEntry,
  SlotComponentProps,
  SlotKeyOf,
  SlotName,
  SlotOwnerProps,
  SlotRegistrationInput,
} from "./types"

interface InternalRecord {
  readonly token: symbol
  readonly name: string
  readonly id: string
  readonly key?: string
  readonly order: number
  readonly priority: number
  readonly seq: number
  readonly meta: Record<string, unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly match?: (props: any) => any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly component: ComponentType<any>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const EMPTY_ENTRIES: readonly ResolvedSlotEntry<any>[] = Object.freeze([])

function compareByPriorityThenSeq(a: InternalRecord, b: InternalRecord): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  return a.seq - b.seq
}

function compareByOrderThenSeq(a: InternalRecord, b: InternalRecord): number {
  if (a.order !== b.order) return a.order - b.order
  return a.seq - b.seq
}

/**
 * Pure, React-free reactive slot registry.
 * Can be instantiated synchronously before Cordis Fiber activation so Next.js SSR / static export
 * renders built-in universal slots with zero flash and zero hydration mismatch.
 */
export class SlotRegistry {
  private readonly _records = new Map<string, InternalRecord[]>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly _resolvedCache = new Map<string, readonly ResolvedSlotEntry<any>[]>()
  private readonly _listeners = new Map<string, Set<() => void>>()
  private _seq = 0

  register<K extends SlotName>(
    spec: SlotRegistrationInput<K>,
    component: ComponentType<SlotComponentProps<K>>,
  ): () => void {
    const raw = spec as {
      name: string
      id?: string
      key?: string
      order?: number
      priority?: number
      meta?: Record<string, unknown>
      match?: (props: unknown) => unknown
    }
    const token = Symbol(`slot:${raw.name}:${raw.key ?? raw.id ?? "default"}`)
    const seq = ++this._seq
    const id = raw.key ?? raw.id ?? `entry_${seq}`
    const record: InternalRecord = {
      token,
      name: raw.name,
      id,
      ...(raw.key !== undefined ? { key: raw.key } : {}),
      order: raw.order ?? 100,
      priority: raw.priority ?? 100,
      seq,
      meta: raw.meta ?? {},
      ...(raw.match ? { match: raw.match } : {}),
      component,
    }

    let bucket = this._records.get(raw.name)
    if (!bucket) {
      bucket = []
      this._records.set(raw.name, bucket)
    }
    bucket.push(record)
    this._invalidate(raw.name)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this._records.get(raw.name)
      if (!current) return
      const idx = current.findIndex((entry) => entry.token === token)
      if (idx >= 0) {
        current.splice(idx, 1)
        if (current.length === 0) {
          this._records.delete(raw.name)
        }
        this._invalidate(raw.name)
      }
    }
  }

  subscribe = (name: string, listener: () => void): (() => void) => {
    let set = this._listeners.get(name)
    if (!set) {
      set = new Set()
      this._listeners.set(name, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this._listeners.delete(name)
      }
    }
  }

  /**
   * Returns a stable, memoized array of winning entries for `name`:
   * - Entries sharing the same `id` (or `key` for keyed slots) are shadowed so only the
   *   lowest `priority` (then earliest registration) remains.
   * - For `chain` matchers (entries with `match`), ordered by ascending `priority`, then `seq`.
   * - For `list` / `keyed` / `single`, ordered by ascending `order`, then `seq` (and `getWinner`
   *   picks lowest `priority` across all entries for `single`).
   */
  getEntries<K extends SlotName>(name: K): readonly ResolvedSlotEntry<K>[] {
    const cached = this._resolvedCache.get(name)
    if (cached) return cached as unknown as readonly ResolvedSlotEntry<K>[]

    const raw = this._records.get(name)
    if (!raw || raw.length === 0) {
      this._resolvedCache.set(name, EMPTY_ENTRIES)
      return EMPTY_ENTRIES as unknown as readonly ResolvedSlotEntry<K>[]
    }

    const winnersByCell = new Map<string, InternalRecord>()
    for (const rec of raw) {
      const cellKey = rec.key !== undefined ? `k:${rec.key}` : `i:${rec.id}`
      const existing = winnersByCell.get(cellKey)
      if (!existing || compareByPriorityThenSeq(rec, existing) < 0) {
        winnersByCell.set(cellKey, rec)
      }
    }

    const isChain = raw.some((rec) => typeof rec.match === "function")
    const sorted = [...winnersByCell.values()]
    if (isChain) {
      sorted.sort(compareByPriorityThenSeq)
    } else {
      sorted.sort(compareByOrderThenSeq)
    }

    const resolved = Object.freeze(
      sorted.map((rec) =>
        Object.freeze({
          name: rec.name as K,
          id: rec.id,
          ...(rec.key !== undefined ? { key: rec.key } : {}),
          order: rec.order,
          priority: rec.priority,
          seq: rec.seq,
          meta: rec.meta,
          ...(rec.match ? { match: rec.match } : {}),
          component: rec.component,
        }),
      ),
    ) as readonly ResolvedSlotEntry<K>[]

    this._resolvedCache.set(name, resolved)
    return resolved
  }

  /** Returns the winning entry for a `single` slot (lowest `priority`, then earliest `seq`). */
  getSingle<K extends SlotName>(name: K): ResolvedSlotEntry<K> | null {
    const entries = this.getEntries(name)
    if (entries.length === 0) return null
    let best = entries[0]!
    for (let i = 1; i < entries.length; i += 1) {
      const candidate = entries[i]!
      if (
        candidate.priority < best.priority ||
        (candidate.priority === best.priority && candidate.seq < best.seq)
      ) {
        best = candidate
      }
    }
    return best
  }

  /** Returns the winning entry for a `keyed` slot matching `entryKey`. */
  getKeyed<K extends KeyedSlotName>(
    name: K,
    entryKey: SlotKeyOf<K> | string | null | undefined,
  ): ResolvedSlotEntry<K> | null {
    if (!entryKey) return null
    const entries = this.getEntries(name)
    return entries.find((entry) => entry.key === entryKey) ?? null
  }

  /** Evaluates a `chain` slot in priority order and returns the first non-nullish match. */
  resolveChain<K extends ChainSlotName>(
    name: K,
    ownerProps: SlotOwnerProps<K>,
  ): { readonly entry: ResolvedSlotEntry<K>; readonly matched: NonNullable<unknown> } | null {
    const entries = this.getEntries(name)
    for (const entry of entries) {
      if (!entry.match) continue
      let matched: unknown
      try {
        matched = entry.match(ownerProps)
      } catch (err) {
        console.error(`[web-kernel] Slot chain matcher "${name}:${entry.id}" threw:`, err)
        continue
      }
      if (matched !== null && matched !== undefined) {
        return { entry, matched }
      }
    }
    return null
  }

  private _invalidate(name: string): void {
    this._resolvedCache.delete(name)
    const listeners = this._listeners.get(name)
    if (!listeners) return
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (err) {
        console.error(`[web-kernel] Slot subscriber error on "${name}":`, err)
      }
    }
  }
}

export interface SlotRegistryServiceConfig {
  readonly registry?: SlotRegistry
}

/**
 * Cordis v4 `"slots"` service.
 * Every `ctx.slots.register(...)` call binds cleanup to the CALLING plugin's Cordis Fiber
 * via `this.ctx.effect(...)`, so unloading a plugin automatically retracts its UI contributions.
 */
export class SlotRegistryService extends Service {
  static override readonly name = "slots"

  private readonly _registry: SlotRegistry

  constructor(ctx: Context, config?: SlotRegistryServiceConfig) {
    super(ctx, "slots")
    this._registry = config?.registry ?? new SlotRegistry()
  }

  get registry(): SlotRegistry {
    return this._registry
  }

  register<K extends SlotName>(
    spec: SlotRegistrationInput<K>,
    component: ComponentType<SlotComponentProps<K>>,
  ): () => void {
    const callerCtx = this.ctx
    const dispose = this._registry.register(spec, component)
    if (callerCtx.fiber.isLive) {
      return callerCtx.effect(
        () => dispose,
        `slots.register(${String(spec.name)})`,
      )
    }
    return dispose
  }

  getEntries<K extends SlotName>(name: K): readonly ResolvedSlotEntry<K>[] {
    return this._registry.getEntries(name)
  }

  getSingle<K extends SlotName>(name: K): ResolvedSlotEntry<K> | null {
    return this._registry.getSingle(name)
  }

  getKeyed<K extends KeyedSlotName>(
    name: K,
    entryKey: SlotKeyOf<K> | string | null | undefined,
  ): ResolvedSlotEntry<K> | null {
    return this._registry.getKeyed(name, entryKey)
  }
}

declare module "cordis" {
  interface Context {
    slots: SlotRegistryService
  }
}
