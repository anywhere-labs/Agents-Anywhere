"use client"

/**
 * React 19 `<StrictMode>`-safe bridge mounting a per-session Cordis child Fiber
 * (`mountSessionRuntime`) underneath `ConnectionDomainService`'s active account child Fiber
 * (or the `WebKernel` root context), plus `SessionRuntimeProvider` built on
 * `createScopedStoreContext` for fine-grained Header / Composer / ApprovalDock / StatusCapsule
 * subscriptions.
 */

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import type { SelectionValue } from "@/lib/aap/web-client"
import { invalidateDeviceImages } from "@/lib/attachments/previews"
import type { SessionLayout } from "@/lib/generated/device"
import {
  createInitialConnectionDomainSnapshot,
  createInitialSessionRuntimeSnapshot,
  createScopedStoreContext,
  createWebKernel,
  mountSessionRuntime,
  ObservableStore,
  useOptionalWebKernel,
  useStore,
  type MountedSessionRuntime,
  type ReadonlyObservableStore,
  type SessionContinueProviderResult,
  type SessionPollLockedResult,
  type SessionReleaseLockResult,
  type SessionReloadResult,
  type SessionRuntimePorts,
  type SessionRuntimeSnapshot,
  type SessionSummarySyncInput,
  type WebKernel,
} from "@/lib/kernel"
import { seedInitialSessionPanel } from "@/lib/kernel/services/session-panel-sync"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { WorkbenchDomainStoresContext } from "@/lib/state/workbench-context"
import { TimelineStore } from "@/lib/timeline/store"
import type { CommandDescriptorView, DeviceRecord } from "@/lib/types/v3"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"
import type { PanelTabSpec, PanelViewKind } from "@/lib/workbench/panel-tabs"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

/** Static non-null fallback store used before `WorkbenchProvider` / `ConnectionDomainService` mounts. */
const FALLBACK_CONNECTION_STORE = new ObservableStore(createInitialConnectionDomainSnapshot())

/**
 * Flat function-only actions interface compatible with `createScopedStoreContext` (`createStableActions`).
 */
export interface SessionRuntimeContextActions {
  readonly retryWatch: () => void
  readonly setConfig: (configId: string, value: SelectionValue) => Promise<void>
  readonly loadCommands: (
    sessionCommands?: readonly CommandDescriptorView[],
  ) => Promise<readonly CommandDescriptorView[]>
  readonly reload: () => Promise<SessionReloadResult>
  readonly releaseLock: () => Promise<SessionReleaseLockResult>
  readonly pollLockedSession: (manual: boolean) => Promise<SessionPollLockedResult>
  readonly continueWithProvider: (providerId: string) => Promise<SessionContinueProviderResult>
  readonly reportMissingCwd: (path: string) => void
  readonly scheduleBlobRevoke: (url: string, delayMs?: number) => void
  readonly setLocalPanelFocus: (
    nextActive: string | null,
    opts?: { open?: boolean; tabs?: PanelTabSpec[] },
  ) => void
  readonly openPanelView: (kind: PanelViewKind) => void
  readonly addBlankPanelTab: () => void
  readonly closePanelTab: (id: string) => void
  readonly closePanelTabs: (ids: readonly string[]) => void
  readonly reorderPanelTabs: (orderedIds: readonly string[]) => void
  readonly openBrowserUrl: (url: string) => void
  readonly setBrowserMeta: (tabId: string, patch: { url?: string; title?: string }) => void
  readonly setTerminalId: (tabId: string, terminalId: string | null) => void
  readonly openPathInPanel: (path: string, line?: number, cwd?: string) => void
  readonly openSubagentInPanel: (subagentId: string, title?: string) => void
}

const SessionRuntimeScoped = createScopedStoreContext<
  SessionRuntimeSnapshot,
  SessionRuntimeContextActions
>("SessionRuntime")

export const SessionRuntimeProvider = SessionRuntimeScoped.Provider
export const useSessionRuntimeSlice = SessionRuntimeScoped.useSlice
export const useSessionRuntimeActions = SessionRuntimeScoped.useActions
export const useSessionRuntimeStore = SessionRuntimeScoped.useStore

export interface UseSessionRuntimeParams {
  readonly deviceId: string
  readonly sessionId: string
  readonly tunnelManager: DeviceTunnelManager | null
  readonly tunnelDevice: TunnelDevice | null
  readonly offline: boolean
  readonly paired: boolean
  readonly initialRemoteLayout: SessionLayout | null
  readonly patchLocalSessionMeta: (
    deviceId: string,
    sessionId: string,
    patch: { unread?: boolean; title?: string; pinned?: boolean },
  ) => void
  readonly refreshSessions: (deviceId: string) => Promise<void>
  readonly onPanelOpenRequested: (open: boolean) => void
  /** Embedded threads delegate tool navigation before mutating the shared 1:1 layout. */
  readonly onOpenFullSession?: () => void
  readonly onLockedSessionUnlocked?: () => void
  /** Optional custom ports factory or override for unit/integration tests. */
  readonly portsOverride?: SessionRuntimePorts | ((deviceId: string, sessionId: string) => SessionRuntimePorts)
}

export interface SessionRuntimeLiveSyncInput {
  readonly remoteLayout: SessionLayout | null
  readonly unread: boolean
  readonly canSync: boolean
  readonly summarySync: SessionSummarySyncInput
  readonly lockedPollingEnabled: boolean
}

export interface SessionRuntimeHandle {
  readonly scopeKey: string
  readonly mountKey: string
  readonly timeline: TimelineStore
  readonly store: ReadonlyObservableStore<SessionRuntimeSnapshot>
  readonly actions: SessionRuntimeContextActions
  readonly getRuntime: () => MountedSessionRuntime | null
  readonly registerAttachSync: (listener: (rt: MountedSessionRuntime) => void) => () => void
}

interface MountedSessionRecord {
  readonly mountKey: string
  runtime: MountedSessionRuntime | null
  ownedKernel: WebKernel | null
  disposed: boolean
  disposeTimer: ReturnType<typeof setTimeout> | null
}

export function useSessionRuntime(params: UseSessionRuntimeParams): SessionRuntimeHandle {
  const { deviceId, sessionId, initialRemoteLayout, offline, paired, tunnelManager, tunnelDevice } = params
  const scopeKey = `${deviceId}:${sessionId}`
  const parentKernel = useOptionalWebKernel()
  const domainStores = useContext(WorkbenchDomainStoresContext)
  const connectionDomain = parentKernel?.ctx.get("connectionDomain") ?? null
  const connectionStore =
    domainStores?.connection ?? connectionDomain?.store ?? FALLBACK_CONNECTION_STORE
  const accountScopeKey = useStore(connectionStore, (s) => s.scopeKey ?? "root")

  const [timeline] = useState(() => new TimelineStore())
  const [store] = useState(() => {
    const initialPanel = seedInitialSessionPanel(scopeKey, initialRemoteLayout)
    return new ObservableStore<SessionRuntimeSnapshot>(
      createInitialSessionRuntimeSnapshot(deviceId, sessionId, initialPanel),
    )
  })

  const latestRef = useRef(params)
  useIsomorphicLayoutEffect(() => {
    latestRef.current = params
  })

  // Pre-paint synchronous reset when `deviceId:sessionId` switches in-place without unmounting,
  // ensuring frame 0 of the incoming session never flashes the departing session's state.
  useIsomorphicLayoutEffect(() => {
    if (store.getSnapshot().scopeKey === scopeKey) return
    timeline.cancelBatch()
    timeline.reset()
    const initialPanel = seedInitialSessionPanel(scopeKey, initialRemoteLayout)
    store.setState(createInitialSessionRuntimeSnapshot(deviceId, sessionId, initialPanel))
  }, [deviceId, initialRemoteLayout, scopeKey, sessionId, store, timeline])

  const activeRecordRef = useRef<MountedSessionRecord | null>(null)
  const attachListenersRef = useRef(new Set<(rt: MountedSessionRuntime) => void>())
  const getRuntime = useCallback(() => activeRecordRef.current?.runtime ?? null, [])
  const registerAttachSync = useCallback((listener: (rt: MountedSessionRuntime) => void) => {
    attachListenersRef.current.add(listener)
    return () => {
      attachListenersRef.current.delete(listener)
    }
  }, [])

  /**
   * Closures capture the Fiber's immutable `(boundDeviceId, boundSessionId)` so late callbacks or
   * teardown work from a departing session Fiber A can NEVER touch session B.
   */
  const buildBoundPorts = useCallback(
    (boundDeviceId: string, boundSessionId: string): SessionRuntimePorts => {
      const override = latestRef.current.portsOverride
      if (override) {
        return typeof override === "function" ? override(boundDeviceId, boundSessionId) : override
      }

      const resolveBoundTransport = () => {
        const cur = latestRef.current
        const manager = cur.tunnelManager
        const target =
          cur.tunnelDevice && cur.tunnelDevice.id === boundDeviceId ? cur.tunnelDevice : null
        return { manager, target }
      }

      return {
        watchSession(signal) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return (async function* empty() {})()
          return manager.watchSession(target, boundSessionId, signal)
        },
        setSessionConfig(configId, value) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.setSessionConfig(target, boundSessionId, configId, value)
        },
        reloadSession(opts) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.reloadSession(target, boundSessionId, opts)
        },
        releaseSessionLock() {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.runSessionAction(target, boundSessionId, "release")
        },
        runContinueWithProvider(providerId) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.runSessionAction(target, boundSessionId, "continue_with_provider", providerId)
        },
        getSessionCommands() {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.resolve([])
          return manager.getSessionCommands(target, boundSessionId)
        },
        markSessionRead(unread) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.resolve()
          return manager.markSessionRead(target, boundSessionId, unread)
        },
        openSessionTab(tab, opts) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.openSessionTab(target, boundSessionId, tab, opts)
        },
        updateSessionTab(tabId, patch, opts) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.updateSessionTab(target, boundSessionId, tabId, patch, opts)
        },
        closeSessionTabs(tabIds, opts) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.closeSessionTabs(target, boundSessionId, tabIds, opts)
        },
        reorderSessionTabs(orderedIds, opts) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.reject(new Error("Device tunnel unavailable"))
          return manager.reorderSessionTabs(target, boundSessionId, orderedIds, opts)
        },
        closeTerminal(terminalId) {
          const { manager, target } = resolveBoundTransport()
          if (!manager || !target) return Promise.resolve()
          return manager.closeTerminal(target, terminalId)
        },
        closeBrowserView(tabId) {
          void getDesktopBridge()?.browser?.close(tabId)
        },
        patchLocalSessionMeta(patch) {
          latestRef.current.patchLocalSessionMeta(boundDeviceId, boundSessionId, patch)
        },
        refreshSessions() {
          return latestRef.current.refreshSessions(boundDeviceId)
        },
        invalidateDeviceCaches() {
          sharedFilePreviewCache.deleteDevice(boundDeviceId)
          invalidateDeviceImages(boundDeviceId)
        },
        onPanelOpenRequested(open) {
          latestRef.current.onPanelOpenRequested(open)
        },
        onLockedSessionUnlocked() {
          latestRef.current.onLockedSessionUnlocked?.()
        },
      }
    },
    [],
  )

  const mountKey = `${accountScopeKey}::${scopeKey}`

  // Mount per-session Cordis child Fiber with React 19 StrictMode deferred-dispose reuse.
  useEffect(() => {
    const disposeRecord = (record: MountedSessionRecord) => {
      if (record.disposed) return
      record.disposed = true
      if (record.disposeTimer !== null) {
        clearTimeout(record.disposeTimer)
        record.disposeTimer = null
      }
      if (activeRecordRef.current === record) activeRecordRef.current = null
      const rt = record.runtime
      record.runtime = null
      if (rt) {
        void rt.dispose().finally(() => {
          if (record.ownedKernel) void record.ownedKernel.dispose().catch(() => undefined)
        })
      } else if (record.ownedKernel) {
        void record.ownedKernel.dispose().catch(() => undefined)
      }
    }

    const existing = activeRecordRef.current
    if (existing && !existing.disposed && existing.mountKey === mountKey) {
      if (existing.disposeTimer !== null) {
        clearTimeout(existing.disposeTimer)
        existing.disposeTimer = null
      }
      return () => {
        if (!existing.disposed && existing.disposeTimer === null) {
          existing.disposeTimer = setTimeout(() => {
            existing.disposeTimer = null
            disposeRecord(existing)
          }, 0)
        }
      }
    }

    if (existing && !existing.disposed) {
      disposeRecord(existing)
    }

    const record: MountedSessionRecord = {
      mountKey,
      runtime: null,
      ownedKernel: null,
      disposed: false,
      disposeTimer: null,
    }
    activeRecordRef.current = record

    const attachRuntime = (parentCtx: WebKernel["ctx"]) => {
      if (record.disposed || activeRecordRef.current !== record) return
      const runtime = mountSessionRuntime(parentCtx, {
        deviceId,
        sessionId,
        initialRemoteLayout: latestRef.current.initialRemoteLayout,
        ports: buildBoundPorts(deviceId, sessionId),
        timeline,
        store,
      })
      record.runtime = runtime

      // Push current live transport inputs immediately on mount.
      const cur = latestRef.current
      const canSync = Boolean((cur.portsOverride || (cur.tunnelManager && cur.tunnelDevice)) && !cur.offline)
      runtime.panel.syncCanSync(canSync)
      if (cur.initialRemoteLayout) runtime.panel.applyAuthoritativeLayout(cur.initialRemoteLayout)
      runtime.syncWatch({
        transportReady: Boolean(cur.portsOverride || cur.tunnelManager),
        offline: cur.offline || (!cur.portsOverride && !cur.tunnelDevice),
        paired: cur.paired,
        deviceKey: cur.tunnelDevice
          ? `${cur.tunnelDevice.id}:${cur.tunnelDevice.mode_hint}:${cur.tunnelDevice.presence}`
          : "none",
      })
      for (const listener of attachListenersRef.current) {
        listener(runtime)
      }
    }

    const liveConnectionDomain = parentKernel?.ctx.get("connectionDomain") ?? null
    const accountFiber = liveConnectionDomain?.getActiveAccountFiber()
    if (accountFiber && accountFiber.isLive && !accountFiber.isDisposed) {
      attachRuntime(accountFiber.ctx)
    } else if (parentKernel && parentKernel.ctx.fiber.isLive) {
      attachRuntime(parentKernel.ctx)
    } else {
      void (async () => {
        if (parentKernel) {
          await parentKernel.ready.catch(() => undefined)
          if (record.disposed || activeRecordRef.current !== record) return
          const refreshedConn = parentKernel.ctx.get("connectionDomain") ?? null
          const refreshedAccount = refreshedConn?.getActiveAccountFiber()
          if (refreshedAccount && refreshedAccount.isLive && !refreshedAccount.isDisposed) {
            attachRuntime(refreshedAccount.ctx)
          } else if (parentKernel.ctx.fiber.isLive) {
            attachRuntime(parentKernel.ctx)
          }
          return
        }
        const owned = createWebKernel({ mode: "web" })
        record.ownedKernel = owned
        await owned.ready.catch(() => undefined)
        if (record.disposed || activeRecordRef.current !== record) {
          void owned.dispose().catch(() => undefined)
          return
        }
        attachRuntime(owned.ctx)
      })()
    }

    return () => {
      if (!record.disposed && record.disposeTimer === null) {
        record.disposeTimer = setTimeout(() => {
          record.disposeTimer = null
          disposeRecord(record)
        }, 0)
      }
    }
  }, [buildBoundPorts, deviceId, mountKey, parentKernel, sessionId, store, timeline])

  // Synchronize reactive transport inputs into the mounted child Fiber without recreating it.
  const canSync = Boolean((params.portsOverride || (tunnelManager && tunnelDevice)) && !offline)
  const deviceKey = tunnelDevice
    ? `${tunnelDevice.id}:${tunnelDevice.mode_hint}:${tunnelDevice.presence}`
    : "none"
  const transportReady = Boolean(params.portsOverride || tunnelManager)
  const effectiveOffline = offline || (!params.portsOverride && !tunnelDevice)

  useEffect(() => {
    const rt = activeRecordRef.current?.runtime
    if (!rt || rt.scopeKey !== scopeKey) return
    rt.panel.syncCanSync(canSync)
    rt.syncWatch({ transportReady, offline: effectiveOffline, paired, deviceKey })
  }, [canSync, deviceKey, effectiveOffline, mountKey, paired, scopeKey, transportReady])

  const panelForOpen = useCallback(() => {
    const openFullSession = latestRef.current.onOpenFullSession
    if (!openFullSession) return activeRecordRef.current?.runtime?.panel
    openFullSession()
    return undefined
  }, [])

  const actions = useMemo<SessionRuntimeContextActions>(
    () => ({
      retryWatch: () => activeRecordRef.current?.runtime?.retryWatch(),
      setConfig: (configId, value) =>
        activeRecordRef.current?.runtime?.setConfig(configId, value) ?? Promise.resolve(),
      loadCommands: (sessionCommands) =>
        activeRecordRef.current?.runtime?.loadCommands(sessionCommands) ?? Promise.resolve([]),
      reload: () =>
        activeRecordRef.current?.runtime?.reload() ?? Promise.resolve({ status: "aborted" as const }),
      releaseLock: () =>
        activeRecordRef.current?.runtime?.releaseLock() ??
        Promise.resolve({ status: "aborted" as const }),
      pollLockedSession: (manual) =>
        activeRecordRef.current?.runtime?.pollLockedSession(manual) ??
        Promise.resolve({ status: "aborted" as const }),
      continueWithProvider: (providerId) =>
        activeRecordRef.current?.runtime?.continueWithProvider(providerId) ??
        Promise.resolve({ status: "aborted" as const }),
      reportMissingCwd: (path) => activeRecordRef.current?.runtime?.reportMissingCwd(path),
      scheduleBlobRevoke: (url, delayMs) =>
        activeRecordRef.current?.runtime?.scheduleBlobRevoke(url, delayMs),
      setLocalPanelFocus: (nextActive, opts) =>
        activeRecordRef.current?.runtime?.panel.setLocalFocus(nextActive, opts),
      openPanelView: (kind) => panelForOpen()?.openView(kind),
      addBlankPanelTab: () => panelForOpen()?.addBlankTab(),
      closePanelTab: (id) => activeRecordRef.current?.runtime?.panel.closeTab(id),
      closePanelTabs: (ids) => activeRecordRef.current?.runtime?.panel.closeTabs(ids),
      reorderPanelTabs: (ids) => activeRecordRef.current?.runtime?.panel.reorderTabs(ids),
      openBrowserUrl: (url) => panelForOpen()?.openBrowserUrl(url),
      setBrowserMeta: (tabId, patch) =>
        activeRecordRef.current?.runtime?.panel.setBrowserMeta(tabId, patch),
      setTerminalId: (tabId, terminalId) =>
        activeRecordRef.current?.runtime?.panel.setTerminalId(tabId, terminalId),
      openPathInPanel: (path, line, cwd) =>
        panelForOpen()?.openPath(path, line, cwd),
      openSubagentInPanel: (subagentId, title) =>
        panelForOpen()?.openSubagent(subagentId, title),
    }),
    [panelForOpen],
  )

  return {
    scopeKey,
    mountKey,
    timeline,
    store,
    actions,
    getRuntime,
    registerAttachSync,
  }
}

/**
 * Feeds live timeline-derived state (`aa/layout`, unread, summary sync fallback, locked-session
 * polling) into an already-mounted per-session Cordis child Fiber without recreating it.
 */
export function useSessionRuntimeLiveSync(
  handle: SessionRuntimeHandle,
  input: SessionRuntimeLiveSyncInput,
): void {
  const { scopeKey, mountKey, getRuntime, registerAttachSync } = handle
  const { remoteLayout, unread, canSync, lockedPollingEnabled, summarySync } = input
  const latestInputRef = useRef(input)
  useIsomorphicLayoutEffect(() => {
    latestInputRef.current = input
  })
  const remoteLayoutSig = useMemo(
    () => (remoteLayout ? JSON.stringify(remoteLayout) : ""),
    [remoteLayout],
  )

  useEffect(
    () =>
      registerAttachSync((rt) => {
        if (rt.scopeKey !== scopeKey) return
        const cur = latestInputRef.current
        if (cur.remoteLayout) rt.panel.applyAuthoritativeLayout(cur.remoteLayout)
        rt.syncUnread(cur.unread, cur.canSync)
        rt.syncSummaryFallback(cur.summarySync)
        rt.syncLockedPolling(cur.lockedPollingEnabled)
      }),
    [registerAttachSync, scopeKey],
  )

  useEffect(() => {
    const rt = getRuntime()
    if (!rt || rt.scopeKey !== scopeKey || !remoteLayout) return
    rt.panel.applyAuthoritativeLayout(remoteLayout)
  }, [getRuntime, mountKey, remoteLayout, remoteLayoutSig, scopeKey])

  useEffect(() => {
    const rt = getRuntime()
    if (!rt || rt.scopeKey !== scopeKey) return
    rt.syncUnread(unread, canSync)
  }, [canSync, getRuntime, mountKey, scopeKey, unread])

  const {
    hasSummary,
    liveBlockingCount,
    liveState,
    liveTitle,
    resolvedTitle,
    summaryState,
    summaryTitle,
  } = summarySync
  useEffect(() => {
    const rt = getRuntime()
    if (!rt || rt.scopeKey !== scopeKey) return
    rt.syncSummaryFallback({
      hasSummary,
      liveBlockingCount,
      liveState,
      liveTitle,
      resolvedTitle,
      summaryState,
      summaryTitle,
    })
  }, [
    getRuntime,
    hasSummary,
    liveBlockingCount,
    liveState,
    liveTitle,
    mountKey,
    resolvedTitle,
    scopeKey,
    summaryState,
    summaryTitle,
  ])

  useEffect(() => {
    const rt = getRuntime()
    if (!rt || rt.scopeKey !== scopeKey) return
    rt.syncLockedPolling(lockedPollingEnabled)
  }, [getRuntime, lockedPollingEnabled, mountKey, scopeKey])
}
