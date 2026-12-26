"use client"

/**
 * `WebKernel` & `WebKernelProvider`: mounts a Cordis v4 root `Context` alongside a synchronous
 * `SlotRegistry` and `hostEnvStore` so:
 *   1. Universal built-in UI slots are immediately available during SSR / static export (zero flash,
 *      zero hydration mismatch).
 *   2. Runtime host detection (`window.aaDesktop`) upgrades `hostEnv` cleanly post-hydration on a
 *      single `ObservableStore` truth source shared by `ctx.hostEnv` and `DesktopHostPlugin`.
 *   3. Runtime & host-specific Cordis plugins mount via `useKernelPlugin(...)` with StrictMode-safe
 *      cleanup and in-place Cordis v4 `fiber.update(config)` on config changes (no teardown/state loss).
 *   4. Unmounting `WebKernelProvider` cleanly disposes the root Cordis Fiber while surviving React 19
 *      StrictMode's synchronous unmount → remount cycle.
 */

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { Context, type Fiber } from "cordis"

import type { DesktopBridge } from "@/lib/platform/desktop"
import {
  createInitialHostEnvSnapshot,
  HostEnvironmentService,
  syncClientHostEnvStore,
  type HostEnvSnapshot,
  type WebHostMode,
} from "./host-env"
import { HostRegistry } from "./host/registry"
import { HostRegistryService } from "./host/services"
import { SlotRegistry, SlotRegistryService } from "./slots/registry"
import { SlotRegistryContext } from "./slots/react"
import {
  ObservableStore,
  shallowEqual,
  useStore,
  type ReadonlyObservableStore,
} from "./store"

export type WebKernelPlugin = Parameters<Context["use"]>[0]

export interface MountedPluginHandle {
  readonly fiber: Fiber
  dispose(): Promise<void>
}

export interface WebKernel {
  readonly ctx: Context
  readonly slots: SlotRegistry
  readonly host: HostRegistry
  readonly hostEnvStore: ReadonlyObservableStore<HostEnvSnapshot>
  readonly ready: Promise<void>
  syncHostEnv(overrideBridge?: DesktopBridge | null): HostEnvSnapshot
  usePlugin(plugin: WebKernelPlugin, config?: unknown): Promise<MountedPluginHandle>
  dispose(): Promise<void>
}

export interface CreateWebKernelOptions {
  readonly mode: WebHostMode
  readonly desktopBridge?: DesktopBridge | null
  /** Synchronous bootstrap for universal built-in slots (SSR + first-paint safe). */
  readonly registerStaticSlots?: (registry: SlotRegistry) => void
}

export function createWebKernel(options: CreateWebKernelOptions): WebKernel {
  const slots = new SlotRegistry()
  options.registerStaticSlots?.(slots)
  const host = new HostRegistry(options.mode)

  const hostEnvStore = new ObservableStore<HostEnvSnapshot>(
    createInitialHostEnvSnapshot(options.mode, options.desktopBridge),
  )

  // Mount the kernel inside a disposable child Fiber of a primordial Cordis root Context so
  // `kernel.dispose()` transitions `kernel.ctx.fiber.isLive` to `false` and tears down every
  // service and plugin Fiber cleanly.
  const rootCtx = new Context()
  const kernelScope = rootCtx.use(() => {})
  const ctx = kernelScope.ctx
  const ready = (async () => {
    await kernelScope
    await ctx.use(HostEnvironmentService, {
      mode: options.mode,
      desktopBridge: options.desktopBridge,
      store: hostEnvStore,
    })
    await ctx.use(SlotRegistryService, { registry: slots })
    await ctx.use(HostRegistryService, { registry: host })
  })()

  return {
    ctx,
    slots,
    host,
    hostEnvStore,
    ready,
    syncHostEnv(overrideBridge?: DesktopBridge | null): HostEnvSnapshot {
      return syncClientHostEnvStore(hostEnvStore, overrideBridge)
    },
    async usePlugin(plugin: WebKernelPlugin, config?: unknown): Promise<MountedPluginHandle> {
      await ready
      const fiber = ctx.use(plugin, config)
      await fiber
      return {
        fiber,
        async dispose() {
          await fiber.dispose().catch(() => undefined)
        },
      }
    },
    async dispose(): Promise<void> {
      host.dispose()
      await kernelScope.dispose().catch(() => undefined)
    },
  }
}

const WebKernelContext = createContext<WebKernel | null>(null)

export function useOptionalWebKernel(): WebKernel | null {
  return useContext(WebKernelContext)
}

export function useWebKernel(): WebKernel {
  const kernel = useContext(WebKernelContext)
  if (!kernel) {
    throw new Error("useWebKernel must be used inside WebKernelProvider")
  }
  return kernel
}

const fallbackHostEnvStore = new ObservableStore<HostEnvSnapshot>({
  mode: "web",
  desktopBridge: null,
})

/** Subscribes reactively to the active kernel's `HostEnvSnapshot` (single truth source with `ctx.hostEnv`). */
export function useHostEnv(): HostEnvSnapshot & {
  readonly isDesktop: boolean
  readonly isMobileEmbed: boolean
} {
  const kernel = useOptionalWebKernel()
  const snap = useStore(kernel?.hostEnvStore ?? fallbackHostEnvStore)
  return {
    mode: snap.mode,
    desktopBridge: snap.desktopBridge,
    isDesktop: snap.mode === "desktop" && snap.desktopBridge !== null,
    isMobileEmbed: snap.mode === "mobile-embed",
  }
}

/**
 * Mounts a Cordis plugin Fiber onto the active `WebKernel` while `active` is true, and
 * automatically disposes the Fiber (retracting all its registered slots & effects) when `active`
 * turns false or the component unmounts.
 *
 * Inline object `config` values that remain shallowly equal are no-ops; genuine `config` changes
 * invoke Cordis v4 `fiber.update(config)` in-place (plugins handle in-place updates via
 * `ctx.on("internal/update", (nextConfig) => ...)`, otherwise Cordis reloads the Fiber cleanly).
 */
export function useKernelPlugin(
  plugin: WebKernelPlugin,
  active = true,
  config?: unknown,
): void {
  const kernel = useOptionalWebKernel()
  const fiberRef = useRef<Fiber | null>(null)
  const latestConfigRef = useRef<unknown>(config)
  const appliedConfigRef = useRef<{ hasValue: boolean; value: unknown }>({
    hasValue: false,
    value: undefined,
  })

  useEffect(() => {
    latestConfigRef.current = config
    const fiber = fiberRef.current
    if (!fiber || !active) return
    if (
      appliedConfigRef.current.hasValue &&
      shallowEqual(appliedConfigRef.current.value, config)
    ) {
      return
    }
    appliedConfigRef.current = { hasValue: true, value: config }
    void fiber.update(config).catch((err) => {
      if (fiberRef.current === fiber) {
        console.error("[web-kernel] Failed to update plugin config:", err)
      }
    })
  }, [active, config])

  useEffect(() => {
    if (!kernel || !active) return
    let cancelled = false

    void (async () => {
      await kernel.ready
      if (cancelled) return
      const initialConfig = latestConfigRef.current
      appliedConfigRef.current = { hasValue: true, value: initialConfig }
      const mounted = kernel.ctx.use(plugin, initialConfig)
      fiberRef.current = mounted
      try {
        await mounted
      } catch (err) {
        if (!cancelled) {
          console.error("[web-kernel] Failed to mount plugin:", err)
        }
      }
      if (cancelled) {
        if (fiberRef.current === mounted) fiberRef.current = null
        await mounted.dispose().catch(() => undefined)
        return
      }
      const postMountConfig = latestConfigRef.current
      if (!shallowEqual(appliedConfigRef.current.value, postMountConfig)) {
        appliedConfigRef.current = { hasValue: true, value: postMountConfig }
        void mounted.update(postMountConfig).catch((err) => {
          if (!cancelled) {
            console.error("[web-kernel] Failed to update plugin config:", err)
          }
        })
      }
    })()

    return () => {
      cancelled = true
      const current = fiberRef.current
      fiberRef.current = null
      appliedConfigRef.current = { hasValue: false, value: undefined }
      if (current) {
        void current.dispose().catch(() => undefined)
      }
    }
  }, [kernel, plugin, active])
}

export interface WebKernelProviderProps {
  readonly mode: WebHostMode
  /** Synchronous registration of universal static UI slots (identical on SSR and client). */
  readonly registerStaticSlots?: (registry: SlotRegistry) => void
  /**
   * Post-hydration Cordis plugins mounted as child Fibers and disposed cleanly on unmount or
   * when the plugin list identity changes.
   */
  readonly plugins?: readonly WebKernelPlugin[]
  readonly children: ReactNode
}

export function WebKernelProvider({
  mode,
  registerStaticSlots,
  plugins,
  children,
}: WebKernelProviderProps): ReactNode {
  const [kernel] = useState(() => createWebKernel({ mode, registerStaticSlots }))
  const disposeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Synchronize live Electron desktop host post-hydration (zero SSR mismatch) and dispose the root
  // Cordis Fiber on genuine unmount while remaining safe across React 19 StrictMode remounts.
  useEffect(() => {
    if (disposeTimerRef.current !== null) {
      clearTimeout(disposeTimerRef.current)
      disposeTimerRef.current = null
    }
    if (mode !== "mobile-embed") {
      kernel.syncHostEnv()
    }
    return () => {
      disposeTimerRef.current = setTimeout(() => {
        disposeTimerRef.current = null
        void kernel.dispose()
      }, 0)
    }
  }, [kernel, mode])

  useEffect(() => {
    if (!plugins || plugins.length === 0) return
    let cancelled = false
    const mounted: Fiber[] = []

    void (async () => {
      await kernel.ready
      if (cancelled) return
      for (const plugin of plugins) {
        if (cancelled) break
        const fiber = kernel.ctx.use(plugin)
        mounted.push(fiber)
        try {
          await fiber
        } catch (err) {
          if (!cancelled) {
            console.error("[web-kernel] Failed to mount plugin:", err)
          }
        }
      }
      if (cancelled) {
        await Promise.allSettled(mounted.map((f) => f.dispose()))
      }
    })()

    return () => {
      cancelled = true
      for (const fiber of [...mounted].reverse()) {
        void fiber.dispose().catch(() => undefined)
      }
    }
  }, [kernel, plugins])

  return (
    <WebKernelInstanceProvider kernel={kernel}>{children}</WebKernelInstanceProvider>
  )
}

/** Provides an externally constructed `WebKernel` (primarily for dual-host tests & Storybook). */
export function WebKernelInstanceProvider({
  kernel,
  children,
}: {
  readonly kernel: WebKernel
  readonly children: ReactNode
}): ReactNode {
  return (
    <WebKernelContext.Provider value={kernel}>
      <SlotRegistryContext.Provider value={kernel.slots}>
        {children}
      </SlotRegistryContext.Provider>
    </WebKernelContext.Provider>
  )
}
