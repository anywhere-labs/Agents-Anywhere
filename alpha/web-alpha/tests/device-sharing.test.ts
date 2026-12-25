import { describe, expect, it } from "vitest"

import { mapAapTurnsToMessages } from "@/lib/aap/timeline-adapter"
import { translate } from "@/lib/i18n"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import { isSharedDevice, type DeviceRecord } from "@/lib/types/v3"
import { resolveMessageAuthorLabel } from "@/lib/workbench/authors"
import {
  getDesktopSingleDevice,
  resolveDesktopLocalDeviceId,
} from "@/lib/workbench/desktop-single-device"

function makeDevice(overrides: Partial<DeviceRecord> & { id: string; name: string }): DeviceRecord {
  return {
    presence: "online",
    mode_hint: "normal",
    platform: "macos",
    connector_version: "3.0.0-beta.5",
    created_at: "2026-12-13T00:00:00Z",
    last_seen_at: "2026-12-13T00:00:00Z",
    ...overrides,
  }
}

describe("Device sharing core helpers & UX invariants", () => {
  it("distinguishes shared devices from owned and legacy records", () => {
    expect(isSharedDevice(makeDevice({ id: "d1", name: "My Mac" }))).toBe(false)
    expect(isSharedDevice(makeDevice({ id: "d2", name: "My Mac", ownership: "owned" }))).toBe(false)
    expect(
      isSharedDevice(
        makeDevice({
          id: "d3",
          name: "Alice Mac",
          ownership: "shared",
          owner_display_name: "Alice",
          share_role: "collaborator",
          share_id: "shr_1",
        })
      )
    ).toBe(true)
  })

  it("never collapses Desktop single-device mode for a lone shared device", () => {
    const sharedMac = makeDevice({
      id: "dev-shared",
      name: "Alice Mac",
      ownership: "shared",
      owner_display_name: "Alice",
    })
    const ownedWin = makeDevice({
      id: "dev-owned",
      name: "My Windows",
      ownership: "owned",
      platform: "windows",
    })

    expect(
      getDesktopSingleDevice({ desktopMode: true, devicesLoaded: true, devices: [sharedMac] })
    ).toBeNull()
    expect(
      resolveDesktopLocalDeviceId({ desktopState: null, devices: [sharedMac, ownedWin] })
    ).toBe("dev-owned")
  })

  it("always labels collaborator messages even on the same platform", () => {
    const t = (key: Parameters<typeof translate>[1]) => translate("zh-CN", key)

    // Same user on same platform -> suppressed (null)
    expect(
      resolveMessageAuthorLabel({
        author: "principal:user:u-me",
        authorPlatform: "web",
        authorUserId: "u-me",
        authorName: "Me",
        currentPlatform: "web",
        myUserId: "u-me",
        t,
      })
    ).toBeNull()

    // Different user on same platform -> ALWAYS displays sender name
    expect(
      resolveMessageAuthorLabel({
        author: "principal:share:shr_1/user:u-bob/client:c1",
        authorPlatform: "web",
        authorUserId: "u-bob",
        authorName: "Bob",
        currentPlatform: "web",
        myUserId: "u-me",
        t,
      })
    ).toBe("Bob")

    // Different user without explicit display name -> falls back to 「协作者」
    expect(
      resolveMessageAuthorLabel({
        author: "principal:share:shr_1/user:u-bob/client:c1",
        authorPlatform: "web",
        authorUserId: "u-bob",
        authorName: undefined,
        currentPlatform: "web",
        myUserId: "u-me",
        t,
      })
    ).toBe("协作者")
  })

  it("extracts aa/author_user_id and aa/author_name from AAP timeline turns", () => {
    const messages = mapAapTurnsToMessages(
      [
        {
          id: "turn_1",
          seq: 1,
          status: "completed",
          started_at: "2026-12-13T10:00:00Z",
          items: [
            {
              id: "item_1",
              seq: 1,
              type: "user",
              parts: [{ type: "text", text: "Hello from Bob" }],
              ext: {
                "aa/author_platform": "web",
                "aa/author_label": "Bob",
                "aa/author_user_id": "u-bob",
                "aa/author_name": "Bob",
              },
            },
          ],
        } as unknown as Parameters<typeof mapAapTurnsToMessages>[0][number],
      ],
      {
        session: { id: "sess_1", capabilities: {} },
        slots: [],
      } as unknown as Parameters<typeof mapAapTurnsToMessages>[1]
    )
    expect(messages[0]?.role).toBe("user")
    if (messages[0]?.role === "user") {
      expect(messages[0].author_user_id).toBe("u-bob")
      expect(messages[0].author_name).toBe("Bob")
      expect(messages[0].author_platform).toBe("web")
    }
  })

  it("keeps full zh-CN / en locale parity for all sharing & collaborator SAS keys", () => {
    const shareKeys = Object.keys(enV3).filter(
      (k) =>
        k.startsWith("sharing.") ||
        k.startsWith("devices.shared") ||
        k.startsWith("desktop.sasCollaborator") ||
        k === "device.navSharing" ||
        k === "device.pairedRoleCollaborator" ||
        k === "device.colorLocalHint"
    )
    expect(shareKeys.length).toBeGreaterThanOrEqual(50)
    for (const key of shareKeys) {
      const enVal = enV3[key as keyof typeof enV3]
      const zhVal = zhCNV3[key as keyof typeof zhCNV3]
      expect(typeof enVal).toBe("string")
      expect(typeof zhVal).toBe("string")
      expect(zhVal.trim().length).toBeGreaterThan(0)
      const enVars = [...enVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).toSorted()
      const zhVars = [...zhVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).toSorted()
      expect(zhVars).toEqual(enVars)
    }
  })
})
