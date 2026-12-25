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
  createDeferredRpcDuplex,
  createWebKernel,
  useHostCapability,
  useHostMirror,
  WebKernelInstanceProvider,
  type WebKernel,
} from "@/lib/kernel"
import { MobileBridge, setMobileBridgeForTests } from "@/lib/mobile-embed/bridge"
import { base64ToUtf8, utf8ToBase64 } from "@/lib/mobile-embed/http-adapter"
import type { WebToNativeMessage } from "@/lib/mobile-embed/protocol"
import { BrowserHostPlugin } from "@/lib/plugins/browser-host-plugin"
import { MobileBridgeHostPlugin } from "@/lib/plugins/mobile-bridge-host-plugin"
import { createMockHostServices, MockHostPlugin } from "@/lib/plugins/mock-host-plugin"
import type {
  DriveEntriesResponse,
  DriveFileView,
  DriveFolderView,
  DriveQuotaView,
  UserProviderRecordView,
} from "@/lib/types/v3"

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
        ["hostHttp", "hostRpc", "hostUi", "hostMirror", "hostCapabilities"],
        (c) => {
          injectedServicesReady = Boolean(
            c.hostHttp && c.hostRpc && c.hostUi && c.hostMirror && c.hostCapabilities,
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

      kernel.host.ui.toast("Saved", "success")
      await kernel.host.ui.copyText("hello")
      kernel.host.ui.navigate({ kind: "orches" })

      expect(mock.calls.toasts).toEqual([{ message: "Saved", tone: "success", options: undefined }])
      expect(mock.calls.copiedTexts).toEqual(["hello"])
      expect(mock.calls.navigations).toEqual([{ kind: "orches" }])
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
