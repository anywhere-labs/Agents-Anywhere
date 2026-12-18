import { pasteboard, systemDateTime } from "@kit.BasicServicesKit";
import { image } from "@kit.ImageKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { vibrator } from "@kit.SensorServiceKit";
import { webview } from "@kit.ArkWeb";
import {
  BridgeInsets,
  BridgeOutboundQueue,
  escapeJsonForEval,
  makeBridgeMessage,
  mapBridgeError,
  NativeBarAction,
  ProxyHttpResult,
} from "@aa/core";
import { JsonObject, JsonValue, ServerStream } from "meshcall";
import { AppStore, MainDestination } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAWebBridge";

const EMBED_HOST: string = "appassets.agentsanywhere.local";
const EMBED_ENTRY_URL: string = "https://" + EMBED_HOST + "/embed.html";

function guessMimeType(path: string): string {
  const lower: string = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) {
    return "text/css; charset=utf-8";
  }
  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".svg")) {
    return "image/svg+xml";
  }
  if (lower.endsWith(".png")) {
    return "image/png";
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  if (lower.endsWith(".woff2")) {
    return "font/woff2";
  }
  if (lower.endsWith(".woff")) {
    return "font/woff";
  }
  if (lower.endsWith(".ttf")) {
    return "font/ttf";
  }
  if (lower.endsWith(".txt")) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

function buildPreviewAapSnapshot(deviceId: string, sessionId: string): JsonValue {
  const store: AppStore = AppStore.getInstance();
  let title: string = "HarmonyOS ArkTS SDK 与 Noise_IK 隧道联调";
  let agentId: string = "claude-code";
  let cwd: string = "~/code/github/Agents-Anywhere";
  for (let i = 0; i < store.sessions.length; i++) {
    if (store.sessions[i].deviceId === deviceId && store.sessions[i].sessionId === sessionId) {
      title = store.sessions[i].title;
      agentId = store.sessions[i].agent;
      cwd = store.sessions[i].cwd;
      break;
    }
  }
  const agentTitle: string =
    agentId === "codex" ? "Codex" : (agentId === "antigravity" ? "Antigravity" : "Claude Code");
  const replyMarkdown: string =
    "已完成 **HarmonyOS 7（API 26）** 端到端对齐：\n\n" +
    "- **`aa.native/3` 协议完整打通**：`chrome.theme`、`chrome.route`、`aap.snapshot` 与 `rpc.unary` 字段已与 `web-v3/out-mobile` 严格一致。\n" +
    "- **Noise_IK + SAS 8 位配对**：使用原生 `@ohos.security.cryptoFramework` X25519 + ChaCha20-Poly1305 与 BLAKE2s 完成真加密通信。\n" +
    "- **液态玻璃输入框**：独立 `48vp` 圆形 `[+]` 菜单与单行胶囊可在聚焦时平滑形变为双行卡片，支持模型、思考深度滑条与权限模式切换。\n\n" +
    "```ts\n" +
    "window.aa.receive({\n" +
    "  v: 3,\n" +
    "  type: \"chrome.theme\",\n" +
    "  scheme: \"light\",\n" +
    "  insets: { top: 100, bottom: 90, left: 0, right: 0 }\n" +
    "});\n" +
    "```";
  const raw: string =
    "{" +
    "\"session\":{" +
    "\"id\":" + JSON.stringify(sessionId) + "," +
    "\"agent\":{\"id\":" + JSON.stringify(agentId) + ",\"title\":" + JSON.stringify(agentTitle) + "}," +
    "\"title\":" + JSON.stringify(title) + "," +
    "\"cwd\":" + JSON.stringify(cwd) + "," +
    "\"branch\":\"feat/hm/harmony-v3\"," +
    "\"status\":\"idle\"," +
    "\"created_at\":\"2026-12-18T12:00:00Z\"," +
    "\"updated_at\":\"2026-12-18T13:20:00Z\"," +
    "\"turn_count\":1," +
    "\"capabilities\":{" +
    "\"send\":{\"supported\":true,\"available\":true}," +
    "\"steer\":{\"supported\":true,\"available\":true}," +
    "\"queue\":{\"supported\":true,\"available\":true}," +
    "\"interrupt\":{\"supported\":true,\"available\":true}," +
    "\"rename\":{\"supported\":true,\"available\":true}," +
    "\"delete\":{\"supported\":true,\"available\":true}," +
    "\"fork\":{\"supported\":false,\"available\":false}," +
    "\"rewind\":{\"supported\":false,\"available\":false}," +
    "\"compact\":{\"supported\":true,\"available\":true}," +
    "\"compact_instructions\":{\"supported\":false,\"available\":false}," +
    "\"set_selections\":{\"supported\":true,\"available\":true}," +
    "\"run_command\":{\"supported\":true,\"available\":true}," +
    "\"input_image\":{\"supported\":true,\"available\":true}," +
    "\"input_file\":{\"supported\":true,\"available\":true}," +
    "\"input_audio\":{\"supported\":false,\"available\":false}" +
    "}," +
    "\"selections\":[]," +
    "\"commands\":[]," +
    "\"actions\":[]," +
    "\"ext\":{\"aa/pinned\":true}" +
    "}," +
    "\"load\":{\"state\":\"ready\"}," +
    "\"epoch\":\"ep_harmony_preview\"," +
    "\"has_more\":false," +
    "\"queued\":[]," +
    "\"interactions\":[]," +
    "\"slots\":[]," +
    "\"turns\":[{" +
    "\"id\":\"turn_hm_1\"," +
    "\"seq\":1," +
    "\"status\":\"completed\"," +
    "\"started_at\":\"2026-12-18T13:18:00Z\"," +
    "\"ended_at\":\"2026-12-18T13:19:42Z\"," +
    "\"items\":[" +
    "{\"id\":\"item_user_1\",\"seq\":1,\"type\":\"user\",\"parts\":[{\"type\":\"text\",\"text\":\"请帮我把 HarmonyOS 7 的 `aa.native/3` 双向桥接、Noise_IK 加密隧道和液态玻璃输入框全部对齐到 iOS 规格。\"}]}," +
    "{\"id\":\"item_think_1\",\"seq\":2,\"type\":\"thinking\",\"text\":\"正在核对 web-v3/lib/mobile-embed/protocol.ts 中的 chrome.theme、chrome.route、aap.snapshot 契约字段，以及 iOS ChatComposer Plan B 的液态玻璃形变尺寸。\"}," +
    "{\"id\":\"item_tool_1\",\"seq\":3,\"type\":\"tool\",\"kind\":\"edit\",\"title\":\"Edit harmony-v3/entry/src/main/ets/web/EmbeddedWebHost.ets\",\"status\":\"completed\",\"input\":{\"path\":\"harmony-v3/entry/src/main/ets/web/EmbeddedWebHost.ets\"},\"output\":\"Aligned chrome.theme (scheme + insets), flat chrome.route, and aap.snapshot with aa.native/3.\"}," +
    "{\"id\":\"item_msg_1\",\"seq\":4,\"type\":\"message\",\"parts\":[{\"type\":\"text\",\"text\":" + JSON.stringify(replyMarkdown) + "}]}" +
    "]" +
    "}]" +
    "}";
  return JsonValue.parse(raw);
}

/**
 * Native JS proxy object exposed into ArkWeb as `window.AndroidAA` (exact transport
 * detected by `web-v3/lib/mobile-embed/bridge.ts` without modifying `out-mobile`).
 */
class NativeJsProxy {
  private readonly onEnvelope: (rawJson: string) => void;

  public constructor(onEnvelope: (rawJson: string) => void) {
    this.onEnvelope = onEnvelope;
  }

  public postMessage(rawJson: string): void {
    this.onEnvelope(rawJson);
  }
}

export class EmbeddedWebController {
  public readonly webController: webview.WebviewController = new webview.WebviewController();
  public readonly outbound: BridgeOutboundQueue;
  private readonly activeStreams: Map<string, ServerStream<JsonValue>> = new Map<string, ServerStream<JsonValue>>();
  private aapWatchStream: ServerStream<JsonValue> | null = null;
  private aapWatchKey: string = "";
  private lastInsets: BridgeInsets = new BridgeInsets(100, 96, 0, 0);

  public onChromeTitle: (title: string, subtitle: string) => void = () => {};
  public onChromeActions: (actions: Array<NativeBarAction>) => void = () => {};
  public onScrollAtBottom: (atBottom: boolean) => void = () => {};
  public onWebReady: () => void = () => {};
  public onContentVisualUpdate: (isMotion: boolean) => void = () => {};
  public onContentScrollY: (scrollYVp: number) => void = () => {};
  public onContentDirty: () => void = () => {};
  public onSurfaceIdReady: (surfaceId: string) => void = () => {};
  public onTouchInteraction: (durationMs: number) => void = () => {};
  private probedSurface: boolean = false;
  private cachedSurfaceId: string = "";

  public getWebSurfaceId(): string {
    if (this.cachedSurfaceId.length > 0) {
      return this.cachedSurfaceId;
    }
    try {
      const sid: string = this.webController.getSurfaceId();
      if (sid.length > 0) {
        this.cachedSurfaceId = sid;
      }
    } catch (_e) {
      // Not initialized yet
    }
    return this.cachedSurfaceId;
  }

  public constructor() {
    this.outbound = new BridgeOutboundQueue((payloadJson: string) => {
      const escaped: string = escapeJsonForEval(payloadJson);
      const script: string = "window.aa && window.aa.receive(" + escaped + ");";
      try {
        this.webController.runJavaScript(script);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "runJavaScript failed: %{public}s", String(err));
      }
    });
  }

  public createJsProxy(): NativeJsProxy {
    return new NativeJsProxy((rawJson: string) => {
      this.handleInboundEnvelope(rawJson);
    });
  }

  /**
   * Sends exact `ChromeThemeMessage` + `ChromeLocaleMessage` matching `web-v3/lib/mobile-embed/protocol.ts`.
   */
  public sendTheme(isDark: boolean, locale: string, insets?: BridgeInsets): void {
    if (insets !== undefined) {
      this.lastInsets = insets;
    }
    const msg: JsonObject = makeBridgeMessage("chrome.theme");
    msg.set("scheme", JsonValue.fromString(isDark ? "dark" : "light"));
    msg.set("insets", this.lastInsets.toJson());
    msg.set("font_scale", JsonValue.fromNumber(1.0));
    msg.set("reduce_motion", JsonValue.fromBool(false));
    msg.set("high_contrast", JsonValue.fromBool(false));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));

    const locMsg: JsonObject = makeBridgeMessage("chrome.locale");
    locMsg.set("locale", JsonValue.fromString(locale));
    this.outbound.enqueueImmediate(JsonValue.fromObject(locMsg));

    // Match `ios-v3/WebViewPool.swift:1476`: pin root canvas background explicitly to `#000000`/`#FFFFFF`
    // so Chromium/ArkWeb never paints its default `#121212` `color-scheme: dark` viewport under transparent `html/body`.
    this.applyCanvasBackground(isDark);
  }

  public applyCanvasBackground(isDark: boolean): void {
    const bg: string = isDark ? "#000000" : "#FFFFFF";
    const cssScript: string =
      "(function(){var bg='" +
      bg +
      "';var el=document.getElementById('aa-hm-canvas');if(!el){el=document.createElement('style');el.id='aa-hm-canvas';(document.head||document.documentElement).appendChild(el);}el.textContent='html,body{background:'+bg+' !important;}';})();";
    try {
      this.webController.runJavaScript(cssScript);
    } catch (_e) {
      // Ignored before web page finishes first load; re-applied in onPageEnd.
    }
  }

  /**
   * Observes DOM content mutations & layout resizes inside `[data-embed-thread]` (streaming markdown,
   * images loading, code blocks expanding) and sends rAF-coalesced `ui.content_dirty` signals.
   * Global scrolling is tracked exclusively by native `Web.onScroll` (in vp) to avoid duplicate
   * conflicting CSS-px vs vp scroll races!
   */
  public installContentDirtyObserver(): void {
    const script: string =
      "(function(){if(window.__aaHmContentObserver)return;window.__aaHmContentObserver=true;" +
      "var scheduled=false;" +
      "function notify(){scheduled=false;if(window.AndroidAA&&window.AndroidAA.postMessage){" +
      "try{window.AndroidAA.postMessage(JSON.stringify({v:3,type:'ui.content_dirty'}));}catch(e){}}}" +
      "function markDirty(){if(!scheduled){scheduled=true;requestAnimationFrame(notify);}}" +
      "var root=document.querySelector('[data-embed-thread]')||document.body||document.documentElement;" +
      "if(typeof MutationObserver==='function'&&root){" +
      "new MutationObserver(markDirty).observe(root,{childList:true,characterData:true,subtree:true});}" +
      "if(typeof ResizeObserver==='function'&&root){" +
      "new ResizeObserver(markDirty).observe(root);}" +
      "})();";
    try {
      this.webController.runJavaScript(script);
    } catch (_e) {
      // Ignore if web page not ready yet
    }
  }

  /**
   * One-shot runtime capability probe for ArkWeb `getSurfaceId()` -> `GetLastFlushedBufferV2` / `EGLImageKHR`
   * and `image.createPixelMapFromSurface(surfaceId, region)` latency.
   */
  public probeArkWebSurfaceOnce(): void {
    if (this.probedSurface) {
      return;
    }
    this.probedSurface = true;
    setTimeout(() => {
      try {
        const sid: string = this.getWebSurfaceId();
        if (sid.length === 0) {
          hilog.info(LOG_DOMAIN, LOG_TAG, "ArkWeb getSurfaceId returned empty string");
          return;
        }
        LiquidGlassBackdropHub.getInstance()
          .probeSurfaceBuffer(sid)
          .then((res: string) => {
            hilog.info(LOG_DOMAIN, LOG_TAG, "ArkWeb surfaceId=%{public}s nativeProbe=%{public}s", sid, res);
            if (res.startsWith("ok:") && res.includes("eglImg=1") && res.includes("extProg=1")) {
              this.onSurfaceIdReady(sid);
            }
          })
          .catch(() => {});

        const t0: number = systemDateTime.getUptime(systemDateTime.TimeType.ACTIVE, false);
        image
          .createPixelMapFromSurface(sid, { x: 0, y: 0, size: { width: 640, height: 320 } })
          .then((pm: image.PixelMap) => {
            const dt: number = systemDateTime.getUptime(systemDateTime.TimeType.ACTIVE, false) - t0;
            hilog.info(LOG_DOMAIN, LOG_TAG, "ArkWeb createPixelMapFromSurface(640x320) ok in %{public}dms", Math.round(dt));
            pm.release().catch(() => {});
          })
          .catch((err: Error) => {
            hilog.info(LOG_DOMAIN, LOG_TAG, "ArkWeb createPixelMapFromSurface failed: %{public}s", String(err));
          });
      } catch (err) {
        hilog.info(LOG_DOMAIN, LOG_TAG, "ArkWeb surface probe threw: %{public}s", String(err));
      }
    }, 350);
  }

  public sendInsets(insets: BridgeInsets): void {
    this.lastInsets = insets;
    const store: AppStore = AppStore.getInstance();
    this.sendTheme(store.isDarkEffective(), store.locale, insets);
  }

  /**
   * Sends flat `ChromeRouteMessage` matching `web-v3/lib/mobile-embed/protocol.ts`.
   */
  public sendRoute(dest: MainDestination): void {
    if (dest.kind === "newSession") {
      this.stopAapWatch();
      return;
    }
    const msg: JsonObject = makeBridgeMessage("chrome.route");
    if (dest.kind === "chat") {
      msg.set("kind", JsonValue.fromString("chat"));
      msg.set("device_id", JsonValue.fromString(dest.deviceId));
      msg.set("session_id", JsonValue.fromString(dest.sessionId));
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
      this.startAapWatch(dest.deviceId, dest.sessionId);
      return;
    }
    if (dest.kind === "device") {
      this.stopAapWatch();
      msg.set("kind", JsonValue.fromString("device"));
      msg.set("device_id", JsonValue.fromString(dest.deviceId));
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
      return;
    }
    if (dest.kind === "drive") {
      this.stopAapWatch();
      msg.set("kind", JsonValue.fromString("drive"));
      msg.set("path", JsonValue.fromString(dest.drivePath));
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
    }
  }

  public triggerAction(actionId: string): void {
    const msg: JsonObject = makeBridgeMessage("chrome.action_trigger");
    msg.set("action_id", JsonValue.fromString(actionId));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
  }

  public scrollToBottom(): void {
    const msg: JsonObject = makeBridgeMessage("scroll");
    msg.set("to", JsonValue.fromString("bottom"));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
  }

  public stopAapWatch(): void {
    this.aapWatchKey = "";
    if (this.aapWatchStream !== null) {
      this.aapWatchStream.cancel();
      this.aapWatchStream = null;
    }
  }

  public startAapWatch(deviceId: string, sessionId: string): void {
    const key: string = deviceId + ":" + sessionId;
    if (this.aapWatchKey === key && this.aapWatchStream !== null) {
      return;
    }
    this.stopAapWatch();
    this.aapWatchKey = key;

    // In local preview mode, push a deterministic AAP v0.1 snapshot immediately so `EmbedChatView`
    // renders a full real Markdown + tool + thinking conversation in both Light & Dark themes.
    const store: AppStore = AppStore.getInstance();
    if (store.isPreviewMode()) {
      const snapMsg: JsonObject = makeBridgeMessage("aap.snapshot");
      snapMsg.set("device_id", JsonValue.fromString(deviceId));
      snapMsg.set("session_id", JsonValue.fromString(sessionId));
      snapMsg.set("snapshot", buildPreviewAapSnapshot(deviceId, sessionId));
      this.outbound.enqueueImmediate(JsonValue.fromObject(snapMsg));
      return;
    }
    this.runAapWatch(deviceId, sessionId, key);
  }

  private async runAapWatch(deviceId: string, sessionId: string, key: string): Promise<void> {
    const store: AppStore = AppStore.getInstance();
    if (store.tunnels === null) {
      return;
    }
    try {
      const req: JsonObject = new Map<string, JsonValue>();
      req.set("session_id", JsonValue.fromString(sessionId));
      const stream: ServerStream<JsonValue> = await store.tunnels.rawServerStream(
        deviceId,
        "aap.v1.Sessions",
        "watch",
        JsonValue.fromObject(req),
      );
      if (this.aapWatchKey !== key) {
        stream.cancel();
        return;
      }
      this.aapWatchStream = stream;
      let first: boolean = true;
      while (this.aapWatchKey === key) {
        const item: JsonValue | null = await stream.next();
        if (item === null) {
          break;
        }
        const msg: JsonObject = makeBridgeMessage(first ? "aap.snapshot" : "aap.event");
        msg.set("device_id", JsonValue.fromString(deviceId));
        msg.set("session_id", JsonValue.fromString(sessionId));
        msg.set(first ? "snapshot" : "event", item);
        first = false;
        this.outbound.enqueue(JsonValue.fromObject(msg));
      }
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch stopped: %{public}s", String(err));
    }
  }

  public dispose(): void {
    this.stopAapWatch();
    this.activeStreams.forEach((s: ServerStream<JsonValue>) => {
      s.cancel();
    });
    this.activeStreams.clear();
    this.outbound.reset();
  }

  // MARK: - Inbound Bridge Protocol (`aa.native/3`)

  private handleInboundEnvelope(rawJson: string): void {
    let val: JsonValue;
    try {
      val = JsonValue.parse(rawJson);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "invalid bridge JSON: %{public}s", String(err));
      return;
    }
    const obj: JsonObject | undefined = val.asObject();
    if (obj === undefined) {
      return;
    }
    const msgType: string = obj.get("type")?.asString() ?? "";
    if (msgType === "batch") {
      const arr: Array<JsonValue> | undefined = obj.get("messages")?.asArray();
      if (arr !== undefined) {
        for (let i = 0; i < arr.length; i++) {
          const itemObj: JsonObject | undefined = arr[i].asObject();
          if (itemObj !== undefined) {
            this.dispatchInbound(itemObj);
          }
        }
      }
      return;
    }
    this.dispatchInbound(obj);
  }

  private dispatchInbound(obj: JsonObject): void {
    const msgType: string = obj.get("type")?.asString() ?? "";
    if (msgType === "ready") {
      this.outbound.markReady();
      this.onWebReady();
      return;
    }
    if (msgType === "rpc.unary") {
      this.handleRpcUnary(obj);
      return;
    }
    if (msgType === "rpc.stream.open") {
      this.handleRpcStreamOpen(obj);
      return;
    }
    if (msgType === "rpc.stream.cancel") {
      const id: string = obj.get("stream_id")?.asString() ?? obj.get("id")?.asString() ?? "";
      const s: ServerStream<JsonValue> | undefined = this.activeStreams.get(id);
      if (s !== undefined) {
        this.activeStreams.delete(id);
        s.cancel();
      }
      return;
    }
    if (msgType === "http.request") {
      this.handleHttpRequest(obj);
      return;
    }
    if (msgType === "chrome.actions") {
      const title: string | undefined = obj.get("title")?.asString();
      const subtitle: string | undefined = obj.get("subtitle")?.asString();
      if (title !== undefined || subtitle !== undefined) {
        this.onChromeTitle(title ?? "", subtitle ?? "");
      }
      const arr: Array<JsonValue> | undefined = obj.get("actions")?.asArray();
      const parsed: Array<NativeBarAction> = [];
      if (arr !== undefined) {
        for (let i = 0; i < arr.length; i++) {
          const item: JsonObject | undefined = arr[i].asObject();
          if (item !== undefined) {
            parsed.push(
              new NativeBarAction(
                item.get("id")?.asString() ?? "",
                item.get("label")?.asString() ?? "",
                item.get("symbol")?.asString() ?? "",
                item.get("destructive")?.asBool() === true,
                item.get("disabled")?.asBool() === true,
              ),
            );
          }
        }
      }
      this.onChromeActions(parsed);
      return;
    }
    if (msgType === "scroll_state") {
      const atBottom: boolean = obj.get("at_bottom")?.asBool() ?? true;
      this.onScrollAtBottom(atBottom);
      return;
    }
    if (msgType === "ui.content_dirty") {
      this.onContentDirty();
      return;
    }
    if (msgType === "haptic") {
      try {
        vibrator.startVibration({ type: "time", duration: 10 }, { id: 0, usage: "touch" });
      } catch (_e) {
        // Ignore on emulator without vibrator
      }
      return;
    }
    if (msgType === "copy") {
      const text: string = obj.get("text")?.asString() ?? "";
      if (text.length > 0) {
        this.copyToPasteboard(text);
      }
      return;
    }
    if (msgType === "ui.toast") {
      const text: string = obj.get("message")?.asString() ?? obj.get("text")?.asString() ?? "";
      if (text.length > 0) {
        AppStore.getInstance().showToast(text);
      }
      return;
    }
    if (msgType === "nav.open_session") {
      const deviceId: string = obj.get("device_id")?.asString() ?? "";
      const sessionId: string = obj.get("session_id")?.asString() ?? "";
      if (deviceId.length > 0 && sessionId.length > 0) {
        AppStore.getInstance().selectDestination(MainDestination.chat(deviceId, sessionId));
      }
      return;
    }
    if (msgType === "nav.open_device") {
      const deviceId: string = obj.get("device_id")?.asString() ?? "";
      if (deviceId.length > 0) {
        AppStore.getInstance().selectDestination(MainDestination.device(deviceId));
      }
      return;
    }
    if (msgType === "nav.open_link" || msgType === "nav.open_url") {
      const url: string = obj.get("url")?.asString() ?? "";
      if (url.startsWith("https://") || url.startsWith("http://")) {
        AppStore.getInstance().openExternalUrl(url);
      }
      return;
    }
    if (msgType === "aap.interact") {
      this.handleAapInteract(obj);
      return;
    }
  }

  private async handleRpcUnary(obj: JsonObject): Promise<void> {
    const reqId: string = obj.get("req_id")?.asString() ?? obj.get("id")?.asString() ?? "";
    const deviceId: string = obj.get("device_id")?.asString() ?? "";
    const service: string = obj.get("service")?.asString() ?? "";
    const method: string = obj.get("method")?.asString() ?? "";
    const payload: JsonValue = obj.get("payload") ?? JsonValue.emptyObject();
    const store: AppStore = AppStore.getInstance();
    try {
      if (store.tunnels === null) {
        throw new Error("设备隧道未就绪");
      }
      const result: JsonValue = await store.tunnels.rawUnary(deviceId, service, method, payload);
      const reply: JsonObject = makeBridgeMessage("rpc.unary.result");
      reply.set("req_id", JsonValue.fromString(reqId));
      reply.set("ok", JsonValue.fromBool(true));
      reply.set("data", result);
      this.outbound.enqueue(JsonValue.fromObject(reply));
    } catch (err) {
      const info = mapBridgeError(err instanceof Error ? err : new Error(String(err)));
      const reply: JsonObject = makeBridgeMessage("rpc.unary.result");
      reply.set("req_id", JsonValue.fromString(reqId));
      reply.set("ok", JsonValue.fromBool(false));
      reply.set("error_code", JsonValue.fromString(info.code));
      reply.set("error_message", JsonValue.fromString(info.message));
      this.outbound.enqueue(JsonValue.fromObject(reply));
    }
  }

  private async handleRpcStreamOpen(obj: JsonObject): Promise<void> {
    const streamId: string = obj.get("stream_id")?.asString() ?? obj.get("id")?.asString() ?? "";
    const deviceId: string = obj.get("device_id")?.asString() ?? "";
    const service: string = obj.get("service")?.asString() ?? "";
    const method: string = obj.get("method")?.asString() ?? "";
    const payload: JsonValue = obj.get("payload") ?? JsonValue.emptyObject();
    const store: AppStore = AppStore.getInstance();
    try {
      if (store.tunnels === null) {
        throw new Error("设备隧道未就绪");
      }
      const stream: ServerStream<JsonValue> = await store.tunnels.rawServerStream(deviceId, service, method, payload);
      this.activeStreams.set(streamId, stream);
      while (true) {
        const item: JsonValue | null = await stream.next();
        if (item === null) {
          break;
        }
        const chunk: JsonObject = makeBridgeMessage("rpc.stream.frame");
        chunk.set("stream_id", JsonValue.fromString(streamId));
        chunk.set("item", item);
        this.outbound.enqueue(JsonValue.fromObject(chunk));
      }
      this.activeStreams.delete(streamId);
      const endMsg: JsonObject = makeBridgeMessage("rpc.stream.close");
      endMsg.set("stream_id", JsonValue.fromString(streamId));
      this.outbound.enqueue(JsonValue.fromObject(endMsg));
    } catch (err) {
      this.activeStreams.delete(streamId);
      const info = mapBridgeError(err instanceof Error ? err : new Error(String(err)));
      const errMsg: JsonObject = makeBridgeMessage("rpc.stream.close");
      errMsg.set("stream_id", JsonValue.fromString(streamId));
      errMsg.set("error_code", JsonValue.fromString(info.code));
      errMsg.set("error_message", JsonValue.fromString(info.message));
      this.outbound.enqueue(JsonValue.fromObject(errMsg));
    }
  }

  private async handleHttpRequest(obj: JsonObject): Promise<void> {
    const reqId: string = obj.get("req_id")?.asString() ?? obj.get("id")?.asString() ?? "";
    const method: string = obj.get("method")?.asString() ?? "GET";
    const path: string = obj.get("path")?.asString() ?? "/";
    const bodyBase64: string | undefined = obj.get("body_base64")?.asString();
    const headersMap: Map<string, string> = new Map<string, string>();
    const rawHeaders: JsonObject | undefined = obj.get("headers")?.asObject();
    if (rawHeaders !== undefined) {
      rawHeaders.forEach((v: JsonValue, k: string) => {
        const s: string | undefined = v.asString();
        if (s !== undefined) {
          headersMap.set(k, s);
        }
      });
    }
    const store: AppStore = AppStore.getInstance();
    try {
      if (store.auth === null) {
        throw new Error("未登录");
      }
      const res: ProxyHttpResult = await store.auth.proxyControlHttp(method, path, headersMap, bodyBase64);
      const reply: JsonObject = makeBridgeMessage("http.response");
      reply.set("req_id", JsonValue.fromString(reqId));
      reply.set("status", JsonValue.fromNumber(res.status));
      const hObj: JsonObject = new Map<string, JsonValue>();
      res.headers.forEach((v: string, k: string) => {
        hObj.set(k, JsonValue.fromString(v));
      });
      reply.set("headers", JsonValue.fromObject(hObj));
      reply.set("body_base64", JsonValue.fromString(res.bodyBase64));
      this.outbound.enqueue(JsonValue.fromObject(reply));
    } catch (err) {
      const reply: JsonObject = makeBridgeMessage("http.response");
      reply.set("req_id", JsonValue.fromString(reqId));
      reply.set("status", JsonValue.fromNumber(502));
      reply.set("headers", JsonValue.emptyObject());
      reply.set("body_base64", JsonValue.fromString(""));
      reply.set("error", JsonValue.fromString(err instanceof Error ? err.message : String(err)));
      this.outbound.enqueue(JsonValue.fromObject(reply));
    }
  }

  private async handleAapInteract(obj: JsonObject): Promise<void> {
    const deviceId: string = obj.get("device_id")?.asString() ?? "";
    const sessionId: string = obj.get("session_id")?.asString() ?? "";
    const interactionId: string = obj.get("interaction_id")?.asString() ?? "";
    const actionId: string = obj.get("action_id")?.asString() ?? "";
    const input: JsonValue | undefined = obj.get("input");
    const store: AppStore = AppStore.getInstance();
    if (store.tunnels === null || deviceId.length === 0 || interactionId.length === 0) {
      return;
    }
    try {
      const req: JsonObject = new Map<string, JsonValue>();
      req.set("session_id", JsonValue.fromString(sessionId));
      req.set("interaction_id", JsonValue.fromString(interactionId));
      req.set("action_id", JsonValue.fromString(actionId));
      if (input !== undefined) {
        req.set("input", input);
      }
      await store.tunnels.rawUnary(deviceId, "aap.v1.Sessions", "respond", JsonValue.fromObject(req));
    } catch (err) {
      AppStore.getInstance().showToast("操作失败：" + (err instanceof Error ? err.message : String(err)));
    }
  }

  private copyToPasteboard(text: string): void {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        AppStore.getInstance().showToast("已复制到剪贴板");
      }).catch(() => {});
    } catch (_e) {
      // Ignore
    }
  }
}

/**
 * Single persistent `ArkWeb` hosting `rawfile/web-embed/` (`web-v3` `out-mobile`)
 * behind `onInterceptRequest` with strict `connect-src 'none'` CSP and `aa.native/3` JS proxy.
 */
@Component
export struct EmbeddedWebHost {
  bridge: EmbeddedWebController = new EmbeddedWebController();
  @Prop @Watch("onThemeOrInsetChanged") isDark: boolean = false;
  @Prop @Watch("onThemeOrInsetChanged") topInsetVp: number = 96;
  @Prop @Watch("onThemeOrInsetChanged") bottomInsetVp: number = 90;
  @Prop destinationKey: string = "";

  @State private loadError: string = "";
  private jsProxy: NativeJsProxy | null = null;

  private onThemeOrInsetChanged(): void {
    this.bridge.sendTheme(
      this.isDark,
      AppStore.getInstance().locale,
      new BridgeInsets(this.topInsetVp, this.bottomInsetVp, 0, 0),
    );
  }

  aboutToAppear(): void {
    this.jsProxy = this.bridge.createJsProxy();
  }

  private resolveRawfilePath(urlStr: string): string {
    const idx: number = urlStr.indexOf(EMBED_HOST);
    if (idx < 0) {
      return "";
    }
    let pathPart: string = urlStr.slice(idx + EMBED_HOST.length);
    const qIdx: number = pathPart.indexOf("?");
    if (qIdx >= 0) {
      pathPart = pathPart.slice(0, qIdx);
    }
    const hashIdx: number = pathPart.indexOf("#");
    if (hashIdx >= 0) {
      pathPart = pathPart.slice(0, hashIdx);
    }
    if (pathPart.length === 0 || pathPart === "/") {
      return "web-embed/embed.html";
    }
    if (pathPart.startsWith("/")) {
      pathPart = pathPart.slice(1);
    }
    if (pathPart.includes("..")) {
      return "";
    }
    return "web-embed/" + pathPart;
  }

  private serveRawfile(rawPath: string): WebResourceResponse {
    const response: WebResourceResponse = new WebResourceResponse();
    const ctx = AppStore.getInstance().abilityContext;
    if (ctx === null || rawPath.length === 0) {
      response.setResponseCode(404);
      response.setReasonMessage("Not Found");
      response.setResponseData("Not Found");
      response.setResponseMimeType("text/plain");
      response.setResponseEncoding("utf-8");
      response.setResponseIsReady(true);
      return response;
    }
    try {
      const bytes: Uint8Array = ctx.resourceManager.getRawFileContentSync(rawPath);
      const mime: string = guessMimeType(rawPath);
      response.setResponseCode(200);
      response.setReasonMessage("OK");
      response.setResponseData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      response.setResponseMimeType(mime.split(";")[0]);
      response.setResponseEncoding("utf-8");
      response.setResponseHeader([
        { headerKey: "Content-Type", headerValue: mime },
        { headerKey: "Cache-Control", headerValue: "no-cache" },
        { headerKey: "X-Content-Type-Options", headerValue: "nosniff" },
        {
          headerKey: "Content-Security-Policy",
          headerValue:
            "default-src 'self' https://" +
            EMBED_HOST +
            "; img-src 'self' https://" +
            EMBED_HOST +
            " data: blob:; font-src 'self' https://" +
            EMBED_HOST +
            " data:; style-src 'self' https://" +
            EMBED_HOST +
            " 'unsafe-inline'; script-src 'self' https://" +
            EMBED_HOST +
            " 'unsafe-inline'; connect-src 'none';",
        },
      ]);
      response.setResponseIsReady(true);
      return response;
    } catch (_err) {
      if (!rawPath.includes(".") && rawPath !== "web-embed/embed.html") {
        return this.serveRawfile("web-embed/embed.html");
      }
      response.setResponseCode(404);
      response.setReasonMessage("Not Found");
      response.setResponseData("Not Found");
      response.setResponseMimeType("text/plain");
      response.setResponseEncoding("utf-8");
      response.setResponseIsReady(true);
      return response;
    }
  }

  build() {
    Stack() {
      Web({ src: EMBED_ENTRY_URL, controller: this.bridge.webController, renderMode: RenderMode.ASYNC_RENDER })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .geolocationAccess(false)
        .mixedMode(MixedMode.None)
        // Never enable Chromium WebDarkMode force-darkening: `web-v3` renders its own OLED
        // pure `#000000` `.dark` theme via `chrome.theme` (`WebDarkMode.On` turns `#000` into `#171717`).
        .darkMode(WebDarkMode.Off)
        .forceDarkAccess(false)
        .backgroundColor(AppTheme.appBackground(this.isDark))
        .javaScriptProxy({
          object: this.jsProxy !== null ? this.jsProxy : this.bridge.createJsProxy(),
          name: "AndroidAA",
          methodList: ["postMessage"],
          controller: this.bridge.webController,
        })
        .onInterceptRequest((event) => {
          if (event === undefined) {
            return null;
          }
          const url: string = event.request.getRequestUrl();
          if (url.startsWith("https://" + EMBED_HOST)) {
            const rawPath: string = this.resolveRawfilePath(url);
            return this.serveRawfile(rawPath);
          }
          const blocked: WebResourceResponse = new WebResourceResponse();
          blocked.setResponseCode(403);
          blocked.setReasonMessage("Blocked by AA Native CSP");
          blocked.setResponseData("");
          blocked.setResponseMimeType("text/plain");
          blocked.setResponseEncoding("utf-8");
          blocked.setResponseIsReady(true);
          return blocked;
        })
        .onPageEnd(() => {
          const store: AppStore = AppStore.getInstance();
          this.bridge.applyCanvasBackground(store.isDarkEffective());
          this.bridge.installContentDirtyObserver();
          this.bridge.probeArkWebSurfaceOnce();
          this.bridge.sendTheme(
            store.isDarkEffective(),
            store.locale,
            new BridgeInsets(this.topInsetVp, this.bottomInsetVp, 0, 0),
          );
          this.bridge.sendRoute(store.destination);
          this.bridge.onContentVisualUpdate(false);
        })
        .onScroll((event) => {
          if (event !== undefined && isFinite(event.yOffset)) {
            this.bridge.onContentScrollY(event.yOffset);
          } else {
            this.bridge.onContentVisualUpdate(true);
          }
        })
        .onTouch((event: TouchEvent) => {
          if (event.type === TouchType.Down || event.type === TouchType.Move) {
            this.bridge.onTouchInteraction(450);
          } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
            this.bridge.onTouchInteraction(1000);
            this.bridge.onContentVisualUpdate(true);
          }
        })
        .onErrorReceive((event) => {
          if (event !== undefined) {
            this.loadError = event.error.getErrorInfo();
          }
        })
        .width("100%")
        .height("100%")

      if (this.loadError.length > 0) {
        Column({ space: 12 }) {
          Text("页面加载异常")
            .fontSize(16)
            .fontWeight(600)
            .fontColor(AppTheme.primaryText(this.isDark))
          Text(this.loadError)
            .fontSize(13)
            .fontColor(AppTheme.secondaryText(this.isDark))
            .textAlign(TextAlign.Center)
          Button("重新加载", { type: ButtonType.Capsule })
            .height(38)
            .backgroundColor(AppTheme.primaryControlBackground(this.isDark))
            .fontColor(AppTheme.primaryControlForeground(this.isDark))
            .onClick(() => {
              this.loadError = "";
              this.bridge.webController.loadUrl(EMBED_ENTRY_URL);
            })
        }
        .padding(24)
        .width("100%")
        .height("100%")
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(AppTheme.appBackground(this.isDark))
      }
    }
    .width("100%")
    .height("100%")
  }
}
