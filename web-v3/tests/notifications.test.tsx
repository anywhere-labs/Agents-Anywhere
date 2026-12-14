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
import {
  detectSessionTransition,
  formatDocumentTitleWithBadge,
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
      onComplete: true,
      onError: true,
      sound: true,
      onlyWhenBackground: true,
      webPushEnabled: false,
    })

    expect(
      resolveNotificationPrefs({
        notificationsEnabled: false,
        notifySound: false,
        webPushEnabled: true,
      })
    ).toEqual({
      enabled: false,
      onApproval: true,
      onComplete: true,
      onError: true,
      sound: false,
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

    // Suppressed when focused and viewing the exact same conversation
    expect(
      shouldDeliverClientNotification({
        prefs: base,
        kind: "approval",
        isWindowFocused: true,
        isViewingTarget: true,
      })
    ).toBe(false)

    // Delivered when focused on a different view
    expect(
      shouldDeliverClientNotification({
        prefs: base,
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

    // Delivered in foreground when onlyWhenBackground is disabled
    expect(
      shouldDeliverClientNotification({
        prefs: { ...base, onlyWhenBackground: false },
        kind: "error",
        isWindowFocused: true,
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
        prefs: { ...base, enabled: false },
        kind: "approval",
        isWindowFocused: false,
        isViewingTarget: false,
      })
    ).toBe(false)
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
