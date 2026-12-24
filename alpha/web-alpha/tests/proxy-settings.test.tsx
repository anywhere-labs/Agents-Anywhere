import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

import { validateProxyUrlClient } from "../components/workbench/proxy-controls"

const WEB_ROOT = path.resolve(__dirname, "..")

describe("proxy settings UI & validation", () => {
  it("validates HTTP, HTTPS, and SOCKS5 proxy URLs cleanly", () => {
    expect(validateProxyUrlClient("")).toBe("required")
    expect(validateProxyUrlClient("   ")).toBe("required")
    expect(validateProxyUrlClient("127.0.0.1:7890")).toBe("invalid")
    expect(validateProxyUrlClient("ftp://127.0.0.1:21")).toBe("invalid")
    expect(validateProxyUrlClient("http://127.0.0.1:99999")).toBe("invalid")
    expect(validateProxyUrlClient("http://127.0.0.1:7890 bad")).toBe("invalid")

    expect(validateProxyUrlClient("http://127.0.0.1:7890")).toBeNull()
    expect(validateProxyUrlClient("https://proxy.example.com:8443")).toBeNull()
    expect(validateProxyUrlClient("socks5://127.0.0.1:1080")).toBeNull()
    expect(validateProxyUrlClient("socks5h://user:pass@127.0.0.1:1080")).toBeNull()
    expect(validateProxyUrlClient("socks://127.0.0.1:1080")).toBeNull()
  })

  it("mounts DesktopServiceProxyGroup in Desktop General settings and ProxyConfigCard in AgentSettingsDialog", () => {
    const settingsSrc = readFileSync(
      path.join(WEB_ROOT, "components/workbench/settings-dialog.tsx"),
      "utf8"
    )
    const desktopPluginSrc = readFileSync(
      path.join(WEB_ROOT, "lib/plugins/desktop-host-plugin.tsx"),
      "utf8"
    )
    expect(settingsSrc).toContain('<Slot name="settings.general.groups"')
    expect(desktopPluginSrc).toContain("DesktopServiceProxyGroup")

    const desktopProxySrc = readFileSync(
      path.join(WEB_ROOT, "components/desktop/desktop-service-proxy-group.tsx"),
      "utf8"
    )
    expect(desktopProxySrc).toContain("serviceProxyMode")
    expect(desktopProxySrc).toContain("serviceProxyUrl")
    expect(desktopProxySrc).toContain("serviceProxyNoProxy")
    expect(desktopProxySrc).toContain("proxy.serviceTitle")

    const agentSettingsSrc = readFileSync(
      path.join(WEB_ROOT, "components/workbench/agent-settings-dialog.tsx"),
      "utf8"
    )
    expect(agentSettingsSrc).toContain("ProxyConfigCard")
    expect(agentSettingsSrc).toContain("agent.proxyTitle")
    expect(agentSettingsSrc).toContain("subscriptionUsageCache.invalidate")
  })
})
