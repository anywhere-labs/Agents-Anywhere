/**
 * React-free per-session Cordis child Fiber runtime (`mountSessionRuntime`).
 *
 * Mounted underneath `ConnectionDomainService`'s active account child Fiber (or the WebKernel root
 * context in standalone/test harnesses). Switching sessions or accounts atomically disposes the
 * child Fiber — aborting `watchSession`, flushing/cancelling `TimelineStore` batches, clearing
 * reconnect/summary/locked-poll/panel timers, revoking tracked blob URLs, and neutralizing all
 * late in-flight RPCs with zero manual `activeSessionRef` / `configSeqRef` React patches.
 */

import type { Context } from "cordis"

import { isSessionLockedByOtherWriter } from "@/lib/aap/session-lock"
import { AapClientError, type CommandDescriptor, type SelectionValue } from "@/lib/aap/web-client"
import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import { ObservableStore } from "@/lib/kernel/store"
import { TimelineStore } from "@/lib/timeline/store"
import { withPicks } from "@/lib/workbench/prepared-agent"
import { createSessionPanelSync, seedInitialSessionPanel } from "./session-panel-sync"
import {
  createInitialSessionRuntimeSnapshot,
  type MountedSessionRuntime,
  type SessionContinueProviderResult,
  type SessionPollLockedResult,
  type SessionReleaseLockResult,
  type SessionReloadResult,
  type SessionRuntimeConfig,
  type SessionRuntimeSnapshot,
} from "./session-runtime-types"
import { createSessionBackgroundSync, createSessionWatchController } from "./session-watch-loop"

export function mountSessionRuntime(
  parentCtx: Context,
  config: SessionRuntimeConfig,
): MountedSessionRuntime {
  const { deviceId, sessionId, ports } = config
  const scopeKey = `${deviceId}:${sessionId}`
  const timeline = config.timeline ?? new TimelineStore()
  const initialPanel = seedInitialSessionPanel(scopeKey, config.initialRemoteLayout)
  const initialSnapshot = createInitialSessionRuntimeSnapshot(deviceId, sessionId, initialPanel)
  const store = config.store ?? new ObservableStore<SessionRuntimeSnapshot>(initialSnapshot)
  if (config.store) {
    store.setState(initialSnapshot)
  }

  const revokeUrl =
    ports.revokeObjectUrl ??
    ((url: string) => {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url)
      }
    })

  let tornDown = false
  let unreadMarked = false
  let configSeq = 0
  let takeoverInflight: Promise<SessionPollLockedResult> | null = null
  let commandsInflight: Promise<readonly CommandDescriptor[]> | null = null
  const blobRevokeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const controller = new AbortController()
  const signal = controller.signal
  let watchCleanup: (() => void) | null = null
  let bgSyncCleanup: (() => void) | null = null
  let panelCleanup: (() => void) | null = null

  const teardownAll = () => {
    if (tornDown) return
    tornDown = true
    if (!controller.signal.aborted) controller.abort()
    watchCleanup?.()
    timeline.reset()
    bgSyncCleanup?.()
    panelCleanup?.()
    for (const [url, timer] of blobRevokeTimers) {
      clearTimeout(timer)
      revokeUrl(url)
    }
    blobRevokeTimers.clear()
  }

  const fiber = parentCtx.use((sessionCtx) => {
    sessionCtx.effect(() => teardownAll)
  })
  const sessionCtx = fiber.ctx
  if (fiber.isDisposed) {
    teardownAll()
  }

  const ready = fiber.then(
    () => undefined,
    () => {
      teardownAll()
    },
  )

  const isDisposed = () => tornDown || fiber.isDisposed || signal.aborted

  const watch = createSessionWatchController({ timeline, store, ports, isDisposed })
  watchCleanup = watch.dispose

  const pollLockedSession = async (manual: boolean): Promise<SessionPollLockedResult> => {
    if (isDisposed()) return { status: "aborted" }
    if (takeoverInflight) return manual ? takeoverInflight : { status: "skipped" }
    if (manual) store.patch({ retryingTakeover: true })
    const task = (async (): Promise<SessionPollLockedResult> => {
      try {
        const res = await ports.reloadSession({ silent: true })
        if (isDisposed()) return { status: "aborted" }
        if (res.session) timeline.apply({ type: "session", session: res.session })
        const stillLocked = res.session ? isSessionLockedByOtherWriter(res.session.capabilities) : true
        if (!stillLocked) {
          void ports.refreshSessions()
          ports.onLockedSessionUnlocked?.()
          return { status: "unlocked" }
        }
        return { status: "still_locked" }
      } catch (err) {
        if (isDisposed()) return { status: "aborted" }
        return { status: "error", error: err }
      } finally {
        if (manual && !isDisposed()) store.patch({ retryingTakeover: false })
      }
    })()
    takeoverInflight = task
    try {
      return await task
    } finally {
      if (takeoverInflight === task) takeoverInflight = null
    }
  }

  const bgSync = createSessionBackgroundSync({ ports, isDisposed, pollLockedSession })
  bgSyncCleanup = bgSync.dispose

  const panelSync = createSessionPanelSync(signal, {
    scopeKey,
    deviceId,
    sessionId,
    initialPanel,
    initialRemoteLayout: config.initialRemoteLayout,
    store,
    ports,
  })
  panelCleanup = panelSync.dispose

  return {
    scopeKey,
    deviceId,
    sessionId,
    fiber,
    ctx: sessionCtx,
    signal,
    ready,
    timeline,
    store,
    panel: panelSync.api,

    isLive: () => !isDisposed(),
    syncWatch: watch.syncWatch,
    retryWatch: watch.retryWatch,
    syncSummaryFallback: bgSync.syncSummaryFallback,
    syncLockedPolling: bgSync.syncLockedPolling,
    pollLockedSession,

    syncUnread(unread, canSync) {
      if (isDisposed() || !unread || !canSync || unreadMarked) return
      unreadMarked = true
      ports.patchLocalSessionMeta({ unread: false })
      void ports.markSessionRead(false).catch(() => {
        if (isDisposed()) return
        unreadMarked = false
        void ports.refreshSessions()
      })
    },

    async setConfig(configId: string, value: SelectionValue) {
      if (isDisposed()) return
      const seq = ++configSeq
      const prevSession = timeline.get().session
      if (prevSession && prevSession.id === sessionId && prevSession.config?.length) {
        const optimisticConfig = withPicks(prevSession.config, { [configId]: value })
        if (optimisticConfig !== prevSession.config) {
          timeline.apply({ type: "session", session: { ...prevSession, config: optimisticConfig } })
        }
      }
      try {
        const updated = await ports.setSessionConfig(configId, value)
        if (isDisposed() || configSeq !== seq) return
        timeline.apply({ type: "session", session: updated })
      } catch (err) {
        if (!isDisposed() && configSeq === seq && prevSession) {
          timeline.apply({ type: "session", session: prevSession })
        }
        if (!isDisposed()) throw err
      }
    },

    async loadCommands(sessionCommands) {
      if (sessionCommands?.length) return sessionCommands
      const cur = store.getSnapshot().commandsState
      if (cur.status === "loaded" && cur.commands.length > 0) return cur.commands
      if (isDisposed()) return []
      if (commandsInflight) return commandsInflight
      store.patch({ commandsState: { status: "loading", commands: cur.commands } })
      const promise = ports
        .getSessionCommands()
        .then((loaded) => {
          if (!isDisposed()) {
            store.patch({ commandsState: { status: "loaded", commands: loaded } })
          }
          return loaded
        })
        .catch(() => {
          if (!isDisposed()) {
            store.patch({
              commandsState: { status: "error", commands: store.getSnapshot().commandsState.commands },
            })
          }
          return [] as CommandDescriptor[]
        })
        .finally(() => {
          if (commandsInflight === promise) commandsInflight = null
        })
      commandsInflight = promise
      return promise
    },

    async reload(): Promise<SessionReloadResult> {
      if (isDisposed() || store.getSnapshot().reloading) return { status: "aborted" }
      store.patch({ reloading: true })
      try {
        const res = await ports.reloadSession()
        if (isDisposed()) return { status: "aborted" }
        timeline.reset()
        ports.invalidateDeviceCaches()
        store.patch({
          connecting: true,
          imageRefreshEpoch: store.getSnapshot().imageRefreshEpoch + 1,
        })
        if (res.session) timeline.apply({ type: "session", session: res.session })
        watch.retryWatch()
        void ports.refreshSessions()
        return { status: "ok", notice: res.notice ?? undefined }
      } catch (err) {
        if (isDisposed()) return { status: "aborted" }
        const infoErr = inspectRpcError(err)
        if (infoErr.reason === "busy" || (err instanceof AapClientError && err.code === "busy")) {
          return { status: "busy", error: err }
        }
        return { status: "error", error: err }
      } finally {
        if (!isDisposed()) store.patch({ reloading: false })
      }
    },

    async releaseLock(): Promise<SessionReleaseLockResult> {
      if (isDisposed() || store.getSnapshot().releasingLock) return { status: "aborted" }
      if (!ports.releaseSessionLock) return { status: "unsupported" }
      store.patch({ releasingLock: true })
      try {
        const res = await ports.releaseSessionLock()
        if (isDisposed()) return { status: "aborted" }
        if (res.session) timeline.apply({ type: "session", session: res.session })
        return { status: "ok", notice: res.notice ?? undefined }
      } catch (err) {
        if (isDisposed()) return { status: "aborted" }
        const infoErr = inspectRpcError(err)
        if (
          infoErr.reason === "busy" ||
          infoErr.code === "busy" ||
          infoErr.aapCode === "busy" ||
          (err instanceof AapClientError && err.code === "busy")
        ) {
          return { status: "busy", error: err }
        }
        if (
          isMethodNotFound(err) ||
          infoErr.code === "unsupported_capability" ||
          infoErr.aapCode === "unsupported_capability" ||
          infoErr.reason === "unsupported_capability" ||
          (err instanceof AapClientError && err.code === "unsupported_capability")
        ) {
          return { status: "unsupported", error: err }
        }
        return { status: "error", error: err }
      } finally {
        if (!isDisposed()) store.patch({ releasingLock: false })
      }
    },

    async continueWithProvider(providerId): Promise<SessionContinueProviderResult> {
      if (isDisposed() || store.getSnapshot().continuingWithProvider) return { status: "skipped" }
      store.patch({ continuingWithProvider: true })
      try {
        const res = await ports.runContinueWithProvider(providerId)
        if (isDisposed()) return { status: "aborted" }
        return { status: "ok", createdSession: res.created_session ?? undefined }
      } catch (err) {
        if (isDisposed()) return { status: "aborted" }
        return { status: "error", error: err }
      } finally {
        if (!isDisposed()) store.patch({ continuingWithProvider: false })
      }
    },

    reportMissingCwd(path) {
      if (isDisposed() || !path) return
      if (store.getSnapshot().missingCwd === path) return
      store.patch({ missingCwd: path })
    },

    scheduleBlobRevoke(url, delayMs = 5000) {
      if (!url) return
      if (isDisposed()) {
        revokeUrl(url)
        return
      }
      const prev = blobRevokeTimers.get(url)
      if (prev !== undefined) clearTimeout(prev)
      const timer = setTimeout(() => {
        blobRevokeTimers.delete(url)
        revokeUrl(url)
      }, delayMs)
      blobRevokeTimers.set(url, timer)
    },

    async dispose() {
      teardownAll()
      await fiber.dispose().catch(() => undefined)
    },
  }
}
