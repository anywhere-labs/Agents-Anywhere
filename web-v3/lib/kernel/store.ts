/**
 * React-free immutable `ObservableStore<T>` for Cordis Web Kernel services, plus a thin
 * `useStore` selector hook built on React 19's `useSyncExternalStore`.
 */

import { useRef, useSyncExternalStore } from "react"

export type StoreListener = () => void

export interface ReadonlyObservableStore<T> {
  getSnapshot(): T
  subscribe(listener: StoreListener): () => void
}

export class ObservableStore<T> implements ReadonlyObservableStore<T> {
  private _state: T
  private readonly _listeners = new Set<StoreListener>()

  constructor(initial: T) {
    this._state = initial
  }

  getSnapshot = (): T => this._state

  subscribe = (listener: StoreListener): (() => void) => {
    this._listeners.add(listener)
    return () => {
      this._listeners.delete(listener)
    }
  }

  setState(next: T | ((prev: T) => T)): T {
    const resolved =
      typeof next === "function" ? (next as (prev: T) => T)(this._state) : next
    if (Object.is(resolved, this._state)) return this._state
    this._state = resolved
    for (const listener of [...this._listeners]) {
      try {
        listener()
      } catch (err) {
        console.error("[web-kernel] ObservableStore listener error:", err)
      }
    }
    return this._state
  }

  patch(partial: Partial<T>): T {
    if (typeof this._state !== "object" || this._state === null) {
      throw new Error("ObservableStore.patch requires an object state")
    }
    const keys = Object.keys(partial) as Array<keyof T>
    let changed = false
    for (const key of keys) {
      if (!Object.is(this._state[key], partial[key])) {
        changed = true
        break
      }
    }
    if (!changed) return this._state
    return this.setState({ ...this._state, ...partial })
  }
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false
    for (const item of a) {
      if (!b.has(item)) return false
    }
    return true
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false
    for (const [k, v] of a) {
      if (!b.has(k) || !Object.is(b.get(k), v)) return false
    }
    return true
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false
    }
  }
  return true
}

/**
 * Subscribe to a slice of an `ObservableStore` via React 19 `useSyncExternalStore`.
 * Memoizes the selected slice using `isEqual` (default `Object.is`) so returning derived
 * objects/arrays with `shallowEqual` never triggers infinite re-render loops.
 */
export function useStore<T, S = T>(
  store: ReadonlyObservableStore<T>,
  selector: (state: T) => S = (state) => state as unknown as S,
  isEqual: (a: S, b: S) => boolean = Object.is,
): S {
  const cacheRef = useRef<{
    hasValue: boolean
    store: ReadonlyObservableStore<T>
    selector: (state: T) => S
    state: T
    selected: S
  }>({
    hasValue: false,
    store,
    selector,
    state: undefined as unknown as T,
    selected: undefined as unknown as S,
  })

  const getSelectedSnapshot = (): S => {
    const nextState = store.getSnapshot()
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      Object.is(cache.store, store) &&
      Object.is(cache.selector, selector) &&
      Object.is(cache.state, nextState)
    ) {
      return cache.selected
    }
    const nextSelected = selector(nextState)
    if (
      cache.hasValue &&
      Object.is(cache.store, store) &&
      isEqual(cache.selected, nextSelected)
    ) {
      cacheRef.current = {
        hasValue: true,
        store,
        selector,
        state: nextState,
        selected: cache.selected,
      }
      return cache.selected
    }
    cacheRef.current = {
      hasValue: true,
      store,
      selector,
      state: nextState,
      selected: nextSelected,
    }
    return nextSelected
  }

  return useSyncExternalStore(store.subscribe, getSelectedSnapshot, getSelectedSnapshot)
}
