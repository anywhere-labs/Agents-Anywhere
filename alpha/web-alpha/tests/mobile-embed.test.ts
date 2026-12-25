import { describe, expect, it, vi } from "vitest"
import { PermissionDeniedError } from "meshcall/web"

import { listDriveEntries } from "@/lib/api/control-http"
import { PairingError } from "@/lib/mesh/pairing"
import {
  DeadlineExceededError as StubDeadlineExceededError,
  ErrorCode as StubErrorCode,
  Mesh as StubMesh,
  MeshCallError as StubMeshCallError,
  Router as StubRouter,
  UnauthenticatedError as StubUnauthenticatedError,
  generateE2EKey as stubGenerateE2EKey,
} from "@/components/mobile-embed/meshcall-web-stub"
import { AapChatController } from "@/lib/mobile-embed/aap-chat-controller"
import {
  detectBridgeTransport,
  MobileBridge,
  setMobileBridgeActive,
  setMobileBridgeForTests,
} from "@/lib/mobile-embed/bridge"
import {
  base64ToUtf8,
  MobileControlHttpAdapter,
  utf8ToBase64,
} from "@/lib/mobile-embed/http-adapter"
import { buildMockAapSnapshot, buildMockOlderSlice } from "@/lib/mobile-embed/mock-harness"
import {
  contextIconToSymbol,
  isNativeExternalDocumentPath,
  nativeConfirm,
  nativeDownloadFile,
  nativeImageViewer,
  nativeMenu,
  nativeOpenFile,
  nativeOpenLink,
  nativeOpenPreview,
  nativePrompt,
  nativeToast,
  normalizeSonnerTone,
  reactNodeToPlainText,
} from "@/lib/mobile-embed/native-ui"
import {
  BRIDGE_PROTOCOL_ID,
  BRIDGE_PROTOCOL_VERSION,
  isAllowedBridgeService,
  validateBridgeRelativePath,
  type WebToNativeMessage,
} from "@/lib/mobile-embed/protocol"
import { resolveTermKeyAction } from "@/lib/mobile-embed/term-keys"
import { createMobileTunnelAdapter } from "@/lib/mobile-embed/tunnel-adapter"
import { dispatchContextMenuAt } from "@/lib/platform/context-menu"
import { textToBase64 } from "@/lib/terminal/base64"

function makeTestBridge() {
  const sent: WebToNativeMessage[] = []
  const bridge = new MobileBridge({
    window: null,
    transport: "ios",
    send: (msg) => sent.push(msg),
  })
  return { bridge, sent }
}

describe("aa.native/3 bridge protocol & transport detection", () => {
  it("detects iOS, Android WebMessageListener (preferred), Android JSI fallback, and iframe transports", () => {
    const iosWin = {
      webkit: { messageHandlers: { aa: { postMessage: () => {} } } },
    } as unknown as Window
    expect(detectBridgeTransport(iosWin)).toBe("ios")

    const androidBothWin = {
      AndroidAAWebMsg: { postMessage: () => {} },
      AndroidAA: { postMessage: () => {} },
    } as unknown as Window
    expect(detectBridgeTransport(androidBothWin)).toBe("android-webmsg")

    const androidJsiWin = {
      AndroidAA: { postMessage: () => {} },
    } as unknown as Window
    expect(detectBridgeTransport(androidJsiWin)).toBe("android-jsi")

    const iframeParent = {} as Window
    const iframeWin = { parent: iframeParent } as unknown as Window
    expect(detectBridgeTransport(iframeWin)).toBe("iframe")

    const standaloneWin = {} as Window
    ;(standaloneWin as unknown as { parent: Window }).parent = standaloneWin
    expect(detectBridgeTransport(standaloneWin)).toBe("none")
  })

  it("unpacks 16ms batch envelopes, ignores non-v3 frames, and emits ready handshake", () => {
    const { bridge, sent } = makeTestBridge()
    const received: string[] = []
    bridge.onAny((msg) => received.push(msg.type))

    bridge.sendReady()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      v: BRIDGE_PROTOCOL_VERSION,
      type: "ready",
      protocol: BRIDGE_PROTOCOL_ID,
    })

    // Non-v3 message is ignored.
    bridge.receive({ v: 2, type: "theme", scheme: "dark" })
    expect(received).toEqual([])

    // Batch envelope unpacks in exact order.
    bridge.receive({
      v: 3,
      type: "batch",
      messages: [
        {
          v: 3,
          type: "chrome.theme",
          scheme: "dark",
          insets: { top: 96, bottom: 84, left: 0, right: 0 },
          font_scale: 1,
          reduce_motion: false,
          high_contrast: false,
        },
        { v: 3, type: "chrome.locale", locale: "zh-CN" },
        { v: 3, type: "chrome.route", kind: "device", device_id: "dev_1" },
      ],
    })
    expect(received).toEqual(["chrome.theme", "chrome.locale", "chrome.route"])
    bridge.dispose()
  })

  it("posts JSON strings over Android WebMessageListener and objects over iOS WKScriptMessageHandler", () => {
    const iosMessages: unknown[] = []
    const iosWin = {
      webkit: { messageHandlers: { aa: { postMessage: (m: unknown) => iosMessages.push(m) } } },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window
    const iosBridge = new MobileBridge({ window: iosWin })
    iosBridge.haptic("success")
    expect(iosMessages[0]).toEqual({ v: 3, type: "haptic", kind: "success" })
    iosBridge.dispose()

    const androidMessages: string[] = []
    const androidWin = {
      AndroidAAWebMsg: { postMessage: (s: string) => androidMessages.push(s) },
      AndroidAA: { postMessage: () => { throw new Error("should prefer WebMessageListener") } },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window
    const androidBridge = new MobileBridge({ window: androidWin })
    androidBridge.copy("hello")
    expect(androidMessages).toHaveLength(1)
    expect(JSON.parse(androidMessages[0]!)).toEqual({ v: 3, type: "copy", text: "hello" })
    androidBridge.dispose()
  })
})

describe("AapChatController (raw AAP v0.1 → timeline-adapter → TimelineStore)", () => {
  it("reduces aap.snapshot, aap.event streaming chunks, aap.older, and aap.cached faithfully", () => {
    const { bridge, sent } = makeTestBridge()
    const controller = new AapChatController(bridge)
    const unbind = controller.bind()

    const snap = buildMockAapSnapshot()
    controller.resetForSession("dev_mock_mac", snap.session.id)

    bridge.receive({
      v: 3,
      type: "aap.snapshot",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: snap,
    })

    expect(controller.getMeta().loaded).toBe(true)
    expect(controller.getMeta().stale).toBe(false)
    const afterSnap = controller.store.get()
    expect(afterSnap.session?.id).toBe(snap.session.id)
    expect(afterSnap.has_more).toBe(true)
    expect(afterSnap.messages.length).toBeGreaterThanOrEqual(4)

    // Streaming `aap.event` (new running turn + item_upsert).
    bridge.receive({
      v: 3,
      type: "aap.event",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      event: {
        type: "turn_upsert",
        epoch: snap.epoch,
        turn: {
          id: "turn_3",
          seq: 3,
          status: "running",
          started_at: "2026-12-11T00:06:00Z",
          items: [
            { id: "item_u3", seq: 1, type: "user", parts: [{ type: "text", text: "Ping" }] },
          ],
        },
      },
    })
    bridge.receive({
      v: 3,
      type: "aap.event",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      event: {
        type: "item_upsert",
        epoch: snap.epoch,
        turn_id: "turn_3",
        item: { id: "item_a3", seq: 2, type: "message", parts: [{ type: "text", text: "Pong!" }] },
      },
    })
    controller.store.flush()
    const afterEvent = controller.store.get()
    expect(afterEvent.messages.some((m) => m.id === "item_a3")).toBe(true)

    // Load older request & `aap.older` slice prepend.
    expect(controller.requestLoadOlder()).toBe(true)
    const loadOlderMsg = sent.find((m) => m.type === "aap.load_older")
    expect(loadOlderMsg).toMatchObject({
      v: 3,
      type: "aap.load_older",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      before_turn_seq: 2,
      epoch: snap.epoch,
    })

    bridge.receive({
      v: 3,
      type: "aap.older",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      slice: buildMockOlderSlice(),
    })
    const afterOlder = controller.store.get()
    expect(afterOlder.has_more).toBe(false)
    expect(afterOlder.messages[0]?.id).toBe("item_user_1")

    // Interactions & slot opening.
    controller.interact("int_1", "allow")
    controller.openSlot("slot_sub_1")
    expect(sent.some((m) => m.type === "aap.interact" && m.interaction_id === "int_1" && m.action_id === "allow")).toBe(true)
    expect(sent.some((m) => m.type === "aap.open_slot" && m.slot_id === "slot_sub_1")).toBe(true)

    // Offline cached snapshot sets stale=true and blocks load_older.
    bridge.receive({
      v: 3,
      type: "aap.cached",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: snap,
      stale: true,
    })
    expect(controller.getMeta().stale).toBe(true)
    expect(controller.requestLoadOlder()).toBe(false)

    unbind()
    bridge.dispose()
  })

  it("preserves already-loaded older turns across same-epoch watch reconnect snapshots", () => {
    const { bridge } = makeTestBridge()
    const controller = new AapChatController(bridge)
    const unbind = controller.bind()

    const snap = buildMockAapSnapshot()
    controller.resetForSession("dev_mock_mac", snap.session.id)
    bridge.receive({
      v: 3,
      type: "aap.snapshot",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: snap,
    })

    // User scrolls up and loads turn 1.
    bridge.receive({
      v: 3,
      type: "aap.older",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      slice: buildMockOlderSlice(),
    })
    expect(controller.store.get().messages[0]?.id).toBe("item_user_1")
    expect(controller.store.get().has_more).toBe(false)

    // Watch reconnect delivers a fresh tail snapshot with the same epoch: turn 1 must stay preserved
    // in a SINGLE atomic store commit while reusing unchanged Message object references.
    const beforeMessages = controller.store.get().messages
    let reconnectNotifications = 0
    const offStore = controller.store.subscribe(() => {
      reconnectNotifications += 1
    })
    bridge.receive({
      v: 3,
      type: "aap.snapshot",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: snap,
    })
    offStore()
    expect(reconnectNotifications).toBe(1)
    const afterMessages = controller.store.get().messages
    expect(afterMessages[0]?.id).toBe("item_user_1")
    expect(afterMessages.length).toBe(beforeMessages.length)
    for (let i = 0; i < beforeMessages.length; i++) {
      expect(afterMessages[i]).toBe(beforeMessages[i])
    }
    expect(controller.store.get().has_more).toBe(false)

    // Reconnect loading placeholder (`load.state === "loading"`, `turns: []`) must NOT blank existing turns.
    bridge.receive({
      v: 3,
      type: "aap.snapshot",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: { ...snap, turns: [], load: { state: "loading" } },
    })
    expect(controller.store.get().messages.length).toBe(beforeMessages.length)
    expect(controller.store.get().control?.load?.state).toBe("loading")

    // A genuinely new epoch (e.g. rewind/reload) replaces history cleanly.
    bridge.receive({
      v: 3,
      type: "aap.snapshot",
      device_id: "dev_mock_mac",
      session_id: snap.session.id,
      snapshot: { ...snap, epoch: "epoch_reloaded_2" },
    })
    expect(controller.store.get().messages[0]?.id).not.toBe("item_user_1")
    expect(controller.store.get().has_more).toBe(true)

    unbind()
    bridge.dispose()
  })

  it("resets scroll_state deduplication on chrome.route so returning to a scrolled-up chat re-syncs native's scroll-to-bottom pill", () => {
    const { bridge, sent } = makeTestBridge()

    bridge.reportScrollState(false, 640)
    expect(sent.filter((m) => m.type === "scroll_state")).toHaveLength(1)

    // Duplicate far-from-bottom scroll state is deduplicated within the same route.
    bridge.reportScrollState(false, 720)
    expect(sent.filter((m) => m.type === "scroll_state")).toHaveLength(1)

    // Returning to the same chat via chrome.route (e.g. Chat -> NewSession -> Chat) clears the cache.
    bridge.receive({
      v: 3,
      type: "chrome.route",
      kind: "chat",
      device_id: "dev_mock_mac",
      session_id: "ses_1",
    })

    bridge.reportScrollState(false, 720)
    expect(sent.filter((m) => m.type === "scroll_state")).toHaveLength(2)
    bridge.dispose()
  })
})

describe("MobileTunnelAdapter (whitelisted RPC proxy + streams + term.* duplex)", () => {
  it("enforces the 7-service whitelist and proxies unary RPCs & PairingErrors", async () => {
    const { bridge, sent } = makeTestBridge()
    const tunnel = createMobileTunnelAdapter(bridge)
    const device = { id: "dev_1", mode_hint: "encrypted" as const, presence: "online" as const }

    expect(isAllowedBridgeService("aa.v3.Device")).toBe(true)
    expect(isAllowedBridgeService("aa.v3.Control")).toBe(false)
    expect(isAllowedBridgeService("aa.v3.LocalAdmin")).toBe(false)
    expect(isAllowedBridgeService("aa.v3.DeviceAdmin")).toBe(false)

    // Forbidden service rejected before even hitting the wire.
    await expect(
      bridge.rpcUnary("dev_1", "aa.v3.LocalAdmin", "status", {})
    ).rejects.toBeInstanceOf(PermissionDeniedError)
    expect(sent).toHaveLength(0)

    // Allowed service (`Device/info`) succeeds through `DeviceTunnelManager`.
    const infoPromise = tunnel.getDeviceInfo(device)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const rpcMsg = sent[0]!
    expect(rpcMsg.type).toBe("rpc.unary")
    if (rpcMsg.type === "rpc.unary") {
      expect(rpcMsg.device_id).toBe("dev_1")
      expect(rpcMsg.service).toBe("aa.v3.Device")
      expect(rpcMsg.method).toBe("info")
      bridge.receive({
        v: 3,
        type: "rpc.unary.result",
        req_id: rpcMsg.req_id,
        ok: true,
        data: {
          device_id: "dev_1",
          device_name: "Studio",
          device_color: null,
          platform: "macos",
          arch: "arm64",
          hostname: "studio.local",
          os_release: "26.0",
          node_version: "24.0.0",
          uptime_seconds: 100,
          max_rpc_file_bytes: 10485760,
          connector_version: "3.0.0",
          mode: "encrypted",
          allow_mcp: true,
          scratch_root: "/tmp",
          settings: {
            idle_sleep_seconds: 1800,
            sort_mode: "recent",
            default_cwd: "/work",
            device_name: "Studio",
            device_color: null,
          },
        },
      })
    }
    const info = await infoPromise
    expect(info.hostname).toBe("studio.local")

    // E2EE error code reconstructs as `PairingError`.
    const errPromise = tunnel.getDeviceInfo(device)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const errMsg = sent[1]!
    if (errMsg.type === "rpc.unary") {
      bridge.receive({
        v: 3,
        type: "rpc.unary.result",
        req_id: errMsg.req_id,
        ok: false,
        error_code: "e2e_not_paired",
        error_message: "Pair first",
      })
    }
    await expect(errPromise).rejects.toBeInstanceOf(PairingError)

    await tunnel.closeAll()
    bridge.dispose()
  })

  it("streams server-stream items and sends rpc.stream.cancel when aborted", async () => {
    const { bridge, sent } = makeTestBridge()
    const tunnel = createMobileTunnelAdapter(bridge)
    const device = { id: "dev_1", mode_hint: "normal" as const, presence: "online" as const }
    const abort = new AbortController()

    const received: number[] = []
    const iter = tunnel.watchLogs(device, { tail: 10 }, abort.signal)
    const next1 = iter.next()

    await vi.waitFor(() => expect(sent.some((m) => m.type === "rpc.stream.open")).toBe(true))
    const openMsg = sent.find((m) => m.type === "rpc.stream.open")
    expect(openMsg).toBeDefined()
    if (openMsg?.type === "rpc.stream.open") {
      expect(openMsg.service).toBe("aa.v3.Logs")
      expect(openMsg.method).toBe("watch")
      bridge.receive({
        v: 3,
        type: "rpc.stream.frame",
        stream_id: openMsg.stream_id,
        item: { seq: 1, ts: "2026-12-11T00:00:00Z", level: "info", source: "mesh", message: "hi" },
      })
      const r1 = await next1
      expect(r1.done).toBe(false)
      if (!r1.done) received.push(r1.value.seq)

      abort.abort()
      expect(sent.some((m) => m.type === "rpc.stream.cancel" && m.stream_id === openMsg.stream_id)).toBe(true)
    }
    expect(received).toEqual([1])

    await tunnel.closeAll()
    bridge.dispose()
  })

  it("bridges terminal attach duplex over term.* and resolves term.key actions", async () => {
    const { bridge, sent } = makeTestBridge()
    const tunnel = createMobileTunnelAdapter(bridge)
    const device = { id: "dev_1", mode_hint: "normal" as const, presence: "online" as const }

    const duplex = await tunnel.attachTerminal(device, {
      id: "term_9",
      mode: "control",
      cols: 80,
      rows: 24,
      label: "iOS",
    })
    expect(sent[0]).toMatchObject({
      v: 3,
      type: "term.attach",
      terminal_id: "term_9",
      device_id: "dev_1",
      cols: 80,
      rows: 24,
    })

    const dataB64 = textToBase64("ls -la\r")
    await duplex.send({ type: "input", data: dataB64, generation: 1 })
    expect(sent[1]).toMatchObject({
      v: 3,
      type: "term.input",
      terminal_id: "term_9",
      data: dataB64,
    })

    const nextFrame = duplex.next()
    bridge.receive({
      v: 3,
      type: "term.output",
      terminal_id: "term_9",
      data: textToBase64("README.md\r\n"),
      seq: 2,
    })
    const res = await nextFrame
    expect(res.done).toBe(false)
    if (!res.done) {
      expect(res.value.type).toBe("output")
    }

    await duplex.cancel()
    expect(sent.some((m) => m.type === "term.detach" && m.terminal_id === "term_9")).toBe(true)

    expect(resolveTermKeyAction({ key: "Esc" })).toEqual({
      kind: "key",
      key: "escape",
      mods: { ctrl: false, alt: false, shift: false },
    })
    expect(resolveTermKeyAction({ key: "c", ctrl: true })).toEqual({
      kind: "text",
      data: "\x03",
    })
    expect(resolveTermKeyAction({ key: "ctrl" })).toEqual({ kind: "toggle_ctrl" })

    bridge.dispose()
  })
})

describe("MobileControlHttpAdapter (relative-path HTTP proxy)", () => {
  it("validates relative paths, strips auth/cookie headers, and serves control-http Drive calls", async () => {
    expect(validateBridgeRelativePath("/drive/entries?path=%2F")).toBe("/drive/entries?path=%2F")
    expect(() => validateBridgeRelativePath("https://evil.example/drive")).toThrow()
    expect(() => validateBridgeRelativePath("//evil.example/drive")).toThrow()
    expect(() => validateBridgeRelativePath("/drive/../secret")).toThrow()
    expect(() => validateBridgeRelativePath("/drive\r\nX-Inject: 1")).toThrow()

    const { bridge, sent } = makeTestBridge()
    const adapter = new MobileControlHttpAdapter(bridge)
    const uninstall = adapter.install()

    try {
      const promise = listDriveEntries("/api/control", "fake-should-be-stripped", "/报告")
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      const req = sent[0]!
      expect(req.type).toBe("http.request")
      if (req.type === "http.request") {
        expect(req.method).toBe("GET")
        expect(req.path).toBe("/drive/entries?path=%2F%E6%8A%A5%E5%91%8A")
        expect(req.headers.authorization).toBeUndefined()
        expect(req.headers.Authorization).toBeUndefined()
        expect(req.headers.cookie).toBeUndefined()

        const payload = {
          path: "/报告",
          ref: "drive:/报告",
          folders: [],
          files: [],
          total_files: 0,
          quota: {
            enabled: true,
            used_bytes: 0,
            quota_bytes: 1024,
            max_file_bytes: 512,
            default_retention_days: 30,
          },
        }
        bridge.receive({
          v: 3,
          type: "http.response",
          req_id: req.req_id,
          status: 200,
          headers: { "content-type": "application/json" },
          body_base64: utf8ToBase64(JSON.stringify(payload)),
        })
      }

      const listing = await promise
      expect(listing.path).toBe("/报告")
      expect(listing.ref).toBe("drive:/报告")
      expect(base64ToUtf8(utf8ToBase64("中文 UTF-8 🚀"))).toBe("中文 UTF-8 🚀")
    } finally {
      uninstall()
      bridge.dispose()
    }
  })

  it("fetches large HTTP bodies via body_blob_url with zero Base64 decoding", async () => {
    const { bridge, sent } = makeTestBridge()
    const adapter = new MobileControlHttpAdapter(bridge)
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true, items: 42 }), { status: 200 }))

    try {
      const reqPromise = adapter.request("/drive/entries?path=%2F")
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      const req = sent[0]!
      if (req.type === "http.request") {
        bridge.receive({
          v: 3,
          type: "http.response",
          req_id: req.req_id,
          status: 200,
          headers: { "content-type": "application/json" },
          body_base64: "",
          body_blob_url: "aa-app://blob/test-token-123",
        })
      }
      const res = await reqPromise
      expect(res.ok).toBe(true)
      expect(fetchSpy).toHaveBeenCalledWith("aa-app://blob/test-token-123", undefined)
      expect(JSON.parse(await res.text())).toEqual({ ok: true, items: 42 })
    } finally {
      fetchSpy.mockRestore()
      bridge.dispose()
    }
  })
})

describe("MobileNativeUiAdapter (native overlays & nav takeover)", () => {
  it("bridges ui.confirm, ui.menu, ui.prompt, ui.toast, ui.image_viewer, and nav.*", async () => {
    const { bridge, sent } = makeTestBridge()

    const confirmP = nativeConfirm(
      {
        title: "删除文件",
        message: "删除后不可恢复",
        confirmLabel: "删除",
        cancelLabel: "取消",
        destructive: true,
      },
      bridge
    )
    const confirmReq = sent[0]!
    expect(confirmReq.type).toBe("ui.confirm")
    if (confirmReq.type === "ui.confirm") {
      bridge.receive({
        v: 3,
        type: "ui.result",
        req_id: confirmReq.req_id,
        result: { confirmed: true },
      })
    }
    expect(await confirmP).toBe(true)

    const menuP = nativeMenu(
      {
        title: "操作",
        options: [
          { id: "rename", label: "重命名", symbol: "pencil" },
          { id: "delete", label: "删除", symbol: "trash", destructive: true },
        ],
      },
      bridge
    )
    const menuReq = sent[1]!
    if (menuReq.type === "ui.menu") {
      bridge.receive({
        v: 3,
        type: "ui.result",
        req_id: menuReq.req_id,
        result: { selected_id: "rename" },
      })
    }
    expect(await menuP).toBe("rename")

    const promptP = nativePrompt(
      {
        title: "新建文件夹",
        placeholder: "文件夹名",
        initialValue: "Specs",
        confirmLabel: "创建",
      },
      bridge
    )
    const promptReq = sent[2]!
    if (promptReq.type === "ui.prompt") {
      bridge.receive({
        v: 3,
        type: "ui.result",
        req_id: promptReq.req_id,
        result: { cancelled: false, value: "Specs 2026" },
      })
    }
    expect(await promptP).toBe("Specs 2026")

    nativeToast("已保存", "success", bridge)
    nativeImageViewer({ title: "photo.png", path: "/a/photo.png", deviceId: "dev_1" }, bridge)
    nativeOpenPreview("https://preview.example.test", bridge)
    nativeOpenLink("https://docs.example.test", bridge)
    nativeOpenFile("dev_1", "/docs/spec.pdf", 12, bridge)

    expect(sent.map((m) => m.type)).toEqual([
      "ui.confirm",
      "ui.menu",
      "ui.prompt",
      "ui.toast",
      "ui.image_viewer",
      "nav.open_preview",
      "nav.open_link",
      "nav.open_file",
    ])
    expect(isNativeExternalDocumentPath("/a/b/report.pdf")).toBe(true)
    expect(isNativeExternalDocumentPath("/a/b/slides.pptx")).toBe(true)
    expect(isNativeExternalDocumentPath("/a/b/index.ts")).toBe(false)
    expect(contextIconToSymbol("trash")).toBe("trash")
    expect(normalizeSonnerTone("warning")).toBe("warning")
    expect(reactNodeToPlainText(["Hello", " ", "World"])).toBe("Hello   World")

    // Context menu dispatch routes through native `ui.menu` when mobile bridge is active.
    setMobileBridgeForTests(bridge)
    setMobileBridgeActive(true)
    try {
      const onCopy = vi.fn()
      const dispatched = dispatchContextMenuAt(
        [{ id: "copy", label: "复制", icon: "copy", onSelect: onCopy }],
        { x: 10, y: 20, fromKeyboard: false },
        false
      )
      expect(dispatched).toBe(true)
      const ctxReq = sent[sent.length - 1]!
      expect(ctxReq.type).toBe("ui.menu")
      if (ctxReq.type === "ui.menu") {
        bridge.receive({
          v: 3,
          type: "ui.result",
          req_id: ctxReq.req_id,
          result: { selected_id: "copy" },
        })
      }
      await Promise.resolve()
      expect(onCopy).toHaveBeenCalledTimes(1)
    } finally {
      setMobileBridgeActive(false)
      setMobileBridgeForTests(null)
      bridge.dispose()
    }
  })

  it("retains cold-start batch [chrome.route, aap.snapshot] without dropping initial timeline", () => {
    const { bridge } = makeTestBridge()
    const controller = new AapChatController(bridge)
    const unbind = controller.bind()

    // Simulate `MobileEmbedProviders` reacting to `chrome.route` in the same native batch
    // that flushes `aap.snapshot` right after `ready` (before lazy EmbedChatView mounts).
    const offRoute = bridge.on("chrome.route", (msg) => {
      if (msg.kind === "chat" && msg.device_id && msg.session_id) {
        controller.resetForSession(msg.device_id, msg.session_id)
      }
    })

    const snap = buildMockAapSnapshot()
    bridge.receive({
      v: 3,
      type: "batch",
      messages: [
        {
          v: 3,
          type: "chrome.route",
          kind: "chat",
          device_id: "dev_mock_mac",
          session_id: snap.session.id,
        },
        {
          v: 3,
          type: "aap.snapshot",
          device_id: "dev_mock_mac",
          session_id: snap.session.id,
          snapshot: snap,
        },
      ],
    })

    expect(controller.getMeta().loaded).toBe(true)
    expect(controller.store.snapshot().messages.length).toBeGreaterThan(0)

    // Idempotent `resetForSession` once lazy `EmbedChatView` mounts must preserve the snapshot.
    controller.resetForSession("dev_mock_mac", snap.session.id)
    expect(controller.getMeta().loaded).toBe(true)
    expect(controller.store.snapshot().messages.length).toBeGreaterThan(0)

    offRoute()
    unbind()
    bridge.dispose()
  })

  it("provides zero-eval MeshCallError hierarchy and blocks direct Mesh/Router/E2E in mobile stub", () => {
    const timeoutErr = StubMeshCallError.fromCode(StubErrorCode.DEADLINE_EXCEEDED, "timed out", {
      retryable: true,
      details: { source: "client", reason: "timeout" },
    })
    expect(timeoutErr).toBeInstanceOf(StubDeadlineExceededError)
    expect(timeoutErr.retryable).toBe(true)
    expect(timeoutErr.source).toBe("client")
    expect(timeoutErr.reason).toBe("timeout")

    const unauthErr = StubMeshCallError.fromCode(StubErrorCode.UNAUTHENTICATED, "expired")
    expect(unauthErr).toBeInstanceOf(StubUnauthenticatedError)

    expect(() => new StubRouter()).toThrow(/disabled in AA_MOBILE_EMBED/)
    expect(() => new StubMesh()).toThrow(/disabled in AA_MOBILE_EMBED/)
    expect(() => stubGenerateE2EKey()).toThrow(/disabled in AA_MOBILE_EMBED/)
  })

  it("emits nav.open_session, nav.open_new_session, nav.open_device_settings, and nav.pair_device", () => {
    const { bridge, sent } = makeTestBridge()
    bridge.navOpenSession("dev_1", "claude:ses_42")
    bridge.navOpenNewSession({ deviceId: "dev_1", agentId: "claude", cwd: "/Users/dev/app" })
    bridge.navOpenDeviceSettings("dev_1", "encryption")
    bridge.navOpenDeviceSettings("dev_1")
    bridge.navPairDevice("dev_1")

    expect(sent).toEqual([
      { v: 3, type: "nav.open_session", device_id: "dev_1", session_id: "claude:ses_42" },
      {
        v: 3,
        type: "nav.open_new_session",
        device_id: "dev_1",
        agent_id: "claude",
        cwd: "/Users/dev/app",
      },
      { v: 3, type: "nav.open_device_settings", device_id: "dev_1", section: "encryption" },
      { v: 3, type: "nav.open_device_settings", device_id: "dev_1" },
      { v: 3, type: "nav.pair_device", device_id: "dev_1" },
    ])

    let receivedPaired: boolean | undefined
    const off = bridge.on("chrome.route", (msg) => {
      receivedPaired = msg.paired
    })
    bridge.receive({
      v: 3,
      type: "chrome.route",
      kind: "device",
      device_id: "dev_1",
      encrypted: true,
      paired: false,
    })
    expect(receivedPaired).toBe(false)
    off()
    bridge.dispose()
  })

  it("emits nav.download_file with optional filename and advertises the capability", () => {
    const { bridge, sent } = makeTestBridge()
    bridge.sendReady()
    expect(sent[0]).toMatchObject({
      v: 3,
      type: "ready",
      capabilities: expect.arrayContaining(["nav.download_file"]),
    })

    nativeDownloadFile("dev_1", "/work/report.pdf", "report.pdf", bridge)
    nativeDownloadFile("dev_1", "/work/notes.txt", "   ", bridge)
    bridge.navDownloadFile("dev_1", "/work/README.md")

    expect(sent.slice(1)).toEqual([
      { v: 3, type: "nav.download_file", device_id: "dev_1", path: "/work/report.pdf", filename: "report.pdf" },
      { v: 3, type: "nav.download_file", device_id: "dev_1", path: "/work/notes.txt" },
      { v: 3, type: "nav.download_file", device_id: "dev_1", path: "/work/README.md" },
    ])
    bridge.dispose()
  })

  it("attaches tapped element anchor rect to ui.menu and ui.confirm", async () => {
    const sent: WebToNativeMessage[] = []
    const listeners = new Map<string, (ev: Event) => void>()
    const fakeWin = {
      addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        listeners.set(type, fn)
      }),
      removeEventListener: vi.fn(),
    } as unknown as Window

    const bridge = new MobileBridge({
      window: fakeWin,
      transport: "ios",
      send: (msg) => sent.push(msg),
    })

    const fakeButton = {
      getBoundingClientRect: () => ({ left: 344, top: 612, width: 32, height: 32 }),
    }
    listeners.get("click")?.({ target: fakeButton } as unknown as Event)

    const menuPromise = bridge.uiMenu({
      title: "会话操作",
      options: [{ id: "open", label: "打开对话", symbol: "bubble.left" }],
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      v: 3,
      type: "ui.menu",
      title: "会话操作",
      anchor: { x: 344, y: 612, width: 32, height: 32 },
    })
    const reqId = (sent[0] as { req_id: string }).req_id
    bridge.receive({ v: 3, type: "ui.result", req_id: reqId, result: { selected_id: "open" } })
    await expect(menuPromise).resolves.toBe("open")
    bridge.dispose()
  })
})
