"use client"

/**
 * React 19 bridge for the Agents Anywhere Web Slots system.
 *
 * Design guarantees:
 * - Zero extra wrapper DOM elements (renders fragments directly so Tailwind Flexbox/Grid,
 *   sticky headers, and Anywhere UI corner/spacing rules remain untouched).
 * - Per-entry `SlotErrorBoundary` isolates any misbehaving plugin without crashing the shell.
 * - Per-slot `useSyncExternalStore` subscriptions mean registering/removing entries in one slot
 *   never re-renders unrelated outlets.
 */

import {
  Component,
  createContext,
  Fragment,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode,
} from "react"

import { SlotRegistry } from "./registry"
import type {
  ChainSlotName,
  KeyedSlotName,
  ListSlotName,
  ResolvedSlotEntry,
  SingleSlotName,
  SlotKeyOf,
  SlotName,
  SlotOwnerProps,
} from "./types"

const defaultFallbackRegistry = new SlotRegistry()

export function getDefaultSlotRegistry(): SlotRegistry {
  return defaultFallbackRegistry
}

export const SlotRegistryContext = createContext<SlotRegistry>(defaultFallbackRegistry)

export function useSlotRegistry(): SlotRegistry {
  return useContext(SlotRegistryContext)
}

/** Subscribe to the resolved, sorted entries (including typed `meta`) of a single slot. */
export function useSlotEntries<K extends SlotName>(name: K): readonly ResolvedSlotEntry<K>[] {
  const registry = useSlotRegistry()
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribe(name, listener),
    [registry, name],
  )
  const getSnapshot = useCallback(() => registry.getEntries(name), [registry, name])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

interface SlotErrorBoundaryProps {
  readonly slotName: string
  readonly entryId: string
  /** Monotonic registration sequence so re-registering the same `entryId` resets a prior crash. */
  readonly entrySeq?: number
  readonly fallback?: ReactNode
  readonly children: ReactNode
}

interface SlotErrorBoundaryState {
  readonly failed: boolean
}

export class SlotErrorBoundary extends Component<
  SlotErrorBoundaryProps,
  SlotErrorBoundaryState
> {
  override state: SlotErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): SlotErrorBoundaryState {
    return { failed: true }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[web-kernel] Slot "${this.props.slotName}" entry "${this.props.entryId}" failed to render:`,
      error,
      info.componentStack,
    )
  }

  override componentDidUpdate(prevProps: SlotErrorBoundaryProps): void {
    if (
      this.state.failed &&
      (prevProps.entryId !== this.props.entryId ||
        prevProps.slotName !== this.props.slotName ||
        prevProps.entrySeq !== this.props.entrySeq)
    ) {
      this.setState({ failed: false })
    }
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return this.props.fallback ?? null
    }
    return this.props.children
  }
}

type OptionalPropsField<P extends object> = Record<string, never> extends P
  ? { readonly props?: P }
  : { readonly props: P }

export type SlotOutletProps<K extends ListSlotName> = {
  readonly name: K
  /** Optional predicate to filter list entries by metadata or id. */
  readonly filter?: (entry: ResolvedSlotEntry<K>) => boolean
  /** Optional custom item wrapper (e.g. wrapping each entry in a list item or separator). */
  readonly renderItem?: (node: ReactNode, entry: ResolvedSlotEntry<K>, index: number) => ReactNode
  /** Rendered when no entries match or are registered. */
  readonly fallback?: ReactNode
  /** Rendered if an individual slot entry throws during render. */
  readonly errorFallback?: ReactNode
} & OptionalPropsField<SlotOwnerProps<K>>

/** Renders all resolved entries of a `list` slot in ascending `order` without wrapper DOM nodes. */
export function Slot<K extends ListSlotName>(
  outletProps: SlotOutletProps<K>,
): ReactNode {
  const { name, filter, renderItem, fallback = null, errorFallback = null } = outletProps
  const ownerProps = (outletProps.props ?? {}) as SlotOwnerProps<K>
  const entries = useSlotEntries(name)
  const visible = filter ? entries.filter(filter) : entries

  if (visible.length === 0) return fallback

  return (
    <>
      {visible.map((entry, index) => {
        const EntryComponent = entry.component
        const rendered = (
          <SlotErrorBoundary
            slotName={name}
            entryId={entry.id}
            entrySeq={entry.seq}
            fallback={errorFallback}
          >
            <EntryComponent {...ownerProps} />
          </SlotErrorBoundary>
        )
        return (
          <Fragment key={entry.id}>
            {renderItem ? renderItem(rendered, entry, index) : rendered}
          </Fragment>
        )
      })}
    </>
  )
}

export type SingleSlotOutletProps<K extends SingleSlotName> = {
  readonly name: K
  readonly fallback?: ReactNode
  readonly errorFallback?: ReactNode
} & OptionalPropsField<SlotOwnerProps<K>>

/** Renders the highest-priority winning entry of a `single` slot. */
export function SingleSlot<K extends SingleSlotName>(
  outletProps: SingleSlotOutletProps<K>,
): ReactNode {
  const { name, fallback = null, errorFallback = null } = outletProps
  const ownerProps = (outletProps.props ?? {}) as SlotOwnerProps<K>
  const registry = useSlotRegistry()
  // Subscribe to changes on this slot name.
  useSlotEntries(name)
  const winner = registry.getSingle(name)
  if (!winner) return fallback

  const WinnerComponent = winner.component
  return (
    <SlotErrorBoundary
      slotName={name}
      entryId={winner.id}
      entrySeq={winner.seq}
      fallback={errorFallback}
    >
      <WinnerComponent {...ownerProps} />
    </SlotErrorBoundary>
  )
}

export type KeyedSlotOutletProps<K extends KeyedSlotName> = {
  readonly name: K
  readonly entryKey: SlotKeyOf<K> | string | null | undefined
  readonly fallback?: ReactNode
  readonly errorFallback?: ReactNode
} & OptionalPropsField<SlotOwnerProps<K>>

/** Dispatches a `keyed` slot by `entryKey`, rendering `fallback` if unregistered. */
export function KeyedSlot<K extends KeyedSlotName>(
  outletProps: KeyedSlotOutletProps<K>,
): ReactNode {
  const { name, entryKey, fallback = null, errorFallback = null } = outletProps
  const ownerProps = (outletProps.props ?? {}) as SlotOwnerProps<K>
  const registry = useSlotRegistry()
  // Subscribe to changes on this slot name.
  useSlotEntries(name)
  const entry = registry.getKeyed(name, entryKey)
  if (!entry) return fallback

  const EntryComponent = entry.component
  return (
    <SlotErrorBoundary
      slotName={name}
      entryId={entry.id}
      entrySeq={entry.seq}
      fallback={errorFallback}
    >
      <EntryComponent {...ownerProps} />
    </SlotErrorBoundary>
  )
}

/**
 * Resolves all registered entries of a `keyed` slot into a lookup `Map` with a single
 * `useSyncExternalStore` subscription so hot list containers avoid N per-row subscriptions.
 */
export function useKeyedSlotMap<K extends KeyedSlotName>(name: K): {
  readonly entriesByKey: ReadonlyMap<string, ResolvedSlotEntry<K>>
  readonly maxSeq: number
} {
  const entries = useSlotEntries(name)
  return useMemo(() => {
    const entriesByKey = new Map<string, ResolvedSlotEntry<K>>()
    let maxSeq = 0
    for (const entry of entries) {
      if (entry.key !== undefined && !entriesByKey.has(entry.key)) {
        entriesByKey.set(entry.key, entry)
      }
      if (entry.seq > maxSeq) maxSeq = entry.seq
    }
    return { entriesByKey, maxSeq }
  }, [entries])
}

export interface KeyedSlotListProps<K extends KeyedSlotName, T> {
  readonly name: K
  readonly items: readonly T[]
  readonly getEntryKey: (item: T, index: number) => SlotKeyOf<K> | string
  readonly getItemKey: (item: T, index: number) => string
  readonly getProps: (item: T, index: number) => SlotOwnerProps<K>
  readonly fallback?: ReactNode
  readonly errorFallback?: ReactNode
}

/**
 * High-throughput list variant of `KeyedSlot`: subscribes ONCE to `name` and isolates crashes at
 * the list level rather than mounting N `useSyncExternalStore` + Class `SlotErrorBoundary` pairs.
 */
export function KeyedSlotList<K extends KeyedSlotName, T>({
  name,
  items,
  getEntryKey,
  getItemKey,
  getProps,
  fallback = null,
  errorFallback = null,
}: KeyedSlotListProps<K, T>): ReactNode {
  const { entriesByKey, maxSeq } = useKeyedSlotMap(name)
  if (items.length === 0) return fallback

  return (
    <SlotErrorBoundary
      slotName={name}
      entryId={name}
      entrySeq={maxSeq}
      fallback={errorFallback}
    >
      {items.map((item, index) => {
        const entry = entriesByKey.get(String(getEntryKey(item, index)))
        if (!entry) return null
        const EntryComponent = entry.component
        return <EntryComponent key={getItemKey(item, index)} {...getProps(item, index)} />
      })}
    </SlotErrorBoundary>
  )
}

export type ChainSlotOutletProps<K extends ChainSlotName> = {
  readonly name: K
  readonly fallback?: ReactNode
  readonly errorFallback?: ReactNode
} & OptionalPropsField<SlotOwnerProps<K>>

/** Runs registered pure `match(props)` predicates in priority order; first non-nullish match renders. */
export function ChainSlot<K extends ChainSlotName>(
  outletProps: ChainSlotOutletProps<K>,
): ReactNode {
  const { name, fallback = null, errorFallback = null } = outletProps
  const ownerProps = (outletProps.props ?? {}) as SlotOwnerProps<K>
  const registry = useSlotRegistry()
  // Subscribe to changes on this slot name.
  useSlotEntries(name)
  const resolved = registry.resolveChain(name, ownerProps)
  if (!resolved) return fallback

  const EntryComponent = resolved.entry.component
  return (
    <SlotErrorBoundary
      slotName={name}
      entryId={resolved.entry.id}
      entrySeq={resolved.entry.seq}
      fallback={errorFallback}
    >
      <EntryComponent {...ownerProps} matched={resolved.matched} />
    </SlotErrorBoundary>
  )
}
