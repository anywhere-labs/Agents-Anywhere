"use client"

/**
 * Factory for a zero-fanout scoped reactive Context built on `ObservableStore` + `useStore`.
 *
 * Splits a container's shared values into two referentially-constant Contexts:
 * 1. `ActionsContext` — a frozen object of ref-backed forwarding methods whose identity NEVER
 *    changes across renders (eliminates manual 30+ callback ref wrappers & action-driven rerenders).
 * 2. `StoreContext` — a single `ObservableStore<State>` instance whose identity NEVER changes;
 *    consumers subscribe via `useSlice(selector, shallowEqual)` so unrelated state changes
 *    trigger 0 renders on unaffected rows/subtrees.
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"

import {
  ObservableStore,
  shallowEqual,
  useStore,
  type ReadonlyObservableStore,
} from "./store"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

function createStableActions<Actions extends object>(
  initialActions: Actions,
  actionsRef: { readonly current: Actions },
): Actions {
  const stable: Record<string, unknown> = {}
  for (const key of Object.keys(initialActions)) {
    stable[key] = (...args: unknown[]) => {
      const fn = (actionsRef.current as Record<string, unknown>)[key]
      if (typeof fn !== "function") {
        throw new TypeError(`Scoped store action "${key}" is not a function`)
      }
      return (fn as (...a: unknown[]) => unknown)(...args)
    }
  }
  return Object.freeze(stable) as Actions
}

export type ScopedStoreProviderProps<State extends object, Actions extends object> =
  | {
      readonly store: ReadonlyObservableStore<State>
      readonly actions: Actions
      readonly children: ReactNode
    }
  | {
      readonly state: State
      readonly actions: Actions
      readonly children: ReactNode
    }

export interface ScopedStoreContext<State extends object, Actions extends object> {
  readonly Provider: (props: ScopedStoreProviderProps<State, Actions>) => ReactNode
  readonly useCreateScope: <OwnedKeys extends keyof State = never>(
    syncedState: Omit<State, OwnedKeys>,
    liveActions: Actions | ((store: ObservableStore<State>) => Actions),
    ownedDefaults?: Pick<State, OwnedKeys>,
  ) => {
    readonly store: ObservableStore<State>
    readonly actions: Actions
  }
  readonly useActions: () => Actions
  readonly useStore: () => ReadonlyObservableStore<State>
  readonly useSlice: <S = State>(
    selector?: (state: State) => S,
    isEqual?: (a: S, b: S) => boolean,
  ) => S
}

export function createScopedStoreContext<State extends object, Actions extends object>(
  displayName: string,
): ScopedStoreContext<State, Actions> {
  const StoreContext = createContext<ReadonlyObservableStore<State> | null>(null)
  const ActionsContext = createContext<Actions | null>(null)

  function useCreateScope<OwnedKeys extends keyof State = never>(
    syncedState: Omit<State, OwnedKeys>,
    liveActions: Actions | ((store: ObservableStore<State>) => Actions),
    ownedDefaults?: Pick<State, OwnedKeys>,
  ): {
    readonly store: ObservableStore<State>
    readonly actions: Actions
  } {
    const [store] = useState(
      () =>
        new ObservableStore<State>(
          ownedDefaults ? ({ ...syncedState, ...ownedDefaults } as State) : (syncedState as State),
        ),
    )
    const resolvedActions =
      typeof liveActions === "function"
        ? (liveActions as (s: ObservableStore<State>) => Actions)(store)
        : liveActions
    const actionsRef = useRef(resolvedActions)
    const [actions] = useState(() => createStableActions(resolvedActions, actionsRef))

    useIsomorphicLayoutEffect(() => {
      actionsRef.current = resolvedActions
    })

    useIsomorphicLayoutEffect(() => {
      const cur = store.getSnapshot()
      let next: State
      if (ownedDefaults) {
        const preserved: Partial<State> = {}
        for (const key of Object.keys(ownedDefaults) as OwnedKeys[]) {
          preserved[key] = cur[key]
        }
        next = { ...syncedState, ...preserved } as State
      } else {
        next = syncedState as State
      }
      if (!shallowEqual(cur, next)) {
        store.setState(next)
      }
    })

    return { store, actions }
  }

  function ManagedProvider({
    state,
    actions: liveActions,
    children,
  }: {
    readonly state: State
    readonly actions: Actions
    readonly children: ReactNode
  }) {
    const { store, actions } = useCreateScope(state, liveActions)
    return (
      <ActionsContext.Provider value={actions}>
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      </ActionsContext.Provider>
    )
  }

  function Provider(props: ScopedStoreProviderProps<State, Actions>) {
    if ("store" in props) {
      return (
        <ActionsContext.Provider value={props.actions}>
          <StoreContext.Provider value={props.store}>{props.children}</StoreContext.Provider>
        </ActionsContext.Provider>
      )
    }
    return (
      <ManagedProvider state={props.state} actions={props.actions}>
        {props.children}
      </ManagedProvider>
    )
  }

  function useActions(): Actions {
    const actions = useContext(ActionsContext)
    if (!actions) {
      throw new Error(`use${displayName}Actions must be used inside ${displayName}Provider`)
    }
    return actions
  }

  function useScopeStore(): ReadonlyObservableStore<State> {
    const store = useContext(StoreContext)
    if (!store) {
      throw new Error(`use${displayName}Store must be used inside ${displayName}Provider`)
    }
    return store
  }

  function useSlice<S = State>(
    selector?: (state: State) => S,
    isEqual: (a: S, b: S) => boolean = shallowEqual,
  ): S {
    return useStore(useScopeStore(), selector, isEqual)
  }

  return {
    Provider,
    useCreateScope,
    useActions,
    useStore: useScopeStore,
    useSlice,
  }
}
