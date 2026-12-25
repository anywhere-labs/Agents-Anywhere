import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import { enV3 } from "@/lib/locales/en-v3"

const localIds = new Set<string>()

vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => (zhCNV3 as Record<string, string>)[key] ?? key }),
}))
vi.mock("@/lib/state/workbench-context", () => ({
  useWorkbench: () => ({ isLocalDevice: (id: string) => localIds.has(id) }),
}))

const { LocalDeviceBadge } = await import("@/components/workbench/device-status")

describe("LocalDeviceBadge", () => {
  it("tags the device marked as the Desktop app's own machine", () => {
    const html = renderToStaticMarkup(<LocalDeviceBadge device={{ id: "dev_mac", is_local: true }} />)
    expect(html).toContain("data-local-device-badge")
    expect(html).toContain("本机")
  })

  it("tags the device matching the local connection even without the flag", () => {
    localIds.add("dev_pc")
    try {
      const html = renderToStaticMarkup(<LocalDeviceBadge device={{ id: "dev_pc" }} />)
      expect(html).toContain("本机")
    } finally {
      localIds.clear()
    }
  })

  it("renders nothing for other devices, and for any device in a browser (no local Connector)", () => {
    expect(renderToStaticMarkup(<LocalDeviceBadge device={{ id: "dev_remote", is_local: false }} />)).toBe("")
    expect(renderToStaticMarkup(<LocalDeviceBadge device={{ id: "dev_remote" }} />)).toBe("")
  })

  it("has copy in both languages", () => {
    expect(zhCNV3["devices.localBadge"]).toBe("本机")
    expect(enV3["devices.localBadge"]).toBe("This device")
  })
})
