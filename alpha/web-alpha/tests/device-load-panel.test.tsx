import { MeshCallError } from "meshcall/web"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  ALL_INTERFACES,
  DeviceLoadPanel,
  formatBytes,
  formatRate,
  interfaceRates,
  LOAD_HISTORY_LENGTH,
  loadNoticeKey,
  memoryPercent,
  pushLoadHistory,
  resolveInterface,
  volumesToShow,
} from "@/components/workbench/device-load-panel"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import type { DeviceLoadSample } from "@/lib/mesh/device-tunnel"

/** The shape an earlier Connector sends: none of the optional fields. */
function basicSample(cpu: number): DeviceLoadSample {
  return {
    sampled_at: "2026-12-16T00:00:00Z",
    interval_ms: 2000,
    cpu_percent: cpu,
    cpu_cores: [cpu, cpu],
    load_avg: [1, 2, 3],
    memory_total_bytes: 16 * 1024 ** 3,
    memory_used_bytes: 4 * 1024 ** 3,
  }
}

function withNetwork(): DeviceLoadSample {
  return {
    ...basicSample(10),
    network: [
      { id: "en0", name: "Wi-Fi", rx_bytes_per_sec: 1000, tx_bytes_per_sec: 100, is_default: true },
      { id: "en5", name: "Ethernet", rx_bytes_per_sec: 50, tx_bytes_per_sec: 5, is_default: false },
    ],
  }
}

describe("device live load", () => {
  it("keeps a bounded rolling history, newest last", () => {
    let history: DeviceLoadSample[] = []
    for (let i = 0; i < LOAD_HISTORY_LENGTH + 5; i += 1) history = pushLoadHistory(history, basicSample(i))
    expect(history).toHaveLength(LOAD_HISTORY_LENGTH)
    expect(history[0].cpu_percent).toBe(5)
    expect(history.at(-1)?.cpu_percent).toBe(LOAD_HISTORY_LENGTH + 4)
  })

  it("computes memory share and never divides by zero", () => {
    expect(memoryPercent(basicSample(0))).toBe(25)
    expect(memoryPercent({ memory_used_bytes: 1, memory_total_bytes: 0 })).toBe(0)
  })

  it("picks the kept interface, else the default route's, and sums all on request", () => {
    const sample = withNetwork()
    expect(resolveInterface(sample, null)).toBe("en0")
    expect(resolveInterface(sample, "en5")).toBe("en5")
    expect(resolveInterface(sample, "gone0")).toBe("en0")
    expect(resolveInterface(sample, ALL_INTERFACES)).toBe(ALL_INTERFACES)
    expect(resolveInterface(basicSample(1), "en0")).toBeNull()
    expect(interfaceRates(sample, "en5")).toEqual({ down: 50, up: 5 })
    expect(interfaceRates(sample, ALL_INTERFACES)).toEqual({ down: 1050, up: 105 })
    expect(interfaceRates(basicSample(1), "en0")).toEqual({ down: 0, up: 0 })
  })

  it("formats sizes and rates in readable units", () => {
    expect(formatBytes(512 * 1024 ** 2)).toBe("512 MB")
    expect(formatBytes(17.8 * 1024 ** 3)).toBe("17.8 GB")
    expect(formatBytes(1.82 * 1024 ** 4)).toBe("1.82 TB")
    expect(formatRate(950)).toBe("950 B/s")
    expect(formatRate(1.5e6)).toBe("1.5 MB/s")
    expect(formatRate(48e6)).toBe("48 MB/s")
  })

  it("decodes an earlier Connector's sample with none of the optional fields", () => {
    const earlier = basicSample(10)
    expect(earlier.memory_breakdown).toBeUndefined()
    expect(earlier.network).toBeUndefined()
    expect(earlier.gpus).toBeUndefined()
    expect(resolveInterface(earlier, null)).toBeNull()
  })

  it("lists the first volumes in order but never hides a nearly full one", () => {
    const vol = (id: string, used: number) => ({ id, used_bytes: used, total_bytes: 100 })
    const few = [vol("a", 10), vol("b", 20)]
    expect(volumesToShow(few)).toEqual({ shown: few, hidden: 0 })

    const many = [vol("root", 40), vol("b", 20), vol("c", 30), vol("d", 10), vol("full", 95)]
    const { shown, hidden } = volumesToShow(many)
    expect(shown.map((v) => v.id)).toEqual(["root", "b", "full"])
    expect(hidden).toBe(2)
  })

  it("treats an older Connector's method_not_found as unsupported, so the tab asks for an update", () => {
    expect(isMethodNotFound(new MeshCallError("method_not_found", "no such method"))).toBe(true)
    expect(isMethodNotFound(new MeshCallError("unavailable", "offline"))).toBe(false)
    expect(loadNoticeKey({ online: true, unsupported: true, failed: false })).toBe("deviceLoad.unsupported")
  })

  it("picks the notice that replaces the cards, offline first", () => {
    expect(loadNoticeKey({ online: true, unsupported: false, failed: false })).toBeNull()
    expect(loadNoticeKey({ online: false, unsupported: true, failed: true })).toBe("deviceLoad.offline")
    expect(loadNoticeKey({ online: true, unsupported: false, failed: true })).toBe("deviceLoad.unavailable")
    for (const key of ["deviceLoad.offline", "deviceLoad.unsupported", "deviceLoad.unavailable", "device.tabStatus"] as const) {
      expect(enV3[key]).toBeTruthy()
      expect(zhCNV3[key]).toBeTruthy()
    }
  })

  it("renders an offline hint instead of cards while the device is offline", () => {
    const html = renderToStaticMarkup(<DeviceLoadPanel tunnelManager={null} device={null} online={false} active />)
    expect(html).toMatch(/在线后显示实时状态|Live status appears when it/)
    expect(html).not.toContain('data-slot="skeleton"')
  })
})
