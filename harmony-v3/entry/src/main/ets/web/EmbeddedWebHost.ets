import { pasteboard, systemDateTime } from "@kit.BasicServicesKit";
import { image } from "@kit.ImageKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { vibrator } from "@kit.SensorServiceKit";
import { webview } from "@kit.ArkWeb";
import {
  AAP_METHOD_INTERACT,
  AAP_METHOD_WATCH,
  AAP_SESSIONS_SERVICE,
  BridgeInsets,
  BridgeOutboundQueue,
  buildAapInteractRequest,
  buildAapWatchRequest,
  buildPreviewAapWatchSnapshotEvent,
  escapeJsonForEval,
  ListDevicesResponseDeviceRecord,
  makeBridgeMessage,
  mapAapWatchEventToBridgeMessage,
  mapBridgeError,
  NativeBarAction,
  ProxyHttpResult,
} from "@aa/core";
import { JsonObject, JsonValue, ServerStream } from "meshcall";
import {
  AppStore,
  ChatSelectionChoice,
  ChatSelectionGroup,
  MainDestination,
} from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAWebBridge";
const AAP_WATCH_FIRST_FRAME_TIMEOUT_MS: number = 30000;
const AAP_SNAPSHOT_CACHE_SIZE: number = 6;
const AAP_SNAPSHOT_CACHE_TTL_MS: number = 10 * 60 * 1000;

class CachedAapSnapshot {
  public readonly snapshot: JsonValue;
  public readonly updatedAtMs: number;

  public constructor(snapshot: JsonValue, updatedAtMs: number) {
    this.snapshot = snapshot;
    this.updatedAtMs = updatedAtMs;
  }
}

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

function buildPreviewWatchEvent(deviceId: string, sessionId: string): JsonValue {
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
  return buildPreviewAapWatchSnapshotEvent(sessionId, title, agentId, cwd);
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
  private aapWatchGen: number = 0;
  private aapWatchFirstFrame: boolean = false;
  private aapWatchStartedAtMs: number = 0;
  private aapWatchWatchdog: number = -1;
  private aapWatchRetried: boolean = false;
  private aapWatchReconnectTimer: number = -1;
  private aapWatchReconnectAttempt: number = 0;
  private disposed: boolean = false;
  private readonly aapSnapshotCache: Map<string, CachedAapSnapshot> = new Map<string, CachedAapSnapshot>();
  private readonly aapSnapshotCacheKeys: Array<string> = [];
  private lastInsets: BridgeInsets = new BridgeInsets(100, 96, 0, 0);

  public onChromeTitle: (title: string, subtitle: string) => void = () => {};
  public onChromeActions: (actions: Array<NativeBarAction>) => void = () => {};
  public onScrollAtBottom: (atBottom: boolean) => void = () => {};
  public onChromeModal: (open: boolean) => void = () => {};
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
    if (!AppStore.getInstance().customLiquidGlass) {
      return;
    }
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

  private buildDevicesJson(): JsonValue {
    const store: AppStore = AppStore.getInstance();
    const arr: Array<JsonValue> = [];
    for (let i = 0; i < store.devices.length; i++) {
      const d: ListDevicesResponseDeviceRecord = store.devices[i];
      const o: JsonObject = new Map<string, JsonValue>();
      o.set("id", JsonValue.fromString(d.id));
      o.set("name", JsonValue.fromString(store.deviceDisplayName(d)));
      if (d.color !== undefined) {
        o.set("color", JsonValue.fromString(d.color));
      }
      o.set("platform", JsonValue.fromString(d.platform));
      o.set("connector_version", JsonValue.fromString(d.connectorVersion));
      o.set("mode_hint", JsonValue.fromString(d.modeHint));
      o.set("presence", JsonValue.fromString(d.presence));
      o.set("created_at", JsonValue.fromString(d.createdAt));
      o.set("last_seen_at", JsonValue.fromString(d.lastSeenAt));
      arr.push(JsonValue.fromObject(o));
    }
    return JsonValue.fromArray(arr);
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
      msg.set("devices", this.buildDevicesJson());
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
      this.startAapWatch(dest.deviceId, dest.sessionId);
      return;
    }
    if (dest.kind === "device") {
      this.stopAapWatch();
      msg.set("kind", JsonValue.fromString("device"));
      msg.set("device_id", JsonValue.fromString(dest.deviceId));
      msg.set("devices", this.buildDevicesJson());
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
      return;
    }
    if (dest.kind === "drive") {
      this.stopAapWatch();
      msg.set("kind", JsonValue.fromString("drive"));
      msg.set("path", JsonValue.fromString(dest.drivePath));
      this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
    }
    if (dest.kind === "providers") {
      this.stopAapWatch();
      msg.set("kind", JsonValue.fromString("providers"));
      msg.set("tab", JsonValue.fromString(dest.drivePath.length > 0 ? dest.drivePath : "providers"));
      msg.set("devices", this.buildDevicesJson());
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
    this.aapWatchGen += 1;
    this.aapWatchKey = "";
    this.aapWatchFirstFrame = false;
    this.clearAapWatchdog();
    this.clearAapWatchReconnect();
    if (this.aapWatchStream !== null) {
      this.aapWatchStream.cancel();
      this.aapWatchStream = null;
    }
  }

  /**
   * Called after the native composer sends a message: re-open the watch so a fresh snapshot paints
   * the sent turn immediately, instead of waiting for (or missing) incremental frames and forcing
   * the user to leave and re-enter the conversation.
   */
  public refreshAapWatch(deviceId: string, sessionId: string): void {
    const key: string = deviceId + ":" + sessionId;
    if (this.aapWatchKey !== key) {
      return;
    }
    hilog.info(LOG_DOMAIN, LOG_TAG, "aap watch refresh after send %{public}s", key);
    this.aapWatchRetried = false;
    this.aapWatchReconnectAttempt = 0;
    this.startAapWatchInternal(deviceId, sessionId, true);
  }

  private clearAapWatchReconnect(): void {
    if (this.aapWatchReconnectTimer !== -1) {
      clearTimeout(this.aapWatchReconnectTimer);
      this.aapWatchReconnectTimer = -1;
    }
  }

  private scheduleAapWatchReconnect(
    deviceId: string,
    sessionId: string,
    key: string,
    watchGen: number,
  ): void {
    if (this.disposed) {
      return;
    }
    this.clearAapWatchReconnect();
    const attempt: number = this.aapWatchReconnectAttempt;
    if (attempt >= 6) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch giving up after %{public}d reconnect attempts %{public}s",
        attempt, key);
      return;
    }
    const delay: number = Math.min(1000 * Math.pow(2, attempt), 8000);
    hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch reconnect in %{public}dms attempt=%{public}d %{public}s",
      Math.round(delay), attempt + 1, key);
    this.aapWatchReconnectTimer = setTimeout(() => {
      this.aapWatchReconnectTimer = -1;
      if (this.disposed || this.aapWatchGen !== watchGen || this.aapWatchKey !== key) {
        return;
      }
      this.aapWatchReconnectAttempt = attempt + 1;
      this.startAapWatchInternal(deviceId, sessionId, true);
    }, delay);
  }

  private clearAapWatchdog(): void {
    if (this.aapWatchWatchdog !== -1) {
      clearTimeout(this.aapWatchWatchdog);
      this.aapWatchWatchdog = -1;
    }
  }

  /** Caches the inner AAP snapshot of a live watch frame so a revisit can paint instantly. */
  private cacheAapSnapshot(key: string, item: JsonValue): void {
    const obj: JsonObject | undefined = item.asObject();
    if (obj === undefined) {
      return;
    }
    if ((obj.get("type")?.asString() ?? "") !== "snapshot") {
      return;
    }
    const snapshot: JsonValue | undefined = obj.get("snapshot");
    if (snapshot === undefined || snapshot.asObject() === undefined) {
      return;
    }
    if (!this.aapSnapshotCache.has(key)) {
      if (this.aapSnapshotCacheKeys.length >= AAP_SNAPSHOT_CACHE_SIZE) {
        const evicted: string | undefined = this.aapSnapshotCacheKeys.shift();
        if (evicted !== undefined) {
          this.aapSnapshotCache.delete(evicted);
        }
      }
      this.aapSnapshotCacheKeys.push(key);
    }
    this.aapSnapshotCache.set(key, new CachedAapSnapshot(snapshot, Date.now()));
    hilog.info(LOG_DOMAIN, LOG_TAG, "aap snapshot cached %{public}s bytes=%{public}d",
      key, snapshot.toJsonString().length);
  }

  /** Replays the last cached snapshot as `aap.cached` (stale) before the live watch refreshes it. */
  private replayCachedAapSnapshot(deviceId: string, sessionId: string, key: string): void {
    const cached: CachedAapSnapshot | undefined = this.aapSnapshotCache.get(key);
    if (cached === undefined) {
      return;
    }
    const ageMs: number = Date.now() - cached.updatedAtMs;
    if (ageMs > AAP_SNAPSHOT_CACHE_TTL_MS) {
      this.aapSnapshotCache.delete(key);
      const idx: number = this.aapSnapshotCacheKeys.indexOf(key);
      if (idx >= 0) {
        this.aapSnapshotCacheKeys.splice(idx, 1);
      }
      return;
    }
    const msg: JsonObject = makeBridgeMessage("aap.cached");
    msg.set("device_id", JsonValue.fromString(deviceId));
    msg.set("session_id", JsonValue.fromString(sessionId));
    msg.set("snapshot", cached.snapshot);
    msg.set("stale", JsonValue.fromBool(true));
    this.outbound.enqueueImmediate(JsonValue.fromObject(msg));
    hilog.info(LOG_DOMAIN, LOG_TAG, "aap watch cache hit %{public}s age=%{public}dms", key, ageMs);
  }

  public startAapWatch(deviceId: string, sessionId: string): void {
    this.startAapWatchInternal(deviceId, sessionId, false);
  }

  private startAapWatchInternal(deviceId: string, sessionId: string, isRetry: boolean): void {
    const key: string = deviceId + ":" + sessionId;
    if (this.aapWatchKey === key && this.aapWatchStream !== null) {
      return;
    }
    if (!isRetry) {
      this.aapWatchRetried = false;
      this.aapWatchReconnectAttempt = 0;
    }
    this.stopAapWatch();
    const watchGen: number = this.aapWatchGen;
    this.aapWatchKey = key;
    this.aapWatchFirstFrame = false;
    this.aapWatchStartedAtMs = Date.now();
    hilog.info(LOG_DOMAIN, LOG_TAG, "aap watch start %{public}s retry=%{public}s", key, String(isRetry));

    // In local preview mode, push a deterministic wire-format AAP v1 `WatchEvent` through the exact
    // same `mapAapWatchEventToBridgeMessage` unwrapper used by real tunnels.
    const store: AppStore = AppStore.getInstance();
    if (store.isPreviewMode()) {
      const previewEvent: JsonValue = buildPreviewWatchEvent(deviceId, sessionId);
      const snapMsg: JsonValue | null = mapAapWatchEventToBridgeMessage(deviceId, sessionId, previewEvent);
      if (snapMsg !== null) {
        this.outbound.enqueueImmediate(snapMsg);
      }
      return;
    }
    if (!isRetry) {
      this.replayCachedAapSnapshot(deviceId, sessionId, key);
    }
    this.aapWatchWatchdog = setTimeout(() => {
      this.aapWatchWatchdog = -1;
      if (this.aapWatchGen !== watchGen || this.aapWatchKey !== key || this.aapWatchFirstFrame) {
        return;
      }
      const elapsed: number = Date.now() - this.aapWatchStartedAtMs;
      if (this.aapWatchRetried) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch still silent after retry %{public}dms: %{public}s",
          elapsed, key);
        return;
      }
      hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch no first frame in %{public}dms, retrying: %{public}s",
        elapsed, key);
      this.aapWatchRetried = true;
      this.startAapWatchInternal(deviceId, sessionId, true);
    }, AAP_WATCH_FIRST_FRAME_TIMEOUT_MS);
    this.runAapWatch(deviceId, sessionId, key, watchGen);
  }

  private async runAapWatch(deviceId: string, sessionId: string, key: string, watchGen: number): Promise<void> {
    const store: AppStore = AppStore.getInstance();
    if (store.tunnels === null) {
      return;
    }
    let localStream: ServerStream<JsonValue> | null = null;
    let frames: number = 0;
    try {
      const req: JsonValue = buildAapWatchRequest(sessionId);
      const stream: ServerStream<JsonValue> = await store.tunnels.rawServerStream(
        deviceId,
        AAP_SESSIONS_SERVICE,
        AAP_METHOD_WATCH,
        req,
      );
      if (this.aapWatchGen !== watchGen || this.aapWatchKey !== key) {
        stream.cancel();
        return;
      }
      localStream = stream;
      this.aapWatchStream = stream;
      hilog.info(LOG_DOMAIN, LOG_TAG, "aap watch stream open +%{public}dms",
        Date.now() - this.aapWatchStartedAtMs);
      while (this.aapWatchGen === watchGen && this.aapWatchKey === key) {
        const item: JsonValue | null = await stream.next();
        if (item === null) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch stream ended +%{public}dms frames=%{public}d",
            Date.now() - this.aapWatchStartedAtMs, frames);
          break;
        }
        if (this.aapWatchGen !== watchGen || this.aapWatchKey !== key) {
          break;
        }
        frames += 1;
        if (!this.aapWatchFirstFrame) {
          this.aapWatchFirstFrame = true;
          this.aapWatchReconnectAttempt = 0;
          this.clearAapWatchdog();
          hilog.info(LOG_DOMAIN, LOG_TAG, "aap watch first frame +%{public}dms",
            Date.now() - this.aapWatchStartedAtMs);
        }
        this.cacheAapSnapshot(key, item);
        this.applyChatSelectionsFromWatchFrame(deviceId, sessionId, item);
        const msg: JsonValue | null = mapAapWatchEventToBridgeMessage(deviceId, sessionId, item);
        if (msg !== null) {
          this.outbound.enqueue(msg);
        }
      }
    } catch (err) {
      if (this.aapWatchGen === watchGen) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "aap watch stopped +%{public}dms frames=%{public}d err=%{public}s",
          Date.now() - this.aapWatchStartedAtMs, frames, String(err));
      }
    } finally {
      if (localStream !== null && this.aapWatchStream === localStream) {
        this.aapWatchStream = null;
      }
      // Tunnel blip / connector restart / server idle-drop: keep the transcript live instead of
      // freezing until the user re-enters the conversation.
      if (this.aapWatchGen === watchGen && this.aapWatchKey === key) {
        this.aapWatchFirstFrame = false;
        this.scheduleAapWatchReconnect(deviceId, sessionId, key, watchGen);
      }
    }
  }

  /** Extracts `session.selections` from a watch frame and caches it for the native composer sheet. */
  private applyChatSelectionsFromWatchFrame(deviceId: string, sessionId: string, item: JsonValue): void {
    const obj: JsonObject | undefined = item.asObject();
    if (obj === undefined) {
      return;
    }
    const type: string = obj.get("type")?.asString() ?? "";
    let sessionObj: JsonObject | undefined = undefined;
    if (type === "snapshot") {
      sessionObj = obj.get("snapshot")?.asObject()?.get("session")?.asObject();
    } else if (type === "session_upsert") {
      sessionObj = obj.get("session")?.asObject();
    }
    if (sessionObj === undefined) {
      return;
    }
    const selections: Array<JsonValue> | undefined = sessionObj.get("selections")?.asArray();
    if (selections === undefined) {
      return;
    }
    const groups: Array<ChatSelectionGroup> = [];
    for (let i = 0; i < selections.length; i++) {
      const sel: JsonObject | undefined = selections[i].asObject();
      if (sel === undefined) {
        continue;
      }
      const id: string = sel.get("id")?.asString() ?? "";
      if (id.length === 0) {
        continue;
      }
      const choices: Array<ChatSelectionChoice> = [];
      const rawOptions: Array<JsonValue> | undefined = sel.get("options")?.asArray();
      if (rawOptions !== undefined) {
        for (let j = 0; j < rawOptions.length; j++) {
          const opt: JsonObject | undefined = rawOptions[j].asObject();
          if (opt === undefined) {
            continue;
          }
          const value: string = EmbeddedWebController.selectionValueToString(opt.get("value"));
          if (value.length === 0) {
            continue;
          }
          const label: string = opt.get("label")?.asString() ?? value;
          const shortLabel: string = opt.get("short_label")?.asString() ?? label;
          const description: string = opt.get("description")?.asString() ?? "";
          const tone: string = opt.get("tone")?.asString() ?? "";
          const group: string = opt.get("group")?.asString() ?? "";
          choices.push(new ChatSelectionChoice(value, label, shortLabel, description, tone === "warn" || tone === "warning" || tone === "danger", group));
        }
      }
      if (choices.length === 0) {
        continue;
      }
      groups.push(new ChatSelectionGroup(
        id,
        sel.get("label")?.asString() ?? id,
        sel.get("role")?.asString() ?? "",
        sel.get("kind")?.asString() ?? "select",
        EmbeddedWebController.selectionValueToString(sel.get("value")),
        choices,
        sel.get("disabled")?.asBool() === true,
      ));
    }
    if (groups.length === 0) {
      return;
    }
    AppStore.getInstance().setChatSelections(deviceId, sessionId, groups);
  }

  private static selectionValueToString(value: JsonValue | undefined): string {
    if (value === undefined) {
      return "";
    }
    const asText: string | undefined = value.asString();
    if (asText !== undefined) {
      return asText;
    }
    const asBool: boolean | undefined = value.asBool();
    if (asBool !== undefined) {
      return asBool ? "true" : "false";
    }
    const asNum: number | undefined = value.asNumber();
    if (asNum !== undefined) {
      return asNum.toString();
    }
    return "";
  }

  public dispose(): void {
    this.disposed = true;
    this.stopAapWatch();
    this.clearAapWatchReconnect();
    this.activeStreams.forEach((s: ServerStream<JsonValue>) => {
      s.cancel();
    });
    this.activeStreams.clear();
    this.outbound.reset();
    this.aapSnapshotCache.clear();
    this.aapSnapshotCacheKeys.length = 0;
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
    if (msgType === "chrome.modal") {
      this.onChromeModal(obj.get("open")?.asBool() === true);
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
        const dest: MainDestination = MainDestination.chat(deviceId, sessionId);
        AppStore.getInstance().selectDestination(dest);
        this.sendRoute(dest);
      }
      return;
    }
    if (msgType === "nav.open_device") {
      const deviceId: string = obj.get("device_id")?.asString() ?? "";
      if (deviceId.length > 0) {
        const dest: MainDestination = MainDestination.device(deviceId);
        AppStore.getInstance().selectDestination(dest);
        this.sendRoute(dest);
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
    if (
      store.tunnels === null ||
      deviceId.length === 0 ||
      sessionId.length === 0 ||
      interactionId.length === 0 ||
      actionId.length === 0
    ) {
      return;
    }
    try {
      const req: JsonValue = buildAapInteractRequest(sessionId, interactionId, actionId, input);
      await store.tunnels.rawUnary(deviceId, AAP_SESSIONS_SERVICE, AAP_METHOD_INTERACT, req);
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
      Web({ src: EMBED_ENTRY_URL, controller: this.bridge.webController, renderMode: RenderMode.SYNC_RENDER })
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
