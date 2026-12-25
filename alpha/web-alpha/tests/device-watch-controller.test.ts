/**
 * Behavioral regression tests for incremental per-device watch lifecycle (`device-watch-controller.ts`).
 *
 * Verifies that adding, removing, revoking, or changing route/mode on 1 device NEVER aborts or
 * restarts watch streams (`watch_sessions`, `Device/watch`, `Agents/watch`) on sibling devices,
 * and that `disposeAll()` cleanly tears down every active device watcher and RPC scope.
 */

import { describe, expect, it } from "vitest"

import type { SessionsWatchEvent } from "@/lib/aap/web-client"
import type { AgentsEvent } from "@/lib/generated/agents"
import type { DeviceWatchEvent } from "@/lib/generated/device"
import { PairingError } from "@/lib/mesh/pairing"
import { createSessionMergeState, type SessionMergeState } from "@/lib/mesh/session-merge"
import type { ClientDeviceTrustRecord, DeviceRecord } from "@/lib/types/v3"
import {
  computeDeviceWatchSignature,
  createDeviceWatchController,
  type DeviceWatchRpcContext,
  type DeviceWatchTunnelHost,
} from "@/lib/workbench/device-watch-controller"
import {
  createDeviceProjectsState,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"

interface PushableStream<T> {
  readonly iterable: AsyncIterable<T>
  readonly signal?: AbortSignal
  push(value: T): void
  fail(err: unknown): void
  close(): void
}

function createPushableStream<T>(signal?: AbortSignal): PushableStream<T> {
  const queue: Array<
    | { kind: "value"; value: T }
    | { kind: "error"; error: unknown }
    | { kind: "done" }
  > = []
  let waiter: (() => void) | null = null
  let closed = false

  const wake = () => {
    const fn = waiter
    waiter = null
    fn?.()
  }

  const close = () => {
    if (closed) return
    closed = true
    queue.push({ kind: "done" })
    wake()
  }

  if (signal) {
    if (signal.aborted) close()
    else signal.addEventListener("abort", close, { once: true })
  }

  const iterable: AsyncIterable<T> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length === 0) {
          if (closed) return
          await new Promise<void>((resolve) => {
            waiter = resolve
          })
          continue
        }
        const next = queue.shift()!
        if (next.kind === "done") return
        if (next.kind === "error") throw next.error
        yield next.value
      }
    },
  }

  return {
    iterable,
    signal,
    push(value: T) {
      if (closed) return
      queue.push({ kind: "value", value })
      wake()
    },
    fail(error: unknown) {
      if (closed) return
      closed = true
      queue.push({ kind: "error", error })
      wake()
    },
    close,
  }
}

function makeDevice(id: string, overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id,
    name: `Device ${id}`,
    platform: "macos",
    connector_version: "3.0.0-alpha",
    mode_hint: "normal",
    presence: "online",
    created_at: "2026-01-01T00:00:00Z",
    last_seen_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

function makeTrust(deviceId: string): ClientDeviceTrustRecord {
  return {
    device_id: deviceId,
    device_pub: `pk-${deviceId}`,
    require_e2ee: true,
    trust_tier: "verified_app",
    paired_at: "2026-01-01T00:00:00Z",
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

function createTestHarness() {
  const sessionStreams = new Map<string, PushableStream<SessionsWatchEvent>[]>()
  const deviceStreams = new Map<string, PushableStream<DeviceWatchEvent>[]>()
  const agentStreams = new Map<string, PushableStream<AgentsEvent>[]>()
  const disposedRpcScopes: string[] = []
  const ensuredRpcScopes: Array<{ id: string; mode: string; lan: boolean }> = []
  const refreshedProjects: string[] = []
  const syncedAgents = new Map<string, number>()
  const liveWatchDevices = new Set<string>()
  let mergeState: SessionMergeState = createSessionMergeState()
  let projectsState: DeviceProjectsState = createDeviceProjectsState("acct-1")
  let knownDevices: DeviceRecord[] = []

  const record = <T,>(map: Map<string, PushableStream<T>[]>, deviceId: string, s: PushableStream<T>) => {
    const list = map.get(deviceId) ?? []
    list.push(s)
    map.set(deviceId, list)
  }

  const tunnelManager: DeviceWatchTunnelHost = {
    isLocalDevice: () => false,
    watchDeviceSessions(dev, signal) {
      const s = createPushableStream<SessionsWatchEvent>(signal)
      record(sessionStreams, dev.id, s)
      return s.iterable
    },
    watchDevice(dev, signal) {
      const s = createPushableStream<DeviceWatchEvent>(signal)
      record(deviceStreams, dev.id, s)
      return s.iterable
    },
    watchAgents(dev, signal) {
      const s = createPushableStream<AgentsEvent>(signal)
      record(agentStreams, dev.id, s)
      return s.iterable
    },
  }

  const controller = createDeviceWatchController({
    tunnelManager,
    liveWatchDevices,
    getEffectiveAccountId: () => "acct-1",
    isDeviceKnown: (deviceId) => knownDevices.some((d) => d.id === deviceId),
    getDeviceProjects: () => [],
    setMergeState: (updater) => {
      mergeState = updater(mergeState)
    },
    updateProjectsState: (updater) => {
      projectsState = updater(projectsState)
    },
    setCloudDevices: () => undefined,
    ensureDeviceRpcScope: async (dev) => {
      ensuredRpcScopes.push({ id: dev.id, mode: dev.mode_hint, lan: Boolean(dev.is_lan) })
      const rpcDevice = {
        watch(opts?: { signal?: AbortSignal }) {
          const s = createPushableStream<DeviceWatchEvent>(opts?.signal)
          record(deviceStreams, dev.id, s)
          return s.iterable
        },
      }
      const rpcAgents = {
        watch(opts?: { signal?: AbortSignal }) {
          const s = createPushableStream<AgentsEvent>(opts?.signal)
          record(agentStreams, dev.id, s)
          return s.iterable
        },
      }
      const ctx: DeviceWatchRpcContext = {
        get: ((key: "rpc:device" | "rpc:agents") =>
          key === "rpc:device" ? rpcDevice : rpcAgents) as DeviceWatchRpcContext["get"],
      }
      return ctx
    },
    disposeDeviceRpcScope: async (deviceId) => {
      disposedRpcScopes.push(deviceId)
    },
    refreshDeviceProjects: (deviceId) => {
      refreshedProjects.push(deviceId)
    },
    refreshDesktopState: () => undefined,
    refreshCloudRelayedPeers: () => undefined,
    patchDeviceInfo: () => undefined,
    patchRemoteUpdate: () => undefined,
    bumpPairedClients: () => undefined,
    syncAgentInfos: (deviceId, agents) => {
      syncedAgents.set(deviceId, agents.length)
    },
    persistSessionCache: () => undefined,
    buildTempSessionContext: () => ({}),
    sleepRetry: async (_ms, signal) => {
      if (signal.aborted) return "aborted"
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve("aborted"), { once: true })
      })
    },
    batchMs: 0,
    cacheDebounceMs: 0,
  })

  return {
    controller,
    sessionStreams,
    deviceStreams,
    agentStreams,
    disposedRpcScopes,
    ensuredRpcScopes,
    refreshedProjects,
    syncedAgents,
    liveWatchDevices,
    getMergeState: () => mergeState,
    getProjectsState: () => projectsState,
    setKnownDevices: (next: DeviceRecord[]) => {
      knownDevices = next
    },
  }
}

describe("createDeviceWatchController incremental per-device watch lifecycle", () => {
  it("10 online devices: offline / mode_hint change / route change / new device NEVER restarts unchanged sibling devices", async () => {
    const h = createTestHarness()
    const initialDevices = Array.from({ length: 10 }, (_, idx) => makeDevice(`dev-${idx + 1}`))
    h.setKnownDevices(initialDevices)

    const trusts: Record<string, ClientDeviceTrustRecord> = {}
    const activated = new Set<string>()
    const filterState = () => ({
      deviceTrusts: trusts,
      activatedEncryptedIds: activated,
      isLocalDevice: () => false,
    })

    // Initial mount: all 10 devices start all 3 watch streams exactly once.
    const r0 = h.controller.reconcile(initialDevices, filterState())
    await flushMicrotasks()

    expect(r0.added).toHaveLength(10)
    expect(r0.removed).toEqual([])
    expect(r0.restarted).toEqual([])
    expect(r0.needsProjectRefresh).toHaveLength(10)
    for (let i = 1; i <= 10; i++) {
      const id = `dev-${i}`
      expect(h.sessionStreams.get(id)).toHaveLength(1)
      expect(h.deviceStreams.get(id)).toHaveLength(1)
      expect(h.agentStreams.get(id)).toHaveLength(1)
      expect(h.sessionStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.deviceStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.agentStreams.get(id)![0]!.signal?.aborted).toBe(false)
    }

    // Mark dev-1 and dev-3 as live watched via sessions_snapshot.
    h.sessionStreams.get("dev-1")![0]!.push({ type: "sessions_snapshot", sessions: [] })
    h.sessionStreams.get("dev-3")![0]!.push({ type: "sessions_snapshot", sessions: [] })
    await flushMicrotasks()
    expect(h.liveWatchDevices.has("dev-1")).toBe(true)
    expect(h.liveWatchDevices.has("dev-3")).toBe(true)

    // Step 1: dev-3 goes offline → ONLY dev-3 aborts & disposes its RPC scope.
    const step1Devices = initialDevices.map((d) =>
      d.id === "dev-3" ? { ...d, presence: "offline" as const } : d,
    )
    h.setKnownDevices(step1Devices)
    const r1 = h.controller.reconcile(step1Devices, filterState())
    await flushMicrotasks()

    expect(r1.removed).toEqual(["dev-3"])
    expect(r1.added).toEqual([])
    expect(r1.restarted).toEqual([])
    expect(h.sessionStreams.get("dev-3")![0]!.signal?.aborted).toBe(true)
    expect(h.deviceStreams.get("dev-3")![0]!.signal?.aborted).toBe(true)
    expect(h.agentStreams.get("dev-3")![0]!.signal?.aborted).toBe(true)
    expect(h.liveWatchDevices.has("dev-3")).toBe(false)
    expect(h.disposedRpcScopes).toEqual(["dev-3"])

    for (const id of ["dev-1", "dev-2", "dev-4", "dev-5", "dev-6", "dev-7", "dev-8", "dev-9", "dev-10"]) {
      expect(h.sessionStreams.get(id)).toHaveLength(1)
      expect(h.deviceStreams.get(id)).toHaveLength(1)
      expect(h.agentStreams.get(id)).toHaveLength(1)
      expect(h.sessionStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.deviceStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.agentStreams.get(id)![0]!.signal?.aborted).toBe(false)
    }

    // Step 2: dev-7 switches mode_hint ("normal" -> "encrypted", trusted & activated)
    // → ONLY dev-7 aborts, disposes old RPC scope, and restarts; 8 siblings stay at count 1.
    trusts["dev-7"] = makeTrust("dev-7")
    activated.add("dev-7")
    const step2Devices = step1Devices.map((d) =>
      d.id === "dev-7" ? { ...d, mode_hint: "encrypted" as const } : d,
    )
    h.setKnownDevices(step2Devices)
    const r2 = h.controller.reconcile(step2Devices, filterState())
    await flushMicrotasks()

    expect(r2.restarted).toEqual(["dev-7"])
    expect(r2.added).toEqual([])
    expect(r2.removed).toEqual([])
    expect(r2.needsProjectRefresh).toEqual(["dev-7"])
    expect(h.sessionStreams.get("dev-7")).toHaveLength(2)
    expect(h.deviceStreams.get("dev-7")).toHaveLength(2)
    expect(h.agentStreams.get("dev-7")).toHaveLength(2)
    expect(h.sessionStreams.get("dev-7")![0]!.signal?.aborted).toBe(true)
    expect(h.sessionStreams.get("dev-7")![1]!.signal?.aborted).toBe(false)
    expect(h.deviceStreams.get("dev-7")![0]!.signal?.aborted).toBe(true)
    expect(h.deviceStreams.get("dev-7")![1]!.signal?.aborted).toBe(false)
    expect(h.disposedRpcScopes).toEqual(["dev-3", "dev-7"])

    // Step 3: display-only metadata update on dev-2 (name + color) → ZERO restarts anywhere!
    const step3Devices = step2Devices.map((d) =>
      d.id === "dev-2" ? { ...d, name: "Renamed Mac", color: "teal" } : d,
    )
    h.setKnownDevices(step3Devices)
    const r3 = h.controller.reconcile(step3Devices, filterState())
    await flushMicrotasks()
    expect(r3.added).toEqual([])
    expect(r3.restarted).toEqual([])
    expect(r3.removed).toEqual([])
    expect(h.sessionStreams.get("dev-2")).toHaveLength(1)
    expect(h.sessionStreams.get("dev-2")![0]!.signal?.aborted).toBe(false)

    // Step 4: dev-5 changes route (cloud -> LAN direct) → ONLY dev-5 restarts.
    const step4Devices = step3Devices.map((d) =>
      d.id === "dev-5" ? { ...d, is_lan: true, lan_endpoint: "192.168.1.50:9443" } : d,
    )
    h.setKnownDevices(step4Devices)
    const r4 = h.controller.reconcile(step4Devices, filterState())
    await flushMicrotasks()
    expect(r4.restarted).toEqual(["dev-5"])
    expect(h.sessionStreams.get("dev-5")).toHaveLength(2)
    expect(h.sessionStreams.get("dev-5")![0]!.signal?.aborted).toBe(true)
    expect(h.sessionStreams.get("dev-5")![1]!.signal?.aborted).toBe(false)
    expect(h.disposedRpcScopes).toEqual(["dev-3", "dev-7", "dev-5"])

    // Step 5: new device dev-11 comes online → ONLY dev-11 starts; all 8 untouched siblings stay at count 1!
    const step5Devices = [...step4Devices, makeDevice("dev-11")]
    h.setKnownDevices(step5Devices)
    const r5 = h.controller.reconcile(step5Devices, filterState())
    await flushMicrotasks()
    expect(r5.added).toEqual(["dev-11"])
    expect(r5.restarted).toEqual([])
    expect(r5.removed).toEqual([])
    expect(r5.needsProjectRefresh).toEqual(["dev-11"])
    expect(h.sessionStreams.get("dev-11")).toHaveLength(1)
    expect(h.deviceStreams.get("dev-11")).toHaveLength(1)
    expect(h.agentStreams.get("dev-11")).toHaveLength(1)

    const untouchedIds = ["dev-1", "dev-2", "dev-4", "dev-6", "dev-8", "dev-9", "dev-10"]
    for (const id of untouchedIds) {
      expect(h.sessionStreams.get(id)).toHaveLength(1)
      expect(h.deviceStreams.get(id)).toHaveLength(1)
      expect(h.agentStreams.get(id)).toHaveLength(1)
      expect(h.sessionStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.deviceStreams.get(id)![0]!.signal?.aborted).toBe(false)
      expect(h.agentStreams.get(id)![0]!.signal?.aborted).toBe(false)
    }

    // Verify untouched device dev-1 still receives live agent events uninterrupted!
    h.agentStreams.get("dev-1")![0]!.push({
      type: "snapshot",
      agents: [
        {
          agent_id: "codex",
          display_name: "Codex",
          installed: true,
          available: true,
          capabilities: {},
        } as never,
      ],
    })
    await flushMicrotasks()
    expect(h.syncedAgents.get("dev-1")).toBe(1)
    expect(h.liveWatchDevices.has("dev-1")).toBe(true)

    // Step 6: Account switch / unmount → disposeAll() aborts ALL 10 remaining active devices with 0 leaks.
    const activeBeforeDispose = h.controller.getActiveDeviceIds()
    expect(activeBeforeDispose).toHaveLength(10)
    h.controller.disposeAll()
    await flushMicrotasks()

    expect(h.controller.getActiveDeviceIds()).toEqual([])
    expect(h.liveWatchDevices.size).toBe(0)
    for (const id of activeBeforeDispose) {
      const latestSession = h.sessionStreams.get(id)!.at(-1)!
      const latestDevice = h.deviceStreams.get(id)!.at(-1)!
      const latestAgent = h.agentStreams.get(id)!.at(-1)!
      expect(latestSession.signal?.aborted).toBe(true)
      expect(latestDevice.signal?.aborted).toBe(true)
      expect(latestAgent.signal?.aborted).toBe(true)
      expect(h.disposedRpcScopes).toContain(id)
    }
  })

  it("gates remote encrypted devices on trust + activation and stops ONLY the revoked device on trust removal", async () => {
    const h = createTestHarness()
    const normalDev = makeDevice("dev-normal")
    const encDev = makeDevice("dev-enc", { mode_hint: "encrypted" })
    const devices = [normalDev, encDev]
    h.setKnownDevices(devices)

    // Untrusted & unactivated encrypted device is skipped; normal device watches.
    h.controller.reconcile(devices, {
      deviceTrusts: {},
      activatedEncryptedIds: new Set(),
      isLocalDevice: () => false,
    })
    await flushMicrotasks()
    expect(h.controller.getActiveDeviceIds()).toEqual(["dev-normal"])
    expect(h.sessionStreams.has("dev-enc")).toBe(false)

    // Trust + activate encrypted device → starts ONLY dev-enc; dev-normal stays at count 1.
    h.controller.reconcile(devices, {
      deviceTrusts: { "dev-enc": makeTrust("dev-enc") },
      activatedEncryptedIds: new Set(["dev-enc"]),
      isLocalDevice: () => false,
    })
    await flushMicrotasks()
    expect(h.controller.getActiveDeviceIds().sort()).toEqual(["dev-enc", "dev-normal"])
    expect(h.sessionStreams.get("dev-normal")).toHaveLength(1)
    expect(h.sessionStreams.get("dev-enc")).toHaveLength(1)

    // Revoke trust on dev-enc → aborts ONLY dev-enc; dev-normal stays live & uninterrupted.
    const revokedRes = h.controller.reconcile(devices, {
      deviceTrusts: {},
      activatedEncryptedIds: new Set(["dev-enc"]),
      isLocalDevice: () => false,
    })
    await flushMicrotasks()
    expect(revokedRes.removed).toEqual(["dev-enc"])
    expect(h.sessionStreams.get("dev-enc")![0]!.signal?.aborted).toBe(true)
    expect(h.sessionStreams.get("dev-normal")![0]!.signal?.aborted).toBe(false)
    expect(h.sessionStreams.get("dev-normal")).toHaveLength(1)

    h.controller.disposeAll()
  })

  it("stops retrying only the stream that hits a terminal error while sibling devices remain healthy", async () => {
    const h = createTestHarness()
    const devices = [makeDevice("dev-a"), makeDevice("dev-b")]
    h.setKnownDevices(devices)

    h.controller.reconcile(devices, {
      deviceTrusts: {},
      activatedEncryptedIds: new Set(),
      isLocalDevice: () => false,
    })
    await flushMicrotasks()

    h.sessionStreams.get("dev-a")![0]!.fail(new PairingError("tunnel_revoked", "revoked"))
    await flushMicrotasks()

    // dev-a's session stream terminated cleanly without retrying; dev-b stays healthy.
    expect(h.sessionStreams.get("dev-a")).toHaveLength(1)
    expect(h.sessionStreams.get("dev-b")).toHaveLength(1)
    expect(h.sessionStreams.get("dev-b")![0]!.signal?.aborted).toBe(false)

    // Signature helper distinguishes mode & route but ignores display fields.
    expect(computeDeviceWatchSignature(makeDevice("x", { name: "A" }))).toBe(
      computeDeviceWatchSignature(makeDevice("x", { name: "B", color: "coral" })),
    )
    expect(computeDeviceWatchSignature(makeDevice("x", { mode_hint: "normal" }))).not.toBe(
      computeDeviceWatchSignature(makeDevice("x", { mode_hint: "encrypted" })),
    )
    expect(computeDeviceWatchSignature(makeDevice("x", { is_lan: false }))).not.toBe(
      computeDeviceWatchSignature(makeDevice("x", { is_lan: true })),
    )

    h.controller.disposeAll()
  })
})
