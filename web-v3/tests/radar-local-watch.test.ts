import { describe, expect, it, vi } from "vitest"

import type { DesktopLocalConnection, DesktopStateSnapshot } from "@/lib/platform/desktop"
import { observeRadarSummaryStream, reconcileRadarLocalWatchRoute } from "@/lib/state/workbench-context"

const connection = (credential: string): DesktopLocalConnection => ({
  deviceId: "same-device", routerUrl: "ws://localhost", httpUrl: null, credential, expiresAt: "fixture",
})
const snapshot = (profile: string, localConnection: DesktopLocalConnection): DesktopStateSnapshot => ({
  dataDir: "fixture-dir", localConnection,
  status: { active_profile_id: profile, device_id: localConnection.deviceId },
} as DesktopStateSnapshot)
const a = connection("fixture-a")
const b = connection("fixture-b")
const boundIds = new Set([a.deviceId])
const empty = { connection: null, scope: null }

describe("Radar Desktop session watch epoch", () => {
  it("invalidates the old stream as soon as a bare connection arrives, and accepts only the confirmed epoch", async () => {
    const stateA = snapshot("profile-a", a)
    let current = reconcileRadarLocalWatchRoute(empty, stateA, a, boundIds)
    const epochA = current
    const observe = vi.fn()
    const oldStream = observeRadarSummaryStream((async function* () {
      yield { type: "sessions_snapshot" }
      yield { type: "session_upsert" }
    })(), () => current === epochA, observe)
    await oldStream.next()

    current = reconcileRadarLocalWatchRoute(current, stateA, b, boundIds)
    expect(current).not.toBe(epochA)
    expect(current.scope).toBeNull()
    expect((await oldStream.next()).done).toBe(true)
    expect(observe).not.toHaveBeenCalled()

    const stateB = snapshot("profile-b", b)
    current = reconcileRadarLocalWatchRoute(current, stateB, b, boundIds)
    expect(current.scope).not.toBeNull()
    expect(current.scope).not.toBe(epochA.scope)
    const epochB = current
    const newStream = observeRadarSummaryStream((async function* () {
      yield { type: "sessions_snapshot" }
      yield { type: "session_upsert" }
    })(), () => current === epochB, observe)
    await newStream.next()
    await newStream.next()
    expect(observe.mock.calls).toEqual([[true]])

    current = reconcileRadarLocalWatchRoute(current, stateA, a, boundIds)
    expect(current.scope).toBe(epochA.scope)
    expect(current).not.toBe(epochA)
    await newStream.return(undefined)
    expect(observe.mock.calls).toEqual([[true]])
  })

  it("keeps routine snapshots stable but rotates the epoch on a profile-only change", () => {
    const stateA = snapshot("profile-a", a)
    const epochA = reconcileRadarLocalWatchRoute(empty, stateA, a, boundIds)
    expect(reconcileRadarLocalWatchRoute(epochA, stateA, { ...a, expiresAt: "later" }, boundIds)).toBe(epochA)
    const epochB = reconcileRadarLocalWatchRoute(epochA, snapshot("profile-b", a), a, boundIds)
    expect(epochB).not.toBe(epochA)
    expect(epochB.scope).not.toBe(epochA.scope)
  })
})
