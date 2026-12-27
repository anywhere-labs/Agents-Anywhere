// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/state/account-providers-context", async () => {
  return await import("@/components/mobile-embed/account-providers-context-stub")
})

import {
  HelpLearnMoreLink,
  resetMobileHelpOriginCacheForTests,
} from "@/components/help/help-learn-more-link"
import { setLocale } from "@/components/i18n-provider"
import EmbedProvidersView from "@/components/mobile-embed/embed-providers-view"
import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import { AddAgentDialog } from "@/components/workbench/add-agent-dialog"
import { AgentPluginFacetsPanel } from "@/components/workbench/agent-plugin-facets-panel"
import { AgentSettingsDialog } from "@/components/workbench/agent-settings-dialog"
import { AgentSignInDialog } from "@/components/workbench/agent-sign-in-dialog"
import { DeviceAgents } from "@/components/workbench/device-agents"
import {
  DeviceWebLinkCard,
  resolveDeviceWebUrl,
} from "@/components/workbench/device-web-link-card"
import { EnvEditor, NO_ENV_CHANGES } from "@/components/workbench/env-editor"
import type { PluginSettingField } from "@/lib/generated/agents"
import { createWebKernel, WebKernelInstanceProvider } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  MobileBridge,
  setMobileBridgeActive,
  setMobileBridgeForTests,
} from "@/lib/mobile-embed/bridge"
import { utf8ToBase64 } from "@/lib/mobile-embed/http-adapter"
import {
  canShowAgentSignIn,
  filterAllowedSignInMethods,
  HOST_CAPABILITY_HIDE_MODEL_CREDENTIALS,
  isModelCredentialsRestricted,
  isSignInMethodAllowed,
  useModelCredentialsRestricted,
} from "@/lib/mobile-embed/policy"
import type { BridgeRoute, WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import { MockHostPlugin } from "@/lib/plugins/mock-host-plugin"
import { MobileProvidersScope } from "@/lib/state/account-providers-context"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { AgentEntry, DeviceRecord, SignInMethod } from "@/lib/types/v3"
import type { ListedAgent } from "@/lib/workbench/agents"
import type { DeviceAgentsState } from "@/lib/workbench/use-device-agents"

const ANTI_STEERING_PATTERN =
  /web|desktop|browser|tokens anywhere|top up|api key|billing|purchase|网页|桌面|浏览器|充值|购买/i

const DEVICE_LINK_FORBIDDEN_COPY_PATTERN = /debug|调试|api key|model|模型|top up|充值|tokens/i

function resetDomAndBridges() {
  delete document.documentElement.dataset.aaHideModelCredentials
  delete document.documentElement.dataset.mobileEmbed
  setMobileBridgeActive(false)
  setMobileBridgeForTests(null)
  resetMobileHelpOriginCacheForTests()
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
        const handled =
          options?.onHttp?.(msg.method, msg.path) ?? defaultMobileHttp(msg.method, msg.path)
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
  if (method === "GET" && path === "/auth/config") {
    return {
      status: 200,
      json: {
        auth_mode: "local",
        needs_bootstrap: false,
        registration_open: false,
        oauth_enabled: false,
        oauth_provider_label: null,
        oidc: null,
        web_origin: "https://corp.example.com/aa/api/control/",
        server_time: "2026-12-27T00:00:00Z",
      },
    }
  }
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

function createFakeAgentEntry(overrides?: Partial<AgentEntry>): AgentEntry {
  return {
    id: "claude",
    name: "Claude Code",
    builtin: true,
    command: "claude",
    args: [],
    env_keys: ["ANTHROPIC_API_KEY"],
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
    ...overrides,
  }
}

function createFakeTunnelManager(options?: {
  authStatus?: {
    status: "authenticated" | "unauthenticated" | "unknown"
    can_sign_in: boolean
    can_sign_out: boolean
  }
}): DeviceTunnelManager {
  const auth = options?.authStatus ?? {
    status: "unauthenticated",
    can_sign_in: true,
    can_sign_out: false,
  }
  return {
    getAgentSettings: vi.fn(async () => ({
      command: null,
      detected_command: "/usr/local/bin/claude",
      args: null,
      base_args: ["--acp"],
      supports_args: true,
      env_keys: ["ANTHROPIC_API_KEY"],
      scratch_dirs: [],
      default_scratch_dirs: [],
      proxy: { mode: "system", url: null, no_proxy: null },
    })),
    getAgentAuthStatus: vi.fn(async () => auth),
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

describe("iOS Guideline 3.1.1 policy signals & sign-in method filtering", () => {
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

  it("filters api_key & secret-field methods consistently and prevents pure-api_key dead-end sign-in triggers under restriction", () => {
    const apiKeyMethod: SignInMethod = {
      id: "key",
      name: "API Key",
      kind: "agent",
      authKind: "api_key",
    }
    const secretFieldMethod: SignInMethod = {
      id: "token-form",
      name: "Token Form",
      kind: "agent",
      fields: [{ id: "tok", label: "Token", required: true, input: { type: "text", secret: true } }],
    }
    const cliMethod: SignInMethod = {
      id: "aa:program",
      name: "login",
      kind: "terminal",
    }
    const oauthMethod: SignInMethod = {
      id: "oauth",
      name: "OAuth",
      kind: "agent",
      authKind: "oauth_url",
    }

    expect(isSignInMethodAllowed(apiKeyMethod, false)).toBe(true)
    expect(isSignInMethodAllowed(apiKeyMethod, true)).toBe(false)
    expect(isSignInMethodAllowed(secretFieldMethod, true)).toBe(false)
    expect(isSignInMethodAllowed(cliMethod, true)).toBe(true)
    expect(isSignInMethodAllowed(oauthMethod, true)).toBe(true)

    expect(
      filterAllowedSignInMethods([apiKeyMethod, secretFieldMethod, cliMethod, oauthMethod], true).map((m) => m.id)
    ).toEqual(["aa:program", "oauth"])

    // Pure API-key agent with backend authStatus.can_sign_in === true must NOT expose dead-end button on iOS
    expect(
      canShowAgentSignIn({
        signInMethods: [apiKeyMethod, secretFieldMethod],
        canSignInFromAuthStatus: true,
        supportsModelGateway: true,
        hideModelCredentials: true,
      })
    ).toBe(false)
    // Same pure API-key agent remains enabled on Desktop / Web / Android
    expect(
      canShowAgentSignIn({
        signInMethods: [apiKeyMethod],
        canSignInFromAuthStatus: true,
        supportsModelGateway: true,
        hideModelCredentials: false,
      })
    ).toBe(true)
    // Agent with CLI/OAuth method remains enabled on iOS
    expect(
      canShowAgentSignIn({
        signInMethods: [cliMethod, apiKeyMethod],
        canSignInFromAuthStatus: true,
        supportsModelGateway: true,
        hideModelCredentials: true,
      })
    ).toBe(true)
  })
})

describe("iOS Guideline 3.1.1 UI hiding vs Desktop/Web/Android preservation", () => {
  it("AgentSettingsDialog hides Models tab & Launch EnvEditor, shows neutral authExternalRestricted, and hides dead-end Sign-in for api_key-only agents when restricted", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.usePlugin(MockHostPlugin, { mode: "web" })
    const tunnelManager = createFakeTunnelManager()
    const device = createFakeDevice()
    const entry = createFakeAgentEntry()

    try {
      // 1. Unrestricted (Desktop / Web / Android): Models tab and Launch EnvEditor are visible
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
      fireEvent.click(screen.getByRole("button", { name: "Launch" }))
      expect(await screen.findByText("Environment variables")).toBeTruthy()
      view1.unmount()

      // 2. Restricted (iOS) with CLI agent: Models tab & EnvEditor hidden, Launch command/args & CLI Sign-in preserved
      document.documentElement.dataset.aaHideModelCredentials = "true"
      const view2 = render(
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
      expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy()
      fireEvent.click(screen.getByRole("button", { name: "Launch" }))
      expect(await screen.findByLabelText("Command")).toBeTruthy()
      expect(screen.getByLabelText("Extra arguments")).toBeTruthy()
      expect(screen.queryByText("Environment variables")).toBeNull()
      view2.unmount()

      // 3. Restricted (iOS) with pure api_key agent & unknown authStatus: Sign-in button suppressed, shows neutral authExternalRestricted copy
      const apiOnlyTunnel = createFakeTunnelManager({
        authStatus: { status: "unknown", can_sign_in: true, can_sign_out: false },
      })
      const apiOnlyEntry = createFakeAgentEntry({
        id: "aider",
        name: "Aider",
        sign_in: [{ id: "api-key", name: "API Key", kind: "agent", authKind: "api_key" }],
      })
      render(
        <WebKernelInstanceProvider kernel={kernel}>
          <AgentSettingsDialog
            open
            onOpenChange={() => undefined}
            tunnelManager={apiOnlyTunnel}
            device={device}
            agent={{ id: "aider", name: "Aider" }}
            entry={apiOnlyEntry}
            managed
            onEntry={() => undefined}
            onStopped={() => undefined}
            onRemoved={() => undefined}
          />
        </WebKernelInstanceProvider>
      )
      expect(await screen.findByText("Sign in from a terminal on this computer")).toBeTruthy()
      expect(screen.queryByText(/environment variables/i)).toBeNull()
      expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull()
    } finally {
      await kernel.dispose()
    }
  })

  it("DeviceAgents suppresses Sign-in button on iOS for pure api_key agents even when authStatus.can_sign_in is true, while preserving CLI sign-in", async () => {
    const device = createFakeDevice()
    const apiOnlyEntry = createFakeAgentEntry({
      id: "aider",
      name: "Aider",
      sign_in: [{ id: "api-key", name: "API Key", kind: "agent", authKind: "api_key" }],
    })
    const cliEntry = createFakeAgentEntry({
      id: "codex",
      name: "Codex",
      sign_in: [{ id: "aa:program", name: "login", kind: "terminal" }],
    })
    const entries = [apiOnlyEntry, cliEntry]
    const agents: ListedAgent[] = entries.map((e) => ({
      id: e.id,
      name: e.name,
      installed: true,
      enabled: true,
      running: true,
      count: 0,
      entry: e,
    }))
    const state: DeviceAgentsState = {
      entries,
      managed: true,
      error: null,
      pluginHost: null,
      load: vi.fn(async () => undefined),
      put: vi.fn(),
      drop: vi.fn(),
      entryOf: (id) => entries.find((e) => e.id === id) ?? null,
      search: vi.fn(async () => undefined),
    }
    const tunnelManager = createFakeTunnelManager({
      authStatus: { status: "unauthenticated", can_sign_in: true, can_sign_out: false },
    })

    // 1. Unrestricted (Desktop / Web / Android): both Aider and Codex get auth buttons
    const view1 = render(
      <DeviceAgents
        tunnelManager={tunnelManager}
        device={device}
        online
        state={state}
        agents={agents}
        loading={false}
        refreshing={false}
        onRefresh={() => undefined}
      />
    )
    expect(await screen.findAllByRole("button", { name: "Sign in / Configure" })).toHaveLength(2)
    view1.unmount()

    // 2. Restricted (iOS): only Codex gets the "Sign in" button; Aider (api_key-only) does NOT
    document.documentElement.dataset.aaHideModelCredentials = "true"
    render(
      <DeviceAgents
        tunnelManager={tunnelManager}
        device={device}
        online
        state={state}
        agents={agents}
        loading={false}
        refreshing={false}
        onRefresh={() => undefined}
      />
    )
    const signInButtons = await screen.findAllByRole("button", { name: "Sign in" })
    expect(signInButtons).toHaveLength(1)
  })

  it("EnvEditor and AddAgentDialog hide secret environment variable inputs when restricted while staying visible when unrestricted", () => {
    // 1. Standalone EnvEditor
    const env1 = render(<EnvEditor saved={["FOO"]} draft={NO_ENV_CHANGES} onDraft={() => undefined} />)
    expect(screen.getByText("Environment variables")).toBeTruthy()
    env1.unmount()

    document.documentElement.dataset.aaHideModelCredentials = "true"
    const env2 = render(<EnvEditor saved={["FOO"]} draft={NO_ENV_CHANGES} onDraft={() => undefined} />)
    expect(env2.container.textContent).toBe("")
    env2.unmount()

    // 2. AddAgentDialog unrestricted vs restricted
    delete document.documentElement.dataset.aaHideModelCredentials
    const add1 = render(
      <AddAgentDialog
        open
        onOpenChange={() => undefined}
        tunnelManager={null}
        device={createFakeDevice()}
        onAdded={() => undefined}
      />
    )
    expect(screen.getByText("Environment variables")).toBeTruthy()
    add1.unmount()

    document.documentElement.dataset.aaHideModelCredentials = "true"
    render(
      <AddAgentDialog
        open
        onOpenChange={() => undefined}
        tunnelManager={null}
        device={createFakeDevice()}
        onAdded={() => undefined}
      />
    )
    expect(screen.getByLabelText("Name")).toBeTruthy()
    expect(screen.getByLabelText("Command")).toBeTruthy()
    expect(screen.queryByText("Environment variables")).toBeNull()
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
    const { bridge } = createFakeMobileBridge()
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

  it("HelpLearnMoreLink returns null and skips /auth/config fetches when restricted, while rendering normally when unrestricted", () => {
    const { bridge, httpRequests } = createFakeMobileBridge()
    setMobileBridgeForTests(bridge)

    // Restricted (iOS): hidden completely, zero /auth/config calls
    document.documentElement.dataset.aaHideModelCredentials = "true"
    const restrictedView = render(
      <MobileEmbedProviders>
        <HelpLearnMoreLink href="/help/security#sync-pin" />
      </MobileEmbedProviders>
    )
    expect(restrictedView.container.textContent).toBe("")
    expect(httpRequests).toEqual([])
    restrictedView.unmount()

    // Unrestricted (Web): renders Learn more link
    delete document.documentElement.dataset.aaHideModelCredentials
    setMobileBridgeActive(false)
    setMobileBridgeForTests(null)
    render(<HelpLearnMoreLink href="/help/security#sync-pin" />)
    expect(screen.getByRole("link", { name: "Learn more…" })).toBeTruthy()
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

    // 2. Restricted + syncPin tab: Sync Encryption renders normally with restricted copy, no HelpLearnMoreLink, zero model-gateway requests
    const syncPinView = render(
      <MobileEmbedProviders>
        <EmbedProvidersView route={{ kind: "providers", tab: "syncPin" }} />
      </MobileEmbedProviders>
    )
    expect(syncPinView.container.querySelector('[data-slot="providers-restricted-notice"]')).toBeNull()
    expect(screen.getByText("Sync Encryption (PIN)")).toBeTruthy()
    expect(screen.getByText(/protect your cloud-synced account data and Orches history/i)).toBeTruthy()
    expect(syncPinView.container.textContent).not.toMatch(/Model Gateway|模型网关|Tokens Anywhere/i)
    expect(syncPinView.container.querySelector("[data-help-learn-more]")).toBeNull()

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

  it("AgentPluginFacetsPanel hides type='secret' and secret-named text/string fields when restricted while keeping benign fields and actions", () => {
    const schema: PluginSettingField[] = [
      { key: "verbose_mode", type: "boolean", label: "Verbose Mode", defaultValue: false },
      { key: "endpoint_url", type: "text", label: "Endpoint Label", defaultValue: "prod" },
      { key: "max_tokens", type: "text", label: "Max Tokens", defaultValue: "4096" },
      { key: "api_secret", type: "secret", label: "Plugin API Key" },
      { key: "openai_api_key", type: "text", label: "OpenAI API Key" },
      { key: "auth_token", type: "text", label: "Auth Token" },
      { key: "proxy_password", type: "text", label: "Proxy Password" },
      {
        key: "custom_apikey",
        type: "string" as unknown as "text",
        label: "Legacy String Secret",
      },
    ]

    // Unrestricted: all fields shown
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
    expect(screen.getByLabelText("OpenAI API Key")).toBeTruthy()
    expect(screen.getByLabelText("Auth Token")).toBeTruthy()
    expect(screen.getByLabelText("Proxy Password")).toBeTruthy()
    view1.unmount()

    // Restricted (iOS): secret and secret-named text/string fields hidden; benign fields & actions stay visible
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
    expect(screen.queryByLabelText("OpenAI API Key")).toBeNull()
    expect(screen.queryByLabelText("Auth Token")).toBeNull()
    expect(screen.queryByLabelText("Proxy Password")).toBeNull()
    expect(screen.queryByText("Legacy String Secret")).toBeNull()
    expect(screen.getByText("Verbose Mode")).toBeTruthy()
    expect(screen.getByLabelText("Endpoint Label")).toBeTruthy()
    expect(screen.getByLabelText("Max Tokens")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Check Health" })).toBeTruthy()
  })
})

describe("Open Device in Browser (resolveDeviceWebUrl & DeviceWebLinkCard)", () => {
  it("resolves webOrigin precedence, strips /api/control and /control segments, URL-encodes deviceId, and rejects non-http(s) & Android WebView asset hosts", () => {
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

    expect(
      resolveDeviceWebUrl({
        deviceId: "dev-123",
        serverUrl: "https://selfhosted.example.com/api/controller",
      })
    ).toBe("https://selfhosted.example.com/api/controller/devices/dev-123")

    expect(
      resolveDeviceWebUrl({
        deviceId: "dev/1?x=2#frag",
        webOrigin: "https://alpha.agents-anywhere.com",
      })
    ).toBe("https://alpha.agents-anywhere.com/devices/dev%2F1%3Fx%3D2%23frag")

    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "javascript:alert(1)" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "file:///etc/passwd" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "data:text/html,hi" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "https://appassets.androidplatform.net" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "dev-1", webOrigin: "https://a.com/bad url" })).toBeNull()
    expect(resolveDeviceWebUrl({ deviceId: "   ", webOrigin: "https://a.com" })).toBeNull()
  })

  it("stays hidden on iOS (policy restricted), in regular Web browsers, LAN devices, Shared devices, or when origin is invalid", async () => {
    const kernel = createWebKernel({ mode: "web" })
    await kernel.usePlugin(MockHostPlugin, { mode: "web" })

    try {
      // 1. Regular Web browser (no mobile or desktop bridge)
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

      // 2. iOS (restricted): completely hidden even with explicit webOrigin and makes zero /auth/config calls
      const { bridge: iosBridge, httpRequests: iosHttp } = createFakeMobileBridge()
      setMobileBridgeForTests(iosBridge)
      document.documentElement.dataset.aaHideModelCredentials = "true"
      const iosView = render(
        <MobileEmbedProviders>
          <DeviceWebLinkCard
            deviceId="dev-1"
            isLan={false}
            isShared={false}
            webOrigin="https://alpha.agents-anywhere.com"
          />
        </MobileEmbedProviders>
      )
      expect(iosView.container.textContent).toBe("")
      expect(iosHttp).toEqual([])
      iosView.unmount()
      delete document.documentElement.dataset.aaHideModelCredentials
      setMobileBridgeActive(false)
      setMobileBridgeForTests(null)

      // 3. Unrestricted Android bridge: hidden for LAN, Shared, or invalid origin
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

  it("resolves Android origin via /auth/config (preserving reverse-proxy subpath) and emits nav.open_link, and calls desktopBridge.openExternal on Desktop", async () => {
    // 1. Android Mobile App host without webOrigin prop or mirror route.web_origin -> fetches GET /auth/config
    const { bridge, sent, httpRequests } = createFakeMobileBridge()
    setMobileBridgeForTests(bridge)

    const androidView = render(
      <MobileEmbedProviders>
        <DeviceWebLinkCard deviceId="dev-42" isLan={false} isShared={false} />
      </MobileEmbedProviders>
    )
    const openBtn = await screen.findByRole("button", { name: "Open" })
    expect(androidView.container.textContent).toContain("Open Device in Browser")
    expect(androidView.container.textContent).not.toMatch(DEVICE_LINK_FORBIDDEN_COPY_PATTERN)
    expect(httpRequests.some((r) => r.method === "GET" && r.path === "/auth/config")).toBe(true)

    fireEvent.click(openBtn)
    expect(sent).toContainEqual({
      v: 3,
      type: "nav.open_link",
      url: "https://corp.example.com/aa/devices/dev-42",
    })
    androidView.unmount()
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
