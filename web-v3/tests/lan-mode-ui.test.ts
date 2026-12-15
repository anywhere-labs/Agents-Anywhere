import { describe, expect, it } from "vitest"

import { DEVICE_COLOR_PALETTE, resolveDeviceColor } from "@/components/workbench/device-status"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import { isLanDevice, isLanRelayedDevice, type DeviceRecord } from "@/lib/types/v3"
import { isRemoteEncryptedDevice } from "@/lib/workbench/tree"

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev_lan_01",
    name: "gpu-workstation",
    color: "sky",
    platform: "linux",
    connector_version: "3.0.0",
    mode_hint: "encrypted",
    presence: "online",
    created_at: "2026-12-15T00:00:00.000Z",
    last_seen_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  }
}

describe("LAN Mode UI helpers & invariants", () => {
  it("identifies direct and jump-relayed LAN devices accurately", () => {
    const cloudDev = makeDevice({ id: "dev_cloud", is_lan: false })
    const directLan = makeDevice({ id: "dev_lan_direct", is_lan: true, lan_endpoint: "100.88.1.9:17420" })
    const relayedLan = makeDevice({
      id: "dev_lan_hop",
      is_lan: true,
      lan_relay_host_id: "dev_mac",
      lan_relay_host_name: "Mac Studio",
    })

    expect(isLanDevice(cloudDev)).toBe(false)
    expect(isLanRelayedDevice(cloudDev)).toBe(false)

    expect(isLanDevice(directLan)).toBe(true)
    expect(isLanRelayedDevice(directLan)).toBe(false)

    expect(isLanDevice(relayedLan)).toBe(true)
    expect(isLanRelayedDevice(relayedLan)).toBe(true)
  })

  it("never classifies LAN peers as unpaired remote cloud encrypted devices", () => {
    const lanPeer = makeDevice({ is_lan: true, mode_hint: "encrypted" })
    expect(
      isRemoteEncryptedDevice(lanPeer, {
        isLocalDevice: () => false,
        hasTrust: false,
      })
    ).toBe(false)

    const cloudEncrypted = makeDevice({ is_lan: false, mode_hint: "encrypted" })
    expect(
      isRemoteEncryptedDevice(cloudEncrypted, {
        isLocalDevice: () => false,
        hasTrust: false,
      })
    ).toBe(true)
  })

  it("provides semantic textClass for every device signature color (used by LAN Wi-Fi icons)", () => {
    expect(DEVICE_COLOR_PALETTE.length).toBeGreaterThanOrEqual(8)
    for (const swatch of DEVICE_COLOR_PALETTE) {
      expect(swatch.dotClass).toMatch(/^bg-/)
      expect(swatch.textClass).toBe(swatch.dotClass.replace(/^bg-/, "text-"))
    }
    const resolved = resolveDeviceColor("dev_lan_01", "emerald")
    expect(resolved.id).toBe("emerald")
    expect(resolved.textClass).toBe(resolved.dotClass.replace(/^bg-/, "text-"))
  })

  it("keeps all lan.* locale keys aligned between zh-CN and en without crypto jargon", () => {
    const zhLanKeys = Object.keys(zhCNV3).filter((k) => k.startsWith("lan.")).sort()
    const enLanKeys = Object.keys(enV3).filter((k) => k.startsWith("lan.")).sort()
    expect(zhLanKeys.length).toBeGreaterThan(50)
    expect(zhLanKeys).toEqual(enLanKeys)

    const forbiddenJargon = /\b(Noise_IK|X25519|mtun_|HMAC-SHA256|mDNS)\b/i
    for (const key of zhLanKeys) {
      const zh = zhCNV3[key as keyof typeof zhCNV3]
      const en = enV3[key as keyof typeof enV3]
      expect(zh, `zh-CN ${key}`).not.toMatch(forbiddenJargon)
      expect(en, `en ${key}`).not.toMatch(forbiddenJargon)
    }
  })
})
