import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

import {
  DEFAULT_DEVICE_COLOR_COUNT,
  DEVICE_COLOR_PALETTE,
  resolveDeviceColor,
} from "@/components/workbench/device-status"
import { settingsSectionFrom } from "@/components/workbench/settings-dialog"
import {
  buildNotificationIconSvg,
  DEVICE_COLOR_HEX,
  resolveNotificationDeviceColorHex,
} from "@/lib/notifications/notification-icon"
import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import {
  clearSessionInterrupted,
  consumeRecentOrchesRunInterrupt,
  consumeRecentSessionInterrupt,
  detectSessionTransition,
  formatDocumentTitleWithBadge,
  isSharedActivitySession,
  markOrchesRunInterrupted,
  markSessionInterrupted,
  resetInterruptedTrackersForTests,
  shouldDeliverClientNotification,
} from "@/lib/notifications/dispatcher"
import { resolveNotificationPrefs } from "@/lib/notifications/prefs"
import { urlBase64ToUint8Array } from "@/lib/notifications/web-push"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("notifications core logic & settings", () => {
  it("resolves sensible defaults and respects explicit notification preference overrides", () => {
    expect(resolveNotificationPrefs(undefined)).toEqual({
      enabled: true,
      onApproval: true,
      onQuestion: true,
      onComplete: true,
      onError: true,
      notifySharedActivity: false,
      sound: true,
      questionSound: false,
      onlyWhenBackground: true,
      webPushEnabled: false,
    })

    expect(
      resolveNotificationPrefs({
        notificationsEnabled: false,
        notifyOnQuestion: false,
        notifySharedActivity: true,
        notifySound: false,
        notifyQuestionSound: true,
        webPushEnabled: true,
      })
    ).toEqual({
      enabled: false,
      onApproval: true,
      onQuestion: false,
      onComplete: true,
      onError: true,
      notifySharedActivity: true,
      sound: false,
      questionSound: true,
      onlyWhenBackground: true,
      webPushEnabled: true,
    })
  })

  it("detects live session state transitions without re-firing on unchanged states", () => {
    expect(detectSessionTransition("running", "waiting")).toBe("approval")
    expect(detectSessionTransition("idle", "waiting")).toBe("approval")
    expect(detectSessionTransition("waiting", "waiting")).toBeNull()

    expect(detectSessionTransition("running", "idle")).toBe("complete")
    expect(detectSessionTransition("waiting", "idle")).toBe("complete")
    expect(detectSessionTransition("idle", "idle")).toBeNull()
    expect(detectSessionTransition(undefined, "idle")).toBeNull()

    expect(detectSessionTransition("running", "error")).toBe("error")
    expect(detectSessionTransition("error", "error")).toBeNull()
  })

  it("applies master toggle, event filters, and background/focused-view suppression cleanly", () => {
    const base = resolveNotificationPrefs(undefined)

    // Suppressed when focused and viewing the exact same conversation (even if onlyWhenBackground is false)
    expect(
      shouldDeliverClientNotification({
        prefs: base,
        kind: "approval",
        isWindowFocused: true,
        isViewingTarget: true,
      })
    ).toBe(false)
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, onlyWhenBackground: false },
        kind: "error",
        isWindowFocused: true,
        isViewingTarget: true,
      })
    ).toBe(false)

    // Viewing a DIFFERENT conversation in foreground honors onlyWhenBackground
    expect(
      shouldDeliverClientNotification({
        prefs: base, // onlyWhenBackground: true
        kind: "approval",
        isWindowFocused: true,
        isViewingTarget: false,
      })
    ).toBe(false)
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, onlyWhenBackground: false },
        kind: "approval",
        isWindowFocused: true,
        isViewingTarget: false,
      })
    ).toBe(true)

    // Delivered when window is unfocused even on same route
    expect(
      shouldDeliverClientNotification({
        prefs: base,
        kind: "complete",
        isWindowFocused: false,
        isViewingTarget: true,
      })
    ).toBe(true)

    // Per-event & master off guards
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, onComplete: false },
        kind: "complete",
        isWindowFocused: false,
        isViewingTarget: false,
      })
    ).toBe(false)
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, onQuestion: false },
        kind: "question",
        isWindowFocused: false,
        isViewingTarget: false,
      })
    ).toBe(false)
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, enabled: false },
        kind: "approval",
        isWindowFocused: false,
        isViewingTarget: false,
      })
    ).toBe(false)

    // Shared & collaborator activity: suppressed by default, delivered once opted in
    expect(
      shouldDeliverClientNotification({
        prefs: base,
        kind: "approval",
        isWindowFocused: false,
        isViewingTarget: false,
        isSharedActivity: true,
      })
    ).toBe(false)
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, notifySharedActivity: true },
        kind: "approval",
        isWindowFocused: false,
        isViewingTarget: false,
        isSharedActivity: true,
      })
    ).toBe(true)
  })

  it("classifies shared devices and collaborator-triggered turns while staying backward compatible with older Connectors", () => {
    // Direction 2: device shared with me
    expect(
      isSharedActivitySession({
        isSharedDevice: true,
        lastActorRole: "owner",
        lastActorUserId: "u_owner",
        currentUserId: "u_me",
      })
    ).toBe(true)

    // Direction 1: collaborator ran a turn on my own device
    expect(
      isSharedActivitySession({
        isSharedDevice: false,
        lastActorRole: "collaborator",
        lastActorUserId: "u_guest",
        currentUserId: "u_owner",
      })
    ).toBe(true)

    // Distinct actor user id on my device also counts as shared activity
    expect(
      isSharedActivitySession({
        isSharedDevice: false,
        lastActorRole: null,
        lastActorUserId: "u_guest",
        currentUserId: "u_owner",
      })
    ).toBe(true)

    // Own turn on own device -> NOT shared activity
    expect(
      isSharedActivitySession({
        isSharedDevice: false,
        lastActorRole: "owner",
        lastActorUserId: "u_owner",
        currentUserId: "u_owner",
      })
    ).toBe(false)

    // Backward compatibility: older Connector omits actor metadata on my own device -> NOT suppressed
    expect(
      isSharedActivitySession({
        isSharedDevice: false,
        lastActorRole: undefined,
        lastActorUserId: undefined,
        currentUserId: "u_owner",
      })
    ).toBe(false)
  })

  it("suppresses completion notifications triggered by manual Stop/Interrupt for Agent sessions and Orches runs", () => {
    resetInterruptedTrackersForTests()
    const baseNow = 1_700_000_000_000

    markSessionInterrupted("dev_1", "claude:s1", baseNow)
    expect(consumeRecentSessionInterrupt("dev_1", "claude:s1", baseNow + 1_200)).toBe(true)
    // Consumed once; a subsequent normal turn completion is not suppressed
    expect(consumeRecentSessionInterrupt("dev_1", "claude:s1", baseNow + 1_500)).toBe(false)

    // Sending a new message clears a pending interrupt guard
    markSessionInterrupted("dev_1", "claude:s2", baseNow)
    clearSessionInterrupted("dev_1", "claude:s2")
    expect(consumeRecentSessionInterrupt("dev_1", "claude:s2", baseNow + 500)).toBe(false)

    // Expired guard does not suppress a much later completion
    markSessionInterrupted("dev_1", "claude:s3", baseNow)
    expect(consumeRecentSessionInterrupt("dev_1", "claude:s3", baseNow + 20_000)).toBe(false)

    // Orches manual stop suppression
    markOrchesRunInterrupted("conv_1", baseNow)
    expect(consumeRecentOrchesRunInterrupt("conv_1", baseNow + 400)).toBe(true)
    expect(consumeRecentOrchesRunInterrupt("conv_1", baseNow + 600)).toBe(false)
  })

  it("maps additive aa/last_actor_role, aa/last_actor_user_id, and aa/last_interrupted_at cleanly", () => {
    const mapped = mapAapSessionSummary(
      {
        id: "claude:s1",
        agent: { id: "claude", title: "Claude Code" },
        title: "Collab session",
        cwd: "/repo",
        status: "idle",
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:01:00Z",
        capabilities: {},
        selections: [],
        commands: [],
        actions: [],
        ext: {
          "aa/last_actor_role": "collaborator",
          "aa/last_actor_user_id": "u_guest",
          "aa/last_interrupted_at": "2026-12-14T00:01:00Z",
        },
      } as never,
      "dev_1"
    )
    expect(mapped.last_actor_role).toBe("collaborator")
    expect(mapped.last_actor_user_id).toBe("u_guest")
    expect(mapped.last_interrupted_at).toBe("2026-12-14T00:01:00Z")

    const legacy = mapAapSessionSummary(
      {
        id: "claude:s2",
        agent: { id: "claude", title: "Claude Code" },
        title: "Legacy session",
        cwd: "/repo",
        status: "idle",
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:01:00Z",
        capabilities: {},
        selections: [],
        commands: [],
        actions: [],
        ext: {},
      } as never,
      "dev_1"
    )
    expect(legacy.last_actor_role).toBeUndefined()
    expect(legacy.last_actor_user_id).toBeUndefined()
    expect(legacy.last_interrupted_at).toBeUndefined()
  })

  it("formats document.title badge prefixes without stacking and caps at 99+", () => {
    expect(formatDocumentTitleWithBadge("Agents Anywhere", 0)).toBe("Agents Anywhere")
    expect(formatDocumentTitleWithBadge("Agents Anywhere", 3)).toBe("(3) Agents Anywhere")
    expect(formatDocumentTitleWithBadge("(3) Agents Anywhere", 5)).toBe("(5) Agents Anywhere")
    expect(formatDocumentTitleWithBadge("(5) Agents Anywhere", 140)).toBe("(99+) Agents Anywhere")
    expect(formatDocumentTitleWithBadge("(99+) Agents Anywhere", 0)).toBe("Agents Anywhere")
  })

  it("decodes unpadded base64url VAPID public keys into Uint8Array", () => {
    const bytes = urlBase64ToUint8Array("SGVsbG8td29ybGRf")
    expect(Buffer.from(bytes).toString("utf8")).toBe("Hello-world_")
  })

  it("routes settings anchors (#notifications, #push, #alerts) to notifications section", () => {
    expect(settingsSectionFrom("#notifications")).toBe("notifications")
    expect(settingsSectionFrom("#push")).toBe("notifications")
    expect(settingsSectionFrom("#alerts")).toBe("notifications")
  })

  it("ships a valid zero-fetch-hijack Service Worker handling push, foreground suppression, and click navigation", async () => {
    const swSource = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8")
    expect(swSource).toContain("zcode: {")
    expect(swSource).toContain("M3 5H10V8H3Z")
    expect(swSource).toContain('if (id.startsWith("zcode") || id === "z-code")')
    const listeners = new Map<string, (event: unknown) => void>()
    const showNotification = vi.fn(async () => undefined)
    const openWindow = vi.fn(async () => undefined)
    const focus = vi.fn(async () => undefined)
    const postMessage = vi.fn()
    let mockClients: Array<{
      url: string
      focused: boolean
      visibilityState: string
      focus: typeof focus
      postMessage: typeof postMessage
    }> = []

    const sandbox = {
      URL,
      self: {
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn)
        },
        skipWaiting: vi.fn(),
        clients: {
          claim: vi.fn(),
          matchAll: vi.fn(async () => mockClients),
          openWindow,
        },
        registration: {
          showNotification,
        },
      },
    }

    vm.runInNewContext(swSource, sandbox)

    expect(listeners.has("install")).toBe(true)
    expect(listeners.has("activate")).toBe(true)
    expect(listeners.has("push")).toBe(true)
    expect(listeners.has("notificationclick")).toBe(true)
    expect(listeners.has("fetch")).toBe(false)

    // 1) Push with no focused tab shows OS notification
    const waitPromises: Promise<unknown>[] = []
    listeners.get("push")!({
      data: {
        json: () => ({
          title: "等待审批 · Fix bug",
          body: "Claude Code · Mac",
          event_type: "approval",
          url: "/sessions/dev_1/claude%3As1",
          tag: "aa-approval-1",
        }),
      },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    })
    await Promise.all(waitPromises.splice(0))
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith(
      "等待审批 · Fix bug",
      expect.objectContaining({
        body: "Claude Code · Mac",
        requireInteraction: true,
        data: expect.objectContaining({ url: "/sessions/dev_1/claude%3As1" }),
      })
    )

    // 2) Push when a focused visible tab is ALREADY on that exact session is suppressed
    mockClients = [
      {
        url: "https://aa.example.test/sessions/dev_1/claude%3As1",
        focused: true,
        visibilityState: "visible",
        focus,
        postMessage,
      },
    ]
    listeners.get("push")!({
      data: {
        json: () => ({
          title: "等待审批 · Fix bug",
          event_type: "approval",
          url: "/sessions/dev_1/claude%3As1",
        }),
      },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    })
    await Promise.all(waitPromises.splice(0))
    expect(showNotification).toHaveBeenCalledTimes(1)

    // 3) Clicking notification focuses existing client and posts safe SPA navigate message
    const close = vi.fn()
    listeners.get("notificationclick")!({
      notification: {
        close,
        data: { url: "/sessions/dev_1/claude%3As1" },
      },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    })
    await Promise.all(waitPromises.splice(0))
    expect(close).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({
      type: "aa-notification-navigate",
      url: "/sessions/dev_1/claude%3As1",
    })

    // 4) Unsafe external URL in notification data is clamped to "/" before openWindow
    mockClients = []
    listeners.get("notificationclick")!({
      notification: {
        close,
        data: { url: "https://evil.example.test/phish" },
      },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    })
    await Promise.all(waitPromises.splice(0))
    expect(openWindow).toHaveBeenCalledWith("/")
  })

  it("builds sidebar-matching Agent + device color notification SVG badges", () => {
    const agySvg = buildNotificationIconSvg({
      agent: "antigravity",
      deviceId: "dev_mac",
      deviceColor: "crimson",
    })
    expect(agySvg).toBeTruthy()
    expect(agySvg).toContain(DEVICE_COLOR_HEX.crimson!)
    expect(agySvg).toContain('viewBox="0 0 308 308"')

    const zcodeSvg = buildNotificationIconSvg({
      agent: "zcode-cli",
      deviceId: "dev_linux",
      deviceColor: "blue",
    })
    expect(zcodeSvg).toContain('viewBox="0 0 24 24"')
    expect(zcodeSvg).toContain("M3 5H10V8H3Z")
    expect(zcodeSvg).toContain("M10 5H14L8 19H4Z")
    expect(zcodeSvg).toContain("M14 19H21V22H14Z")

    const orchesSvg = buildNotificationIconSvg({ isOrches: true })
    expect(orchesSvg).toBeTruthy()
    expect(orchesSvg).toContain('cx="19" cy="5"')
    expect(orchesSvg).not.toContain('cx="96" cy="96"')

    const customAgentSvg = buildNotificationIconSvg({
      agent: "my-custom-bot",
      deviceId: "dev_custom",
    })
    expect(customAgentSvg).toBeTruthy()
    expect(customAgentSvg).toContain(">M</text>")

    // Deterministic device color matches resolveDeviceColor even when customColor is unset.
    const resolved = resolveNotificationDeviceColorHex("dev_abc", null)
    expect(resolved).toBeTruthy()
    expect(Object.keys(DEVICE_COLOR_HEX)).toContain(resolved!.id)

    // Extended palette colors (slots 9-16) resolve cleanly to distinct notification hex badges.
    for (const id of ["teal", "cyan", "sky", "indigo", "purple", "fuchsia", "lime", "yellow"]) {
      const hit = resolveNotificationDeviceColorHex("dev_abc", id)
      expect(hit).toEqual({ id, hex: DEVICE_COLOR_HEX[id] })
    }
    expect(Object.keys(DEVICE_COLOR_HEX)).toHaveLength(16)
  })

  it("matches shared SSOT device palette contract (contracts/aa-v3/device-palette.json)", () => {
    const contractPath = path.resolve(ROOT, "../contracts/aa-v3/device-palette.json")
    const contract = JSON.parse(fs.readFileSync(contractPath, "utf8")) as {
      schema_version: number
      contract: string
      default_fallback_count: number
      swatches: Array<{ id: string; hex: string; primary: boolean }>
      hash_vectors: Array<{ device_id: string; expected_id: string }>
    }
    expect(contract.schema_version).toBe(1)
    expect(contract.contract).toBe("aa-v3/device-palette")
    expect(DEFAULT_DEVICE_COLOR_COUNT).toBe(contract.default_fallback_count)
    expect(DEVICE_COLOR_PALETTE.map((s) => s.id)).toEqual(contract.swatches.map((s) => s.id))
    for (const swatch of contract.swatches) {
      expect(DEVICE_COLOR_HEX[swatch.id]).toBe(swatch.hex)
    }
    expect(Object.keys(DEVICE_COLOR_HEX)).toHaveLength(contract.swatches.length)
    for (const vec of contract.hash_vectors) {
      expect(resolveDeviceColor(vec.device_id, null).id).toBe(vec.expected_id)
    }
  })
})
