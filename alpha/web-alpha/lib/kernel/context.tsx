"use client"

/**
 * `WebKernel` & `WebKernelProvider`: mounts a Cordis v4 root `Context` alongside a synchronous
 * `SlotRegistry` so:
 *   1. Universal built-in UI slots are immediately available during SSR / static export (zero flash,
 *      zero hydration mismatch).
 *   2. Runtime & host-specific Cordis plugins (`DesktopHostPlugin`, `MobileEmbedHostPlugin`,
 *      `AccountCloudPlugin`, etc.) mount and unmount cleanly via `useKernelPlugin(...)` or
 *      `plugins` prop inside React 19 `useEffect` (StrictMode-safe), with automatic Fiber-scoped
 *      cleanup of every registered slot and listener.
 */

import { createContext, useContext, useEffect, useState, type ReactNode } from "react"

import { Context, type Fiber } from "cordis"

import { HostEnvironmentService, type WebHostMode } from "./host-env"
import { SlotRegistry, SlotRegistryService } from "./slots/registry"
import { SlotRegistryContext } from "./slots/react"

export type WebKernelPlugin = Parameters<Context["use"]>[0]

export interface MountedPluginHandle {
  readonly fiber: Fiber
  dispose(): Promise<void>
}

export interface WebKernel {
  readonly ctx: Context
  readonly slots: SlotRegistry
  readonly ready: Promise<void>
  usePlugin(plugin: WebKernelPlugin, config?: unknown): Promise<MountedPluginHandle>
  dispose(): Promise<void>
}

export interface CreateWebKernelOptions {
  readonly mode: WebHostMode
  /** Synchronous bootstrap for universal built-in slots (SSR + first-paint safe). */
  readonly registerStaticSlots?: (registry: SlotRegistry) => void
}

export function createWebKernel(options: CreateWebKernelOptions): WebKernel {
  const slots = new SlotRegistry()
  options.registerStaticSlots?.(slots)

  const ctx = new Context()
  const ready = (async () => {
    await ctx.use(HostEnvironmentService, { mode: options.mode })
    await ctx.use(SlotRegistryService, { registry: slots })
  })()

  return {
    ctx,
    slots,
    ready,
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
      await ctx.fiber.dispose().catch(() => undefined)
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

/**
 * Mounts a Cordis plugin Fiber onto the active `WebKernel` while `active` is true, and
 * automatically disposes the Fiber (retracting all its registered slots & effects) when `active`
 * turns false or the component unmounts. Safe under React 19 StrictMode.
 */
export function useKernelPlugin(
  plugin: WebKernelPlugin,
  active = true,
  config?: unknown,
): void {
  const kernel = useOptionalWebKernel()

  useEffect(() => {
    if (!kernel || !active) return
    let cancelled = false
    let fiber: Fiber | null = null

    void (async () => {
      await kernel.ready
      if (cancelled) return
      const mounted = kernel.ctx.use(plugin, config)
      fiber = mounted
      try {
        await mounted
      } catch (err) {
        if (!cancelled) {
          console.error("[web-kernel] Failed to mount plugin:", err)
        }
      }
      if (cancelled) {
        await mounted.dispose().catch(() => undefined)
      }
    })()

    return () => {
      cancelled = true
      const current = fiber
      fiber = null
      if (current) {
        void current.dispose().catch(() => undefined)
      }
    }
  }, [kernel, plugin, active, config])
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
    <WebKernelContext.Provider value={kernel}>
      <SlotRegistryContext.Provider value={kernel.slots}>
        {children}
      </SlotRegistryContext.Provider>
    </WebKernelContext.Provider>
  )
}
