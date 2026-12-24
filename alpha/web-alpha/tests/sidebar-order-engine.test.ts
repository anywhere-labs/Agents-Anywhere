import { describe, expect, it, vi } from "vitest"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord, SessionSummary } from "@/lib/types/v3"
import {
  bumpToTopWithOrderState,
  canonicalProjectOrderKey,
  canonicalSessionOrderKey,
  filterOrderStateForTargetDevice,
  mergeRemoteSidebarOrder,
  migrateLegacySidebarOrder,
  moveWithOrderState,
  removeDeviceFromOrderPartition,
  resolveCanonicalDeviceId,
  sortWithOrderState,
  type OrderDeviceRef,
  type SidebarOrderPartition,
  type SidebarOrderState,
} from "@/lib/workbench/drag-reorder"
import {
  isOwnedSyncableDevice,
  SidebarOrderSyncCoordinator,
} from "@/lib/workbench/sidebar-order-sync"
import { buildSidebarSections, sortWorkbenchDevices } from "@/lib/workbench/tree"

function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function makeDevice(id: string, extra: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id,
    name: id,
    platform: "macos",
    presence: "online",
    mode_hint: "normal",
    ownership: "owned",
    ...extra,
  } as DeviceRecord
}

function makeSession(
  id: string,
  deviceId: string,
  cwd: string,
  updatedAt: string,
  extra: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    id,
    device_id: deviceId,
    agent: "codex",
    cwd,
    title: id,
    state: "idle",
    unread: false,
    pinned: false,
    sort_key: "",
    updated_at: updatedAt,
    ...extra,
  }
}

describe("sidebar order engine — 6 core invariants", () => {
  it("eliminates the old scrambling/inversion bug when stale keys and top unranked items coexist", () => {
    // Previously, savedOrder had stale keys + ranked keys at the back while tree.ts floated unranked items
    // to the front — dragging a single item inverted the entire sidebar!
    const partition: SidebarOrderPartition = {
      ids: ["offline:/gone", "mac:/ranked-1", "win:/ranked-2"],
      watermark: "2026-12-20T10:00:00.000Z",
      revision: 2,
      updated_at: "2026-12-20T10:00:00.000Z",
    }

    const items = [
      { key: "mac:/brand-new-1", updatedAt: "2026-12-21T12:00:00.000Z" }, // > watermark -> bucket 0 (top)
      { key: "win:/brand-new-2", updatedAt: "2026-12-21T11:00:00.000Z" }, // > watermark -> bucket 0 (top)
      { key: "mac:/ranked-1", updatedAt: "2026-12-19T10:00:00.000Z" }, // ranked #0 -> bucket 1
      { key: "win:/ranked-2", updatedAt: "2026-12-19T09:00:00.000Z" }, // ranked #1 -> bucket 1
      { key: "mac:/old-unranked", updatedAt: "2026-12-18T08:00:00.000Z" }, // <= watermark -> bucket 2 (bottom)
    ]

    const renderedBefore = sortWithOrderState(
      items,
      (x) => x.key,
      (x) => x.updatedAt,
      partition,
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    )
    const visibleBefore = renderedBefore.map((x) => x.key)
    expect(visibleBefore).toEqual([
      "mac:/brand-new-1",
      "win:/brand-new-2",
      "mac:/ranked-1",
      "win:/ranked-2",
      "mac:/old-unranked",
    ])

    // Move "mac:/ranked-1" (index 2) to index 1 (between brand-new-1 and brand-new-2).
    const nextPart = moveWithOrderState(
      partition,
      visibleBefore,
      2,
      1,
      "2026-12-21T12:00:00.000Z",
      "2026-12-21T12:05:00.000Z"
    )
    expect(nextPart).not.toBeNull()
    expect(nextPart!.revision).toBe(3)
    // Stale/offline key must remain preserved in ids without being dropped.
    expect(nextPart!.ids).toContain("offline:/gone")

    // Re-rendering MUST move ONLY "mac:/ranked-1" — zero inversion of any other item!
    const renderedAfter = sortWithOrderState(
      items,
      (x) => x.key,
      (x) => x.updatedAt,
      nextPart!,
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    )
    expect(renderedAfter.map((x) => x.key)).toEqual([
      "mac:/brand-new-1",
      "mac:/ranked-1",
      "win:/brand-new-2",
      "win:/ranked-2",
      "mac:/old-unranked",
    ])
  })

  it("satisfies Single-Move Locality, Offline Drop/Reconnect Stability, and View Projection Consistency across 80 randomized trials", () => {
    const rng = makeSeededRng(20261224)
    const devicePool = ["mac", "win", "linux"]

    for (let trial = 0; trial < 80; trial += 1) {
      const itemCount = 5 + Math.floor(rng() * 10)
      const allItems = Array.from({ length: itemCount }, (_, i) => {
        const dev = devicePool[i % devicePool.length]!
        const day = 10 + Math.floor(rng() * 15)
        const hr = String(i % 24).padStart(2, "0")
        return {
          deviceId: dev,
          key: `${dev}:/repo-${i}`,
          updatedAt: `2026-12-${String(day).padStart(2, "0")}T${hr}:00:00.000Z`,
        }
      })

      // Seed an arbitrary partial saved order with stale keys and an earlier watermark.
      const shuffledKeys = [...allItems.map((x) => x.key)]
      for (let i = shuffledKeys.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1))
        ;[shuffledKeys[i], shuffledKeys[j]] = [shuffledKeys[j]!, shuffledKeys[i]!]
      }
      let partition: SidebarOrderPartition | undefined = {
        ids: ["ghost:/stale", ...shuffledKeys.slice(0, Math.floor(itemCount * 0.6))],
        watermark: "2026-12-17T00:00:00.000Z",
        revision: 1,
        updated_at: "2026-12-17T00:00:00.000Z",
      }

      const sortItems = (subset: typeof allItems, part: SidebarOrderPartition | undefined) =>
        sortWithOrderState(
          subset,
          (x) => x.key,
          (x) => x.updatedAt,
          part,
          (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key)
        )

      // 1) Single-Move Locality on full list.
      const beforeFull = sortItems(allItems, partition).map((x) => x.key)
      const from = Math.floor(rng() * beforeFull.length)
      let to = Math.floor(rng() * beforeFull.length)
      if (to === from) to = (from + 1) % beforeFull.length
      const expectedAfterMove = [...beforeFull]
      const [movedKey] = expectedAfterMove.splice(from, 1)
      expectedAfterMove.splice(to, 0, movedKey!)

      const maxTs = allItems.reduce((acc, x) => (x.updatedAt > acc ? x.updatedAt : acc), "")
      partition = moveWithOrderState(
        partition,
        beforeFull,
        from,
        to,
        maxTs,
        `2026-12-25T00:${String(trial % 60).padStart(2, "0")}:00.000Z`
      )!
      const afterFull = sortItems(allItems, partition).map((x) => x.key)
      expect(afterFull).toEqual(expectedAfterMove)

      // 2) View/Filter Projection Consistency: filtering to any single device must equal exact subsequence of full order!
      for (const dev of devicePool) {
        const devItems = allItems.filter((x) => x.deviceId === dev)
        const devOrder = sortItems(devItems, partition).map((x) => x.key)
        expect(devOrder).toEqual(afterFull.filter((k) => k.startsWith(`${dev}:`)))
      }

      // 3) Offline Device Drop + Reorder + Reconnect Stability:
      // Drop "win", reorder remaining items, then reconnect "win" -> every "win" item keeps its exact relative
      // slot vs other "win" items, and every non-"win" item keeps its newly dragged order!
      const droppedDev = "win"
      const droppedIndicesBefore = afterFull
        .map((k, idx) => (k.startsWith(`${droppedDev}:`) ? idx : -1))
        .filter((idx) => idx >= 0)
      const droppedKeysBefore = afterFull.filter((k) => k.startsWith(`${droppedDev}:`))

      const onlineItems = allItems.filter((x) => x.deviceId !== droppedDev)
      const onlineVisibleBefore = sortItems(onlineItems, partition).map((x) => x.key)
      if (onlineVisibleBefore.length >= 2) {
        const f2 = Math.floor(rng() * onlineVisibleBefore.length)
        const t2 = (f2 + 1) % onlineVisibleBefore.length
        const expectedOnlineAfter = [...onlineVisibleBefore]
        const [m2] = expectedOnlineAfter.splice(f2, 1)
        expectedOnlineAfter.splice(t2, 0, m2!)

        partition = moveWithOrderState(
          partition,
          onlineVisibleBefore,
          f2,
          t2,
          maxTs,
          `2026-12-25T01:${String(trial % 60).padStart(2, "0")}:00.000Z`
        )!

        // Reconnect "win" and re-render full list.
        const reconnectedFull = sortItems(allItems, partition).map((x) => x.key)
        // Non-dropped items keep their exact newly dragged order.
        expect(reconnectedFull.filter((k) => !k.startsWith(`${droppedDev}:`))).toEqual(
          expectedOnlineAfter
        )
        // Dropped items keep their exact sequence AND exact indices in the full list!
        expect(reconnectedFull.filter((k) => k.startsWith(`${droppedDev}:`))).toEqual(
          droppedKeysBefore
        )
        const droppedIndicesAfter = reconnectedFull
          .map((k, idx) => (k.startsWith(`${droppedDev}:`) ? idx : -1))
          .filter((idx) => idx >= 0)
        expect(droppedIndicesAfter).toEqual(droppedIndicesBefore)
      }
    }
  })

  it("canonicalizes LAN devices via lan_cloud_device_id and supports pinned session ordering in buildSidebarSections", () => {
    const lanMac = makeDevice("lan:mac-local-1", {
      name: "Mac",
      is_lan: true,
      lan_cloud_device_id: "dev-mac-cloud",
    })
    const win = makeDevice("dev-win", { name: "Win" })

    const canonicalMap = new Map([["lan:mac-local-1", "dev-mac-cloud"]])
    expect(resolveCanonicalDeviceId("lan:mac-local-1", canonicalMap)).toBe("dev-mac-cloud")
    expect(canonicalProjectOrderKey("lan:mac-local-1", "/repo/a", canonicalMap)).toBe(
      "dev-mac-cloud:/repo/a"
    )
    expect(canonicalSessionOrderKey("lan:mac-local-1", "s1", canonicalMap)).toBe(
      "dev-mac-cloud:s1"
    )

    const sidebarOrder: SidebarOrderState = {
      devices: {
        ids: ["dev-win", "dev-mac-cloud"],
        watermark: "",
        revision: 2,
        updated_at: "2026-12-23T00:00:00.000Z",
      },
      projects: {
        ids: ["dev-win:/w", "dev-mac-cloud:/m"],
        watermark: "2026-12-23T00:00:00.000Z",
        revision: 2,
        updated_at: "2026-12-23T00:00:00.000Z",
      },
      pinned_sessions: {
        ids: ["dev-win:sw", "dev-mac-cloud:sm"],
        watermark: "2026-12-23T00:00:00.000Z",
        revision: 2,
        updated_at: "2026-12-23T00:00:00.000Z",
      },
    }

    expect(sortWorkbenchDevices([lanMac, win], sidebarOrder.devices).map((d) => d.id)).toEqual([
      "dev-win",
      "lan:mac-local-1",
    ])

    const sections = buildSidebarSections({
      devices: [lanMac, win],
      sessions: [
        makeSession("sm", "lan:mac-local-1", "/m", "2026-12-23T00:00:00.000Z", { pinned: true }),
        makeSession("sw", "dev-win", "/w", "2026-12-22T00:00:00.000Z", { pinned: true }),
      ],
      deviceProjectsMap: {},
      sidebarOrder,
    })

    expect(sections.regularProjects.map((p) => p.key)).toEqual(["dev-win:/w", "lan:mac-local-1:/m"])
    expect(sections.pinnedSessions.map((s) => `${s.device_id}:${s.id}`)).toEqual([
      "dev-win:sw",
      "lan:mac-local-1:sm",
    ])
  })

  it("bumpToTopWithOrderState places newly created/active items at #1 without disturbing other ranked items", () => {
    const part: SidebarOrderPartition = {
      ids: ["offline:/z", "mac:/a", "win:/b"],
      watermark: "2026-12-20T00:00:00.000Z",
      revision: 3,
      updated_at: "2026-12-20T00:00:00.000Z",
    }
    const bumped = bumpToTopWithOrderState(
      part,
      ["mac:/a", "win:/b"],
      "mac:/fresh",
      "2026-12-21T00:00:00.000Z",
      "2026-12-21T00:01:00.000Z"
    )
    expect(bumped).not.toBeNull()
    expect(bumped!.ids[0]).toBe("mac:/fresh")
    expect(bumped!.ids).toEqual(["mac:/fresh", "offline:/z", "mac:/a", "win:/b"])
    expect(bumped!.revision).toBe(4)

    // Removing a single device's keys leaves all other devices intact.
    const removed = removeDeviceFromOrderPartition(bumped!, "mac", "2026-12-21T00:02:00.000Z")
    expect(removed?.ids).toEqual(["offline:/z", "win:/b"])
    expect(removed?.revision).toBe(5)
  })
})

describe("E2EE & collaborator security boundary + peer replication", () => {
  const macE2ee: OrderDeviceRef = {
    id: "mac",
    mode_hint: "encrypted",
    is_local: true,
    ownership: "owned",
  }
  const ipadE2ee: OrderDeviceRef = {
    id: "studio",
    mode_hint: "encrypted",
    ownership: "owned",
  }
  const winNormal: OrderDeviceRef = {
    id: "win",
    mode_hint: "normal",
    ownership: "owned",
  }
  const sharedBox: OrderDeviceRef = {
    id: "shared-1",
    mode_hint: "normal",
    ownership: "shared",
  }
  const allDevices = [macE2ee, ipadE2ee, winNormal, sharedBox]

  const fullState: SidebarOrderState = {
    devices: {
      ids: ["mac", "win", "studio", "shared-1"],
      watermark: "",
      revision: 4,
      updated_at: "2026-12-23T01:00:00.000Z",
    },
    projects: {
      ids: ["mac:/secret-mac", "win:/public-win", "studio:/secret-studio", "win:/public-win-2"],
      watermark: "2026-12-23T01:00:00.000Z",
      revision: 4,
      updated_at: "2026-12-23T01:00:00.000Z",
    },
    pinned_sessions: {
      ids: ["mac:s-secret", "win:s-pub", "studio:s-studio"],
      watermark: "2026-12-23T01:00:00.000Z",
      revision: 4,
      updated_at: "2026-12-23T01:00:00.000Z",
    },
  }

  it("enforces zero E2EE leakage to Normal targets, isolates E2EE peers from each other, and blocks shared devices", () => {
    // 1) Normal target receives ZERO E2EE keys (neither mac nor studio) and full Normal replacement.
    const forWin = filterOrderStateForTargetDevice(fullState, winNormal, allDevices)
    expect(forWin.order.projects?.ids).toEqual(["win:/public-win", "win:/public-win-2"])
    expect(forWin.order.pinned_sessions?.ids).toEqual(["win:s-pub"])
    expect(forWin.scopedDeviceIds).toBeUndefined()

    // 2) E2EE Mac receives Normal keys + ONLY Mac's own keys (ZERO studio keys!).
    const forMac = filterOrderStateForTargetDevice(fullState, macE2ee, allDevices)
    expect(forMac.order.projects?.ids).toEqual(["mac:/secret-mac", "win:/public-win", "win:/public-win-2"])
    expect(forMac.order.pinned_sessions?.ids).toEqual(["mac:s-secret", "win:s-pub"])
    expect(forMac.scopedDeviceIds).toContain("mac")
    expect(forMac.scopedDeviceIds).toContain("win")
    expect(forMac.scopedDeviceIds).not.toContain("studio")

    // 3) Sender without Mac keys targeting E2EE Mac scopes ONLY to Normal devices so Mac locks its own slots!
    const normalOnlyState: SidebarOrderState = {
      projects: {
        ids: ["win:/public-win-2", "win:/public-win"],
        watermark: "2026-12-23T02:00:00.000Z",
        revision: 5,
        updated_at: "2026-12-23T02:00:00.000Z",
      },
    }
    const forMacFromNormal = filterOrderStateForTargetDevice(normalOnlyState, macE2ee, allDevices)
    expect(forMacFromNormal.scopedDeviceIds).toEqual(["win", "shared-1"])
    expect(forMacFromNormal.scopedDeviceIds).not.toContain("mac")

    // 4) Shared (collaborator) target receives empty order (never written to).
    const forShared = filterOrderStateForTargetDevice(fullState, sharedBox, allDevices)
    expect(forShared.order).toEqual({})
  })

  it("locks local E2EE slots when merging newer Normal remote state and folds E2EE slots when E2EE peer connects later", () => {
    // Case A: Local Mac Desktop has Mac + Win at rev 4; Win Normal pushes rev 5 swapping Win projects.
    // Mac's E2EE slots must stay locked at their exact positions!
    const remoteFromWin: SidebarOrderState = {
      projects: {
        ids: ["win:/public-win-2", "win:/public-win"],
        watermark: "2026-12-23T02:00:00.000Z",
        revision: 5,
        updated_at: "2026-12-23T02:00:00.000Z",
      },
    }
    const mergedA = mergeRemoteSidebarOrder(fullState, remoteFromWin, winNormal, allDevices)
    expect(mergedA.changed).toBe(true)
    expect(mergedA.state.projects?.ids).toEqual([
      "mac:/secret-mac",
      "win:/public-win-2",
      "studio:/secret-studio",
      "win:/public-win",
    ])
    expect(mergedA.state.projects?.revision).toBe(5)

    // Case B: Fresh Mobile synced Win Normal (rev 5, no mac:* keys) first; then Mac E2EE comes online
    // with rev 3 containing ["mac:/secret-mac", "win:/public-win", "win:/public-win-2"].
    // Mobile folds mac:/secret-mac into its rev 5 state without reverting Win's rev 5 order!
    const mobileLocal: SidebarOrderState = {
      projects: {
        ids: ["win:/public-win-2", "win:/public-win"],
        watermark: "2026-12-23T02:00:00.000Z",
        revision: 5,
        updated_at: "2026-12-23T02:00:00.000Z",
      },
    }
    const macOlder: SidebarOrderState = {
      projects: {
        ids: ["mac:/secret-mac", "win:/public-win", "win:/public-win-2"],
        watermark: "2026-12-23T01:00:00.000Z",
        revision: 3,
        updated_at: "2026-12-23T01:00:00.000Z",
      },
    }
    const mergedB = mergeRemoteSidebarOrder(mobileLocal, macOlder, macE2ee, allDevices)
    expect(mergedB.changed).toBe(true)
    expect(mergedB.state.projects?.ids).toEqual([
      "mac:/secret-mac",
      "win:/public-win-2",
      "win:/public-win",
    ])
    expect(mergedB.state.projects?.revision).toBe(5)

    // Case C: Shared (collaborator) remote order is strictly ignored.
    const mergedShared = mergeRemoteSidebarOrder(fullState, remoteFromWin, sharedBox, allDevices)
    expect(mergedShared.changed).toBe(false)
    expect(mergedShared.state).toBe(fullState)
  })

  it("SidebarOrderSyncCoordinator fans out only to owned syncable devices, handles legacy UNIMPLEMENTED Connectors, heals lagging peers, and serializes per-device tasks", async () => {
    const devMac = makeDevice("mac", { mode_hint: "encrypted", is_local: true, presence: "online" })
    const devWin = makeDevice("win", { mode_hint: "normal", presence: "online" })
    const devUnpaired = makeDevice("unpaired-e2e", { mode_hint: "encrypted", presence: "online" })
    const devOffline = makeDevice("offline-win", { mode_hint: "normal", presence: "offline" })
    const devShared = makeDevice("shared-box", { mode_hint: "normal", ownership: "shared", presence: "online" })
    const devs = [devMac, devWin, devUnpaired, devOffline, devShared]

    const syncOpts = {
      isLocalDevice: (id: string) => id === "mac",
      hasTrust: () => false,
    }
    expect(isOwnedSyncableDevice(devMac, syncOpts)).toBe(true)
    expect(isOwnedSyncableDevice(devWin, syncOpts)).toBe(true)
    expect(isOwnedSyncableDevice(devUnpaired, syncOpts)).toBe(false)
    expect(isOwnedSyncableDevice(devOffline, syncOpts)).toBe(false)
    expect(isOwnedSyncableDevice(devShared, syncOpts)).toBe(false)

    const setSidebarOrder = vi.fn(
      async (dev: DeviceRecord, order: SidebarOrderState, scoped?: string[]) => {
        if (dev.id === "win") {
          // Simulate an older Connector without set_sidebar_order -> graceful degradation.
          return { supported: false as const, order }
        }
        return { supported: true as const, order, scoped }
      }
    )
    const tunnelManager = { setSidebarOrder } as unknown as DeviceTunnelManager
    const coord = new SidebarOrderSyncCoordinator()

    const state: SidebarOrderState = {
      projects: {
        ids: ["mac:/secret", "win:/pub"],
        watermark: "2026-12-23T01:00:00.000Z",
        revision: 1,
        updated_at: "2026-12-23T01:00:00.000Z",
      },
    }

    await coord.fanOut(state, devs, tunnelManager, syncOpts)
    // Called ONLY for mac and win (never unpaired-e2e, offline-win, or shared-box).
    expect(setSidebarOrder).toHaveBeenCalledTimes(2)
    expect(setSidebarOrder.mock.calls.map((c) => c[0].id).sort()).toEqual(["mac", "win"])
    // Win received ZERO mac:* keys.
    const winCall = setSidebarOrder.mock.calls.find((c) => c[0].id === "win")!
    expect(winCall[1].projects?.ids).toEqual(["win:/pub"])

    // Subsequent fanOut with rev 2 must NOT re-call legacy unsupported "win", only "mac".
    setSidebarOrder.mockClear()
    const stateRev2: SidebarOrderState = {
      projects: {
        ids: ["win:/pub", "mac:/secret"],
        watermark: "2026-12-23T02:00:00.000Z",
        revision: 2,
        updated_at: "2026-12-23T02:00:00.000Z",
      },
    }
    await coord.fanOut(stateRev2, devs, tunnelManager, syncOpts)
    expect(setSidebarOrder).toHaveBeenCalledTimes(1)
    expect(setSidebarOrder.mock.calls[0]![0].id).toBe("mac")

    // Anti-entropy healing: if mac reconnects with older rev 1 while local has rev 2, reconcile heals mac!
    setSidebarOrder.mockClear()
    const coord2 = new SidebarOrderSyncCoordinator()
    const healMock = vi.fn(async (_d: DeviceRecord, order: SidebarOrderState) => ({
      supported: true as const,
      order,
    }))
    const tm2 = { setSidebarOrder: healMock } as unknown as DeviceTunnelManager
    const rec = coord2.reconcileFromDevice({
      sourceDevice: devMac,
      remoteOrder: state, // rev 1 (stale)
      localState: stateRev2, // rev 2 (newer)
      allDevices: [devMac, devWin],
      tunnelManager: tm2,
      ...syncOpts,
    })
    expect(rec.changed).toBe(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(healMock).toHaveBeenCalledTimes(1)
    expect(healMock.mock.calls[0]![0].id).toBe("mac")

    // Per-device serial queue executes overlapping tasks strictly in FIFO order.
    const trace: string[] = []
    let releaseFirst!: () => void
    const firstDone = coord2.enqueueDeviceTask("mac", async () => {
      trace.push("start-1")
      await new Promise<void>((r) => {
        releaseFirst = r
      })
      trace.push("end-1")
    })
    const secondDone = coord2.enqueueDeviceTask("mac", async () => {
      trace.push("start-2")
      trace.push("end-2")
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(trace).toEqual(["start-1"])
    releaseFirst()
    await Promise.all([firstDone, secondDone])
    expect(trace).toEqual(["start-1", "end-1", "start-2", "end-2"])
  })

  it("migrates legacy flat deviceOrder/projectOrder/pinnedProjectOrder cleanly and tolerates missing sidebar_order", () => {
    const migrated = migrateLegacySidebarOrder({
      deviceOrder: ["win", "mac"],
      projectOrder: ["mac:/a", "win:/b"],
      pinnedProjectOrder: ["mac:/pin"],
    })
    expect(migrated.devices?.ids).toEqual(["win", "mac"])
    expect(migrated.projects?.ids).toEqual(["mac:/a", "win:/b"])
    expect(migrated.pinned_projects?.ids).toEqual(["mac:/pin"])
    expect(migrated.pinned_sessions).toBeUndefined()

    // Old Connector payload without sidebar_order builds sections cleanly with zero errors.
    const sections = buildSidebarSections({
      devices: [makeDevice("mac")],
      sessions: [makeSession("s1", "mac", "/repo/a", "2026-12-23T00:00:00.000Z")],
      deviceProjectsMap: {},
      sidebarOrder: undefined,
    })
    expect(sections.regularProjects.map((p) => p.key)).toEqual(["mac:/repo/a"])
  })
})
