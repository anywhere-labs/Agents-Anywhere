/**
 * Compile-time type algebra for the Agents Anywhere Web Slots system.
 *
 * Feature modules declare slot contracts via TypeScript declaration merging on `SlotMap`:
 * ```ts
 * declare module "@/lib/kernel/slots/types" {
 *   interface SlotMap {
 *     "settings.general.groups": SlotDefinition<"list">
 *   }
 * }
 * ```
 */

import type { ComponentType } from "react"

export type SlotCardinality = "single" | "list" | "keyed" | "chain"

export interface SlotDefinition<
  C extends SlotCardinality = SlotCardinality,
  OwnerProps extends object = Record<string, never>,
  Meta extends object = Record<string, never>,
  Key extends string = string,
  Matched = unknown,
> {
  readonly cardinality: C
  readonly ownerProps: OwnerProps
  readonly meta: Meta
  readonly key: Key
  readonly matched: Matched
}

/**
 * Compile-time registry of all declared UI slots.
 * Extended via `declare module "@/lib/kernel/slots/types"` across shell, sidebar, side-panel,
 * settings, and conversation modules.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SlotMap {}

export type SlotName = keyof SlotMap & string

export type SlotCardinalityOf<K extends SlotName> = SlotMap[K]["cardinality"]
export type SlotOwnerProps<K extends SlotName> = SlotMap[K]["ownerProps"]
export type SlotMeta<K extends SlotName> = SlotMap[K]["meta"]
export type SlotKeyOf<K extends SlotName> = SlotMap[K]["key"]
export type SlotMatchedOf<K extends SlotName> = SlotMap[K]["matched"]

export type SlotComponentProps<K extends SlotName> =
  SlotCardinalityOf<K> extends "chain"
    ? SlotOwnerProps<K> & { readonly matched: SlotMatchedOf<K> }
    : SlotOwnerProps<K>

export type SingleSlotName = {
  [K in SlotName]: SlotCardinalityOf<K> extends "single" ? K : never
}[SlotName]

export type ListSlotName = {
  [K in SlotName]: SlotCardinalityOf<K> extends "list" ? K : never
}[SlotName]

export type KeyedSlotName = {
  [K in SlotName]: SlotCardinalityOf<K> extends "keyed" ? K : never
}[SlotName]

export type ChainSlotName = {
  [K in SlotName]: SlotCardinalityOf<K> extends "chain" ? K : never
}[SlotName]

type MetaField<M extends object> = Record<string, never> extends M
  ? { readonly meta?: M }
  : { readonly meta: M }

export type SlotRegistrationInput<K extends SlotName> = (
  SlotCardinalityOf<K> extends "single"
    ? {
        readonly name: K
        readonly id?: string
        /** Lower value wins when multiple plugins register the same slot. Default `100`. */
        readonly priority?: number
      }
    : SlotCardinalityOf<K> extends "list"
      ? {
          readonly name: K
          /** Stable unique identifier within this list slot (re-using an `id` shadows by `priority`). */
          readonly id: string
          /** Ascending visual order. Default `100`. */
          readonly order?: number
          /** Lower value wins when two registrations share the same `id`. Default `100`. */
          readonly priority?: number
        }
      : SlotCardinalityOf<K> extends "keyed"
        ? {
            readonly name: K
            /** Dispatch key matched by `<KeyedSlot entryKey={...} />`. */
            readonly key: SlotKeyOf<K>
            /** Ascending order when enumerating entries via `useSlotEntries`. Default `100`. */
            readonly order?: number
            /** Lower value wins when multiple plugins register the same `key`. Default `100`. */
            readonly priority?: number
          }
        : {
            readonly name: K
            /** Stable unique identifier for this chain matcher. */
            readonly id: string
            /** Pure matcher run in ascending `priority` order. First non-nullish return value wins. */
            readonly match: (
              props: SlotOwnerProps<K>,
            ) => SlotMatchedOf<K> | null | undefined
            /** Lower value runs earlier. Default `100`. */
            readonly priority?: number
          }
) &
  MetaField<SlotMeta<K>>

export interface ResolvedSlotEntry<K extends SlotName = SlotName> {
  readonly name: K
  /** Stable identifier: `id` for single/list/chain, `key` for keyed slots. */
  readonly id: string
  readonly key?: string
  readonly order: number
  readonly priority: number
  readonly seq: number
  readonly meta: SlotMeta<K>
  readonly match?: (props: SlotOwnerProps<K>) => SlotMatchedOf<K> | null | undefined
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly component: ComponentType<any>
}
