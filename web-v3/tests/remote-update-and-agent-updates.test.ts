import { afterEach, describe, expect, it, vi } from "vitest"

import type { DeviceInfo } from "@/lib/generated/device"
import { translate } from "@/lib/i18n"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { installAgent } from "@/lib/mesh/tunnel/agents-api"
import type { TunnelRpcHost } from "@/lib/mesh/tunnel/types"
import type {
  AgentUpdateInfo,
  DeviceRecord,
  DeviceRemoteUpdateState,
  UpdateAgentPackageResult,
} from "@/lib/types/v3"
import {
  AGENT_UPDATES_TTL_MS,
  agentUpdatesStore,
  isAgentUpdatesCheckDue,
} from "@/lib/workbench/agent-updates"
import {
  applyAgentUpdateResult,
  compareSemver,
  describeAgentUpdateFeedback,
  inspectAgentRestartResult,
  resolveAgentUpdateOutcome,
} from "@/lib/workbench/agent-update-feedback"
import { deviceInfoCache } from "@/lib/workbench/device-info"

const FAKE_DEVICE: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> = {
  id: "dev-test-1",
  mode_hint: "normal",
  presence: "online",
}

function makeUpdateInfo(agentId: string, overrides: Partial<AgentUpdateInfo> = {}): AgentUpdateInfo {
  return {
    agent_id: agentId,
    supported: true,
    status: "update_available",
    current_version: "0.177.3",
    latest_version: "0.177.4",
    update_available: true,
    can_update: true,
    update_method: "brew",
    update_command: "brew upgrade --cask codex",
    checked_at: "2026-12-13T12:00:00Z",
    cached: false,
    error: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("agentUpdatesStore and deviceInfoCache remoteUpdate + terminal_proxy", () => {
  afterEach(() => {
    vi.useRealTimers()
    agentUpdatesStore.clearDevice(FAKE_DEVICE.id)
  })

  it("tracks device-wide check, single check, and one-click update state transitions", async () => {
    const codexAvail = makeUpdateInfo("codex")

    const fakeTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([codexAvail]),
      updateAgentPackage: vi.fn().mockResolvedValue({
        result: {
          agent_id: "codex",
          method: "brew",
          state: "succeeded",
          exit_code: 0,
          error: null,
          output: "upgraded",
          previous_version: "0.177.3",
          version: "0.177.4",
          restarted: true,
        },
        entry: null,
      }),
    } as unknown as DeviceTunnelManager

    agentUpdatesStore.clearDevice(FAKE_DEVICE.id)
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    const snap1 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap1.checkedOnce).toBe(true)
    expect(snap1.checkedAt).not.toBeNull()
    expect(snap1.updates.codex?.update_available).toBe(true)
    expect(snap1.updates.codex?.latest_version).toBe("0.177.4")

    const outcome = await agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "codex")
    expect(outcome.result.state).toBe("succeeded")
    const snap2 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap2.updatingAgentIds.codex).toBeUndefined()
    expect(snap2.updates.codex?.status).toBe("up_to_date")
    expect(snap2.updates.codex?.update_available).toBe(false)
    expect(snap2.updates.codex?.current_version).toBe("0.177.4")
  })

  it("handles legacy missing-new-fields payloads and unverified outcomes honestly without fabricating latest_version (P1-9)", async () => {
    const prev = makeUpdateInfo("codex", {
      current_version: "0.177.3",
      latest_version: "0.177.4",
    })

    // Legacy Connector returns state="succeeded", version=null (no `outcome`, `installed`, `restart_error`).
    const legacyUnverified: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "npm",
      state: "succeeded",
      exit_code: 0,
      error: null,
      output: "done",
      previous_version: "0.177.3",
      version: null,
      restarted: false,
    }
    expect(resolveAgentUpdateOutcome(legacyUnverified).outcome).toBe("unverified")

    const appliedLegacy = applyAgentUpdateResult(prev, legacyUnverified)
    expect(appliedLegacy?.current_version).toBe("0.177.3")
    expect(appliedLegacy?.current_version).not.toBe("0.177.4")
    expect(appliedLegacy?.status).toBe("update_available")
    expect(appliedLegacy?.update_available).toBe(true)

    const zhFeedback = describeAgentUpdateFeedback(legacyUnverified, "Codex", (k, p) => translate("zh-CN", k, p))
    expect(zhFeedback.level).toBe("warning")
    expect(zhFeedback.message).toContain("更新命令已完成，版本待确认")

    // Modern Connector explicit `outcome: "unverified"` behaves identically via store.runUpdate.
    const fakeTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([prev]),
      updateAgentPackage: vi.fn().mockResolvedValue({
        result: { ...legacyUnverified, outcome: "unverified", installed: true },
        entry: null,
      }),
    } as unknown as DeviceTunnelManager
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    await agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "codex")
    const snap = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap.updates.codex?.current_version).toBe("0.177.3")
    expect(snap.updates.codex?.status).not.toBe("up_to_date")
  })

  it("surfaces updated+restart_error, up_to_date, unchanged, failed, and installed=false honestly (P1-9)", () => {
    const prev = makeUpdateInfo("codex", {
      current_version: "0.177.3",
      latest_version: "0.177.4",
    })
    const tZh = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>) =>
      translate("zh-CN", k, p)
    const tEn = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>) =>
      translate("en", k, p)

    // 1. updated + restart_error -> warning with real restart error, real version updated.
    const updatedRestartErr: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "brew",
      state: "succeeded",
      outcome: "updated",
      installed: true,
      exit_code: 0,
      error: null,
      output: "",
      previous_version: "0.177.3",
      version: "0.177.4",
      restarted: false,
      restart_error: "bridge socket refused",
    }
    expect(applyAgentUpdateResult(prev, updatedRestartErr)?.current_version).toBe("0.177.4")
    const fbRestartErrZh = describeAgentUpdateFeedback(updatedRestartErr, "Codex", tZh)
    expect(fbRestartErrZh.level).toBe("warning")
    expect(fbRestartErrZh.message).toContain("已更新至 0.177.4，但重启失败：bridge socket refused")
    const fbRestartErrEn = describeAgentUpdateFeedback(updatedRestartErr, "Codex", tEn)
    expect(fbRestartErrEn.level).toBe("warning")
    expect(fbRestartErrEn.message).toContain("updated to 0.177.4, but restart failed: bridge socket refused")

    // 2. up_to_date -> marks up_to_date with real version.
    const alreadyLatest: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "brew",
      state: "succeeded",
      outcome: "up_to_date",
      installed: true,
      exit_code: 0,
      error: null,
      output: "",
      previous_version: "0.177.4",
      version: "0.177.4",
      restarted: false,
    }
    const appliedLatest = applyAgentUpdateResult(prev, alreadyLatest)
    expect(appliedLatest?.status).toBe("up_to_date")
    expect(appliedLatest?.current_version).toBe("0.177.4")
    expect(describeAgentUpdateFeedback(alreadyLatest, "Codex", tZh).level).toBe("success")

    // 3. unchanged -> never flips to up_to_date, reports error.
    const unchanged: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "npm",
      state: "failed",
      outcome: "unchanged",
      installed: true,
      exit_code: 0,
      error: "Codex remained at 0.177.3 (latest known: 0.177.4).",
      output: "",
      previous_version: "0.177.3",
      version: "0.177.3",
      restarted: false,
    }
    const appliedUnchanged = applyAgentUpdateResult(prev, unchanged)
    expect(appliedUnchanged?.status).toBe("update_available")
    expect(appliedUnchanged?.current_version).toBe("0.177.3")
    expect(describeAgentUpdateFeedback(unchanged, "Codex", tZh).level).toBe("error")

    // 4. installed === false (even if state were somehow succeeded) -> forced failed!
    const missingAfter: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "npm",
      state: "succeeded",
      outcome: "updated",
      installed: false,
      exit_code: 0,
      error: "Codex executable was not found after update",
      output: "",
      previous_version: "0.177.3",
      version: null,
      restarted: false,
    }
    expect(resolveAgentUpdateOutcome(missingAfter).outcome).toBe("failed")
    const appliedMissing = applyAgentUpdateResult(prev, missingAfter)
    expect(appliedMissing?.status).toBe("error")
    expect(appliedMissing?.current_version).toBeNull()
    expect(describeAgentUpdateFeedback(missingAfter, "Codex", tZh).level).toBe("error")
  })

  it("preserves update_available when post-update version is still behind latest_version and handles unverified/downgrade honestly (Round-2 P1-4)", async () => {
    expect(compareSemver("1.0.0", "2.0.0")).toBe(-1)
    expect(compareSemver("2.0.0", "3.0.0")).toBe(-1)
    expect(compareSemver("3.0.0", "3.0.0")).toBe(0)
    expect(compareSemver("3.0.1", "3.0.0")).toBe(1)
    expect(compareSemver("2.0.0-beta.1", "2.0.0")).toBe(-1)
    expect(compareSemver("v2.0.0", "3.0.0")).toBe(-1)
    expect(compareSemver("not-semver", "3.0.0")).toBeNull()

    const tZh = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>) =>
      translate("zh-CN", k, p)

    const prevBehind = makeUpdateInfo("claude", {
      current_version: "1.0.0",
      latest_version: "3.0.0",
      status: "update_available",
      update_available: true,
    })

    // 1. Partial step update: 1.0.0 -> 2.0.0 while latest_version is 3.0.0 MUST preserve update_available: true!
    const partialUpdate: UpdateAgentPackageResult = {
      agent_id: "claude",
      method: "npm",
      state: "succeeded",
      outcome: "updated",
      installed: true,
      exit_code: 0,
      error: null,
      output: "updated to 2.0.0",
      previous_version: "1.0.0",
      version: "2.0.0",
      restarted: true,
    }
    const appliedPartial = applyAgentUpdateResult(prevBehind, partialUpdate)
    expect(appliedPartial?.current_version).toBe("2.0.0")
    expect(appliedPartial?.latest_version).toBe("3.0.0")
    expect(appliedPartial?.status).toBe("update_available")
    expect(appliedPartial?.update_available).toBe(true)

    // Legacy connector omitting `outcome` also preserves update_available when 2.0.0 < 3.0.0.
    const legacyPartial: UpdateAgentPackageResult = {
      ...partialUpdate,
      outcome: undefined,
      installed: undefined,
    }
    const appliedLegacyPartial = applyAgentUpdateResult(prevBehind, legacyPartial)
    expect(appliedLegacyPartial?.current_version).toBe("2.0.0")
    expect(appliedLegacyPartial?.latest_version).toBe("3.0.0")
    expect(appliedLegacyPartial?.status).toBe("update_available")
    expect(appliedLegacyPartial?.update_available).toBe(true)

    // Reaching or exceeding latest_version (3.0.0) marks up_to_date cleanly.
    const reachedLatest = applyAgentUpdateResult(prevBehind, {
      ...partialUpdate,
      version: "3.0.0",
    })
    expect(reachedLatest?.status).toBe("up_to_date")
    expect(reachedLatest?.update_available).toBe(false)
    expect(reachedLatest?.current_version).toBe("3.0.0")

    // 2. Unverified outcome (e.g. unchanged version with unknown latest) NEVER marks up_to_date,
    // even if previous cached status was up_to_date.
    const prevUpToDate = makeUpdateInfo("claude", {
      current_version: "2.0.0",
      latest_version: null,
      status: "up_to_date",
      update_available: false,
    })
    const unverifiedSame: UpdateAgentPackageResult = {
      agent_id: "claude",
      method: "npm",
      state: "succeeded",
      outcome: "unverified",
      installed: true,
      exit_code: 0,
      error: null,
      output: "",
      previous_version: "2.0.0",
      version: "2.0.0",
      restarted: false,
    }
    const appliedUnverified = applyAgentUpdateResult(prevUpToDate, unverifiedSame)
    expect(appliedUnverified?.status).not.toBe("up_to_date")
    expect(appliedUnverified?.current_version).toBe("2.0.0")
    expect(describeAgentUpdateFeedback(unverifiedSame, "Claude", tZh).level).toBe("warning")

    // 3. Failed downgrade (2.0.0 -> 1.5.0) NEVER marks up_to_date and reports error feedback.
    const prevAt2 = makeUpdateInfo("claude", {
      current_version: "2.0.0",
      latest_version: "2.0.0",
      status: "up_to_date",
      update_available: false,
    })
    const downgradeFailed: UpdateAgentPackageResult = {
      agent_id: "claude",
      method: "brew",
      state: "failed",
      outcome: "failed",
      installed: true,
      exit_code: 0,
      error: "Claude downgraded from 2.0.0 to 1.5.0",
      output: "",
      previous_version: "2.0.0",
      version: "1.5.0",
      restarted: false,
    }
    const appliedDowngrade = applyAgentUpdateResult(prevAt2, downgradeFailed)
    expect(appliedDowngrade?.status).toBe("update_available")
    expect(appliedDowngrade?.update_available).toBe(true)
    expect(appliedDowngrade?.current_version).toBe("1.5.0")
    expect(appliedDowngrade?.error).toContain("downgraded")
    const downgradeFb = describeAgentUpdateFeedback(downgradeFailed, "Claude", tZh)
    expect(downgradeFb.level).toBe("error")
    expect(downgradeFb.outcome).toBe("failed")
    expect(downgradeFb.showLogByDefault).toBe(true)

    // Even a legacy connector reporting state="succeeded" with a downgraded version is classified as failed!
    const legacyDowngrade: UpdateAgentPackageResult = {
      ...downgradeFailed,
      state: "succeeded",
      outcome: undefined,
      installed: undefined,
    }
    expect(resolveAgentUpdateOutcome(legacyDowngrade).outcome).toBe("failed")
    expect(applyAgentUpdateResult(prevAt2, legacyDowngrade)?.status).not.toBe("up_to_date")

    // Verify store.runUpdate preserves update_available end-to-end for 1.0.0 -> 2.0.0 (latest 3.0.0).
    const fakeTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([prevBehind]),
      updateAgentPackage: vi.fn().mockResolvedValue({ result: partialUpdate, entry: null }),
    } as unknown as DeviceTunnelManager
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    await agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "claude")
    const snap = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap.updates.claude?.current_version).toBe("2.0.0")
    expect(snap.updates.claude?.latest_version).toBe("3.0.0")
    expect(snap.updates.claude?.status).toBe("update_available")
    expect(snap.updates.claude?.update_available).toBe(true)
  })

  it("handles Cursor same-day build-hash upgrades without false downgrade while preserving real date/SemVer downgrades and partial upgrades (Round-3 P2-4)", async () => {
    const tZh = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>) =>
      translate("zh-CN", k, p)
    const tEn = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>) =>
      translate("en", k, p)

    // 1. Cursor same-day hash upgrade: `2026.12.17-deadbee` -> `2026.12.17-99da7c2` (latest `2026.12.17-99da7c2`).
    // Plain SemVer compares "99da7c2" < "deadbee" lexicographically, which previously caused Web to
    // misreport Connector's `outcome: "updated"` as a failed downgrade!
    const prevCursor = makeUpdateInfo("cursor", {
      current_version: "2026.12.17-deadbee",
      latest_version: "2026.12.17-99da7c2",
      status: "update_available",
      update_available: true,
      update_method: "native",
      update_command: "cursor-agent update",
    })
    const cursorSameDayUpgrade: UpdateAgentPackageResult = {
      agent_id: "cursor",
      method: "native",
      state: "succeeded",
      outcome: "updated",
      installed: true,
      exit_code: 0,
      error: null,
      output: "Updated to 2026.12.17-99da7c2",
      previous_version: "2026.12.17-deadbee",
      version: "2026.12.17-99da7c2",
      restarted: true,
    }
    expect(resolveAgentUpdateOutcome(cursorSameDayUpgrade)).toEqual({
      outcome: "updated",
      version: "2026.12.17-99da7c2",
      restartError: null,
    })
    const appliedCursor = applyAgentUpdateResult(prevCursor, cursorSameDayUpgrade)
    expect(appliedCursor?.status).toBe("up_to_date")
    expect(appliedCursor?.update_available).toBe(false)
    expect(appliedCursor?.current_version).toBe("2026.12.17-99da7c2")
    expect(appliedCursor?.latest_version).toBe("2026.12.17-99da7c2")
    expect(appliedCursor?.error).toBeNull()

    const fbZh = describeAgentUpdateFeedback(cursorSameDayUpgrade, "Cursor", tZh)
    expect(fbZh.level).toBe("success")
    expect(fbZh.outcome).toBe("updated")
    expect(fbZh.showLogByDefault).toBe(false)
    const fbEn = describeAgentUpdateFeedback(cursorSameDayUpgrade, "Cursor", tEn)
    expect(fbEn.level).toBe("success")
    expect(fbEn.outcome).toBe("updated")

    // Legacy Connector omitting `outcome` also accepts same-day hash upgrade cleanly.
    const legacyCursorUpgrade: UpdateAgentPackageResult = {
      ...cursorSameDayUpgrade,
      outcome: undefined,
      installed: undefined,
    }
    expect(resolveAgentUpdateOutcome(legacyCursorUpgrade).outcome).toBe("updated")
    expect(applyAgentUpdateResult(prevCursor, legacyCursorUpgrade)?.status).toBe("up_to_date")

    // End-to-end via `agentUpdatesStore.runUpdate`.
    const fakeTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([prevCursor]),
      updateAgentPackage: vi.fn().mockResolvedValue({ result: cursorSameDayUpgrade, entry: null }),
    } as unknown as DeviceTunnelManager
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    await agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "cursor")
    const cursorSnap = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(cursorSnap.updates.cursor?.status).toBe("up_to_date")
    expect(cursorSnap.updates.cursor?.update_available).toBe(false)
    expect(cursorSnap.updates.cursor?.current_version).toBe("2026.12.17-99da7c2")

    // 2. Cursor same-day partial / intermediate hash upgrade where observed hash STILL differs
    // from `latest_version` (`2026.12.17-1111111` -> `2026.12.17-deadbee`, latest `2026.12.17-99da7c2`):
    // MUST stay `update_available: true` instead of treating "deadbee" > "99da7c2" as up to date!
    const cursorPartialSameDay: UpdateAgentPackageResult = {
      ...cursorSameDayUpgrade,
      previous_version: "2026.12.17-1111111",
      version: "2026.12.17-deadbee",
    }
    const appliedCursorPartialSameDay = applyAgentUpdateResult(prevCursor, cursorPartialSameDay)
    expect(appliedCursorPartialSameDay?.current_version).toBe("2026.12.17-deadbee")
    expect(appliedCursorPartialSameDay?.latest_version).toBe("2026.12.17-99da7c2")
    expect(appliedCursorPartialSameDay?.status).toBe("update_available")
    expect(appliedCursorPartialSameDay?.update_available).toBe(true)

    // 3. Cursor real DATE downgrade (`2026.12.18-abc` -> `2026.12.17-fff`) MUST still be classified as failed!
    const prevCursorNewerDate = makeUpdateInfo("cursor", {
      current_version: "2026.12.18-abc",
      latest_version: "2026.12.18-abc",
      status: "up_to_date",
      update_available: false,
    })
    const cursorDateDowngrade: UpdateAgentPackageResult = {
      ...cursorSameDayUpgrade,
      previous_version: "2026.12.18-abc",
      version: "2026.12.17-fff",
    }
    expect(resolveAgentUpdateOutcome(cursorDateDowngrade).outcome).toBe("failed")
    const appliedDateDowngrade = applyAgentUpdateResult(prevCursorNewerDate, cursorDateDowngrade)
    expect(appliedDateDowngrade?.status).toBe("update_available")
    expect(appliedDateDowngrade?.update_available).toBe(true)
    expect(appliedDateDowngrade?.current_version).toBe("2026.12.17-fff")
    expect(describeAgentUpdateFeedback(cursorDateDowngrade, "Cursor", tZh).level).toBe("error")

    // 4. Normal SemVer downgrade (`2.0.0` -> `1.9.0`) MUST remain classified as failed!
    const prevSemver = makeUpdateInfo("codex", {
      current_version: "2.0.0",
      latest_version: "2.0.0",
      status: "up_to_date",
      update_available: false,
    })
    const semverDowngrade: UpdateAgentPackageResult = {
      agent_id: "codex",
      method: "npm",
      state: "succeeded",
      outcome: "updated",
      installed: true,
      exit_code: 0,
      error: null,
      output: "",
      previous_version: "2.0.0",
      version: "1.9.0",
      restarted: false,
    }
    expect(resolveAgentUpdateOutcome(semverDowngrade).outcome).toBe("failed")
    const appliedSemverDowngrade = applyAgentUpdateResult(prevSemver, semverDowngrade)
    expect(appliedSemverDowngrade?.status).toBe("update_available")
    expect(appliedSemverDowngrade?.update_available).toBe(true)
    expect(appliedSemverDowngrade?.current_version).toBe("1.9.0")
    expect(describeAgentUpdateFeedback(semverDowngrade, "Codex", tEn).level).toBe("error")

    // 5. Cross-day Cursor partial upgrade (`2026.12.16-aaaaaaa` -> `2026.12.17-99da7c2`, latest `2026.12.18-1111111`)
    // preserves `update_available: true` and keeps `latest_version` intact.
    const prevCursorBehindDay = makeUpdateInfo("cursor", {
      current_version: "2026.12.16-aaaaaaa",
      latest_version: "2026.12.18-1111111",
      status: "update_available",
      update_available: true,
    })
    const appliedCursorPartialDay = applyAgentUpdateResult(prevCursorBehindDay, {
      ...cursorSameDayUpgrade,
      previous_version: "2026.12.16-aaaaaaa",
      version: "2026.12.17-99da7c2",
    })
    expect(appliedCursorPartialDay?.current_version).toBe("2026.12.17-99da7c2")
    expect(appliedCursorPartialDay?.latest_version).toBe("2026.12.18-1111111")
    expect(appliedCursorPartialDay?.status).toBe("update_available")
    expect(appliedCursorPartialDay?.update_available).toBe(true)
  })

  it("rejects stale single-agent check completing after a newer empty full device check (Round-2 P2-6)", async () => {
    const staleSingleDeferred = deferred<AgentUpdateInfo[]>()
    const staleSingleErrDeferred = deferred<AgentUpdateInfo[]>()
    const fullEmptyDeferred = deferred<AgentUpdateInfo[]>()

    const fakeTunnel = {
      checkAgentUpdates: vi.fn((_dev, opts?: { agentId?: string }) => {
        if (opts?.agentId === "claude") return staleSingleDeferred.promise
        if (opts?.agentId === "codex") return staleSingleErrDeferred.promise
        return fullEmptyDeferred.promise
      }),
    } as unknown as DeviceTunnelManager

    // 1. Start single-agent checks FIRST (seq 1 & seq 2).
    const singleClaudePromise = agentUpdatesStore.checkOne(fakeTunnel, FAKE_DEVICE, "claude", { force: true })
    const singleCodexPromise = agentUpdatesStore.checkOne(fakeTunnel, FAKE_DEVICE, "codex", { force: true })

    // 2. Start full device check AFTER single checks (seq 3) and resolve it with empty updates: [].
    const fullPromise = agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE, { force: true })
    fullEmptyDeferred.resolve([])
    await fullPromise
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates).toEqual({})

    // 3. Stale single-agent check for claude (seq 1) resolves and codex (seq 2) rejects ->
    // BOTH MUST be rejected because committedBulkSeq (3) > reqSeq!
    staleSingleDeferred.resolve([
      makeUpdateInfo("claude", { current_version: "1.0.0", latest_version: "2.0.0" }),
    ])
    staleSingleErrDeferred.reject(new Error("stale timeout"))
    await Promise.all([singleClaudePromise, singleCodexPromise])

    const snap = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap.updates).toEqual({})
    expect(snap.checkingAgentIds.claude).toBeUndefined()
    expect(snap.checkingAgentIds.codex).toBeUndefined()
  })

  it("captures runUpdate seq at start so clearDevice during update prevents stale post-update commit (Round-2 P2-6)", async () => {
    const updateDeferred = deferred<{ result: UpdateAgentPackageResult; entry: null }>()
    const codexOld = makeUpdateInfo("codex", {
      current_version: "1.0.0",
      latest_version: "2.0.0",
    })
    const codexFresh = makeUpdateInfo("codex", {
      current_version: "3.0.0",
      latest_version: "3.0.0",
      status: "up_to_date",
      update_available: false,
    })

    const fakeTunnel = {
      checkAgentUpdates: vi
        .fn()
        .mockResolvedValueOnce([codexOld])
        .mockResolvedValueOnce([codexFresh]),
      updateAgentPackage: vi.fn().mockReturnValue(updateDeferred.promise),
    } as unknown as DeviceTunnelManager

    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates.codex?.current_version).toBe("1.0.0")

    // 1. Start runUpdate (captures startSeq before awaiting RPC).
    const updatePromise = agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "codex")
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updatingAgentIds.codex).toBe(true)

    // 2. Device is cleared (e.g. disconnected / switched account) while update is still in flight,
    // and a new fresh check later populates codexFresh (3.0.0) before the stale update resolves.
    agentUpdatesStore.clearDevice(FAKE_DEVICE.id)
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates).toEqual({})

    // 3. Stale runUpdate finally resolves -> MUST NOT re-insert codex into the cleared device snapshot!
    updateDeferred.resolve({
      result: {
        agent_id: "codex",
        method: "npm",
        state: "succeeded",
        outcome: "updated",
        installed: true,
        exit_code: 0,
        error: null,
        output: "updated",
        previous_version: "1.0.0",
        version: "2.0.0",
        restarted: true,
      },
      entry: null,
    })
    await updatePromise

    const snapAfterClear = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snapAfterClear.updates).toEqual({})
    expect(snapAfterClear.updatingAgentIds).toEqual({})

    // 3b. Same guard when a fresh check ran AFTER clearDevice while stale runUpdate was still pending:
    const staleUpdate2 = deferred<{ result: UpdateAgentPackageResult; entry: null }>()
    const freshTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([codexFresh]),
      updateAgentPackage: vi.fn().mockReturnValue(staleUpdate2.promise),
    } as unknown as DeviceTunnelManager
    const staleRun2 = agentUpdatesStore.runUpdate(freshTunnel, FAKE_DEVICE, "codex")
    agentUpdatesStore.clearDevice(FAKE_DEVICE.id)
    await agentUpdatesStore.checkDevice(freshTunnel, FAKE_DEVICE)
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates.codex?.current_version).toBe("3.0.0")
    staleUpdate2.resolve({
      result: {
        agent_id: "codex",
        method: "npm",
        state: "succeeded",
        outcome: "updated",
        installed: true,
        exit_code: 0,
        error: null,
        output: "updated",
        previous_version: "1.0.0",
        version: "2.0.0",
        restarted: true,
      },
      entry: null,
    })
    await staleRun2
    // Fresh 3.0.0 snapshot MUST NOT be clobbered by the pre-clear runUpdate's 2.0.0 result!
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates.codex?.current_version).toBe("3.0.0")

    // 4. Positive case: when device is NOT cleared, a completed runUpdate still commits its newer
    // post-update state cleanly even if a background check ran while runUpdate was in flight.
    const bgCheckDeferred = deferred<AgentUpdateInfo[]>()
    const liveUpdateDeferred = deferred<{ result: UpdateAgentPackageResult; entry: null }>()
    const liveTunnel = {
      checkAgentUpdates: vi
        .fn()
        .mockResolvedValueOnce([codexOld])
        .mockReturnValueOnce(bgCheckDeferred.promise),
      updateAgentPackage: vi.fn().mockReturnValue(liveUpdateDeferred.promise),
    } as unknown as DeviceTunnelManager

    await agentUpdatesStore.checkDevice(liveTunnel, FAKE_DEVICE)
    const liveUpdatePromise = agentUpdatesStore.runUpdate(liveTunnel, FAKE_DEVICE, "codex")
    // Background check starts during runUpdate and finishes with pre-update info before runUpdate finishes.
    const bgCheckPromise = agentUpdatesStore.checkDevice(liveTunnel, FAKE_DEVICE, { force: true })
    bgCheckDeferred.resolve([codexOld])
    await bgCheckPromise

    liveUpdateDeferred.resolve({
      result: {
        agent_id: "codex",
        method: "npm",
        state: "succeeded",
        outcome: "updated",
        installed: true,
        exit_code: 0,
        error: null,
        output: "updated",
        previous_version: "1.0.0",
        version: "2.0.0",
        restarted: true,
      },
      entry: null,
    })
    await liveUpdatePromise
    const snapLive = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snapLive.updates.codex?.current_version).toBe("2.0.0")
    expect(snapLive.updates.codex?.status).toBe("up_to_date")
  })

  it("guards per-(device, agent) seq so a slower older bulk check never overwrites a newer single-agent check (P2-9)", async () => {
    const bulkDeferred = deferred<AgentUpdateInfo[]>()
    const singleDeferred = deferred<AgentUpdateInfo[]>()

    const fakeTunnel = {
      checkAgentUpdates: vi.fn((_dev, opts?: { agentId?: string }) =>
        opts?.agentId ? singleDeferred.promise : bulkDeferred.promise
      ),
    } as unknown as DeviceTunnelManager

    // 1. Slower bulk check starts first.
    const bulkPromise = agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)

    // 2. Single-agent check for codex starts AFTER bulk and completes FIRST with newer `codex_app` info.
    const singlePromise = agentUpdatesStore.checkOne(fakeTunnel, FAKE_DEVICE, "codex", { force: true })
    singleDeferred.resolve([
      makeUpdateInfo("codex", {
        can_update: false,
        update_managed_by: "codex_app",
        current_version: "0.177.3",
        latest_version: "0.177.4",
      }),
    ])
    await singlePromise
    expect(agentUpdatesStore.getSnapshot(FAKE_DEVICE.id).updates.codex?.update_managed_by).toBe("codex_app")

    // 3. Slower older bulk check returns stale codex + fresh claude.
    bulkDeferred.resolve([
      makeUpdateInfo("codex", {
        can_update: true,
        update_managed_by: undefined,
        current_version: "0.177.2",
        latest_version: "0.177.4",
      }),
      makeUpdateInfo("claude", {
        current_version: "1.0.0",
        latest_version: "1.1.0",
      }),
    ])
    await bulkPromise

    const snap = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    // Codex MUST retain the newer single-agent record!
    expect(snap.updates.codex?.update_managed_by).toBe("codex_app")
    expect(snap.updates.codex?.can_update).toBe(false)
    expect(snap.updates.codex?.current_version).toBe("0.177.3")
    // Meanwhile Claude from the bulk check IS applied.
    expect(snap.updates.claude?.latest_version).toBe("1.1.0")
  })

  it("clears stale cached records when a full device check returns updates: [] and expires check TTL after 6h (P2-9)", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-19T00:00:00Z"))

    const checkMock = vi
      .fn()
      .mockResolvedValueOnce([makeUpdateInfo("codex"), makeUpdateInfo("claude")])
      .mockResolvedValueOnce([])

    const fakeTunnel = { checkAgentUpdates: checkMock } as unknown as DeviceTunnelManager

    // Initially due.
    expect(agentUpdatesStore.isCheckDue(FAKE_DEVICE.id)).toBe(true)

    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    const snap1 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(Object.keys(snap1.updates).sort()).toEqual(["claude", "codex"])
    expect(isAgentUpdatesCheckDue(snap1, Date.now())).toBe(false)

    // Still fresh before 6h TTL.
    vi.advanceTimersByTime(AGENT_UPDATES_TTL_MS - 1_000)
    expect(agentUpdatesStore.isCheckDue(FAKE_DEVICE.id)).toBe(false)

    // Becomes due again once 6h TTL elapses!
    vi.advanceTimersByTime(1_000)
    expect(agentUpdatesStore.isCheckDue(FAKE_DEVICE.id)).toBe(true)

    // Empty full device check clears all stale cached records.
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    const snap2 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap2.updates).toEqual({})
    expect(agentUpdatesStore.isCheckDue(FAKE_DEVICE.id)).toBe(false)
  })

  it("decouples installAgent result from follow-up refresh_scan failure (P2-9)", async () => {
    const unaryMock = vi.fn(async (_service: string, method: string) => {
      if (method === "install") {
        return {
          agent_id: "codex",
          method: "npm",
          state: "succeeded",
          exit_code: 0,
          error: null,
          output: "installed ok",
        }
      }
      if (method === "refresh_scan") {
        throw new Error("refresh_scan timeout")
      }
      throw new Error(`unexpected method ${method}`)
    })

    const fakeHost = {
      withRefresh: async (_device: unknown, fn: (mesh: unknown) => Promise<unknown>) =>
        fn({
          unary: unaryMock,
        }),
      streamWithRefresh: vi.fn(),
    } as unknown as TunnelRpcHost

    const res = await installAgent(fakeHost, FAKE_DEVICE, "codex", "npm")
    expect(res.result.state).toBe("succeeded")
    expect(res.result.agent_id).toBe("codex")
    expect(res.entry).toBeNull()
    expect(res.refreshError).toContain("refresh_scan timeout")
    // `install` was called exactly ONCE (not retried due to refresh_scan failing).
    expect(unaryMock.mock.calls.filter(([, m]) => m === "install")).toHaveLength(1)
  })

  it("inspects real restartAgent status and surfaces error/last_error instead of false success (DSH P2-2)", () => {
    expect(inspectAgentRestartResult({ status: "running", last_error: null })).toEqual({
      ok: true,
      error: null,
    })
    expect(inspectAgentRestartResult({ status: "starting", last_error: null })).toEqual({
      ok: true,
      error: null,
    })
    expect(
      inspectAgentRestartResult({ status: "error", last_error: "DSH bridge port unreachable" })
    ).toEqual({
      ok: false,
      error: "DSH bridge port unreachable",
    })
    expect(inspectAgentRestartResult({ status: "error", last_error: null })).toEqual({
      ok: false,
      error: null,
    })
    expect(
      inspectAgentRestartResult({ status: "running", last_error: "stale health check failure" })
    ).toEqual({
      ok: false,
      error: "stale health check failure",
    })
  })

  it("preserves terminal_proxy and tracks live remoteUpdate in deviceInfoCache", () => {
    const manager = {} as DeviceTunnelManager
    const info: DeviceInfo = {
      device_id: "dev-cache-1",
      device_name: "Studio Mac",
      device_color: "blue",
      platform: "macos",
      arch: "arm64",
      hostname: "studio.local",
      os_release: "24.0.0",
      node_version: "v22.15.0",
      uptime_seconds: 120,
      max_rpc_file_bytes: 10_485_760,
      connector_version: "3.0.0-beta.5",
      mode: "normal",
      allow_mcp: true,
      allow_local_mcp: true,
      allow_cloud_mcp: true,
      scratch_root: "/tmp/scratch",
      settings: {
        idle_sleep_seconds: 1800,
        sort_mode: "recent",
        default_cwd: "/tmp/work",
        device_name: "Studio Mac",
        device_color: "blue",
        terminal_proxy: { mode: "custom", url: "http://127.0.0.1:7890", no_proxy: "corp.local" },
      },
    }

    deviceInfoCache.patchFromDeviceInfo(manager, info.device_id, info, "normal")
    expect(deviceInfoCache.get(manager, info.device_id).settings?.terminal_proxy).toEqual({
      mode: "custom",
      url: "http://127.0.0.1:7890",
      no_proxy: "corp.local",
    })

    const updateState: DeviceRemoteUpdateState = {
      supported: true,
      can_auto_install: true,
      status: "downloading",
      current_version: "3.0.0-beta.5",
      latest_version: "3.0.0-beta.6",
      release_notes: "Fixes",
      release_date: "2026-12-13T00:00:00Z",
      progress_percent: 64,
      downloaded_bytes: 64_000_000,
      total_bytes: 100_000_000,
      bytes_per_second: 8_000_000,
      last_checked_at: "2026-12-13T12:00:00Z",
      error: null,
      error_detail: null,
    }
    deviceInfoCache.patchRemoteUpdate(manager, info.device_id, updateState)
    expect(deviceInfoCache.get(manager, info.device_id).remoteUpdate?.progress_percent).toBe(64)
  })
})
