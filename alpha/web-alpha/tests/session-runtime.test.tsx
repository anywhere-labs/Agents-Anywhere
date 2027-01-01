// @vitest-environment happy-dom

/**
 * Behavioral regression suite for the per-session Cordis child Fiber runtime
 * (`mountSessionRuntime` + `useSessionRuntime` + `SessionRuntimeProvider`).
 *
 * Covers:
 *   1. Synchronous frame-0 mount & `ready` transition, plus zero-leak `dispose()`.
 *   2. Session switch A -> B race immunity (late watchSession / setConfig / loadCommands /
 *      openSessionTab / 150ms debounced browserMeta timer / blob revoke from A never affect B).
 *   3. Transient disconnect -> backoff reconnect recovery, and immediate halt on terminal errors.
 *   4. Per-account child Fiber cascade teardown (disposing parent account Fiber atomically tears
 *      down the nested session Fiber, aborts watchSession, clears timers, and revokes blob URLs).
 *   5. React 19 `<StrictMode>` mount/unmount/remount reuse, standalone no-WorkbenchProvider safety
 *      (non-null fallback connection store), bound-ports cross-talk guard, and `SessionRuntimeProvider`
 *      fine-grained slice isolation.
 */

import { act, cleanup, render, renderHook } from "@testing-library/react"
import { Profiler, StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { AapClientError, type CommandDescriptor } from "@/lib/aap/web-client"
import type { SessionLayout, WorkbenchSessionMeta } from "@/lib/generated/device"
import {
  createWebKernel,
  mountSessionRuntime,
  WebKernelProvider,
  type MountedSessionRuntime,
  type SessionRuntimePorts,
} from "@/lib/kernel"
import { PairingError } from "@/lib/mesh/pairing"
import {
  SessionRuntimeProvider,
  useSessionRuntime,
  useSessionRuntimeSlice,
} from "@/lib/state/use-session-runtime"
import type { Session, WatchEvent } from "@/lib/types/v3"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function makeSession(id: string, title = `Session ${id}`, modelValue = "gpt-5"): Session {
  return {
    id,
    device: { id: "dev-1", name: "Mac" },
    agent: "codex",
    title,
    cwd: "/repo",
    message_count: 1,
    created_at: "2026-12-25T00:00:00.000Z",
    updated_at: "2026-12-25T00:00:00.000Z",
    config: [
      {
        id: "model",
        name: "Model",
        current: modelValue,
        options: [
          { value: "gpt-5", name: "GPT-5" },
          { value: "gpt-5-mini", name: "GPT-5 Mini" },
        ],
      },
    ],
  }
}

function makeSnapshotEvent(session: Session): WatchEvent {
  return {
    type: "snapshot",
    session,
    messages: [
      {
        id: `m-${session.id}`,
        seq: 1,
        done: true,
        role: "user",
        turn_id: `m-${session.id}`,
        created_at: "2026-12-25T00:00:00.000Z",
        parts: [{ type: "text", text: `Hello ${session.id}` }],
      },
    ],
    has_more: false,
    control: {
      state: "idle",
      steer: "native",
      pending: [],
      queued: [],
      capabilities: { compact: false },
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFakePorts(overrides: Partial<SessionRuntimePorts> = {}): {
  ports: SessionRuntimePorts
  revokedUrls: string[]
  metaPatches: Array<{ unread?: boolean; title?: string; pinned?: boolean }>
  refreshCount: () => number
  updateTabCalls: Array<{ tabId: string; patch: { url?: string | null; title?: string | null; terminal_id?: string | null } }>
} {
  const revokedUrls: string[] = []
  const metaPatches: Array<{ unread?: boolean; title?: string; pinned?: boolean }> = []
  const updateTabCalls: Array<{
    tabId: string
    patch: { url?: string | null; title?: string | null; terminal_id?: string | null }
  }> = []
  let refreshes = 0

  const ports: SessionRuntimePorts = {
    async *watchSession(signal) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener("abort", () => resolve(), { once: true })
      })
    },
    setSessionConfig: async () => makeSession("default"),
    reloadSession: async () => ({ session: makeSession("default") }),
    runContinueWithProvider: async () => ({}),
    getSessionCommands: async () => [],
    markSessionRead: async () => {},
    openSessionTab: async () => ({}) as WorkbenchSessionMeta,
    updateSessionTab: async (tabId, patch) => {
      updateTabCalls.push({ tabId, patch })
      return {} as WorkbenchSessionMeta
    },
    closeSessionTabs: async () => ({}) as WorkbenchSessionMeta,
    reorderSessionTabs: async () => ({}) as WorkbenchSessionMeta,
    closeTerminal: async () => {},
    closeBrowserView: () => {},
    patchLocalSessionMeta: (patch) => {
      metaPatches.push(patch)
    },
    refreshSessions: async () => {
      refreshes += 1
    },
    invalidateDeviceCaches: () => {},
    revokeObjectUrl: (url) => {
      revokedUrls.push(url)
    },
    timings: {
      healthyWatchResetMs: 10_000,
      watchBackoffMs: () => 5,
      summaryFallbackMs: 25,
      lockedPollMs: 50,
      browserMetaDebounceMs: 30,
    },
    ...overrides,
  }

  return { ports, revokedUrls, metaPatches, refreshCount: () => refreshes, updateTabCalls }
}

async function flushTicks(ms = 25): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

describe("Per-session Cordis child Fiber runtime", () => {
  it("supports synchronous frame-0 readiness, transitions Cordis fiber to live, and cleans up atomically on dispose", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    let watchSignal: AbortSignal | null = null
    const fake = createFakePorts({
      async *watchSession(signal) {
        watchSignal = signal
        yield makeSnapshotEvent(makeSession("sess-1"))
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    })

    const rt = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-1",
      initialRemoteLayout: null,
      ports: fake.ports,
    })

    // Immediately live on frame 0 before microtask settles.
    expect(rt.isLive()).toBe(true)
    expect(rt.signal.aborted).toBe(false)

    await rt.ready
    expect(rt.isLive()).toBe(true)
    expect(rt.fiber.isLive).toBe(true)

    rt.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    rt.scheduleBlobRevoke("blob:export-1", 60_000)
    await flushTicks(20)

    expect(rt.store.getSnapshot().connecting).toBe(false)
    expect(rt.timeline.get().session?.id).toBe("sess-1")

    await rt.dispose()
    expect(rt.isLive()).toBe(false)
    expect(rt.fiber.isLive).toBe(false)
    expect(rt.signal.aborted).toBe(true)
    expect(watchSignal!.aborted).toBe(true)
    expect(fake.revokedUrls).toEqual(["blob:export-1"])
    expect(rt.timeline.get().session).toBeNull()

    await kernel.dispose()
  })

  it("isolates session switch A -> B so late RPCs, stream events, and debounced panel timers from A never leak or contaminate B", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    const cfgDeferredA = deferred<Session>()
    const cmdsDeferredA = deferred<CommandDescriptor[]>()
    const tabDeferredA = deferred<WorkbenchSessionMeta>()
    let watchAbortedA = false

    const layoutWithBrowser: SessionLayout = {
      revision: 1,
      tabs: [{ id: "tab:browser-1", kind: "browser", url: "http://localhost:3000" }],
    }

    const fakeA = createFakePorts({
      async *watchSession(signal) {
        yield makeSnapshotEvent(makeSession("sess-A", "Title A", "gpt-5"))
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              watchAbortedA = true
              resolve()
            },
            { once: true },
          )
        })
      },
      setSessionConfig: () => cfgDeferredA.promise,
      getSessionCommands: () => cmdsDeferredA.promise,
      openSessionTab: () => tabDeferredA.promise,
    })

    const rtA = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-A",
      initialRemoteLayout: layoutWithBrowser,
      ports: fakeA.ports,
    })
    await rtA.ready
    rtA.panel.syncCanSync(true)
    rtA.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    await flushTicks(20)

    // Kick off in-flight config change, lazy commands load, tab open, and 30ms debounced browser meta on A.
    const cfgPromiseA = rtA.setConfig("model", "gpt-5-mini")
    const cmdsPromiseA = rtA.loadCommands()
    rtA.panel.openView("files")
    rtA.panel.setBrowserMeta("tab:browser-1", { url: "http://localhost:4000", title: "App" })
    rtA.scheduleBlobRevoke("blob:sess-A", 60_000)

    // Switch to sess-B: dispose A and mount B on a shared/fresh store.
    await rtA.dispose()
    expect(watchAbortedA).toBe(true)
    expect(rtA.isLive()).toBe(false)
    expect(fakeA.revokedUrls).toEqual(["blob:sess-A"])

    const fakeB = createFakePorts({
      async *watchSession(signal) {
        yield makeSnapshotEvent(makeSession("sess-B", "Title B", "gpt-5"))
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    })
    const rtB = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-B",
      initialRemoteLayout: null,
      ports: fakeB.ports,
    })
    await rtB.ready
    rtB.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    await flushTicks(20)

    // Now resolve all stale in-flight RPCs from A and let A's debounce window pass.
    cfgDeferredA.resolve(makeSession("sess-A", "Stale A", "gpt-5-mini"))
    cmdsDeferredA.resolve([{ id: "stale", name: "stale", execution: "turn" }])
    tabDeferredA.resolve({
      layout: { revision: 99, tabs: [{ id: "tab:stale", kind: "diff" }] },
    } as WorkbenchSessionMeta)
    await Promise.all([cfgPromiseA, cmdsPromiseA])
    await flushTicks(60)

    // Debounced browserMeta RPC on A was cancelled by Fiber dispose (0 calls!).
    expect(fakeA.updateTabCalls).toHaveLength(0)
    // A's stale responses never touched A's reset store or B's live state.
    expect(rtA.timeline.get().session).toBeNull()
    expect(rtA.store.getSnapshot().commandsState.commands).toHaveLength(0)
    expect(rtB.timeline.get().session?.id).toBe("sess-B")
    expect(rtB.timeline.get().session?.title).toBe("Title B")
    expect(rtB.store.getSnapshot().panel.tabs.some((t) => t.id === "tab:stale")).toBe(false)

    await rtB.dispose()
    await kernel.dispose()
  })

  it("recovers from transient stream disconnects with backoff and halts immediately on terminal errors", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    let watchCalls = 0
    const seenReconnectAttempts: number[] = []
    const fakeTransient = createFakePorts({
      async *watchSession(signal) {
        watchCalls += 1
        if (watchCalls === 1) {
          throw new Error("temporary network drop")
        }
        yield makeSnapshotEvent(makeSession("sess-recover", "Recovered"))
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    })

    const rt = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-recover",
      initialRemoteLayout: null,
      ports: fakeTransient.ports,
    })
    const unsub = rt.store.subscribe(() => {
      const snap = rt.store.getSnapshot()
      if (snap.reconnectAttempt > 0) seenReconnectAttempts.push(snap.reconnectAttempt)
    })

    rt.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    await flushTicks(60)
    unsub()

    expect(watchCalls).toBe(2)
    expect(seenReconnectAttempts).toContain(1)
    expect(rt.store.getSnapshot().connecting).toBe(false)
    expect(rt.store.getSnapshot().reconnecting).toBe(false)
    expect(rt.store.getSnapshot().reconnectAttempt).toBe(0)
    expect(rt.store.getSnapshot().connectError).toBeNull()
    expect(rt.timeline.get().session?.title).toBe("Recovered")
    await rt.dispose()

    // Terminal PairingError must halt retries immediately without backoff looping.
    let terminalCalls = 0
    const fakeTerminal = createFakePorts({
      async *watchSession() {
        terminalCalls += 1
        throw new PairingError("e2e_not_paired", "Device is not paired")
      },
    })
    const rtTerm = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-unpaired",
      initialRemoteLayout: null,
      ports: fakeTerminal.ports,
    })
    rtTerm.syncWatch({ transportReady: true, offline: false, paired: false, deviceKey: "dev-1" })
    await flushTicks(50)

    expect(terminalCalls).toBe(1)
    expect(rtTerm.store.getSnapshot().reconnecting).toBe(false)
    expect(rtTerm.store.getSnapshot().connectError).toEqual({
      code: "e2e_not_paired",
      message: "Device is not paired",
      terminal: true,
    })
    await rtTerm.dispose()
    await kernel.dispose()
  })

  it("cascades teardown automatically when its parent account child Fiber is disposed", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    const accountFiber = kernel.ctx.use(() => {})
    await accountFiber

    let watchAborted = false
    const fake = createFakePorts({
      async *watchSession(signal) {
        yield makeSnapshotEvent(makeSession("sess-cascade"))
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              watchAborted = true
              resolve()
            },
            { once: true },
          )
        })
      },
    })

    const rt = mountSessionRuntime(accountFiber.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-cascade",
      initialRemoteLayout: null,
      ports: fake.ports,
    })
    await rt.ready
    rt.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    rt.scheduleBlobRevoke("blob:cascade-1", 60_000)
    await flushTicks(20)

    expect(rt.isLive()).toBe(true)
    expect(rt.fiber.isLive).toBe(true)

    // Dispose parent account Fiber -> nested session Fiber must tear down atomically.
    await accountFiber.dispose()
    expect(rt.isLive()).toBe(false)
    expect(rt.fiber.isLive).toBe(false)
    expect(rt.signal.aborted).toBe(true)
    expect(watchAborted).toBe(true)
    expect(fake.revokedUrls).toEqual(["blob:cascade-1"])

    await kernel.dispose()
  })

  it("is React 19 <StrictMode> safe without WorkbenchProvider, isolates slices, and cleans up on session switch & unmount", async () => {
    let watchStarts = 0
    const mountedRuntimes: MountedSessionRuntime[] = []
    let reloadingRenders = 0
    let missingCwdRenders = 0

    function ReloadingConsumer() {
      const reloading = useSessionRuntimeSlice((s) => s.reloading)
      return (
        <Profiler id="reloading" onRender={() => { reloadingRenders += 1 }}>
          <span data-testid="reloading">{String(reloading)}</span>
        </Profiler>
      )
    }

    function MissingCwdConsumer() {
      const missingCwd = useSessionRuntimeSlice((s) => s.missingCwd)
      return (
        <Profiler id="missing-cwd" onRender={() => { missingCwdRenders += 1 }}>
          <span data-testid="missing-cwd">{missingCwd ?? ""}</span>
        </Profiler>
      )
    }

    let latestHandle: ReturnType<typeof useSessionRuntime> | null = null
    function Harness({ sessionId }: { sessionId: string }) {
      const runtime = useSessionRuntime({
        deviceId: "dev-1",
        sessionId,
        tunnelManager: null,
        tunnelDevice: null,
        offline: false,
        paired: true,
        initialRemoteLayout: null,
        patchLocalSessionMeta: () => {},
        refreshSessions: async () => {},
        onPanelOpenRequested: () => {},
        portsOverride: (_devId, boundSessionId) =>
          createFakePorts({
            async *watchSession(signal) {
              watchStarts += 1
              yield makeSnapshotEvent(makeSession(boundSessionId))
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true })
              })
            },
          }).ports,
      })
      latestHandle = runtime
      return (
        <SessionRuntimeProvider store={runtime.store} actions={runtime.actions}>
          <ReloadingConsumer />
          <MissingCwdConsumer />
        </SessionRuntimeProvider>
      )
    }

    // Rendered inside <StrictMode> + <WebKernelProvider> WITHOUT WorkbenchProvider (proves non-null fallback store).
    const view = render(
      <StrictMode>
        <WebKernelProvider mode="web">
          <Harness sessionId="sess-1" />
        </WebKernelProvider>
      </StrictMode>,
    )
    await act(async () => {
      await flushTicks(30)
    })

    const rt1 = latestHandle!.getRuntime()!
    mountedRuntimes.push(rt1)
    expect(rt1.isLive()).toBe(true)
    expect(rt1.fiber.isLive).toBe(true)
    // StrictMode mount -> unmount -> remount reuses the live Fiber so watchSession only starts once!
    expect(watchStarts).toBe(1)

    // Fine-grained slice isolation: updating missingCwd re-renders MissingCwdConsumer ONLY (ReloadingConsumer stays 0).
    reloadingRenders = 0
    missingCwdRenders = 0
    act(() => {
      latestHandle!.actions.reportMissingCwd("/deleted/worktree")
    })
    expect(missingCwdRenders).toBe(1)
    expect(reloadingRenders).toBe(0)

    // Switch sessionId in-place -> old sess-1 Fiber is disposed, new sess-2 Fiber is live.
    view.rerender(
      <StrictMode>
        <WebKernelProvider mode="web">
          <Harness sessionId="sess-2" />
        </WebKernelProvider>
      </StrictMode>,
    )
    await act(async () => {
      await flushTicks(30)
    })

    const rt2 = latestHandle!.getRuntime()!
    mountedRuntimes.push(rt2)
    expect(rt1.isLive()).toBe(false)
    expect(rt1.fiber.isLive).toBe(false)
    expect(rt2).not.toBe(rt1)
    expect(rt2.sessionId).toBe("sess-2")
    expect(rt2.isLive()).toBe(true)
    expect(rt2.fiber.isLive).toBe(true)
    expect(watchStarts).toBe(2)

    // Final unmount -> deferred dispose runs and tears down sess-2 cleanly.
    view.unmount()
    await act(async () => {
      await flushTicks(30)
    })
    expect(rt2.isLive()).toBe(false)
    expect(rt2.fiber.isLive).toBe(false)
    expect(rt2.signal.aborted).toBe(true)
  })

  it("binds production ports to the Fiber's immutable (deviceId, sessionId) so departing sessions never touch incoming sessions", async () => {
    const seenWatchSessionIds: string[] = []
    const seenMetaPatches: Array<{ deviceId: string; sessionId: string; patch: unknown }> = []
    const seenMarkRead: Array<{ deviceId: string; sessionId: string }> = []

    const fakeTunnelManager = {
      async *watchSession(_dev: unknown, sid: string, signal?: AbortSignal) {
        seenWatchSessionIds.push(sid)
        yield makeSnapshotEvent(makeSession(sid))
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve()
          else signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      },
      markSessionRead: async (dev: { id: string }, sid: string) => {
        seenMarkRead.push({ deviceId: dev.id, sessionId: sid })
        return {}
      },
    } as never

    const tunnelDevice = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }
    let latestHandle: ReturnType<typeof useSessionRuntime> | null = null

    function Harness({ sessionId }: { sessionId: string }) {
      const runtime = useSessionRuntime({
        deviceId: "dev-1",
        sessionId,
        tunnelManager: fakeTunnelManager,
        tunnelDevice,
        offline: false,
        paired: true,
        initialRemoteLayout: null,
        patchLocalSessionMeta: (devId, sid, patch) => {
          seenMetaPatches.push({ deviceId: devId, sessionId: sid, patch })
        },
        refreshSessions: async () => {},
        onPanelOpenRequested: () => {},
      })
      latestHandle = runtime
      return <div data-testid="bound">{runtime.scopeKey}</div>
    }

    const view = render(
      <WebKernelProvider mode="web">
        <Harness sessionId="sess-A" />
      </WebKernelProvider>,
    )
    await act(async () => {
      await flushTicks(30)
    })

    const rtA = latestHandle!.getRuntime()!
    act(() => {
      rtA.syncUnread(true, true)
    })

    // Switch to sess-B and verify sess-A's bound ports ONLY ever addressed sess-A.
    view.rerender(
      <WebKernelProvider mode="web">
        <Harness sessionId="sess-B" />
      </WebKernelProvider>,
    )
    await act(async () => {
      await flushTicks(30)
    })

    expect(seenWatchSessionIds).toEqual(["sess-A", "sess-B"])
    expect(seenMetaPatches).toEqual([
      { deviceId: "dev-1", sessionId: "sess-A", patch: { unread: false } },
    ])
    expect(seenMarkRead).toEqual([{ deviceId: "dev-1", sessionId: "sess-A" }])
    expect(rtA.isLive()).toBe(false)

    // Calling syncUnread on disposed rtA is a strict no-op (never writes to sess-B).
    rtA.syncUnread(true, true)
    expect(seenMetaPatches).toHaveLength(1)
    expect(seenMarkRead).toHaveLength(1)

    view.unmount()
    await act(async () => {
      await flushTicks(30)
    })
  })

  it("aborts a stalled watchSession after firstEventTimeoutMs, exposes watch_timeout, and retries cleanly", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    let attempts = 0
    let firstAborted = false
    const seenErrors: Array<{ code: string; message: string }> = []

    const fake = createFakePorts({
      async *watchSession(signal) {
        attempts += 1
        if (attempts === 1) {
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                firstAborted = true
                resolve()
              },
              { once: true },
            )
          })
          return
        }
        yield makeSnapshotEvent(makeSession("sess-timeout-recover", "Loaded After Retry"))
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
      timings: {
        firstEventTimeoutMs: 40,
        watchBackoffMs: () => 15,
      },
    })

    const rt = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-timeout-recover",
      initialRemoteLayout: null,
      ports: fake.ports,
    })
    const unsub = rt.store.subscribe(() => {
      const err = rt.store.getSnapshot().connectError
      if (err) seenErrors.push({ code: err.code, message: err.message })
    })

    rt.syncWatch({ transportReady: true, offline: false, paired: true, deviceKey: "dev-1" })
    await flushTicks(120)
    unsub()

    expect(firstAborted).toBe(true)
    expect(attempts).toBe(2)
    expect(seenErrors.some((e) => e.code === "watch_timeout")).toBe(true)
    expect(rt.store.getSnapshot().connecting).toBe(false)
    expect(rt.store.getSnapshot().reconnecting).toBe(false)
    expect(rt.store.getSnapshot().connectError).toBeNull()
    expect(rt.timeline.get().session?.title).toBe("Loaded After Retry")

    await rt.dispose()
    await kernel.dispose()
  })

  it("handles releaseLock() ok (applying updated session), busy, and unsupported/method_not_found", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.ready

    // 1. Unsupported when port is absent (older harness/connector)
    const unsupportedFake = createFakePorts()
    const rtNoPort = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-release-none",
      initialRemoteLayout: null,
      ports: unsupportedFake.ports,
    })
    expect(await rtNoPort.releaseLock()).toEqual({ status: "unsupported" })
    await rtNoPort.dispose()

    // 2. OK path: toggles releasingLock while in-flight and applies returned session
    const pendingRelease = deferred<{ session?: Session | null; notice?: string | null }>()
    const okFake = createFakePorts({
      releaseSessionLock: () => pendingRelease.promise,
    })
    const rtOk = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-release-ok",
      initialRemoteLayout: null,
      ports: okFake.ports,
    })
    const inFlight = rtOk.releaseLock()
    expect(rtOk.store.getSnapshot().releasingLock).toBe(true)
    // Duplicate call while already releasing aborts cleanly
    expect(await rtOk.releaseLock()).toEqual({ status: "aborted" })
    const updatedSession = makeSession("sess-release-ok", "Released Session")
    pendingRelease.resolve({ session: updatedSession, notice: "released" })
    expect(await inFlight).toEqual({ status: "ok", notice: "released" })
    expect(rtOk.store.getSnapshot().releasingLock).toBe(false)
    expect(rtOk.timeline.get().session?.title).toBe("Released Session")
    await rtOk.dispose()

    // 3. Busy path
    const busyErr = new AapClientError("busy", "Turn still running")
    const rtBusy = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-release-busy",
      initialRemoteLayout: null,
      ports: createFakePorts({
        releaseSessionLock: async () => {
          throw busyErr
        },
      }).ports,
    })
    expect(await rtBusy.releaseLock()).toEqual({ status: "busy", error: busyErr })
    expect(rtBusy.store.getSnapshot().releasingLock).toBe(false)
    await rtBusy.dispose()

    // 4. Unsupported capability & method_not_found errors
    const unsupErr = new AapClientError("unsupported_capability", "Action release not supported")
    const rtUnsup = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-release-unsup",
      initialRemoteLayout: null,
      ports: createFakePorts({
        releaseSessionLock: async () => {
          throw unsupErr
        },
      }).ports,
    })
    expect(await rtUnsup.releaseLock()).toEqual({ status: "unsupported", error: unsupErr })
    await rtUnsup.dispose()

    const notFoundErr = Object.assign(new Error("method not found"), { code: "method_not_found" })
    const rtNotFound = mountSessionRuntime(kernel.ctx, {
      deviceId: "dev-1",
      sessionId: "sess-release-nf",
      initialRemoteLayout: null,
      ports: createFakePorts({
        releaseSessionLock: async () => {
          throw notFoundErr
        },
      }).ports,
    })
    expect(await rtNotFound.releaseLock()).toEqual({ status: "unsupported", error: notFoundErr })
    await rtNotFound.dispose()

    await kernel.dispose()
  })
})

it("delegates embedded tools without mutating the 1:1 layout and releases the watch on unmount", async () => {
  const open = vi.fn()
  const tab = vi.fn()
  const stopped = vi.fn()
  const { ports } = createFakePorts({
    openSessionTab: tab,
    async *watchSession(signal) {
      signal.addEventListener("abort", stopped, { once: true })
      yield makeSnapshotEvent(makeSession("embedded"))
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    },
  })
  const { result, unmount } = renderHook(() => useSessionRuntime({
    deviceId: "dev-1", sessionId: "embedded", offline: false, paired: true, initialRemoteLayout: null,
    tunnelManager: null, tunnelDevice: null, patchLocalSessionMeta: vi.fn(), refreshSessions: vi.fn(),
    onPanelOpenRequested: vi.fn(), onOpenFullSession: open, portsOverride: ports,
  }))
  await flushTicks()
  const { actions } = result.current
  actions.openPathInPanel("src/file.ts")
  actions.openPanelView("diff")
  actions.openPanelView("terminal")
  actions.openSubagentInPanel("review")
  actions.openBrowserUrl("https://example.test/")
  expect(open).toHaveBeenCalledTimes(5)
  expect(tab).not.toHaveBeenCalled()
  unmount()
  await flushTicks()
  expect(stopped).toHaveBeenCalledTimes(1)
})
