import { pasteboard } from "@kit.BasicServicesKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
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

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAWebBridge";

const EMBED_HOST: string = "appassets.agentsanywhere.local";
const EMBED_ENTRY_URL: string = "https://" + EMBED_HOST + "/index.html";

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

/**
 * Native JS proxy object exposed into ArkWeb as `window.HarmonyAA`.
 * `web-v3/lib/mobile-embed/bridge.ts` detects `window.HarmonyAA.postMessage(envelopeJson)`.
 */
class HarmonyJsProxy {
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

  public onChromeTitle: (title: string, subtitle: string) => void = () => {};
  public onChromeActions: (actions: Array<NativeBarAction>) => void = () => {};
  public onScrollAtBottom: (atBottom: boolean) => void = () => {};
  public onWebReady: () => void = () => {};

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

  public createJsProxy(): HarmonyJsProxy {
    return new HarmonyJsProxy((rawJson: string) => {
      this.handleInboundEnvelope(rawJson);
    });
  }

  public sendTheme(isDark: boolean, locale: string): void {
    const msg: JsonObject = makeBridgeMessage("chrome.theme");
    msg.set("mode", JsonValue.fromString(isDark ? "dark" : "light"));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));

    const locMsg: JsonObject = makeBridgeMessage("chrome.locale");
    locMsg.set("locale", JsonValue.fromString(locale));
    this.outbound.enqueueImmediate(JsonValue.fromObject(locMsg));
  }

  public sendInsets(insets: BridgeInsets): void {
    const msg: JsonObject = makeBridgeMessage("chrome.insets");
    msg.set("insets", insets.toJson());
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
  }

  public sendRoute(dest: MainDestination): void {
    if (dest.kind === "newSession") {
      this.stopAapWatch();
      return;
    }
    const msg: JsonObject = makeBridgeMessage("chrome.route");
    const routeObj: JsonObject = new Map<string, JsonValue>();
    if (dest.kind === "chat") {
      routeObj.set("kind", JsonValue.fromString("chat"));
      routeObj.set("device_id", JsonValue.fromString(dest.deviceId));
      routeObj.set("session_id", JsonValue.fromString(dest.sessionId));
      this.startAapWatch(dest.deviceId, dest.sessionId);
    } else if (dest.kind === "device") {
      this.stopAapWatch();
      routeObj.set("kind", JsonValue.fromString("device"));
      routeObj.set("device_id", JsonValue.fromString(dest.deviceId));
    } else if (dest.kind === "drive") {
      this.stopAapWatch();
      routeObj.set("kind", JsonValue.fromString("drive"));
      routeObj.set("path", JsonValue.fromString(dest.drivePath));
    }
    msg.set("route", JsonValue.fromObject(routeObj));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
  }

  public triggerAction(actionId: string): void {
    const msg: JsonObject = makeBridgeMessage("chrome.action_trigger");
    msg.set("id", JsonValue.fromString(actionId));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
  }

  public scrollToBottom(): void {
    const msg: JsonObject = makeBridgeMessage("chrome.scroll_to_bottom");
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
        first = false;
        msg.set("device_id", JsonValue.fromString(deviceId));
        msg.set("session_id", JsonValue.fromString(sessionId));
        msg.set("payload", item);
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
      const id: string = obj.get("id")?.asString() ?? "";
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
    if (msgType === "chrome.title") {
      const title: string = obj.get("title")?.asString() ?? "";
      const subtitle: string = obj.get("subtitle")?.asString() ?? "";
      this.onChromeTitle(title, subtitle);
      return;
    }
    if (msgType === "chrome.actions") {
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
    if (msgType === "nav.open_url") {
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
    const id: string = obj.get("id")?.asString() ?? "";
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
      const reply: JsonObject = makeBridgeMessage("rpc.result");
      reply.set("id", JsonValue.fromString(id));
      reply.set("ok", JsonValue.fromBool(true));
      reply.set("payload", result);
      this.outbound.enqueue(JsonValue.fromObject(reply));
    } catch (err) {
      const info = mapBridgeError(err instanceof Error ? err : new Error(String(err)));
      const reply: JsonObject = makeBridgeMessage("rpc.result");
      reply.set("id", JsonValue.fromString(id));
      reply.set("ok", JsonValue.fromBool(false));
      const errObj: JsonObject = new Map<string, JsonValue>();
      errObj.set("code", JsonValue.fromString(info.code));
      errObj.set("message", JsonValue.fromString(info.message));
      reply.set("error", JsonValue.fromObject(errObj));
      this.outbound.enqueue(JsonValue.fromObject(reply));
    }
  }

  private async handleRpcStreamOpen(obj: JsonObject): Promise<void> {
    const id: string = obj.get("id")?.asString() ?? "";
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
      this.activeStreams.set(id, stream);
      while (true) {
        const item: JsonValue | null = await stream.next();
        if (item === null) {
          break;
        }
        const chunk: JsonObject = makeBridgeMessage("rpc.stream.item");
        chunk.set("id", JsonValue.fromString(id));
        chunk.set("payload", item);
        this.outbound.enqueue(JsonValue.fromObject(chunk));
      }
      this.activeStreams.delete(id);
      const endMsg: JsonObject = makeBridgeMessage("rpc.stream.end");
      endMsg.set("id", JsonValue.fromString(id));
      this.outbound.enqueue(JsonValue.fromObject(endMsg));
    } catch (err) {
      this.activeStreams.delete(id);
      const info = mapBridgeError(err instanceof Error ? err : new Error(String(err)));
      const errMsg: JsonObject = makeBridgeMessage("rpc.stream.error");
      errMsg.set("id", JsonValue.fromString(id));
      errMsg.set("code", JsonValue.fromString(info.code));
      errMsg.set("message", JsonValue.fromString(info.message));
      this.outbound.enqueue(JsonValue.fromObject(errMsg));
    }
  }

  private async handleHttpRequest(obj: JsonObject): Promise<void> {
    const id: string = obj.get("id")?.asString() ?? "";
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
      reply.set("id", JsonValue.fromString(id));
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
      reply.set("id", JsonValue.fromString(id));
      reply.set("status", JsonValue.fromNumber(502));
      reply.set("error", JsonValue.fromString(err instanceof Error ? err.message : String(err)));
      this.outbound.enqueue(JsonValue.fromObject(reply));
    }
  }

  private async handleAapInteract(obj: JsonObject): Promise<void> {
    const deviceId: string = obj.get("device_id")?.asString() ?? "";
    const payload: JsonValue | undefined = obj.get("payload");
    const store: AppStore = AppStore.getInstance();
    if (store.tunnels === null || deviceId.length === 0 || payload === undefined) {
      return;
    }
    try {
      await store.tunnels.rawUnary(deviceId, "aap.v1.Sessions", "respond", payload);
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
 * behind `onInterceptRequest` with strict `connect-src 'none'` CSP and `HarmonyAA` JS proxy.
 */
@Component
export struct EmbeddedWebHost {
  bridge: EmbeddedWebController = new EmbeddedWebController();
  @Prop @Watch("onThemePropChanged") isDark: boolean = false;
  @Prop topInsetVp: number = 96;
  @Prop bottomInsetVp: number = 90;
  @Prop destinationKey: string = "";

  @State private loadError: string = "";
  private jsProxy: HarmonyJsProxy | null = null;

  private onThemePropChanged(): void {
    this.bridge.sendTheme(this.isDark, AppStore.getInstance().locale);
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
      return "web-embed/index.html";
    }
    if (pathPart.startsWith("/")) {
      pathPart = pathPart.slice(1);
    }
    // Path traversal guard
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
      // SPA fallback to index.html for client-side routes without file extension
      if (!rawPath.includes(".") && rawPath !== "web-embed/index.html") {
        return this.serveRawfile("web-embed/index.html");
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
      Web({ src: EMBED_ENTRY_URL, controller: this.bridge.webController })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .geolocationAccess(false)
        .mixedMode(MixedMode.None)
        .backgroundColor(AppTheme.appBackground(this.isDark))
        .javaScriptProxy({
          object: this.jsProxy !== null ? this.jsProxy : this.bridge.createJsProxy(),
          name: "HarmonyAA",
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
          // Block arbitrary external subresource fetches from WebView (strict native-only networking)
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
          this.bridge.sendTheme(store.isDarkEffective(), store.locale);
          this.bridge.sendInsets(new BridgeInsets(this.topInsetVp, this.bottomInsetVp, 0, 0));
          this.bridge.sendRoute(store.destination);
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
