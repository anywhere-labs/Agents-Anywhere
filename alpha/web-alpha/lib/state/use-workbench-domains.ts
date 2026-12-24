"use client"

/**
 * Mounts the 4-layer Cordis Workbench domain plugin (`AuthDomainService → TopologyDomainService →
 * ConnectionDomainService → ProjectionDomainService`) onto the active `WebKernel` (or a local
 * fallback kernel when rendered standalone in isolated tests), returning synchronous
 * `ObservableStore` instances for zero-flash SSR & React 19 `useStore` subscriptions.
 *
 * React 19 `<StrictMode>` safe:
 * - Unmount schedules deferred disposal (`setTimeout(..., 0)`), which an immediate StrictMode
 *   remount on the same kernel cancels and reuses — zero duplicate concurrent mounts on `ctx`.
 * - Genuine kernel switches serialize unmount disposal before mounting onto the next kernel.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  createWebKernel,
  createWorkbenchDomainStores,
  useOptionalWebKernel,
  WorkbenchDomainPlugin,
  type AuthDomainService,
  type ConnectionDomainService,
  type MountedPluginHandle,
  type ProjectionDomainService,
  type TopologyDomainService,
  type WebKernel,
  type WorkbenchDomainStores,
} from "@/lib/kernel"

export interface LiveWorkbenchDomainServices {
  readonly auth: AuthDomainService
  readonly topology: TopologyDomainService
  readonly connection: ConnectionDomainService
  readonly projection: ProjectionDomainService
}

export interface WorkbenchDomainsHandle {
  readonly stores: WorkbenchDomainStores
  readonly servicesReady: boolean
  getServices(): LiveWorkbenchDomainServices | null
  awaitServices(): Promise<LiveWorkbenchDomainServices>
}

interface MountedDomainsRecord {
  readonly parentKernel: WebKernel | null
  readonly targetKernel: WebKernel
  readonly ownedKernel: WebKernel | null
  handle: MountedPluginHandle | null
  disposed: boolean
  readyPromise: Promise<LiveWorkbenchDomainServices | null>
  disposeTimer: ReturnType<typeof setTimeout> | null
}

export function useWorkbenchDomains(options?: {
  readonly onScopeCleanup?: () => void
  readonly skipInitialAuthHydration?: boolean
}): WorkbenchDomainsHandle {
  const parentKernel = useOptionalWebKernel()
  const [stores] = useState<WorkbenchDomainStores>(() => createWorkbenchDomainStores())
  const [servicesReady, setServicesReady] = useState(false)

  const onScopeCleanupRef = useRef(options?.onScopeCleanup)
  const skipHydrationRef = useRef(Boolean(options?.skipInitialAuthHydration))
  useEffect(() => {
    onScopeCleanupRef.current = options?.onScopeCleanup
    skipHydrationRef.current = Boolean(options?.skipInitialAuthHydration)
  }, [options?.onScopeCleanup, options?.skipInitialAuthHydration])

  const servicesRef = useRef<LiveWorkbenchDomainServices | null>(null)
  const pendingWaitersRef = useRef<Array<(svcs: LiveWorkbenchDomainServices) => void>>([])
  const activeMountRef = useRef<MountedDomainsRecord | null>(null)
  const prevDisposeRef = useRef<Promise<void>>(Promise.resolve())

  const getServices = useCallback(() => servicesRef.current, [])

  const awaitServices = useCallback((): Promise<LiveWorkbenchDomainServices> => {
    if (servicesRef.current) return Promise.resolve(servicesRef.current)
    return new Promise((resolve) => {
      pendingWaitersRef.current.push(resolve)
    })
  }, [])

  useEffect(() => {
    const disposeRecord = (record: MountedDomainsRecord): Promise<void> => {
      if (record.disposed) return Promise.resolve()
      record.disposed = true
      if (record.disposeTimer !== null) {
        clearTimeout(record.disposeTimer)
        record.disposeTimer = null
      }
      if (activeMountRef.current === record) {
        activeMountRef.current = null
      }
      servicesRef.current = null
      const task = (async () => {
        await record.readyPromise.catch(() => undefined)
        if (record.handle) {
          await record.handle.dispose().catch(() => undefined)
          record.handle = null
        }
        if (record.ownedKernel) {
          await record.ownedKernel.dispose().catch(() => undefined)
        }
      })()
      prevDisposeRef.current = prevDisposeRef.current.then(() => task, () => task)
      return task
    }

    const existing = activeMountRef.current
    if (existing && !existing.disposed && existing.parentKernel === parentKernel) {
      // React 19 StrictMode synchronous remount: cancel scheduled disposal & reuse active mount.
      if (existing.disposeTimer !== null) {
        clearTimeout(existing.disposeTimer)
        existing.disposeTimer = null
      }
      let effectAlive = true
      void existing.readyPromise.then((live) => {
        if (effectAlive && live && activeMountRef.current === existing) {
          servicesRef.current = live
          setServicesReady(true)
        }
      })
      return () => {
        effectAlive = false
        if (!existing.disposed && existing.disposeTimer === null) {
          existing.disposeTimer = setTimeout(() => {
            existing.disposeTimer = null
            void disposeRecord(existing)
          }, 0)
        }
      }
    }

    // Different kernel: tear down prior record cleanly before mounting the new one.
    if (existing && !existing.disposed) {
      void disposeRecord(existing)
    }

    let ownedKernel: WebKernel | null = null
    const targetKernel =
      parentKernel ??
      (() => {
        ownedKernel = createWebKernel({ mode: "web" })
        ownedKernel.syncHostEnv()
        return ownedKernel
      })()

    const record: MountedDomainsRecord = {
      parentKernel,
      targetKernel,
      ownedKernel,
      handle: null,
      disposed: false,
      readyPromise: Promise.resolve(null),
      disposeTimer: null,
    }
    activeMountRef.current = record

    let effectAlive = true
    const priorDispose = prevDisposeRef.current
    record.readyPromise = (async (): Promise<LiveWorkbenchDomainServices | null> => {
      await priorDispose.catch(() => undefined)
      await targetKernel.ready
      if (record.disposed) return null
      const handle = await targetKernel.usePlugin(WorkbenchDomainPlugin, {
        stores,
        skipInitialAuthHydration: skipHydrationRef.current,
        onScopeCleanup: () => onScopeCleanupRef.current?.(),
      })
      record.handle = handle
      if (record.disposed) {
        await handle.dispose().catch(() => undefined)
        record.handle = null
        return null
      }
      const live: LiveWorkbenchDomainServices = {
        auth: targetKernel.ctx.get("authDomain")!,
        topology: targetKernel.ctx.get("topologyDomain")!,
        connection: targetKernel.ctx.get("connectionDomain")!,
        projection: targetKernel.ctx.get("projectionDomain")!,
      }
      servicesRef.current = live
      if (effectAlive) setServicesReady(true)
      const waiters = pendingWaitersRef.current.splice(0, pendingWaitersRef.current.length)
      for (const resolve of waiters) resolve(live)
      return live
    })()

    return () => {
      effectAlive = false
      if (!record.disposed && record.disposeTimer === null) {
        record.disposeTimer = setTimeout(() => {
          record.disposeTimer = null
          void disposeRecord(record)
        }, 0)
      }
    }
  }, [parentKernel, stores])

  return { stores, servicesReady, getServices, awaitServices }
}
