// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/state/account-providers-context", async () => {
  return await import("@/components/mobile-embed/account-providers-context-stub")
})

import { setLocale } from "@/components/i18n-provider"
import EmbedProvidersView from "@/components/mobile-embed/embed-providers-view"
import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import { AgentPluginFacetsPanel } from "@/components/workbench/agent-plugin-facets-panel"
import { AgentSettingsDialog } from "@/components/workbench/agent-settings-dialog"
import { AgentSignInDialog } from "@/components/workbench/agent-sign-in-dialog"
import {
  DeviceWebLinkCard,
  resolveDeviceWebUrl,
} from "@/components/workbench/device-web-link-card"
import { createWebKernel, WebKernelInstanceProvider } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  MobileBridge,
  setMobileBridgeActive,
  setMobileBridgeForTests,
} from "@/lib/mobile-embed/bridge"
import { utf8ToBase64 } from "@/lib/mobile-embed/http-adapter"
import {
  HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS,
  isModelCredentialsRestricted,
  useModelCredentialsRestricted,
} from "@/lib/mobile-embed/policy"
import type { BridgeRoute, WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import { MockHostPlugin } from "@/lib/plugins/mock-host-plugin"
import { MobileProvidersScope } from "@/lib/state/account-providers-context"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"

const ANTI_STEERING_PATTERN =
  /web|desktop|browser|tokens anywhere|top up|api key|billing|purchase|网页|桌面|浏览器|充值|购买/i

const DEVICE_LINK_FORBIDDEN_COPY_PATTERN = /debug|调试|api key|model|模型|top up|充值|tokens/i

function resetDomAndBridges() {
  delete document.documentElement.dataset.aaHideModelCredentials
  delete document.documentElement.dataset.mobileEmbed
  setMobileBridgeActive(false)
  setMobileBridgeForTests(null)
  delete (window as unknown as Record<string, unknown>).aaDesktop
  delete (window as unknown as Record<string, unknown>).aaBridge
}

function createFakeMobileBridge(options?: {
  onHttp?: (method: string, path: string) => { status: number; json: unknown }
}) {
  const sent: WebToNativeMessage[] = []
  const httpRequests: Array<{ method: string; path: string }> = []
  const bridge = new MobileBridge({
    window: null,
    transport: "ios",
    send: (msg) => {
      sent.push(msg)
      if (msg.type === "http.request") {
        httpRequests.push({ method: msg.method, path: msg.path })
        const handled = options?.onHttp?.(msg.method, msg.path) ?? defaultMobileHttp(msg.method, msg.path)
        const bodyB64 = utf8ToBase64(JSON.stringify(handled.json))
        queueMicrotask(() => {
          bridge.receive({
            v: 3,
            type: "http.response",
            req_id: msg.req_id,
            status: handled.status,
            headers: { "content-type": "application/json" },
            body_base64: bodyB64,
          })
        })
      }
    },
  })
  return { bridge, sent, httpRequests }
}

function defaultMobileHttp(method: string, path: string): { status: number; json: unknown } {
  if (method === "GET" && path === "/assistant/encryption") {
    return { status: 200, json: { enabled: false, envelope: null } }
  }
  if (method === "GET" && path === "/assistant/tokens") {
    return {
      status: 200,
      json: {
        connected: false,
        client_id: "aa-client",
      },
    }
  }
  if (method === "GET" && path === "/assistant/tokens/balance") {
    return { status: 200, json: { balance_usd: 12.5 } }
  }
  if (method === "GET" && path === "/providers") {
    return {
      status: 200,
      json: {
        providers: [
          {
            id: "ap_test",
            encrypted: false,
            updated_at: 1_700_000_000_000,
            hash: "h_test",
            device: "web",
            deleted: false,
            name: "Custom Relay",
            base_url: "https://relay.example.com",
            api_format: "openai-completions",
            api_key: "sk-custom-key",
            model: "gpt-5",
            models: ["gpt-5"],
          },
        ],
      },
    }
  }
  return { status: 200, json: {} }
}

function createFakeDevice(): Pick<DeviceRecord, "id" | "mode_hint" | "presence"> {
  return { id: "dev-1", mode_hint: "normal", presence: "online" }
}

function createFakeAgentEntry(): AgentEntry {
  return {
    id: "claude",
    name: "Claude Code",
    builtin: true,
    command: "claude",
    args: [],
    env_keys: [],
    installed: true,
    enabled: true,
    status: "running",
    running: 1,
    busy: 0,
    customized: false,
    cc_switch: { available: true },
    usage: true,
    capabilities: { supports_config: true },
    sign_in: [{ id: "aa:program", name: "claude auth login", kind: "terminal" }],
  }
}

function createFakeTunnelManager(): DeviceTunnelManager {
  return {
    getAgentSettings: vi.fn(async () => ({
      command: null,
      detected_command: "/usr/local/bin/claude",
      args: null,
      base_args: [],
      supports_args: false,
      env_keys: [],
      scratch_dirs: [],
      default_scratch_dirs: [],
      proxy: { mode: "system", url: null, no_proxy: null },
    })),
    getAgentAuthStatus: vi.fn(async () => ({
      status: "unauthenticated",
      can_sign_in: true,
      can_sign_out: false,
    })),
    getAapAgents: vi.fn(async () => [
      {
        id: "claude",
        name: "Claude Code",
        auth: {
          status: "unauthenticated",
          methods: [
            {
              id: "anthropic-api-key",
              label: "Anthropic API Key",
              kind: "api_key",
              fields: [
                {
                  id: "api_key",
                  label: "API Key",
                  required: true,
                  input: { type: "text", secret: true, placeholder: "sk-ant-..." },
                },
              ],
            },
            {
              id: "oauth-login",
              label: "Official OAuth",
              kind: "oauth",
            },
          ],
        },
      },
    ]),
    listAgentConfigs: vi.fn(async () => ({ configs: [] })),
    checkAgentUpdates: vi.fn(async () => []),
    getDeviceInfo: vi.fn(async () => ({})),
  } as unknown as DeviceTunnelManager
}

beforeEach(() => {
  setLocale("en")
  resetDomAndBridges()
})

afterEach(() => {
  cleanup()
  resetDomAndBridges()
})

describe("iOS Guideline 3.1.1 policy signals", () => {
  it("defaults to false outside iOS, reacts synchronously to document-start dataset, and preserves hello capability across chrome.theme updates", async () => {
    expect(isModelCredentialsRestricted()).toBe(false)

    function PolicyProbe() {
      const restricted = useModelCredentialsRestricted()
      return <span data-testid="policy-state">{String(restricted)}</span>
    }

    const { bridge } = createFakeMobileBridge()
    setMobileBridgeActive(true)
    setMobileBridgeForTests(bridge)

    render(<PolicyProbe />)
    expect(screen.getByTestId("policy-state").textContent).toBe("false")

    // Document-start attribute activates restriction immediately
    act(() => {
      document.documentElement.dataset.aaHideModelCredentials = "true"
    })
    await waitFor(() => {
      expect(screen.getByTestId("policy-state").textContent).toBe("true")
    })
    expect(isModelCredentialsRestricted()).toBe(true)

    // Removing dataset falls back to bridge capabilities
    act(() => {
      delete document.documentElement.dataset.aaHideModelCredentials
    })
    await waitFor(() => {
      expect(screen.getByTestId("policy-state").textContent).toBe("false")
    })

    // Runtime `hello` advertises `policy.hide_model_credentials` and survives subsequent `chrome.theme`
    act(() => {
      bridge.receive({
        v: 3,
        type: "hello",
        host: "ios",
        host_capabilities: [
          "nav.open_route",
          "rpc.unary.cancel",
          "http.cancel",
          HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS,
        ],
      })
    })
    expect(screen.getByTestId("policy-state").textContent).toBe("true")

    act(() => {
      bridge.receive({
        v: 3,
        type: "chrome.theme",
        scheme: "dark",
        host_capabilities: ["nav.open_route", "nav.export_context"],
      })
    })
    expect(screen.getByTestId("policy-state").textContent).toBe("true")
  })
})

describe("iOS Guideline 3.1.1 UI hiding vs Desktop/Web/Android preservation", () => {
  it("AgentSettingsDialog hides the Models tab when restricted (even if usage/cc_switch/supports_config are true) and shows it when unrestricted", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.usePlugin(MockHostPlugin, { mode: "web" })
    const tunnelManager = createFakeTunnelManager()
    const device = createFakeDevice()
    const entry = createFakeAgentEntry()

    try {
      // Unrestricted (Desktop / Web / Android): Models tab is visible
      const view1 = render(
        <WebKernelInstanceProvider kernel={kernel}>
          <AgentSettingsDialog
            open
            onOpenChange={() => undefined}
            tunnelManager={tunnelManager}
            device={device}
            agent={{ id: "claude", name: "Claude Code" }}
            entry={entry}
            managed
            onEntry={() => undefined}
            onStopped={() => undefined}
            onRemoved={() => undefined}
          />
        </WebKernelInstanceProvider>
      )
      expect(screen.getByRole("button", { name: "Models & plans" })).toBeTruthy()
      view1.unmount()

      // Restricted (iOS): Models tab is completely removed
      document.documentElement.dataset.aaHideModelCredentials = "true"
      render(
        <WebKernelInstanceProvider kernel={kernel}>
          <AgentSettingsDialog
            open
            onOpenChange={() => undefined}
            tunnelManager={tunnelManager}
            device={device}
            agent={{ id: "claude", name: "Claude Code" }}
            entry={entry}
            managed
            onEntry={() => undefined}
            onStopped={() => undefined}
            onRemoved={() => undefined}
          />
        </WebKernelInstanceProvider>
      )
      expect(screen.queryByRole("button", { name: "Models & plans" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Models" })).toBeNull()
      expect(screen.getByRole("button", { name: "General" })).toBeTruthy()
      expect(screen.getByRole("button", { name: "Launch" })).toBeTruthy()
    } finally {
      await kernel.dispose()
    }
  })

  it("AgentSignInDialog hides Section 2 (Tokens Anywhere / Manage credentials) and api_key methods when restricted, while keeping CLI/OAuth sign-in intact", async () => {
    const tunnelManager = createFakeTunnelManager()
    const device = createFakeDevice()
    const target = {
      id: "claude",
      name: "Claude Code",
      methods: [{ id: "aa:program", name: "claude auth login", kind: "terminal" as const }],
      supportsCredentials: true,
    }

    // Unrestricted: shows Section 2 and Anthropic API Key method
    const { bridge } = createFakeMobileBridge({
      onHttp: (method, path) =>
        method === "GET" && path === "/assistant/tokens"
          ? { status: 200, json: { connected: false, client_id: "aa-client" } }
          : defaultMobileHttp(method, path),
    })
    setMobileBridgeForTests(bridge)
    const view1 = render(
      <MobileEmbedProviders>
        <MobileProvidersScope>
          <AgentSignInDialog
            target={target}
            onClose={() => undefined}
            tunnelManager={tunnelManager}
            device={device}
            onSignedIn={() => undefined}
          />
        </MobileProvidersScope>
      </MobileEmbedProviders>
    )
    expect(await screen.findByText("Sign in with Tokens Anywhere")).toBeTruthy()
    expect(screen.getByText("Model Gateway")).toBeTruthy()
    expect(screen.getByText("Anthropic API Key")).toBeTruthy()
    expect(screen.getByText("Official OAuth")).toBeTruthy()
    view1.unmount()
    setMobileBridgeActive(false)
    setMobileBridgeForTests(null)

    // Restricted (iOS): hides Section 2 and api_key method, doesn't mount TokensConnectDialog, keeps CLI + OAuth
    document.documentElement.dataset.aaHideModelCredentials = "true"
    render(
      <AgentSignInDialog
        target={target}
        onClose={() => undefined}
        tunnelManager={tunnelManager}
        device={device}
        onSignedIn={() => undefined}
      />
    )
    expect(await screen.findByText("Official OAuth")).toBeTruthy()
    expect(screen.queryByText("Sign in with Tokens Anywhere")).toBeNull()
    expect(screen.queryByText("Model Gateway")).toBeNull()
    expect(screen.queryByText("Open Model Gateway")).toBeNull()
    expect(screen.queryByText("Anthropic API Key")).toBeNull()
    expect(screen.getByRole("button", { name: "Open terminal to sign in" })).toBeTruthy()
  })

  it("EmbedProvidersView blocks providers/new-custom/edit with strictly neutral anti-steering-free notice when restricted, preserves syncPin with zero /providers or /assistant/tokens calls, and stays unrestricted elsewhere", async () => {
    const { bridge, sent, httpRequests } = createFakeMobileBridge()
    setMobileBridgeForTests(bridge)

    // 1. Restricted + providers / new-custom / edit tabs
    document.documentElement.dataset.aaHideModelCredentials = "true"
    for (const tab of ["providers", "new-custom", "edit"] as const) {
      const route: BridgeRoute =
        tab === "edit" ? { kind: "providers", tab, path: "ap_test" } : { kind: "providers", tab }
      const view = render(
        <MobileEmbedProviders>
          <EmbedProvidersView route={route} />
        </MobileEmbedProviders>
      )
      const notice = view.container.querySelector('[data-slot="providers-restricted-notice"]')
      expect(notice).not.toBeNull()
      expect(notice?.textContent).toContain("Unavailable on This Device")
      expect(notice?.textContent).not.toMatch(ANTI_STEERING_PATTERN)
      expect(screen.queryByText("Tokens Anywhere")).toBeNull()
      view.unmount()
    }

    // Zero /providers or /assistant/tokens HTTP traffic emitted on restricted tabs
    expect(httpRequests).toEqual([])
    expect(
      sent.some(
        (m) =>
          m.type === "chrome.actions" &&
          m.title === "Unavailable on This Device" &&
          m.actions.length === 0
      )
    ).toBe(true)

    // 2. Restricted + syncPin tab: Sync Encryption renders normally with restricted copy & zero model-gateway requests
    const syncPinView = render(
      <MobileEmbedProviders>
        <EmbedProvidersView route={{ kind: "providers", tab: "syncPin" }} />
      </MobileEmbedProviders>
    )
    expect(syncPinView.container.querySelector('[data-slot="providers-restricted-notice"]')).toBeNull()
    expect(screen.getByText("Sync Encryption (PIN)")).toBeTruthy()
    expect(screen.getByText(/protect your cloud-synced account data and Orches history/i)).toBeTruthy()
    expect(syncPinView.container.textContent).not.toMatch(/Model Gateway|模型网关|Tokens Anywhere/i)

    await waitFor(() => {
      expect(httpRequests.some((r) => r.path === "/assistant/encryption")).toBe(true)
    })
    expect(httpRequests.some((r) => r.path.startsWith("/providers"))).toBe(false)
    expect(httpRequests.some((r) => r.path.startsWith("/assistant/tokens"))).toBe(false)
    syncPinView.unmount()

    // 3. Unrestricted (Android / Web / Desktop): providers tab renders AccountProvidersSettings normally
    delete document.documentElement.dataset.aaHideModelCredentials
    httpRequests.length = 0
    render(
      <MobileEmbedProviders>
        <EmbedProvidersView route={{ kind: "providers", tab: "providers" }} />
      </MobileEmbedProviders>
    )
    await waitFor(() => {
      expect(httpRequests.some((r) => r.path === "/providers")).toBe(true)
      expect(httpRequests.some((r) => r.path === "/assistant/tokens")).toBe(true)
    })
    expect(screen.queryByText("Unavailable on This Device")).toBeNull()
    expect(await screen.findByText("Custom Relay")).toBeTruthy()
  })

  it("AccountProvidersSettings defense-in-depth hides Tokens Anywhere / Top Up / custom forms when restricted", async () => {
    const { bridge, httpRequests } = createFakeMobileBridge()
    setMobileBridgeForTests(bridge)
    document.documentElement.dataset.aaHideModelCredentials = "true"

    const view = render(
      <MobileEmbedProviders>
        <MobileProvidersScope>
          <AccountProvidersSettings />
        </MobileProvidersScope>
      </MobileEmbedProviders>
    )

    const notice = view.container.querySelector('[data-slot="providers-restricted-notice"]')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).not.toMatch(ANTI_STEERING_PATTERN)
    expect(view.container.querySelector('[data-slot="tokens-balance-row"]')).toBeNull()
    expect(screen.queryByText("Top Up")).toBeNull()
    expect(screen.queryByText("Custom Relay")).toBeNull()

    await waitFor(() => {
      expect(httpRequests.some((r) => r.path === "/assistant/encryption")).toBe(true)
    })
    expect(httpRequests.some((r) => r.path === "/assistant/tokens/balance")).toBe(false)
    expect(httpRequests.some((r) => r.path === "/providers")).toBe(false)
  })

  it("AgentPluginFacetsPanel hides type='secret' fields when restricted while keeping boolean/text/select and addon actions, and shows secrets when unrestricted", () => {
    const schema = [
      { key: "verbose_mode", type: "boolean" as const, label: "Verbose Mode", defaultValue: false },
      { key: "endpoint_url", type: "text" as const, label: "Endpoint Label", defaultValue: "prod" },
      { key: "api_secret", type: "secret" as const, label: "Plugin API Key" },
    ]

    // Unrestricted: secret password input is shown
    const view1 = render(
      <AgentPluginFacetsPanel
        agentId="starter-echo"
        device={createFakeDevice()}
        tunnelManager={null}
        online
        settingsSchema={schema}
        configuredSecretKeys={["api_secret"]}
        onSaveSettings={vi.fn(async () => ({ restartRequired: false }))}
        onRefreshStatus={vi.fn(async () => undefined)}
      />
    )
    expect(screen.getByLabelText("Plugin API Key")).toBeTruthy()
    expect(screen.getByText("Verbose Mode")).toBeTruthy()
    view1.unmount()

    // Restricted (iOS): secret field is omitted; non-secret fields & actions stay visible
    document.documentElement.dataset.aaHideModelCredentials = "true"
    render(
      <AgentPluginFacetsPanel
        agentId="starter-echo"
        device={createFakeDevice()}
        tunnelManager={null}
        online
        settingsSchema={schema}
        configuredSecretKeys={["api_secret"]}
        actions={[{ id: "ping", label: "Check Health" }]}
        onSaveSettings={vi.fn(async () => ({ restartRequired: false }))}
        onRefreshStatus={vi.fn(async () => undefined)}
      />
    )
    expect(screen.queryByLabelText("Plugin API Key")).toBeNull()
    expect(screen.queryByText("Plugin API Key")).toBeNull()
    expect(screen.getByText("Verbose Mode")).toBeTruthy()
    expect(screen.getByLabelText("Endpoint Label")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Check Health" })).toBeTruthy()
  })
})

describe("Open Device in Browser (resolveDeviceWebUrl & DeviceWebLinkCard)", () => {
  it("resolves webOrigin precedence, strips /api/control and /control segments, URL-encodes deviceId, and rejects non-http(s) schemes", () => {
    expect(
      resolveDeviceWebUrl({
        deviceId: "dev-123",
        webOrigin: "https://alpha.agents-anywhere.com/",
        serverUrl: "https://api.ignored.example.com/api/control",
      })
    ).toBe("https://alpha.agents-anywhere.com/devices/dev-123")

    expect(
      resolveDeviceWebUrl({
        deviceId: "dev-123",
        serverUrl: "https://selfhosted.example.com/aa/api/control/",
      })
    ).toBe("https://selfhosted.example.com/aa/devices/dev-123")

    expect(
      resolveDeviceWebUrl({
        deviceId: "dev-123",
        serverUrl: "https://selfhosted.example.com/control/",
      })
    ).toBe("https://selfhosted.example.com/devices/dev-123")

    // Must not corrupt paths that merely share a prefix
    expect(
      resolveDeviceWebUrl({
        deviceId: "dev-123",
        serverUrl: "https://selfhosted.example.com/api/controller",
      })
    ).toBe("https://selfhosted.example.com/api/controller/devices/dev-123")

    // URL-encodes special device ID characters
    expect(
      resolveDeviceWebUrl({
        deviceId: "dev/1?x=2#frag",
        webOrigin: "https://alpha.agents-anywhere.com",
      })
    ).toBe("https://alpha.agents-anywhere.com/devices/dev%2F1%3Fx%3D2%23frag")

    // Rejects unsafe schemes, whitespace/control chars, and empty inputs
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "javascript:alert(1)" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "file:///etc/passwd" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "data:text/html,hi" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "https://a.com/bad url" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "   ", webOrigin: "https://a.com" })).toBeNull()
  })

  it("stays hidden in regular Web browsers, LAN devices, Shared devices, or when origin is invalid", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.usePlugin(MockHostPlugin, { mode: "web" })

    try {
      // Regular Web browser (no mobile or desktop bridge)
      const webView = render(
        <WebKernelInstanceProvider kernel={kernel}>
          <DeviceWebLinkCard
            deviceId="dev-1"
            isLan={false}
            isShared={false}
            webOrigin="https://alpha.agents-anywhere.com"
          />
        </WebKernelInstanceProvider>
      )
      expect(webView.container.textContent).toBe("")
      webView.unmount()

      // Inside Mobile App host: hidden for LAN, Shared, or invalid origin
      const { bridge } = createFakeMobileBridge()
      setMobileBridgeForTests(bridge)

      const lanView = render(
        <MobileEmbedProviders>
          <DeviceWebLinkCard
            deviceId="dev-1"
            isLan
            isShared={false}
            webOrigin="https://alpha.agents-anywhere.com"
          />
        </MobileEmbedProviders>
      )
      expect(lanView.container.textContent).toBe("")
      lanView.unmount()

      const sharedView = render(
        <MobileEmbedProviders>
          <DeviceWebLinkCard
            deviceId="dev-1"
            isLan={false}
            isShared
            webOrigin="https://alpha.agents-anywhere.com"
          />
        </MobileEmbedProviders>
      )
      expect(sharedView.container.textContent).toBe("")
      sharedView.unmount()

      const invalidOriginView = render(
        <MobileEmbedProviders>
          <DeviceWebLinkCard
            deviceId="dev-1"
            isLan={false}
            isShared={false}
            webOrigin="javascript:alert(1)"
          />
        </MobileEmbedProviders>
      )
      expect(invalidOriginView.container.textContent).toBe("")
      invalidOriginView.unmount()
    } finally {
      await kernel.dispose()
    }
  })

  it("renders neutral copy in Mobile App host and emits nav.open_link on click, and calls desktopBridge.openExternal in Desktop host", async () => {
    // 1. Mobile App host (iOS / Android)
    const { bridge, sent } = createFakeMobileBridge()
    setMobileBridgeForTests(bridge)

    const mobileView = render(
      <MobileEmbedProviders>
        <DeviceWebLinkCard
          deviceId="dev-42"
          isLan={false}
          isShared={false}
          webOrigin="https://alpha.agents-anywhere.com/api/control"
        />
      </MobileEmbedProviders>
    )
    expect(mobileView.container.textContent).toContain("Open Device in Browser")
    expect(mobileView.container.textContent).not.toMatch(DEVICE_LINK_FORBIDDEN_COPY_PATTERN)

    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    expect(sent).toContainEqual({
      v: 3,
      type: "nav.open_link",
      url: "https://alpha.agents-anywhere.com/devices/dev-42",
    })
    mobileView.unmount()
    setMobileBridgeActive(false)
    setMobileBridgeForTests(null)

    // 2. Desktop App host using activeAccount.serverUrl fallback
    const openExternal = vi.fn(async () => ({ ok: true }))
    ;(window as unknown as Record<string, unknown>).aaDesktop = {
      openExternal,
    }
    const kernel = createWebKernel({ mode: "desktop" })
    await kernel.usePlugin(MockHostPlugin, { mode: "desktop" })
    const fakeWorkbench = {
      activeAccount: { serverUrl: "https://v3.agents-anywhere.com/api/control" },
    } as unknown as WorkbenchContextValue

    try {
      render(
        <WebKernelInstanceProvider kernel={kernel}>
          <WorkbenchContext.Provider value={fakeWorkbench}>
            <DeviceWebLinkCard deviceId="dev-99" isLan={false} isShared={false} />
          </WorkbenchContext.Provider>
        </WebKernelInstanceProvider>
      )
      fireEvent.click(screen.getByRole("button", { name: "Open" }))
      await waitFor(() => {
        expect(openExternal).toHaveBeenCalledWith("https://v3.agents-anywhere.com/devices/dev-99")
      })
    } finally {
      await kernel.dispose()
    }
  })
})
