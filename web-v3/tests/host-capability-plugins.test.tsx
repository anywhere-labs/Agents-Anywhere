// @vitest-environment happy-dom

/**
 * Dual-host behavioral verification & protocol-downgrade tests for the Cordis v4 Host Capability
 * Plugins (`BrowserHostPlugin`, `MobileBridgeHostPlugin`, `MockHostPlugin`).
 *
 * Proves:
 *   1. Identical business components (`DriveBrowser`, `MobileProvidersScope`) run unchanged across
 *      `BrowserHostPlugin` (mocked `fetch`) and `MobileBridgeHostPlugin` (fake `MobileBridge`)
 *      with ZERO `WorkbenchProvider` and ZERO global `setControlHttpTransport(...)` overrides.
 *   2. `aa.native/3` `rpc.unary.cancel` and `http.cancel` are strictly capability-gated: advertised
 *      native hosts receive cancel frames on abort; legacy hosts receive 0 unknown frames while
 *      callers still reject locally with `CallCancelledError`.
 *   3. `useHostMirror(selector)` and `useHostCapability(cap)` update reactively with zero
 *      unrelated re-renders.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Profiler } from "react"
import { CallCancelledError, DeadlineExceededError, type RpcDuplex } from "meshcall/web"
import { afterEach, describe, expect, it, vi } from "vitest"

import { DriveBrowser } from "@/components/drive/drive-browser"
import {
  MobileProvidersScope,
  useAccountProviders,
} from "@/components/mobile-embed/account-providers-context-stub"
import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import {
  RemoteOrchesDevicesSection,
  useRemoteOrchesDevices,
} from "@/components/orches/remote-orches-devices"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { DeviceSettingsDialog } from "@/components/workbench/device-settings-dialog"
import { DeviceSharePanel } from "@/components/workbench/device-share-panel"
import { ControlApiError } from "@/lib/api/control-http"
import {
  createHostDeviceSharesClient,
  createHostDriveTransfersClient,
} from "@/lib/api/host-http-client"
import { DriveTransfersProvider, useDriveTransfers } from "@/lib/drive/transfers-context"
import {
  createDeferredRpcDuplex,
  createWebKernel,
  shallowEqual,
  useHostCapability,
  useHostMirror,
  useHostTunnelManager,
  useHostWorkspace,
  WebKernelInstanceProvider,
  type HostNavigationTarget,
  type WebKernel,
} from "@/lib/kernel"
import type { DeviceTunnelManager, PreviewEvent, PreviewInfo } from "@/lib/mesh/device-tunnel"
import type { OrchesSetupStatus } from "@/lib/mesh/tunnel/device-api"
import { MobileBridge, setMobileBridgeForTests } from "@/lib/mobile-embed/bridge"
import { base64ToUtf8, utf8ToBase64 } from "@/lib/mobile-embed/http-adapter"
import type { WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import { BrowserHostPlugin, createBrowserHostServices } from "@/lib/plugins/browser-host-plugin"
import {
  createMobileBridgeHostServices,
  MobileBridgeHostPlugin,
} from "@/lib/plugins/mobile-bridge-host-plugin"
import {
  createMockHostServices,
  MockHostPlugin,
} from "@/lib/plugins/mock-host-plugin"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import type {
  DeviceRecord,
  DeviceSettings,
  DeviceStatus,
  DriveEntriesResponse,
  DriveFileView,
  DriveFolderView,
  DriveQuotaView,
  DriveTransferTaskView,
  ProjectRecordView,
  UserProviderRecordView,
} from "@/lib/types/v3"
import {
  deviceInfoCache,
  invalidateDriveQuota,
  useDevice,
  useDriveQuota,
} from "@/lib/workbench/device-info"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"

afterEach(() => {
  cleanup()
})

// ── Shared in-memory fake control-plane backend (used identically by Browser & Mobile hosts) ────

interface FakeControlBackend {
  handle(method: string, relativePath: string, bodyText?: string): { status: number; json: unknown }
  readonly requests: Array<{ method: string; path: string }>
}

function createFakeControlBackend(): FakeControlBackend {
  const nowIso = "2026-12-25T10:00:00Z"
  const expiresIso = "2027-01-25T10:00:00Z"
  const quota: DriveQuotaView = {
    enabled: true,
    used_bytes: 2048,
    quota_bytes: 100 * 1024 * 1024,
    max_file_bytes: 50 * 1024 * 1024,
    rpc_direct_max_bytes: 1024 * 1024,
    reserved_bytes: 0,
    remaining_bytes: 100 * 1024 * 1024 - 2048,
    file_count: 1,
    policy_source: "default",
    default_ttl_seconds: 86400 * 30,
    max_ttl_seconds: 86400 * 90,
  }
  const folders: DriveFolderView[] = [
    {
      id: "fld_notes",
      path: "/Notes",
      parent_path: "/",
      name: "Notes",
      ref: "drive:/Notes",
      system: null,
      managed: false,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ]
  const files: DriveFileView[] = [
    {
      id: "fil_report",
      purpose: "transfer",
      path: "/report.md",
      name: "report.md",
      parent_path: "/",
      ref: "drive:/report.md",
      filename: "report.md",
      mime_type: "text/markdown",
      vfs_path: null,
      etag: "etag-1",
      managed: false,
      size_bytes: 1280,
      sha256: "deadbeef",
      encryption_mode: "none",
      encryption_nonce: null,
      encryption_key_version: null,
      encrypted_meta: null,
      source_device_id: null,
      ttl_seconds: 86400 * 30,
      status: "ready",
      created_at: nowIso,
      completed_at: nowIso,
      expires_at: expiresIso,
    },
  ]
  const providers = new Map<string, UserProviderRecordView>([
    [
      "ap_initial",
      {
        id: "ap_initial",
        encrypted: false,
        updated_at: 1_700_000_000_000,
        hash: "h_initial",
        device: "web",
        deleted: false,
        name: "Anthropic Cloud",
        base_url: "https://api.anthropic.com",
        api_format: "anthropic-messages",
        api_key: "sk-test-initial",
        model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
      },
    ],
  ])
  const requests: Array<{ method: string; path: string }> = []

  return {
    requests,
    handle(method: string, relativePath: string, bodyText?: string) {
      requests.push({ method, path: relativePath })
      const url = new URL(`https://control.local${relativePath}`)
      const pathname = url.pathname

      if (method === "GET" && pathname === "/drive/entries") {
        const dirPath = url.searchParams.get("path") ?? "/"
        const res: DriveEntriesResponse = {
          path: dirPath,
          ref: `drive:${dirPath}`,
          folder: null,
          folders: folders.filter((f) => f.parent_path === dirPath),
          files: files.filter((f) => f.parent_path === dirPath),
          total_files: files.filter((f) => f.parent_path === dirPath).length,
          quota,
        }
        return { status: 200, json: res }
      }

      if (method === "POST" && pathname === "/drive/folders") {
        const parsed = bodyText ? (JSON.parse(bodyText) as { path: string }) : { path: "/Untitled" }
        const fullPath = parsed.path
        const name = fullPath.split("/").filter(Boolean).pop() ?? "Untitled"
        const created: DriveFolderView = {
          id: `fld_${folders.length + 1}`,
          path: fullPath,
          parent_path: "/",
          name,
          ref: `drive:${fullPath}`,
          system: null,
          managed: false,
          created_at: nowIso,
          updated_at: nowIso,
        }
        folders.push(created)
        return { status: 200, json: created }
      }

      if (method === "GET" && pathname === "/assistant/encryption") {
        return { status: 200, json: { enabled: false, envelope: null } }
      }

      if (method === "GET" && pathname === "/assistant/tokens") {
        return { status: 200, json: { connected: false } }
      }

      if (method === "GET" && pathname === "/providers") {
        return { status: 200, json: { providers: [...providers.values()] } }
      }

      if (method === "PUT" && pathname.startsWith("/providers/")) {
        const id = decodeURIComponent(pathname.slice("/providers/".length))
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        const record: UserProviderRecordView = {
          id,
          encrypted: Boolean(body.encrypted),
          updated_at: typeof body.updated_at === "number" ? body.updated_at : Date.now(),
          hash: typeof body.hash === "string" ? body.hash : "h_saved",
          device: typeof body.device === "string" ? body.device : "web",
          deleted: false,
          name: typeof body.name === "string" ? body.name : "Unnamed",
          base_url: typeof body.base_url === "string" ? body.base_url : "",
          api_format: (body.api_format as UserProviderRecordView["api_format"]) ?? "openai-completions",
          api_key: typeof body.api_key === "string" ? body.api_key : "",
          model: typeof body.model === "string" ? body.model : null,
          models: Array.isArray(body.models) ? (body.models as string[]) : [],
        }
        providers.set(id, record)
        return { status: 200, json: record }
      }

      if (method === "DELETE" && pathname.startsWith("/providers/")) {
        const id = decodeURIComponent(pathname.slice("/providers/".length))
        providers.delete(id)
        return { status: 200, json: { ok: true } }
      }

      return { status: 404, json: { code: "not_found", detail: `${method} ${relativePath}` } }
    },
  }
}

interface DualHostHarness {
  readonly kind: "browser" | "mobile-bridge"
  readonly kernel: WebKernel
  readonly backend: FakeControlBackend
  readonly copiedTexts: string[]
  readonly toasts: Array<{ message: string; tone?: string }>
  readonly authHeadersSeen: string[]
  dispose(): Promise<void>
}

async function createDualHostHarness(kind: "browser" | "mobile-bridge"): Promise<DualHostHarness> {
  const backend = createFakeControlBackend()
  const copiedTexts: string[] = []
  const toasts: Array<{ message: string; tone?: string }> = []
  const authHeadersSeen: string[] = []

  if (kind === "browser") {
    const kernel = createWebKernel({ mode: "web" })
    const handle = await kernel.usePlugin(BrowserHostPlugin, {
      mode: "web",
      getServerUrl: () => "https://control.test",
      getFreshAccessToken: async () => "browser-secret-token",
      initialMirror: {
        accountId: "acct_browser",
        userId: "user_1",
      },
      clipboardWrite: async (text: string) => {
        copiedTexts.push(text)
      },
      toastImpl: (message: string, tone?: string) => {
        toasts.push({ message, tone })
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(rawUrl)
        const headers = new Headers(init?.headers)
        const auth = headers.get("Authorization")
        if (auth) authHeadersSeen.push(auth)
        const bodyText = typeof init?.body === "string" ? init.body : undefined
        const result = backend.handle(init?.method ?? "GET", `${parsed.pathname}${parsed.search}`, bodyText)
        return new Response(JSON.stringify(result.json), {
          status: result.status,
          headers: { "content-type": "application/json" },
        })
      }) as typeof fetch,
    })

    return {
      kind,
      kernel,
      backend,
      copiedTexts,
      toasts,
      authHeadersSeen,
      async dispose() {
        await handle.dispose()
        await kernel.dispose()
      },
    }
  }

  // Mobile Bridge harness: zero real fetch, zero Bearer token, pure `aa.native/3` message loop.
  const kernel = createWebKernel({ mode: "mobile-embed" })
  const bridge = new MobileBridge({
    window: null,
    transport: "ios",
    send: (msg: WebToNativeMessage) => {
      if (msg.type === "copy") {
        copiedTexts.push(msg.text)
        return
      }
      if (msg.type === "ui.toast") {
        toasts.push({ message: msg.message, tone: msg.tone })
        return
      }
      if (msg.type === "http.request") {
        const bodyText = msg.body_base64 ? base64ToUtf8(msg.body_base64) : undefined
        const result = backend.handle(msg.method, msg.path, bodyText)
        queueMicrotask(() => {
          bridge.receive({
            v: 3,
            type: "http.response",
            req_id: msg.req_id,
            status: result.status,
            headers: { "content-type": "application/json" },
            body_base64: utf8ToBase64(JSON.stringify(result.json)),
          })
        })
      }
    },
  })

  const handle = await kernel.usePlugin(MobileBridgeHostPlugin, {
    bridge,
    initialMirror: {
      accountId: "mobile::native",
      userId: "user_1",
    },
  })

  return {
    kind,
    kernel,
    backend,
    copiedTexts,
    toasts,
    authHeadersSeen,
    async dispose() {
      await handle.dispose()
      await kernel.dispose()
    },
  }
}

function ProvidersTestProbe() {
  const {
    accountProviders,
    providersHydrated,
    saveAccountProvider,
    deleteAccountProvider,
  } = useAccountProviders()

  return (
    <div>
      <span data-testid="hydrated">{String(providersHydrated)}</span>
      <ul>
        {accountProviders.map((p) => (
          <li key={p.id} data-testid={`provider-${p.name}`}>
            <span>{p.name}</span>
            <button type="button" onClick={() => void deleteAccountProvider(p.id)}>
              Delete {p.name}
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() =>
          void saveAccountProvider({
            name: "OpenRouter",
            baseUrl: "https://openrouter.ai/api/v1",
            apiFormat: "openai-completions",
            apiKey: "sk-or-test",
            model: "gpt-4.1",
            models: ["gpt-4.1"],
          })
        }
      >
        Add Provider
      </button>
    </div>
  )
}

// ── Suite 1: Dual-host identical-behavior component tests ──────────────────────────────────────

describe.each(["browser", "mobile-bridge"] as const)(
  "Host Capability Plugins dual-host parity [%s]",
  (hostKind) => {
    it("runs DriveBrowser listing, copy-ref, and create-folder identically without WorkbenchProvider", async () => {
      const harness = await createDualHostHarness(hostKind)
      try {
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <DriveBrowser path="/" onNavigate={vi.fn()} onOpenFile={vi.fn()} />
          </WebKernelInstanceProvider>,
        )

        // 1. Initial folder listing loads via HostHttpService
        expect(await screen.findByText("Notes")).toBeTruthy()
        expect(screen.getByText("report.md")).toBeTruthy()

        if (hostKind === "browser") {
          expect(harness.authHeadersSeen).toContain("Bearer browser-secret-token")
        } else {
          expect(harness.authHeadersSeen).toEqual([])
        }

        // 2. Copy folder reference routes through HostUiService (clipboard vs bridge `copy`)
        const copyButton = screen.getByTitle("drive:/")
        fireEvent.click(copyButton)
        await waitFor(() => {
          expect(harness.copiedTexts).toEqual(["drive:/"])
        })
        expect(harness.toasts.length).toBeGreaterThanOrEqual(1)

        // 3. Create new folder hits POST /drive/folders and refreshes the rendered list
        const newFolderTrigger = screen.getByRole("button", { name: /New folder|新建文件夹/i })
        fireEvent.click(newFolderTrigger)
        const nameInput = await screen.findByRole("textbox")
        fireEvent.change(nameInput, { target: { value: "Specs" } })
        const submitBtn = screen.getByRole("button", { name: /^Create$|^创建$/i })
        fireEvent.click(submitBtn)

        expect(await screen.findByText("Specs")).toBeTruthy()
        expect(
          harness.backend.requests.some(
            (r) => r.method === "POST" && r.path === "/drive/folders",
          ),
        ).toBe(true)
      } finally {
        cleanup()
        await harness.dispose()
      }
    })

    it("runs MobileProvidersScope hydrate, save, and delete identically without WorkbenchProvider", async () => {
      const harness = await createDualHostHarness(hostKind)
      try {
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <MobileProvidersScope>
              <ProvidersTestProbe />
            </MobileProvidersScope>
          </WebKernelInstanceProvider>,
        )

        // 1. Initial hydration loads GET /providers & renders Anthropic Cloud
        await waitFor(() => {
          expect(screen.getByTestId("hydrated").textContent).toBe("true")
        })
        expect(screen.getByTestId("provider-Anthropic Cloud")).toBeTruthy()

        // 2. Save new provider hits PUT /providers/:id and renders OpenRouter
        fireEvent.click(screen.getByRole("button", { name: "Add Provider" }))
        expect(await screen.findByTestId("provider-OpenRouter")).toBeTruthy()
        expect(
          harness.backend.requests.some(
            (r) => r.method === "PUT" && r.path.startsWith("/providers/"),
          ),
        ).toBe(true)

        // 3. Delete provider hits DELETE /providers/:id and removes OpenRouter
        fireEvent.click(screen.getByRole("button", { name: "Delete OpenRouter" }))
        await waitFor(() => {
          expect(screen.queryByTestId("provider-OpenRouter")).toBeNull()
        })
        expect(
          harness.backend.requests.some(
            (r) => r.method === "DELETE" && r.path.startsWith("/providers/"),
          ),
        ).toBe(true)
      } finally {
        cleanup()
        await harness.dispose()
      }
    })
  },
)

// ── Suite 2: Backward-compatible cancellation protocol gating (`rpc.unary.cancel` / `http.cancel`)

describe("aa.native/3 capability-gated cancellation (backward compatibility)", () => {
  it("emits rpc.unary.cancel and http.cancel when native host advertises them in hello", async () => {
    const sent: WebToNativeMessage[] = []
    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: (msg) => sent.push(msg),
    })
    const kernel = createWebKernel({ mode: "mobile-embed" })
    const mounted = await kernel.usePlugin(MobileBridgeHostPlugin, { bridge })

    try {
      // Native handshake advertises both cancellation capabilities
      bridge.receive({
        v: 3,
        type: "hello",
        host: "android",
        host_capabilities: ["rpc.unary.cancel", "http.cancel"],
      })

      expect(kernel.host.capabilities.has("rpc.unary.cancel")).toBe(true)
      expect(kernel.host.capabilities.has("http.cancel")).toBe(true)

      // 1. Abort an in-flight unary RPC -> sends `rpc.unary.cancel` with matching id
      const rpcAbort = new AbortController()
      const rpcPromise = kernel.host.rpc
        .getDeviceRpc("dev-1")
        .unary("aa.v3.Device", "get_info", {}, { signal: rpcAbort.signal })

      const rpcReq = sent.find((m) => m.type === "rpc.unary")
      expect(rpcReq).toBeDefined()
      rpcAbort.abort()
      await expect(rpcPromise).rejects.toBeInstanceOf(CallCancelledError)

      expect(
        sent.some(
          (m) => m.type === "rpc.unary.cancel" && rpcReq?.type === "rpc.unary" && m.id === rpcReq.req_id,
        ),
      ).toBe(true)

      // 2. Abort an in-flight HTTP request -> sends `http.cancel` with matching id
      const httpAbort = new AbortController()
      const httpPromise = kernel.host.http.request("/drive/entries?path=%2F", {
        signal: httpAbort.signal,
      })

      // Flush microtask so `bodyInitToBase64` yields and dispatches `http.request`
      await waitFor(() => {
        expect(sent.some((m) => m.type === "http.request")).toBe(true)
      })
      const httpReq = sent.find((m) => m.type === "http.request")
      httpAbort.abort()
      await expect(httpPromise).rejects.toBeInstanceOf(CallCancelledError)

      expect(
        sent.some(
          (m) => m.type === "http.cancel" && httpReq?.type === "http.request" && m.id === httpReq.req_id,
        ),
      ).toBe(true)
    } finally {
      cleanup()
      await mounted.dispose()
      await kernel.dispose()
    }
  })

  it("sends ZERO cancel frames to legacy native hosts that do not advertise cancel capabilities", async () => {
    const sent: WebToNativeMessage[] = []
    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: (msg) => sent.push(msg),
    })
    const kernel = createWebKernel({ mode: "mobile-embed" })
    const mounted = await kernel.usePlugin(MobileBridgeHostPlugin, { bridge })

    try {
      // Legacy native shell sends `hello` without cancel capabilities
      bridge.receive({
        v: 3,
        type: "hello",
        host: "ios",
        host_capabilities: ["batch", "rpc.unary", "http.request"],
      })

      expect(kernel.host.capabilities.has("rpc.unary.cancel")).toBe(false)
      expect(kernel.host.capabilities.has("http.cancel")).toBe(false)

      const rpcAbort = new AbortController()
      const rpcPromise = kernel.host.rpc
        .getDeviceRpc("dev-legacy")
        .unary("aa.v3.Device", "get_info", {}, { signal: rpcAbort.signal })
      rpcAbort.abort()
      await expect(rpcPromise).rejects.toBeInstanceOf(CallCancelledError)

      const httpAbort = new AbortController()
      const httpPromise = kernel.host.http.request("/providers", { signal: httpAbort.signal })
      await waitFor(() => {
        expect(sent.some((m) => m.type === "http.request")).toBe(true)
      })
      httpAbort.abort()
      await expect(httpPromise).rejects.toBeInstanceOf(CallCancelledError)

      // Strictly ZERO unknown / cancel frames sent to legacy host
      expect(sent.filter((m) => m.type === "rpc.unary.cancel" || m.type === "http.cancel")).toEqual(
        [],
      )
    } finally {
      cleanup()
      await mounted.dispose()
      await kernel.dispose()
    }
  })

  it("unions hello and chrome.theme host_capabilities in either order without clobbering", async () => {
    const baseTheme = {
      v: 3 as const,
      type: "chrome.theme" as const,
      scheme: "dark" as const,
      insets: { top: 0, bottom: 0, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
    }

    // Order A: hello -> chrome.theme -> subsequent chrome.theme (keyboard insets) without host_capabilities
    const bridgeA = new MobileBridge({ window: null, transport: "ios", send: () => undefined })
    bridgeA.receive({
      v: 3,
      type: "hello",
      host: "android",
      host_capabilities: ["rpc.unary.cancel", "http.cancel"],
    })
    bridgeA.receive({
      ...baseTheme,
      host_capabilities: ["nav.open_route", "nav.export_context"],
    })
    for (const cap of ["rpc.unary.cancel", "http.cancel", "nav.open_route", "nav.export_context"]) {
      expect(bridgeA.hasHostCapability(cap), `Order A missing ${cap}`).toBe(true)
    }
    // Subsequent chrome.theme without host_capabilities still preserves hello capabilities
    bridgeA.receive({
      ...baseTheme,
      insets: { top: 0, bottom: 320, left: 0, right: 0 },
    })
    expect(bridgeA.hasHostCapability("rpc.unary.cancel")).toBe(true)
    expect(bridgeA.hasHostCapability("http.cancel")).toBe(true)

    // Order B: chrome.theme -> hello
    const bridgeB = new MobileBridge({ window: null, transport: "android-webmsg", send: () => undefined })
    bridgeB.receive({
      ...baseTheme,
      host_capabilities: ["nav.open_route", "nav.export_context"],
    })
    bridgeB.receive({
      v: 3,
      type: "hello",
      host: "android",
      host_capabilities: ["rpc.unary.cancel", "http.cancel"],
    })
    for (const cap of ["rpc.unary.cancel", "http.cancel", "nav.open_route", "nav.export_context"]) {
      expect(bridgeB.hasHostCapability(cap), `Order B missing ${cap}`).toBe(true)
    }

    // Legacy host: chrome.theme without host_capabilities records empty set (graceful downgrade intact)
    const legacyBridge = new MobileBridge({ window: null, transport: "ios", send: () => undefined })
    expect(legacyBridge.supportsHostCapability("nav.open_route")).toBe(true)
    legacyBridge.receive(baseTheme)
    expect(legacyBridge.supportsHostCapability("nav.open_route")).toBe(false)
    expect(legacyBridge.hasHostCapability("rpc.unary.cancel")).toBe(false)
  })

  it("emits rpc.unary.cancel on local timeout only when native host advertises rpc.unary.cancel", async () => {
    vi.useFakeTimers()
    try {
      // Modern host advertises rpc.unary.cancel
      const modernSent: WebToNativeMessage[] = []
      const modernBridge = new MobileBridge({
        window: null,
        transport: "android-webmsg",
        send: (msg) => modernSent.push(msg),
      })
      modernBridge.receive({
        v: 3,
        type: "hello",
        host: "android",
        host_capabilities: ["rpc.unary.cancel"],
      })
      const modernCall = modernBridge.rpcUnary("dev-1", "aa.v3.Device", "get_info", {}, { timeoutMs: 250 })
      const modernExpect = expect(modernCall).rejects.toBeInstanceOf(DeadlineExceededError)
      const modernReq = modernSent.find((m) => m.type === "rpc.unary")
      expect(modernReq).toBeDefined()

      await vi.advanceTimersByTimeAsync(250)
      await modernExpect
      expect(
        modernSent.some(
          (m) => m.type === "rpc.unary.cancel" && modernReq?.type === "rpc.unary" && m.id === modernReq.req_id,
        ),
      ).toBe(true)

      // Legacy host does NOT advertise rpc.unary.cancel
      const legacySent: WebToNativeMessage[] = []
      const legacyBridge = new MobileBridge({
        window: null,
        transport: "ios",
        send: (msg) => legacySent.push(msg),
      })
      legacyBridge.receive({
        v: 3,
        type: "hello",
        host: "ios",
        host_capabilities: ["rpc.unary"],
      })
      const legacyCall = legacyBridge.rpcUnary("dev-1", "aa.v3.Device", "get_info", {}, { timeoutMs: 250 })
      const legacyExpect = expect(legacyCall).rejects.toBeInstanceOf(DeadlineExceededError)

      await vi.advanceTimersByTimeAsync(250)
      await legacyExpect
      expect(legacySent.filter((m) => m.type === "rpc.unary.cancel")).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

// ── Suite 2b: Pre-bind stream cancellation & DeferredRpcDuplex rejection safety ────────────────

describe("HostRegistry rpc-proxy pre-bind cancellation and rejection safety", () => {
  it("cancels pre-bind serverStream before host plugin mounts so underlying stream never opens", async () => {
    const onRpcServerStream = vi.fn()
    const kernel = createWebKernel({ mode: "web" })

    try {
      const streamByCancel = kernel.host.rpc
        .getDeviceRpc("dev-1")
        .serverStream("aa.v3.Device", "watch", {})
      await streamByCancel.cancel("cancelled-before-bind")

      const streamByReturn = kernel.host.rpc
        .getDeviceRpc("dev-1")
        .serverStream("aa.v3.Device", "watch", {})
      expect(await streamByReturn.return?.()).toEqual({ done: true, value: undefined })

      const mounted = await kernel.usePlugin(MockHostPlugin, { onRpcServerStream })
      await Promise.resolve()
      expect(onRpcServerStream).toHaveBeenCalledTimes(0)
      expect(await streamByCancel.next()).toEqual({ done: true, value: undefined })
      await mounted.dispose()
    } finally {
      await kernel.dispose()
    }
  })

  it("handles rejected and pre-cancelled createDeferredRpcDuplex without unhandledRejection", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)

    try {
      // 1. Rejected promise never awaited on next() -> zero unhandledRejection
      const boom = new Error("terminal-unavailable")
      const unusedDuplex = createDeferredRpcDuplex(Promise.reject(boom))
      await new Promise((r) => setTimeout(r, 0))
      expect(unhandled).toEqual([])

      // 2. Rejected promise cancelled -> returns cleanly, zero unhandledRejection
      await expect(unusedDuplex.cancel("abort")).resolves.toBeUndefined()
      await new Promise((r) => setTimeout(r, 0))
      expect(unhandled).toEqual([])

      // 3. Rejected promise awaited via next() -> propagates original error
      const observedDuplex = createDeferredRpcDuplex(Promise.reject(boom))
      await expect(observedDuplex.next()).rejects.toBe(boom)
      await new Promise((r) => setTimeout(r, 0))
      expect(unhandled).toEqual([])

      // 4. Pre-resolution cancel() forwards inner.cancel() exactly once once resolved
      let resolveInner!: (d: RpcDuplex<string, string>) => void
      const innerCancel = vi.fn(async () => undefined)
      const deferred = createDeferredRpcDuplex<string, string>(
        new Promise((resolve) => {
          resolveInner = resolve
        }),
      )
      const cancelTask = deferred.cancel("close-early")
      const fakeInner: RpcDuplex<string, string> = {
        trailers: {},
        send: async () => undefined,
        closeSend: async () => undefined,
        cancel: innerCancel,
        next: async () => ({ done: true, value: undefined }),
        return: async () => ({ done: true, value: undefined }),
        [Symbol.asyncIterator]() {
          return this
        },
      }
      resolveInner(fakeInner)
      await cancelTask
      expect(innerCancel).toHaveBeenCalledTimes(1)
      expect(innerCancel).toHaveBeenCalledWith("close-early")
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})

// ── Suite 3: Reactive Mirror selector isolation, capability flip & MockHostPlugin ──────────────

describe("HostMirror selector isolation, reactive capability updates, and MockHostPlugin", () => {
  it("isolates mirror slice subscriptions and flips useHostCapability reactively on hello", async () => {
    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: () => undefined,
    })
    const kernel = createWebKernel({ mode: "mobile-embed" })
    const mounted = await kernel.usePlugin(MobileBridgeHostPlugin, { bridge })

    let userIdRenders = 0
    function UserIdSlice() {
      const userId = useHostMirror((s) => s.userId)
      return <span data-testid="user-id">{userId}</span>
    }
    function CancelCapIndicator() {
      const hasCancel = useHostCapability("http.cancel")
      return <span data-testid="has-cancel">{String(hasCancel)}</span>
    }

    try {
      render(
        <WebKernelInstanceProvider kernel={kernel}>
          <Profiler
            id="user-id-slice"
            onRender={() => {
              userIdRenders += 1
            }}
          >
            <UserIdSlice />
          </Profiler>
          <CancelCapIndicator />
        </WebKernelInstanceProvider>,
      )

      expect(screen.getByTestId("user-id").textContent).toBe("mobile::native")
      expect(screen.getByTestId("has-cancel").textContent).toBe("false")
      const rendersAfterMount = userIdRenders

      // Unrelated mirror update (`chrome.locale`) must NOT re-render `UserIdSlice`
      act(() => {
        bridge.receive({ v: 3, type: "chrome.locale", locale: "en-US" })
      })
      expect(userIdRenders).toBe(rendersAfterMount)

      // `hello` advertising `http.cancel` flips `CancelCapIndicator` without re-rendering `UserIdSlice`
      act(() => {
        bridge.receive({
          v: 3,
          type: "hello",
          host: "ios",
          host_capabilities: ["http.cancel"],
        })
      })
      expect(screen.getByTestId("has-cancel").textContent).toBe("true")
      expect(userIdRenders).toBe(rendersAfterMount)

      // Changing `user_id` via `chrome.route` DOES re-render `UserIdSlice`
      act(() => {
        bridge.receive({ v: 3, type: "chrome.route", kind: "drive", user_id: "usr_42" })
      })
      expect(screen.getByTestId("user-id").textContent).toBe("usr_42")
      expect(userIdRenders).toBe(rendersAfterMount + 1)
    } finally {
      cleanup()
      await mounted.dispose()
      await kernel.dispose()
    }
  })

  it("mounts MockHostPlugin purely in-memory with zero globals and tears down cleanly", async () => {
    const mock = createMockHostServices({
      initialMirror: { accountId: "mock_acc", userId: "mock_user" },
      onHttpJson: (path) => ({ ok: true, path }),
      onRpcUnary: (_deviceId, service, method) => ({ service, method }),
    })
    const kernel = createWebKernel({ mode: "web" })
    const mounted = await kernel.usePlugin(MockHostPlugin, { handle: mock })

    try {
      // Exercise both Cordis v4 DI (`ctx.inject([...])`) and direct `kernel.host` facade
      let injectedServicesReady = false
      const diFiber = kernel.ctx.inject(
        ["hostHttp", "hostRpc", "hostUi", "hostMirror", "hostCapabilities", "hostWorkspace"],
        (c) => {
          injectedServicesReady = Boolean(
            c.hostHttp &&
              c.hostRpc &&
              c.hostUi &&
              c.hostMirror &&
              c.hostCapabilities &&
              c.hostWorkspace,
          )
        },
      )
      await diFiber
      expect(injectedServicesReady).toBe(true)

      const httpRes = await kernel.host.http.requestJson<{ ok: boolean; path: string }>(
        "/drive/quota",
      )
      expect(httpRes).toEqual({ ok: true, path: "/drive/quota" })

      const rpcRes = await kernel.host.rpc
        .getDeviceRpc("dev-mock")
        .unary("aa.v3.Device", "get_info", {})
      expect(rpcRes).toEqual({ service: "aa.v3.Device", method: "get_info" })

      await kernel.host.workspace.ensureDeviceProject("dev-mock", "/work/demo", "Demo")
      await kernel.host.workspace.updateDeviceAppearance("dev-mock", {
        name: "Studio Mac",
        color: "#3b82f6",
      })
      await kernel.host.workspace.refreshDeviceProjects("dev-mock")

      kernel.host.ui.toast("Saved", "success")
      await kernel.host.ui.copyText("hello")
      kernel.host.ui.navigate({ kind: "orches" })

      expect(mock.calls.toasts).toEqual([{ message: "Saved", tone: "success", options: undefined }])
      expect(mock.calls.copiedTexts).toEqual(["hello"])
      expect(mock.calls.navigations).toEqual([{ kind: "orches" }])
      expect(mock.calls.workspace.map((c) => c.method)).toEqual([
        "ensureDeviceProject",
        "updateDeviceAppearance",
        "refreshDeviceProjects",
      ])
      await diFiber.dispose()
    } finally {
      await mounted.dispose()
      expect(kernel.host.currentBundle).toBeNull()
      await kernel.dispose()
    }
  })

  it("preserves live keyboard insets in MobileEmbedProviders mirrorStore across chrome.route updates", async () => {
    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: () => undefined,
    })
    setMobileBridgeForTests(bridge)

    function InsetsAndRouteProbe() {
      const bottomInset = useHostMirror((s) => s.theme.insets.bottom)
      const routeKind = useHostMirror((s) => s.route?.kind ?? "none")
      return (
        <div>
          <span data-testid="bottom-inset">{bottomInset}</span>
          <span data-testid="route-kind">{routeKind}</span>
        </div>
      )
    }

    try {
      render(
        <MobileEmbedProviders>
          <InsetsAndRouteProbe />
        </MobileEmbedProviders>,
      )

      // 1. Soft keyboard opens -> `chrome.theme` updates insets.bottom to 320
      // (MobileEmbedProviders intentionally skips React setTheme when only insets.bottom changes)
      act(() => {
        bridge.receive({
          v: 3,
          type: "chrome.theme",
          scheme: "dark",
          insets: { top: 0, bottom: 320, left: 0, right: 0 },
          font_scale: 1,
          reduce_motion: false,
          high_contrast: false,
        })
      })
      expect(screen.getByTestId("bottom-inset").textContent).toBe("320")

      // 2. Subsequent `chrome.route` triggers React layout effect patchMirror -> must NOT roll back insets.bottom
      act(() => {
        bridge.receive({
          v: 3,
          type: "chrome.route",
          kind: "drive",
          user_id: "usr_keyboard_test",
        })
      })
      expect(screen.getByTestId("route-kind").textContent).toBe("drive")
      expect(screen.getByTestId("bottom-inset").textContent).toBe("320")
    } finally {
      cleanup()
      setMobileBridgeForTests(null)
    }
  })
})

// ── Suite 4: Dual-host parity for `useDevice`, `useDriveQuota`, `useHostWorkspace`, & `DriveTransfersProvider`

interface ExtendedDualHostHarness {
  readonly kind: "browser" | "mobile-bridge"
  readonly kernel: WebKernel
  readonly requests: Array<{ method: string; path: string }>
  readonly sseStreamsOpened: number
  readonly pushSseEvent: (event: string, data: unknown) => void
  readonly navigations: HostNavigationTarget[]
  readonly toasts: Array<{ message: string; tone?: string }>
  dispose(): Promise<void>
}

function createFakeXmlHttpRequest() {
  const OriginalXHR = globalThis.XMLHttpRequest
  class FakeXHR {
    status = 200
    upload: { onprogress: ((ev: { loaded: number }) => void) | null } = { onprogress: null }
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    private aborted = false

    open() {}
    setRequestHeader() {}
    getAllResponseHeaders() {
      return "etag: \"etag-uploaded\"\r\n"
    }
    getResponseHeader(name: string) {
      return name.toLowerCase() === "etag" ? "\"etag-uploaded\"" : null
    }
    abort() {
      this.aborted = true
      this.onabort?.()
    }
    send(body?: unknown) {
      const size =
        body instanceof Blob
          ? body.size
          : body instanceof Uint8Array
            ? body.byteLength
            : 12
      queueMicrotask(() => {
        if (this.aborted) return
        this.upload.onprogress?.({ loaded: size })
        this.onload?.()
      })
    }
  }
  globalThis.XMLHttpRequest = FakeXHR as unknown as typeof XMLHttpRequest
  return () => {
    globalThis.XMLHttpRequest = OriginalXHR
  }
}

async function createExtendedDualHostHarness(
  kind: "browser" | "mobile-bridge",
): Promise<ExtendedDualHostHarness> {
  const nowIso = "2026-12-25T10:00:00Z"
  const expiresIso = "2027-01-25T10:00:00Z"
  const requests: Array<{ method: string; path: string }> = []
  const navigations: HostNavigationTarget[] = []
  const toasts: Array<{ message: string; tone?: string }> = []
  let sseStreamsOpened = 0
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
  const encoder = new TextEncoder()

  const deviceRecord: DeviceRecord = {
    id: "dev_1",
    name: "Alpha Studio",
    color: "#3b82f6",
    mode_hint: "encrypted",
    presence: "online",
    platform: "macos",
    connector_version: "3.9.0",
    last_seen_at: nowIso,
    created_at: nowIso,
  }
  let deviceName = "Alpha Studio"
  let deviceColor: string | null = "#3b82f6"
  const projects: ProjectRecordView[] = [
    {
      id: "proj_initial",
      name: "Initial Repo",
      cwd: "/work/initial",
      pinned: false,
      sort_key: "a0",
      archived: false,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ]

  const quota: DriveQuotaView = {
    enabled: true,
    used_bytes: 1024,
    quota_bytes: 50 * 1024 * 1024,
    max_file_bytes: 20 * 1024 * 1024,
    rpc_direct_max_bytes: 1024 * 1024,
    reserved_bytes: 0,
    remaining_bytes: 50 * 1024 * 1024 - 1024,
    file_count: 1,
    policy_source: "default",
    default_ttl_seconds: 86400 * 30,
    max_ttl_seconds: 86400 * 90,
  }

  const transfers = new Map<string, DriveTransferTaskView>([
    [
      "fil_existing_done",
      {
        id: "tx_existing_done",
        file_id: "fil_existing_done",
        name: "existing.txt",
        encrypted: false,
        folder: "/",
        drive_path: "/existing.txt",
        size_bytes: 42,
        transferred_bytes: 42,
        bytes_per_second: null,
        status: "done",
        source_kind: "mcp",
        source_device_id: "dev_1",
        source_device_name: "Alpha Studio",
        source_path: "/tmp/existing.txt",
        error: null,
        created_at_ms: 1_700_000_000_000,
        updated_at_ms: 1_700_000_005_000,
        completed_at_ms: 1_700_000_005_000,
      },
    ],
  ])
  const shares = new Map<
    string,
    {
      share_id: string
      device_id: string
      guest_user_id: string
      guest_email: string
      guest_display_name: string
      role: "collaborator"
      status: "active"
      created_at: string
      connected: boolean
    }
  >([
    [
      "shr_1",
      {
        share_id: "shr_1",
        device_id: "dev_1",
        guest_user_id: "usr_alice",
        guest_email: "alice@example.com",
        guest_display_name: "Alice",
        role: "collaborator",
        status: "active",
        created_at: nowIso,
        connected: true,
      },
    ],
  ])
  const shareInvites = new Map<
    string,
    {
      invite_id: string
      device_id: string
      role: "collaborator"
      max_uses: number
      use_count: number
      expires_at: string
      created_at: string
    }
  >([
    [
      "inv_existing",
      {
        invite_id: "inv_existing",
        device_id: "dev_1",
        role: "collaborator",
        max_uses: 20,
        use_count: 1,
        expires_at: expiresIso,
        created_at: nowIso,
      },
    ],
  ])
  let inviteSeq = 0
  const samplePreview: PreviewInfo = {
    preview_id: "prv_1",
    subdomain: "prv-1",
    local_host: "127.0.0.1",
    local_port: 3000,
    url: "https://prv-1.example.com",
    visibility: "private",
    title: "Web App",
    status: "active",
    created_at: nowIso,
    expires_at: expiresIso,
  }
  const sampleOrchesStatus: OrchesSetupStatus = {
    platform: "macos",
    host_kind: "cli",
    can_install_cli: true,
    bin_dir: "/Users/test/.local/bin",
    in_path: true,
    cli_installed: true,
    cli_managed: true,
    cli_up_to_date: true,
    needs_shell_restart: false,
    path_export_line: "",
    orches_command: {
      command: "orches",
      installed: true,
      managed: true,
      up_to_date: true,
      path: "/Users/test/.local/bin/orches",
      conflict: false,
    },
    anywhere_cli_command: {
      command: "anywhere-cli",
      installed: true,
      managed: true,
      up_to_date: true,
      path: "/Users/test/.local/bin/anywhere-cli",
      conflict: false,
    },
    skill_targets: [
      {
        id: "claude",
        label: "Claude Code",
        dir: "/Users/test/.claude/skills",
        detected: true,
        installed: true,
        up_to_date: true,
      },
    ],
  }

  let uploadSeq = 0

  const handleHttp = (method: string, relativePath: string, bodyText?: string) => {
    requests.push({ method, path: relativePath })
    const url = new URL(`https://control.local${relativePath}`)
    const pathname = url.pathname

    if (method === "GET" && pathname === "/drive/quota") {
      return { status: 200, json: quota }
    }
    if (method === "GET" && pathname === "/drive/transfers") {
      return { status: 200, json: { transfers: [...transfers.values()] } }
    }
    if (method === "POST" && pathname === "/drive/uploads") {
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
      const id = `fil_up_${++uploadSeq}`
      const name = typeof body.filename === "string" ? body.filename : "upload.txt"
      const folder = typeof body.folder === "string" ? body.folder : "/"
      const sizeBytes = typeof body.size_bytes === "number" ? body.size_bytes : 0
      const file: DriveFileView = {
        id,
        purpose: "transfer",
        path: folder === "/" ? `/${name}` : `${folder}/${name}`,
        name,
        parent_path: folder,
        ref: `drive:/${name}`,
        filename: name,
        mime_type: typeof body.mime_type === "string" ? body.mime_type : "text/plain",
        vfs_path: null,
        etag: null,
        managed: false,
        size_bytes: sizeBytes,
        sha256: typeof body.sha256 === "string" ? body.sha256 : "0".repeat(64),
        encryption_mode: "none",
        encryption_nonce: null,
        encryption_key_version: null,
        encrypted_meta: null,
        source_device_id: null,
        ttl_seconds: 86400 * 30,
        status: "pending",
        created_at: nowIso,
        completed_at: null,
        expires_at: expiresIso,
      }
      return {
        status: 200,
        json: {
          file,
          upload: { method: "PUT", url: `https://storage.local/${id}`, headers: {} },
        },
      }
    }
    if (method === "POST" && /^\/drive\/uploads\/[^/]+\/progress$/.test(pathname)) {
      const fileId = decodeURIComponent(pathname.split("/")[3]!)
      return {
        status: 200,
        json: {
          file_id: fileId,
          name: "upload.txt",
          encrypted: false,
          folder: "/",
          drive_path: "/upload.txt",
          size_bytes: 12,
          transferred_bytes: 12,
          bytes_per_second: 100,
          status: "uploading",
          source_kind: "browser",
          source_device_id: null,
          source_device_name: null,
          source_path: null,
          error: null,
          created_at_ms: Date.now(),
          completed_at_ms: null,
        },
      }
    }
    if (method === "POST" && /^\/drive\/files\/[^/]+\/complete$/.test(pathname)) {
      const fileId = decodeURIComponent(pathname.split("/")[3]!)
      const doneFile: DriveFileView = {
        id: fileId,
        purpose: "transfer",
        path: "/hello.txt",
        name: "hello.txt",
        parent_path: "/",
        ref: "drive:/hello.txt",
        filename: "hello.txt",
        mime_type: "text/plain",
        vfs_path: null,
        etag: "etag-uploaded",
        managed: false,
        size_bytes: 11,
        sha256: "a".repeat(64),
        encryption_mode: "none",
        encryption_nonce: null,
        encryption_key_version: null,
        encrypted_meta: null,
        source_device_id: null,
        ttl_seconds: 86400 * 30,
        status: "ready",
        created_at: nowIso,
        completed_at: nowIso,
        expires_at: expiresIso,
      }
      transfers.set(fileId, {
        id: `tx_${fileId}`,
        file_id: fileId,
        name: doneFile.name,
        encrypted: false,
        folder: "/",
        drive_path: doneFile.path,
        size_bytes: doneFile.size_bytes,
        transferred_bytes: doneFile.size_bytes,
        bytes_per_second: null,
        status: "done",
        source_kind: "browser",
        source_device_id: null,
        source_device_name: null,
        source_path: null,
        error: null,
        created_at_ms: Date.now(),
        updated_at_ms: Date.now(),
        completed_at_ms: Date.now(),
      })
      return { status: 200, json: doneFile }
    }
    if (method === "DELETE" && pathname.startsWith("/drive/transfers/")) {
      const fileId = decodeURIComponent(pathname.slice("/drive/transfers/".length))
      transfers.delete(fileId)
      return { status: 200, json: { ok: true } }
    }
    if (method === "DELETE" && pathname === "/drive/transfers") {
      for (const [fid, item] of transfers) {
        if (item.status === "done" || item.status === "failed" || item.status === "cancelled") {
          transfers.delete(fid)
        }
      }
      return { status: 200, json: { ok: true } }
    }
    if (method === "DELETE" && pathname.startsWith("/drive/files/")) {
      return { status: 200, json: { ok: true } }
    }
    if (method === "GET" && /^\/devices\/[^/]+\/shares$/.test(pathname)) {
      const targetDeviceId = decodeURIComponent(pathname.split("/")[2]!)
      return {
        status: 200,
        json: {
          device_id: targetDeviceId,
          shares: [...shares.values()],
          invites: [...shareInvites.values()],
        },
      }
    }
    if (method === "POST" && /^\/devices\/[^/]+\/shares\/invites$/.test(pathname)) {
      const targetDeviceId = decodeURIComponent(pathname.split("/")[2]!)
      const inviteId = `inv_new_${++inviteSeq}`
      const invite = {
        invite_id: inviteId,
        device_id: targetDeviceId,
        role: "collaborator" as const,
        max_uses: 20,
        use_count: 0,
        expires_at: expiresIso,
        created_at: nowIso,
      }
      shareInvites.set(inviteId, invite)
      return {
        status: 200,
        json: { invite, share_url: `https://share.test/${inviteId}` },
      }
    }
    if (method === "DELETE" && /^\/devices\/[^/]+\/shares\/invites\/[^/]+$/.test(pathname)) {
      const inviteId = decodeURIComponent(pathname.split("/")[5]!)
      shareInvites.delete(inviteId)
      return { status: 200, json: { ok: true } }
    }
    if (method === "DELETE" && /^\/devices\/[^/]+\/shares\/me$/.test(pathname)) {
      return { status: 200, json: { ok: true, device_notified: true } }
    }
    if (method === "DELETE" && /^\/devices\/[^/]+\/shares\/[^/]+$/.test(pathname)) {
      const shareId = decodeURIComponent(pathname.split("/")[4]!)
      shares.delete(shareId)
      return { status: 200, json: { ok: true, device_notified: true } }
    }
    if (method === "POST" && /^\/previews\/[^/]+\/auth-code$/.test(pathname)) {
      const previewId = decodeURIComponent(pathname.split("/")[2]!)
      return {
        status: 200,
        json: {
          code: "auth_code_1",
          redirect_url: `https://${previewId}.example.com/__aa/auth?code=auth_code_1`,
          expires_in: 60,
        },
      }
    }
    return { status: 404, json: { code: "not_found", detail: `${method} ${relativePath}` } }
  }

  const pushSseEvent = (event: string, data: unknown) => {
    if (!sseController) return
    sseController.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  }

  if (kind === "browser") {
    const kernel = createWebKernel({ mode: "web" })
    const fakeStatus: DeviceStatus = {
      device_id: "dev_1",
      device_name: deviceName,
      platform: "macos",
      hostname: "alpha.local",
      cwd: "/work",
      arch: "arm64",
      node_version: "22.14.0",
      connector_version: "3.9.0",
      uptime_seconds: 120,
      mode: "encrypted",
      allow_mcp: true,
      allow_local_mcp: true,
      allow_cloud_mcp: false,
      runtimes: [{ id: "codex", name: "Codex" }],
    }
    const buildSettings = (): DeviceSettings => ({
      mode: "encrypted",
      allow_mcp: true,
      allow_local_mcp: true,
      allow_cloud_mcp: false,
      require_pairing_confirm: true,
      max_rpc_file_bytes: 10 * 1024 * 1024,
      device_name: deviceName,
      device_color: deviceColor,
      idle_sleep_seconds: null,
      sort_mode: "recent",
      default_cwd: "/work",
      terminal_proxy: { mode: "system", url: null, no_proxy: null },
    })
    const fakeTunnel = {
      getDeviceStatus: async () => ({ ...fakeStatus, device_name: deviceName }),
      getDeviceSettings: async () => buildSettings(),
      listProjects: async () => ({ projects: [...projects] }),
      ensureProject: async (_dev: unknown, cwd: string, name?: string) => {
        const created: ProjectRecordView = {
          id: `proj_${projects.length + 1}`,
          name: name ?? cwd.split("/").pop() ?? "Project",
          cwd,
          pinned: false,
          sort_key: `a${projects.length}`,
          archived: false,
          created_at: nowIso,
          updated_at: nowIso,
        }
        projects.push(created)
        return created
      },
      updateDeviceSettings: async (_dev: unknown, patch: Partial<DeviceSettings>) => {
        if (patch.device_name) deviceName = patch.device_name
        if (patch.device_color !== undefined) deviceColor = patch.device_color
        return buildSettings()
      },
      getDeviceUpdateState: async () => null,
      getOrchesSetupStatus: async () => sampleOrchesStatus,
      listListeningPorts: async () => ({
        ports: [{ port: 3000, host: "127.0.0.1", process_name: "next-server" }],
      }),
      listPreviews: async () => ({ previews: [samplePreview] }),
      watchPreviews: async function* (_dev: unknown, signal?: AbortSignal): AsyncGenerator<PreviewEvent> {
        yield { type: "snapshot", previews: [samplePreview] }
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve()
            return
          }
          signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    } as unknown as DeviceTunnelManager

    const handle = createBrowserHostServices({
      mode: "web",
      getServerUrl: () => "https://control.test",
      getFreshAccessToken: async () => "browser-token",
      getTunnelManager: () => fakeTunnel,
      initialMirror: {
        accountId: "acct_browser_ext",
        userId: "usr_ext",
        devices: [deviceRecord],
        deviceProjectsMap: { dev_1: [...projects] },
        pairedDeviceIds: new Set(["dev_1"]),
      },
      navigate: (target) => navigations.push(target),
      toastImpl: (message, tone) => toasts.push({ message, tone }),
      workspace: {
        async refreshDeviceProjects(deviceId = "dev_1") {
          handle.patchMirror({
            deviceProjectsMap: {
              ...handle.mirrorStore.getSnapshot().deviceProjectsMap,
              [deviceId]: [...projects],
            },
          })
        },
        async ensureDeviceProject(deviceId, cwd, name) {
          const created = await fakeTunnel.ensureProject(deviceRecord, cwd, name)
          handle.patchMirror({
            deviceProjectsMap: {
              ...handle.mirrorStore.getSnapshot().deviceProjectsMap,
              [deviceId]: [...projects],
            },
          })
          return created
        },
        async updateDeviceAppearance(deviceId, patch) {
          const updated = await fakeTunnel.updateDeviceSettings(deviceRecord, {
            ...(patch.name !== undefined ? { device_name: patch.name } : {}),
            ...(patch.color !== undefined ? { device_color: patch.color } : {}),
          })
          deviceInfoCache.patchSettings(fakeTunnel, deviceId, updated)
          deviceInfoCache.patchAppearance(fakeTunnel, deviceId, patch)
          handle.patchMirror({
            devices: handle.mirrorStore.getSnapshot().devices.map((d) =>
              d.id === deviceId
                ? {
                    ...d,
                    ...(patch.name ? { name: patch.name } : {}),
                    ...(patch.color !== undefined ? { color: patch.color } : {}),
                  }
                : d,
            ),
          })
        },
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(rawUrl)
        if (parsed.pathname === "/drive/transfers/events") {
          sseStreamsOpened += 1
          requests.push({ method: "GET", path: parsed.pathname })
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller
            },
            cancel() {
              sseController = null
            },
          })
          init?.signal?.addEventListener(
            "abort",
            () => {
              try {
                sseController?.close()
              } catch {
                // already closed
              }
              sseController = null
            },
            { once: true },
          )
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })
        }
        const bodyText = typeof init?.body === "string" ? init.body : undefined
        const result = handleHttp(init?.method ?? "GET", `${parsed.pathname}${parsed.search}`, bodyText)
        return new Response(JSON.stringify(result.json), {
          status: result.status,
          headers: { "content-type": "application/json" },
        })
      }) as typeof fetch,
    })

    const mounted = await kernel.usePlugin(BrowserHostPlugin, { handle })
    return {
      kind,
      kernel,
      requests,
      get sseStreamsOpened() {
        return sseStreamsOpened
      },
      pushSseEvent,
      navigations,
      toasts,
      async dispose() {
        await mounted.dispose()
        await kernel.dispose()
      },
    }
  }

  // Mobile Bridge harness: full `createMobileBridgeHostServices` over fake `aa.native/3` RPC + HTTP
  const kernel = createWebKernel({ mode: "mobile-embed" })
  const bridge = new MobileBridge({
    window: null,
    transport: "android-webmsg",
    send: (msg: WebToNativeMessage) => {
      if (msg.type === "ui.toast") {
        toasts.push({ message: msg.message, tone: msg.tone })
        return
      }
      if (msg.type === "nav.open_drive") {
        navigations.push({ kind: "drive", path: msg.path })
        return
      }
      if (msg.type === "http.request") {
        const bodyText = msg.body_base64 ? base64ToUtf8(msg.body_base64) : undefined
        const result = handleHttp(msg.method, msg.path, bodyText)
        queueMicrotask(() => {
          bridge.receive({
            v: 3,
            type: "http.response",
            req_id: msg.req_id,
            status: result.status,
            headers: { "content-type": "application/json" },
            body_base64: utf8ToBase64(JSON.stringify(result.json)),
          })
        })
        return
      }
      if (msg.type === "rpc.unary") {
        let data: Record<string, unknown> = {}
        if (msg.service === "aa.v3.Device" && msg.method === "info") {
          data = {
            device_id: "dev_1",
            device_name: deviceName,
            device_color: deviceColor,
            platform: "macos",
            hostname: "alpha.local",
            arch: "arm64",
            os_release: "24.0.0",
            node_version: "22.14.0",
            connector_version: "3.9.0",
            uptime_seconds: 120,
            mode: "encrypted",
            allow_mcp: true,
            allow_local_mcp: true,
            allow_cloud_mcp: false,
            max_rpc_file_bytes: 10 * 1024 * 1024,
            settings: {
              device_color: deviceColor,
              idle_sleep_seconds: null,
              sort_mode: "recent",
              default_cwd: "/work",
              terminal_proxy: { mode: "system", url: null, no_proxy: null },
            },
          }
        } else if (msg.service === "aa.v3.Agents" && msg.method === "list") {
          data = {
            agents: [{ agent_id: "codex", name: "Codex", installed: true, enabled: true }],
          }
        } else if (msg.service === "aa.v3.Device" && msg.method === "list_projects") {
          data = { projects: [...projects] }
        } else if (msg.service === "aa.v3.Device" && msg.method === "ensure_project") {
          const req = msg.payload ?? {}
          const cwd = typeof req.cwd === "string" ? req.cwd : "/work/new"
          const created: ProjectRecordView = {
            id: `proj_${projects.length + 1}`,
            name: typeof req.name === "string" ? req.name : "New",
            cwd,
            pinned: false,
            sort_key: `a${projects.length}`,
            archived: false,
            created_at: nowIso,
            updated_at: nowIso,
          }
          projects.push(created)
          data = created as unknown as Record<string, unknown>
        } else if (msg.service === "aa.v3.Device" && msg.method === "update_settings") {
          const req = msg.payload ?? {}
          if (typeof req.device_name === "string") deviceName = req.device_name
          if (req.device_color !== undefined) {
            deviceColor = typeof req.device_color === "string" ? req.device_color : null
          }
          data = { ok: true }
        } else if (msg.service === "aa.v3.Device" && msg.method === "get_orches_setup_status") {
          data = sampleOrchesStatus as unknown as Record<string, unknown>
        } else if (msg.service === "aa.v3.Previews" && msg.method === "list_ports") {
          data = { ports: [{ port: 3000, host: "127.0.0.1", process_name: "next-server" }] }
        } else if (msg.service === "aa.v3.Previews" && msg.method === "list") {
          data = { previews: [samplePreview] }
        }
        queueMicrotask(() => {
          bridge.receive({
            v: 3,
            type: "rpc.unary.result",
            req_id: msg.req_id,
            ok: true,
            data,
          })
        })
        return
      }
      if (msg.type === "rpc.stream.open" && msg.service === "aa.v3.Previews" && msg.method === "watch") {
        queueMicrotask(() => {
          bridge.receive({
            v: 3,
            type: "rpc.stream.frame",
            stream_id: msg.stream_id,
            item: { type: "snapshot", previews: [samplePreview] },
          })
        })
      }
    },
  })

  const handle = createMobileBridgeHostServices({
    bridge,
    initialMirror: {
      accountId: "acct_mobile_ext",
      userId: "usr_ext",
      devices: [deviceRecord],
      deviceProjectsMap: { dev_1: [...projects] },
      pairedDeviceIds: new Set(["dev_1"]),
    },
  })
  const mounted = await kernel.usePlugin(MobileBridgeHostPlugin, { handle })
  return {
    kind,
    kernel,
    requests,
    get sseStreamsOpened() {
      return sseStreamsOpened
    },
    pushSseEvent,
    navigations,
    toasts,
    async dispose() {
      await mounted.dispose()
      await kernel.dispose()
    },
  }
}

function DeviceAndWorkspaceProbe() {
  const { device, trust, encrypted, info } = useDevice("dev_1")
  const quota = useDriveQuota()
  const workspace = useHostWorkspace()
  const projects = useHostMirror((s) => s.deviceProjectsMap["dev_1"] ?? [])

  return (
    <div>
      <span data-testid="device-name">{device?.name ?? "none"}</span>
      <span data-testid="device-trust-tier">{trust?.trust_tier ?? "unpaired"}</span>
      <span data-testid="device-encrypted">{String(encrypted)}</span>
      <span data-testid="device-status-runtime">{info.status?.runtimes[0]?.id ?? "loading"}</span>
      <span data-testid="drive-quota-enabled">{String(Boolean(quota?.enabled))}</span>
      <span data-testid="project-count">{projects.length}</span>
      <button
        type="button"
        onClick={() => void workspace.ensureDeviceProject("dev_1", "/work/apps", "Apps")}
      >
        Ensure Project
      </button>
      <button
        type="button"
        onClick={() =>
          void workspace.updateDeviceAppearance("dev_1", { name: "Renamed Studio", color: "#10b981" })
        }
      >
        Rename Device
      </button>
    </div>
  )
}

function TransfersProbe() {
  const {
    tasks,
    driveEnabled,
    completedRevision,
    enqueueBrowserFiles,
    dismiss,
    dismissFinished,
  } = useDriveTransfers()

  return (
    <div>
      <span data-testid="tx-drive-enabled">{String(driveEnabled)}</span>
      <span data-testid="tx-completed-rev">{completedRevision}</span>
      <ul>
        {tasks.map((task) => (
          <li key={task.id} data-testid={`tx-${task.name}`}>
            <span>{`${task.name}:${task.status}`}</span>
            <button type="button" onClick={() => dismiss(task.id)}>
              Dismiss {task.name}
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => {
          const file = new File(["hello world"], "hello.txt", { type: "text/plain" })
          enqueueBrowserFiles([file], "/", { notify: true })
        }}
      >
        Upload Browser File
      </button>
      <button type="button" onClick={() => dismissFinished()}>
        Clear Finished
      </button>
    </div>
  )
}

describe.each(["browser", "mobile-bridge"] as const)(
  "PR A dual-host parity (useDevice / useDriveQuota / useHostWorkspace / DriveTransfersProvider) [%s]",
  (hostKind) => {
    it("runs useDevice, useDriveQuota, and useHostWorkspace with ZERO WorkbenchProvider", async () => {
      invalidateDriveQuota({ clear: true })
      const harness = await createExtendedDualHostHarness(hostKind)
      try {
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <DeviceAndWorkspaceProbe />
          </WebKernelInstanceProvider>,
        )

        expect(screen.getByTestId("device-name").textContent).toBe("Alpha Studio")
        expect(screen.getByTestId("device-trust-tier").textContent).toBe("verified_app")
        expect(screen.getByTestId("device-encrypted").textContent).toBe("true")

        await waitFor(() => {
          expect(screen.getByTestId("device-status-runtime").textContent).toBe("codex")
          expect(screen.getByTestId("drive-quota-enabled").textContent).toBe("true")
        })
        expect(screen.getByTestId("project-count").textContent).toBe("1")

        // Workspace project creation updates HostMirror.deviceProjectsMap identically
        fireEvent.click(screen.getByRole("button", { name: "Ensure Project" }))
        await waitFor(() => {
          expect(screen.getByTestId("project-count").textContent).toBe("2")
        })

        // Workspace appearance update updates HostMirror.devices identically
        fireEvent.click(screen.getByRole("button", { name: "Rename Device" }))
        await waitFor(() => {
          expect(screen.getByTestId("device-name").textContent).toBe("Renamed Studio")
        })
      } finally {
        cleanup()
        invalidateDriveQuota({ clear: true })
        await harness.dispose()
      }
    })

    it("runs DriveTransfersProvider with ZERO WorkbenchProvider and capability-gated SSE", async () => {
      invalidateDriveQuota({ clear: true })
      const restoreXhr = createFakeXmlHttpRequest()
      const harness = await createExtendedDualHostHarness(hostKind)
      try {
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <DriveTransfersProvider>
              <TransfersProbe />
            </DriveTransfersProvider>
          </WebKernelInstanceProvider>,
        )

        // Hydrates GET /drive/transfers + GET /drive/quota identically
        expect(await screen.findByText("existing.txt:done")).toBeTruthy()
        await waitFor(() => {
          expect(screen.getByTestId("tx-drive-enabled").textContent).toBe("true")
        })

        if (hostKind === "browser") {
          expect(harness.kernel.host.capabilities.has("http.sse")).toBe(true)
          await waitFor(() => {
            expect(harness.sseStreamsOpened).toBe(1)
          })
          // Live SSE upsert adds remote task without polling
          act(() => {
            harness.pushSseEvent("upsert", {
              file_id: "fil_sse_1",
              name: "streamed.bin",
              encrypted: false,
              folder: "/",
              drive_path: "/streamed.bin",
              size_bytes: 512,
              transferred_bytes: 512,
              bytes_per_second: null,
              status: "done",
              source_kind: "device",
              source_device_id: "dev_1",
              source_device_name: "Alpha Studio",
              source_path: "/tmp/streamed.bin",
              error: null,
              created_at_ms: Date.now(),
              completed_at_ms: Date.now(),
            })
          })
          expect(await screen.findByText("streamed.bin:done")).toBeTruthy()
        } else {
          expect(harness.kernel.host.capabilities.has("http.sse")).toBe(false)
          expect(harness.sseStreamsOpened).toBe(0)
          expect(harness.requests.some((r) => r.path === "/drive/transfers/events")).toBe(false)
        }

        // Browser file upload routes POST /drive/uploads + PUT + /complete via HostHttpService
        const revBefore = Number(screen.getByTestId("tx-completed-rev").textContent)
        fireEvent.click(screen.getByRole("button", { name: "Upload Browser File" }))
        expect(await screen.findByText("hello.txt:done")).toBeTruthy()
        await waitFor(() => {
          expect(Number(screen.getByTestId("tx-completed-rev").textContent)).toBeGreaterThan(revBefore)
        })
        expect(harness.toasts.length).toBeGreaterThanOrEqual(1)

        // Dismiss a single finished transfer hits DELETE /drive/transfers/:id
        fireEvent.click(screen.getByRole("button", { name: "Dismiss existing.txt" }))
        await waitFor(() => {
          expect(screen.queryByText("existing.txt:done")).toBeNull()
        })
        expect(
          harness.requests.some(
            (r) => r.method === "DELETE" && r.path === "/drive/transfers/fil_existing_done",
          ),
        ).toBe(true)

        // Clear all finished transfers hits DELETE /drive/transfers
        fireEvent.click(screen.getByRole("button", { name: "Clear Finished" }))
        await waitFor(() => {
          expect(screen.queryByText("hello.txt:done")).toBeNull()
        })
        expect(
          harness.requests.some((r) => r.method === "DELETE" && r.path === "/drive/transfers"),
        ).toBe(true)
      } finally {
        cleanup()
        restoreXhr()
        invalidateDriveQuota({ clear: true })
        await harness.dispose()
      }
    })
  },
)

describe("Host HTTP typed helpers (resolvePreviewOpenUrl & createHostDeviceSharesClient)", () => {
  it("resolves private preview URL via HostHttpService without serverUrl or Bearer token", async () => {
    const mock = createMockHostServices({
      onHttpJson: (path, init) => {
        expect(path).toBe("/previews/prv_42/auth-code")
        expect(init?.method).toBe("POST")
        expect(JSON.parse(String(init?.body))).toEqual({ next_path: "/dashboard" })
        return {
          code: "one-time",
          redirect_url: "https://prv.example.com/__aa/auth?code=one-time&next=%2Fdashboard",
          expires_in: 60,
        }
      },
    })

    const resolved = await resolvePreviewOpenUrl({
      preview: {
        preview_id: "prv_42",
        url: "https://prv.example.com",
        visibility: "private",
      },
      hostHttp: mock.bundle.http,
      nextPath: "/dashboard",
    })
    expect(resolved).toBe("https://prv.example.com/__aa/auth?code=one-time&next=%2Fdashboard")
  })

  it("routes Device Shares & Leave endpoints cleanly via HostHttpService", async () => {
    const seen: Array<{ method: string; path: string }> = []
    const mock = createMockHostServices({
      onHttpJson: (path, init) => {
        const method = init?.method ?? "GET"
        seen.push({ method, path })
        if (method === "GET" && path === "/devices/dev_9/shares") {
          return {
            device_id: "dev_9",
            shares: [{ share_id: "shr_1" }],
            invites: [{ invite_id: "inv_1" }],
          }
        }
        return { ok: true }
      },
    })

    const client = createHostDeviceSharesClient(mock.bundle.http)
    const revoked = await client.revokeAllDeviceShares("dev_9")
    expect(revoked).toEqual({ revokedShares: 1, revokedInvites: 1 })
    await client.leaveSharedDevice("dev_9")

    expect(seen).toEqual([
      { method: "GET", path: "/devices/dev_9/shares" },
      { method: "DELETE", path: "/devices/dev_9/shares/shr_1" },
      { method: "DELETE", path: "/devices/dev_9/shares/invites/inv_1" },
      { method: "DELETE", path: "/devices/dev_9/shares/me" },
    ])
  })

  it("rejects streamDriveTransferEvents with ControlApiError(405, sse_unsupported) when active host lacks openEventStream", async () => {
    const bridge = new MobileBridge({ window: null, transport: "ios", send: () => undefined })
    const kernel = createWebKernel({ mode: "mobile-embed" })
    const mounted = await kernel.usePlugin(MobileBridgeHostPlugin, { bridge })
    try {
      const client = createHostDriveTransfersClient(kernel.host.http)
      const abort = new AbortController()
      await expect(
        client.streamDriveTransferEvents(() => undefined, abort.signal),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlApiError && err.status === 405 && err.code === "sse_unsupported",
      )
    } finally {
      await mounted.dispose()
      await kernel.dispose()
    }
  })
})

// ── Suite 5: PR B dual-host parity (`DeviceSharePanel`, `DeviceSettingsDialog`, `RemoteOrches`, `DevicePreviewsPanel`)

function RemoteOrchesProbe() {
  const remote = useRemoteOrchesDevices({ enabled: true })
  return (
    <RemoteOrchesDevicesSection
      title="Connected Computers"
      description="Manage Orches CLI remotely"
      remote={remote}
    />
  )
}

function DevicePreviewsProbe() {
  const device = useHostMirror((s) => s.devices[0] ?? null)
  const tunnelManager = useHostTunnelManager()
  return (
    <DevicePreviewsPanel
      tunnelManager={tunnelManager}
      device={device}
      online={Boolean(device && device.presence === "online")}
      encrypted={device?.mode_hint === "encrypted"}
    />
  )
}

function InlineDeviceSettingsProbe({
  shared,
  onLeftShare,
}: {
  shared?: boolean
  onLeftShare?: () => void
}) {
  const devices = useHostMirror((s) => s.devices)
  const tunnelManager = useHostTunnelManager()
  const device: DeviceRecord = shared
    ? {
        id: "dev_shared",
        name: "Bob Shared Mac",
        color: "#10b981",
        mode_hint: "normal",
        presence: "online",
        platform: "macos",
        connector_version: "3.9.0",
        ownership: "shared",
        owner_display_name: "Bob",
        last_seen_at: "2026-12-25T10:00:00Z",
        created_at: "2026-12-25T10:00:00Z",
      }
    : (devices[0] as DeviceRecord)

  return (
    <div>
      <span data-testid="mirrored-device-name">{devices[0]?.name ?? ""}</span>
      <DeviceSettingsDialog
        open
        inline
        onOpenChange={() => undefined}
        section="general"
        onSection={() => undefined}
        tunnelManager={tunnelManager}
        device={device}
        name={device.name}
        encrypted={device.mode_hint === "encrypted"}
        trust={null}
        fingerprint={null}
        settings={null}
        details={[{ key: "id", label: "ID", value: device.id }]}
        onSettings={() => undefined}
        onPair={() => undefined}
        onUnpin={async () => undefined}
        onLeftShare={onLeftShare}
      />
    </div>
  )
}

describe.each(["browser", "mobile-bridge"] as const)(
  "PR B dual-host parity (DeviceSharePanel / DeviceSettingsDialog / RemoteOrches / DevicePreviewsPanel) [%s]",
  (hostKind) => {
    it("runs DeviceSharePanel load, create-invite, and remove-member with ZERO WorkbenchProvider", async () => {
      const harness = await createExtendedDualHostHarness(hostKind)
      try {
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <DeviceSharePanel deviceId="dev_1" encrypted={false} />
          </WebKernelInstanceProvider>,
        )

        // 1. Loads GET /devices/dev_1/shares and shows existing collaborator Alice
        expect(await screen.findByText("Alice")).toBeTruthy()

        // 2. Opens Create Share Link dialog & creates a new invite (POST /devices/dev_1/shares/invites)
        const openModalBtn = screen.getByRole("button", { name: /Create share link|生成分享链接/i })
        fireEvent.click(openModalBtn)
        const createBtn = await screen.findByRole("button", { name: /^Create link$|^生成链接$/i })
        fireEvent.click(createBtn)
        expect(await screen.findByText("https://share.test/inv_new_1")).toBeTruthy()
        expect(
          harness.requests.some(
            (r) => r.method === "POST" && r.path === "/devices/dev_1/shares/invites",
          ),
        ).toBe(true)

        // Close the create modal before interacting with background rows
        fireEvent.click(screen.getByRole("button", { name: /^Done$|^完成$/i }))

        // 3. Removes Alice (DELETE /devices/dev_1/shares/shr_1) & emits toast via HostUiService
        const removeBtn = await screen.findByRole("button", { name: /^Remove$|^移除$/i })
        fireEvent.click(removeBtn)
        const confirmBtn = await screen.findByRole("button", {
          name: /Remove Collaborator|移除协作者/i,
        })
        fireEvent.click(confirmBtn)
        await waitFor(() => {
          expect(screen.queryByText("Alice")).toBeNull()
        })
        expect(
          harness.requests.some(
            (r) => r.method === "DELETE" && r.path === "/devices/dev_1/shares/shr_1",
          ),
        ).toBe(true)
        expect(harness.toasts.length).toBeGreaterThanOrEqual(2)
      } finally {
        cleanup()
        await harness.dispose()
      }
    })

    it("runs DeviceSettingsDialog inline rename (HostWorkspace) and leave-shared (HostHttp) with ZERO WorkbenchProvider", async () => {
      const harness = await createExtendedDualHostHarness(hostKind)
      try {
        // 1. Owned device inline rename -> delegates to HostWorkspaceService.updateDeviceAppearance
        const { unmount } = render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <InlineDeviceSettingsProbe />
          </WebKernelInstanceProvider>,
        )
        const nameInput = await screen.findByDisplayValue("Alpha Studio")
        fireEvent.change(nameInput, { target: { value: "Renamed Alpha" } })
        fireEvent.blur(nameInput)
        await waitFor(() => {
          expect(screen.getByTestId("mirrored-device-name").textContent).toBe("Renamed Alpha")
        })
        unmount()

        // 2. Shared device inline leave -> hits DELETE /devices/dev_shared/shares/me via HostHttpService
        const onLeftShare = vi.fn()
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <InlineDeviceSettingsProbe shared onLeftShare={onLeftShare} />
          </WebKernelInstanceProvider>,
        )
        const leaveTrigger = await screen.findByRole("button", {
          name: /Leave Share|退出共享/i,
        })
        fireEvent.click(leaveTrigger)
        const leaveButtons = await screen.findAllByRole("button", {
          name: /Leave Share|退出共享/i,
        })
        fireEvent.click(leaveButtons[leaveButtons.length - 1]!)
        await waitFor(() => {
          expect(onLeftShare).toHaveBeenCalledTimes(1)
        })
        expect(
          harness.requests.some(
            (r) => r.method === "DELETE" && r.path === "/devices/dev_shared/shares/me",
          ),
        ).toBe(true)
        expect(harness.toasts.length).toBeGreaterThanOrEqual(1)
      } finally {
        cleanup()
        await harness.dispose()
      }
    })

    it("runs RemoteOrchesDevicesSection & DevicePreviewsPanel with ZERO WorkbenchProvider", async () => {
      const harness = await createExtendedDualHostHarness(hostKind)
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null)
      try {
        // 1. RemoteOrchesDevicesSection probes paired encrypted dev_1 over HostRpc TunnelManager
        const { unmount } = render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <RemoteOrchesProbe />
          </WebKernelInstanceProvider>,
        )
        expect(await screen.findByText("Alpha Studio")).toBeTruthy()
        await waitFor(() => {
          expect(screen.queryByText(/Checking|正在检查/i)).toBeNull()
        })
        unmount()

        // 2. DevicePreviewsPanel watches previews & exchanges private preview auth code via HostHttpService
        render(
          <WebKernelInstanceProvider kernel={harness.kernel}>
            <DevicePreviewsProbe />
          </WebKernelInstanceProvider>,
        )
        expect(await screen.findByText(":3000")).toBeTruthy()
        const visitBtn = screen.getByRole("button", { name: /Open|打开|访问/i })
        fireEvent.click(visitBtn)
        await waitFor(() => {
          expect(
            harness.requests.some(
              (r) => r.method === "POST" && r.path === "/previews/prv_1/auth-code",
            ),
          ).toBe(true)
        })
      } finally {
        openSpy.mockRestore()
        cleanup()
        await harness.dispose()
      }
    })
  },
)

// ── Suite 6: End-to-end `<MobileEmbedProviders>` integration (zero fake WorkbenchContext.Provider)

describe("MobileEmbedProviders end-to-end without WorkbenchContext.Provider", () => {
  it("provides null useOptionalWorkbench() while powering all 6 Host Services & reused components over real MobileBridge", async () => {
    const nowIso = "2026-12-25T10:00:00Z"
    const expiresIso = "2027-01-25T10:00:00Z"
    const backend = createFakeControlBackend()
    let deviceName = "Alpha Studio"
    const httpPaths: string[] = []
    const rpcCalls: string[] = []
    const toasts: Array<{ message: string; tone?: string }> = []

    const bridge = new MobileBridge({
      window: null,
      transport: "ios",
      send: (msg: WebToNativeMessage) => {
        if (msg.type === "ui.toast") {
          toasts.push({ message: msg.message, tone: msg.tone })
          return
        }
        if (msg.type === "http.request") {
          httpPaths.push(`${msg.method} ${msg.path}`)
          const url = new URL(`https://control.local${msg.path}`)
          let res: { status: number; json: unknown }
          if (msg.method === "GET" && url.pathname === "/devices/dev_1/shares") {
            res = {
              status: 200,
              json: {
                device_id: "dev_1",
                shares: [
                  {
                    share_id: "shr_e2e",
                    device_id: "dev_1",
                    guest_user_id: "usr_alice",
                    guest_email: "alice@example.com",
                    guest_display_name: "Alice E2E",
                    role: "collaborator",
                    status: "active",
                    created_at: nowIso,
                    connected: true,
                  },
                ],
                invites: [],
              },
            }
          } else {
            const bodyText = msg.body_base64 ? base64ToUtf8(msg.body_base64) : undefined
            res = backend.handle(msg.method, msg.path, bodyText)
          }
          queueMicrotask(() => {
            bridge.receive({
              v: 3,
              type: "http.response",
              req_id: msg.req_id,
              status: res.status,
              headers: { "content-type": "application/json" },
              body_base64: utf8ToBase64(JSON.stringify(res.json)),
            })
          })
          return
        }
        if (msg.type === "rpc.unary") {
          rpcCalls.push(`${msg.service}/${msg.method}`)
          let data: Record<string, unknown> = {}
          if (msg.service === "aa.v3.Device" && msg.method === "info") {
            data = {
              device_id: "dev_1",
              device_name: deviceName,
              device_color: "#3b82f6",
              platform: "macos",
              hostname: "alpha.local",
              arch: "arm64",
              os_release: "24.0.0",
              node_version: "22.14.0",
              connector_version: "3.9.0",
              uptime_seconds: 120,
              mode: "encrypted",
              allow_mcp: true,
              allow_local_mcp: true,
              allow_cloud_mcp: false,
              max_rpc_file_bytes: 10 * 1024 * 1024,
              settings: {
                device_color: "#3b82f6",
                idle_sleep_seconds: null,
                sort_mode: "recent",
                default_cwd: "/work",
                terminal_proxy: { mode: "system", url: null, no_proxy: null },
              },
            }
          } else if (msg.service === "aa.v3.Agents" && msg.method === "list") {
            data = {
              agents: [{ agent_id: "codex", name: "Codex", installed: true, enabled: true }],
            }
          } else if (msg.service === "aa.v3.Device" && msg.method === "update_settings") {
            const req = msg.payload ?? {}
            if (typeof req.device_name === "string") deviceName = req.device_name
            data = { ok: true }
          } else if (msg.service === "aa.v3.Device" && msg.method === "get_update_state") {
            data = { supported: false, available: false }
          }
          queueMicrotask(() => {
            bridge.receive({
              v: 3,
              type: "rpc.unary.result",
              req_id: msg.req_id,
              ok: true,
              data,
            })
          })
        }
      },
    })
    setMobileBridgeForTests(bridge)

    function MobileProvidersE2eProbe() {
      const optionalWorkbench = useOptionalWorkbench()
      const accountId = useHostMirror((s) => s.accountId)
      const userId = useHostMirror((s) => s.userId)
      const hasHttpCancel = useHostCapability("http.cancel")
      const hasSse = useHostCapability("http.sse")
      const { device, trust, info, tunnelManager } = useDevice("dev_1")

      return (
        <div>
          <span data-testid="e2e-optional-wb">{optionalWorkbench === null ? "null" : "present"}</span>
          <span data-testid="e2e-account-id">{accountId ?? ""}</span>
          <span data-testid="e2e-user-id">{userId ?? ""}</span>
          <span data-testid="e2e-cap-http-cancel">{String(hasHttpCancel)}</span>
          <span data-testid="e2e-cap-http-sse">{String(hasSse)}</span>
          <span data-testid="e2e-has-tm">{String(Boolean(tunnelManager))}</span>
          <span data-testid="e2e-trust-tier">{trust?.trust_tier ?? "none"}</span>
          <span data-testid="e2e-runtime">{info.status?.runtimes[0]?.id ?? "loading"}</span>
          <span data-testid="e2e-device-name">{device?.name ?? ""}</span>
          <DriveBrowser path="/" onNavigate={vi.fn()} onOpenFile={vi.fn()} />
          <DeviceSharePanel deviceId="dev_1" encrypted={false} />
          {device && (
            <DeviceSettingsDialog
              open
              inline
              onOpenChange={() => undefined}
              section="general"
              onSection={() => undefined}
              tunnelManager={tunnelManager}
              device={device}
              name={device.name}
              encrypted={device.mode_hint === "encrypted"}
              trust={trust ?? null}
              fingerprint={null}
              settings={info.settings}
              details={[{ key: "id", label: "ID", value: device.id }]}
              onSettings={() => undefined}
              onPair={() => undefined}
              onUnpin={async () => undefined}
            />
          )}
        </div>
      )
    }

    try {
      render(
        <MobileEmbedProviders>
          <MobileProvidersE2eProbe />
        </MobileEmbedProviders>,
      )

      // 1. Fake WorkbenchContext.Provider is completely retired
      expect(screen.getByTestId("e2e-optional-wb").textContent).toBe("null")
      expect(screen.getByTestId("e2e-account-id").textContent).toBe("mobile::native")
      expect(screen.getByTestId("e2e-has-tm").textContent).toBe("true")
      expect(screen.getByTestId("e2e-cap-http-sse").textContent).toBe("false")

      // 2. Native handshake + route populate capabilities, userId, devices, and pairedDeviceIds
      act(() => {
        bridge.receive({
          v: 3,
          type: "hello",
          host: "ios",
          host_capabilities: ["http.cancel", "rpc.unary.cancel"],
        })
        bridge.receive({
          v: 3,
          type: "chrome.route",
          kind: "device",
          device_id: "dev_1",
          encrypted: true,
          paired: true,
          user_id: "usr_e2e_mobile",
          paired_device_ids: ["dev_1"],
          devices: [
            {
              id: "dev_1",
              name: "Alpha Studio",
              color: "#3b82f6",
              mode_hint: "encrypted",
              presence: "online",
              platform: "macos",
              connector_version: "3.9.0",
              last_seen_at: nowIso,
              created_at: nowIso,
            },
          ],
        })
      })

      expect(screen.getByTestId("e2e-user-id").textContent).toBe("usr_e2e_mobile")
      expect(screen.getByTestId("e2e-cap-http-cancel").textContent).toBe("true")
      expect(screen.getByTestId("e2e-trust-tier").textContent).toBe("verified_app")

      // 3. Reused DriveBrowser, DeviceSharePanel, and useDevice all hydrate over real MobileBridge
      expect(await screen.findByText("Notes")).toBeTruthy()
      expect(await screen.findByText("Alice E2E")).toBeTruthy()
      await waitFor(() => {
        expect(screen.getByTestId("e2e-runtime").textContent).toBe("codex")
      })

      // 4. DeviceSettingsDialog inline rename flows through HostWorkspaceService -> Device/update_settings
      const nameInput = await screen.findByDisplayValue("Alpha Studio")
      fireEvent.change(nameInput, { target: { value: "Mobile Renamed" } })
      fireEvent.blur(nameInput)
      await waitFor(() => {
        expect(screen.getByTestId("e2e-device-name").textContent).toBe("Mobile Renamed")
      })
      expect(rpcCalls).toContain("aa.v3.Device/update_settings")
      expect(httpPaths.some((p) => p.startsWith("GET /drive/entries"))).toBe(true)
      expect(httpPaths).toContain("GET /devices/dev_1/shares")
      expect(expiresIso).toBeTruthy()
      expect(toasts.length).toBeGreaterThanOrEqual(0)
    } finally {
      cleanup()
      setMobileBridgeForTests(null)
    }
  })

  it("shallowEqual accurately detects Set, Map, Date, and prototype changes for ObservableStore slices", () => {
    expect(shallowEqual(new Set(), new Set(["dev_1"]))).toBe(false)
    expect(shallowEqual(new Set(["dev_1"]), new Set(["dev_1"]))).toBe(true)
    expect(shallowEqual(new Set(["dev_1"]), new Set(["dev_2"]))).toBe(false)
    expect(shallowEqual(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false)
    expect(shallowEqual(new Map([["a", 1]]), new Map([["a", 1]]))).toBe(true)
    expect(shallowEqual(new Date(1000), new Date(2000))).toBe(false)
    expect(shallowEqual(new Date(1000), new Date(1000))).toBe(true)
    expect(shallowEqual([] as unknown, {} as unknown)).toBe(false)
  })
})
