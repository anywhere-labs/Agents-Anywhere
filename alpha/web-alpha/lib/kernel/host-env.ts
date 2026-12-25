/**
 * `HostEnvironmentService` (`"hostEnv"`): Cordis v4 service advertising the active client host
 * (`web` | `desktop` | `mobile-embed`) and typed Electron bridge access without scattered
 * `window.aaDesktop` lookups across React components.
 *
 * Backed by an `ObservableStore<HostEnvSnapshot>` so SSR / static export can start in `"web"`
 * (zero hydration mismatch) and upgrade cleanly to `"desktop"` post-hydration once
 * `window.aaDesktop` is detected — keeping `ctx.hostEnv` and `DesktopHostPlugin` on one truth source.
 */

import { Context, Service } from "cordis"

import { getDesktopBridge, type DesktopBridge } from "@/lib/platform/desktop"
import { ObservableStore, type ReadonlyObservableStore } from "./store"

export type WebHostMode = "web" | "desktop" | "mobile-embed"

export interface HostEnvSnapshot {
  readonly mode: WebHostMode
  readonly desktopBridge: DesktopBridge | null
}

export interface HostEnvironmentServiceConfig {
  readonly mode: WebHostMode
  readonly desktopBridge?: DesktopBridge | null
  /** Optional shared store created synchronously by `createWebKernel`. */
  readonly store?: ObservableStore<HostEnvSnapshot>
}

export function createInitialHostEnvSnapshot(
  mode: WebHostMode,
  desktopBridge?: DesktopBridge | null,
): HostEnvSnapshot {
  const resolvedBridge =
    desktopBridge !== undefined
      ? desktopBridge
      : mode === "desktop"
        ? getDesktopBridge()
        : null
  return { mode, desktopBridge: resolvedBridge }
}

/**
 * Synchronizes a non-mobile `HostEnvSnapshot` store with the live browser `window.aaDesktop`
 * bridge post-hydration. No-op for `"mobile-embed"`.
 */
export function syncClientHostEnvStore(
  store: ObservableStore<HostEnvSnapshot>,
  overrideBridge?: DesktopBridge | null,
): HostEnvSnapshot {
  const current = store.getSnapshot()
  if (current.mode === "mobile-embed") return current
  const bridge = overrideBridge !== undefined ? overrideBridge : getDesktopBridge()
  if (bridge !== null) {
    return store.patch({ mode: "desktop", desktopBridge: bridge })
  }
  return store.patch({ mode: "web", desktopBridge: null })
}

export class HostEnvironmentService extends Service {
  static override readonly name = "hostEnv"

  readonly store: ReadonlyObservableStore<HostEnvSnapshot>
  private readonly _mutableStore: ObservableStore<HostEnvSnapshot>

  constructor(ctx: Context, config: HostEnvironmentServiceConfig) {
    super(ctx, "hostEnv")
    this._mutableStore =
      config.store ??
      new ObservableStore<HostEnvSnapshot>(
        createInitialHostEnvSnapshot(config.mode, config.desktopBridge),
      )
    this.store = this._mutableStore
  }

  get mode(): WebHostMode {
    return this._mutableStore.getSnapshot().mode
  }

  get desktopBridge(): DesktopBridge | null {
    return this._mutableStore.getSnapshot().desktopBridge
  }

  get isDesktop(): boolean {
    const snap = this._mutableStore.getSnapshot()
    return snap.mode === "desktop" && snap.desktopBridge !== null
  }

  get isMobileEmbed(): boolean {
    return this._mutableStore.getSnapshot().mode === "mobile-embed"
  }

  syncClientHost(overrideBridge?: DesktopBridge | null): HostEnvSnapshot {
    return syncClientHostEnvStore(this._mutableStore, overrideBridge)
  }
}

declare module "cordis" {
  interface Context {
    hostEnv: HostEnvironmentService
  }
}
