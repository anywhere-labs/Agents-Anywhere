import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import type { CallOptions, MeshCallRpc, RpcStream } from "meshcall/web"

import { DEVICE_COLOR_PALETTE, resolveDeviceColor } from "@/components/workbench/device-status"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import { createLocalLanRelayRpc, DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { isCloudRelayedLanDevice, isLanDevice, isLanRelayedDevice, type DeviceRecord } from "@/lib/types/v3"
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
    const cloudRelayedLan = makeDevice({
      id: "dev_cloud_hop",
      is_lan: true,
      lan_via_cloud: true,
      lan_relay_host_id: "dev_cloud_mac",
      lan_relay_host_name: "Office Mac",
    })

    expect(isLanDevice(cloudDev)).toBe(false)
    expect(isLanRelayedDevice(cloudDev)).toBe(false)
    expect(isCloudRelayedLanDevice(cloudDev)).toBe(false)

    expect(isLanDevice(directLan)).toBe(true)
    expect(isLanRelayedDevice(directLan)).toBe(false)
    expect(isCloudRelayedLanDevice(directLan)).toBe(false)

    expect(isLanDevice(relayedLan)).toBe(true)
    expect(isLanRelayedDevice(relayedLan)).toBe(true)
    expect(isCloudRelayedLanDevice(relayedLan)).toBe(false)

    expect(isLanDevice(cloudRelayedLan)).toBe(true)
    expect(isLanRelayedDevice(cloudRelayedLan)).toBe(true)
    expect(isCloudRelayedLanDevice(cloudRelayedLan)).toBe(true)
  })

  it("distinguishes direct local LAN peers from cloud-relayed peers in DeviceTunnelManager", () => {
    const mgr = new DeviceTunnelManager("acct_1", null)
    mgr.setLanPeerIds(["peer_direct"])
    mgr.setCloudRelayedPeers([
      [
        "peer_cloud_hop",
        { id: "host_cloud_a", mode_hint: "normal", presence: "online" },
      ],
    ])
    expect(mgr.isLanPeer({ id: "peer_direct", is_lan: true })).toBe(true)
    expect(mgr.isLanPeer({ id: "peer_cloud_hop", is_lan: true, lan_via_cloud: true })).toBe(false)
    expect(mgr.isLanPeer({ id: "peer_cloud_hop", is_lan: true })).toBe(false)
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
    expect(zhCNV3["lan.tab"]).toBe("本地直连")
    expect(zhCNV3["lan.sidebarAddLan"]).toBe("添加本地直连设备")
    expect(zhCNV3["lan.enableLabel"]).toBe("允许局域网连接")
    expect(zhCNV3["lan.remoteAccessTitle"]).toBe("允许远程访问本地直连的设备")

    const forbiddenJargon = /\b(Noise_IK|X25519|mtun_|HMAC-SHA256|mDNS)\b/i
    for (const key of zhLanKeys) {
      const zh = zhCNV3[key as keyof typeof zhCNV3]
      const en = enV3[key as keyof typeof enV3]
      expect(zh, `zh-CN ${key}`).not.toMatch(forbiddenJargon)
      expect(en, `en ${key}`).not.toMatch(forbiddenJargon)
    }
  })

  it("strips inner responseSchema & itemSchema when forwarding via lan_relay_unary and lan_relay_stream", async () => {
    let seenUnaryOpts: CallOptions | undefined
    let seenStreamOpts: CallOptions | undefined
    const fakeLocalMesh: MeshCallRpc = {
      async unary<Request, Response>(_service: string, _method: string, _req: Request, options?: CallOptions) {
        seenUnaryOpts = options
        return { payload: { ok: true } } as unknown as Response
      },
      serverStream<Request, Item>(_service: string, _method: string, _req: Request, options?: CallOptions): RpcStream<Item> {
        seenStreamOpts = options
        let yielded = false
        return {
          trailers: {},
          cancel: async () => {},
          next: async () => {
            if (yielded) return { done: true, value: undefined }
            yielded = true
            return { done: false, value: { payload: { type: "snapshot" } } as unknown as Item }
          },
          [Symbol.asyncIterator]() {
            return this
          },
        }
      },
      async clientStream() {
        throw new Error("unused")
      },
      withOptions() {
        return this
      },
      async close() {},
    }

    const relay = createLocalLanRelayRpc(fakeLocalMesh, "local-dev", "peer-dev")
    const res = await relay.unary<Record<string, unknown>, { ok: boolean }>(
      "aa.v3.Device",
      "info",
      {},
      { instance: "peer-dev", responseSchema: { type: "object", required: ["device_id"] } }
    )
    expect(res).toEqual({ ok: true })
    expect(seenUnaryOpts?.instance).toBe("local-dev")
    expect(seenUnaryOpts?.responseSchema).toBeUndefined()
    expect(seenUnaryOpts?.itemSchema).toBeUndefined()

    const stream = relay.serverStream<Record<string, unknown>, { type: string }>(
      "aa.v3.Device",
      "watch",
      {},
      { instance: "peer-dev", itemSchema: { type: "object", required: ["type"] } }
    )
    const first = await stream.next()
    expect(first.done).toBe(false)
    expect(first.value).toEqual({ type: "snapshot" })
    expect(seenStreamOpts?.instance).toBe("local-dev")
    expect(seenStreamOpts?.itemSchema).toBeUndefined()
  })

  it("keeps DeviceLanSettings structured in 3 tiers with on-demand QR dialog and collapsed advanced network settings", () => {
    const src = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../components/workbench/device-lan-settings.tsx"),
      "utf8"
    )
    const deviceSettingsStart = src.indexOf("export function DeviceLanSettings")
    expect(deviceSettingsStart).toBeGreaterThan(-1)
    const deviceSettingsBody = src.slice(deviceSettingsStart, src.indexOf("export function RemoteHostLanSettings"))

    // Opening Local Direct settings must NOT eagerly mint a 5-minute pairing QR token.
    expect(deviceSettingsBody).not.toContain("createPairingQr")
    expect(src).toContain("function LanPairingQrDialog")

    // Ordering: Enable + Show QR -> Paired Devices -> Remote Access (Relay) -> Collapsed Advanced Network Settings.
    const idxEnable = deviceSettingsBody.indexOf('t("lan.enableLabel")')
    const idxShowQr = deviceSettingsBody.indexOf('t("lan.showQrButton")')
    const idxPaired = deviceSettingsBody.indexOf('t("lan.pairedClientsTitle")')
    const idxRelay = deviceSettingsBody.indexOf('t("lan.remoteAccessTitle")')
    const idxAdvanced = deviceSettingsBody.indexOf('t("lan.advancedTitle")')
    expect(idxEnable).toBeGreaterThan(-1)
    expect(idxShowQr).toBeGreaterThan(idxEnable)
    expect(idxPaired).toBeGreaterThan(idxShowQr)
    expect(idxRelay).toBeGreaterThan(idxPaired)
    expect(idxAdvanced).toBeGreaterThan(idxRelay)

    // Advanced network settings live inside a default-collapsed native <details> disclosure.
    expect(deviceSettingsBody).toContain('<details className="group rounded-2xl bg-card px-4">')
  })
})
