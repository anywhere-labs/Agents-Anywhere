import { image } from "@kit.ImageKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { UIContext } from "@kit.ArkUI";
import liquidGlassNative from "libliquid_glass.so";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAGlassBackdrop";

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t: number = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function piecewise3(t: number, v0: number, v50: number, v100: number): number {
  const ct: number = clamp(t, 0, 1);
  if (ct <= 0.5) {
    return lerp(v0, v50, ct * 2.0);
  }
  return lerp(v50, v100, (ct - 0.5) * 2.0);
}

function upperBend(t: number): number {
  const f: number = clamp(2.0 * t - 1.0, 0, 1);
  return 4.0 * f * (1.0 - f);
}

export class LiquidGlassOpticalParams {
  public readonly wideSigmaDp: number;
  public readonly detailSigmaDp: number;
  public readonly lensBandDp: number;
  public readonly lensReachDp: number;
  public readonly toneC0: number;
  public readonly toneC1: number;
  public readonly toneC2: number;
  public readonly toneSat: number;

  public constructor(
    wideSigmaDp: number,
    detailSigmaDp: number,
    lensBandDp: number,
    lensReachDp: number,
    toneC0: number,
    toneC1: number,
    toneC2: number,
    toneSat: number,
  ) {
    this.wideSigmaDp = wideSigmaDp;
    this.detailSigmaDp = detailSigmaDp;
    this.lensBandDp = lensBandDp;
    this.lensReachDp = lensReachDp;
    this.toneC0 = toneC0;
    this.toneC1 = toneC1;
    this.toneC2 = toneC2;
    this.toneSat = toneSat;
  }
}

/**
 * Exact parameter curve matching `liquid-glass.md` §§2–4, `LiquidGlassShader.kt:244-288`,
 * and `GlassLab.kt:29-80`.
 *
 * - Standard small controls (`minDimVp <= 56`, e.g. 300×48 capsule / 44×44 & 48×48 circles) at `frost = 0.50`:
 *   - Dark: `wideSigma = 14.35`, `band = 12`, `reach = 24`, `tone = (0.125, 0.995, -0.396, 1.35)`
 *   - Light: `wideSigma = 14.60`, `band = 12`, `reach = 24`, `tone = (0.519, 0.504, -0.031, 1.90)`
 * - Larger panels (`minDimVp > 56`, smoothly blended up to `108`) transition cleanly to large-panel
 *   calibration instead of blindly applying small-button refraction/tone.
 */
export function computeLiquidGlassOpticalParams(
  widthVp: number,
  heightVp: number,
  dark: boolean,
  frost: number,
  isSheet: boolean = false,
): LiquidGlassOpticalParams {
  const t: number = clamp(frost, 0, 1);
  const minDim: number = Math.min(Math.max(1, widthVp), Math.max(1, heightVp));
  const pw: number = isSheet ? 1.0 : smoothstep(56.0, 108.0, minDim);

  const smallWide: number = dark ? 14.35 : 14.60;
  const wideSigmaDp: number = lerp(smallWide, 15.55, pw);
  // Small controls keep raw 1/2 detail layer (0 extra blur!); large panels use `GlassLab.kt:35` soft detail.
  const panelDetailSigma: number = dark ? (6.12 + 0.24 * t) : (6.20 + 0.08 * t);
  const detailSigmaDp: number = pw > 0.05 ? panelDetailSigma * pw : 0.0;
  const lensBandDp: number = lerp(12.0, dark ? 18.5 : 20.0, pw);
  const lensReachDp: number = lerp(24.0, dark ? 55.0 : 57.0, pw);

  let c0: number;
  let c1: number;
  let c2: number;
  let sat: number;
  if (!dark) {
    const sc0: number = piecewise3(t, 0.400, 0.519, 0.699);
    const sc1: number = piecewise3(t, 0.626, 0.504, 0.314);
    const sc2: number = piecewise3(t, -0.035, -0.031, -0.018);

    const rawPc0: number = piecewise3(t, 0.402, 0.528, 0.719);
    const rawPc1: number = piecewise3(t, 0.713, 0.583, 0.342);
    const pc2: number = piecewise3(t, -0.116, -0.112, -0.063);
    const sheetLift: number = isSheet ? Math.max(0.0, 0.460 - rawPc0) : 0.0;
    const pc0: number = rawPc0 + sheetLift;
    const pc1: number = Math.max(0.25, rawPc1 - sheetLift);

    c0 = lerp(sc0, pc0, pw);
    c1 = lerp(sc1, pc1, pw);
    c2 = lerp(sc2, pc2, pw);
    sat = 1.90 * lerp(1.0, 0.93, pw);
  } else {
    const sc0: number = 0.125;
    const sc1: number = piecewise3(t, 0.995, 0.995, 0.500);
    const sc2: number = piecewise3(t, -0.396, -0.396, -0.202);

    const pc0: number = piecewise3(t, 0.122, 0.124, 0.125);
    const pc1: number = piecewise3(t, 0.969, 0.963, 0.482);
    const rawPc2: number = piecewise3(t, -0.517, -0.611, -0.279);
    const pc2: number = isSheet && t < 0.5 ? Math.min(rawPc2, -0.585) : rawPc2;

    const bend: number = upperBend(t);
    const dim: number = lerp(4.0, 3.15, pw) * bend / 255.0;
    const bigDarkFloor: number = (1.5 * (1.0 - t) / 255.0) * pw;

    c0 = lerp(sc0, pc0, pw) - dim - bigDarkFloor;
    c1 = lerp(sc1, pc1, pw);
    c2 = lerp(sc2, pc2, pw);
    sat = 1.35;
  }

  return new LiquidGlassOpticalParams(wideSigmaDp, detailSigmaDp, lensBandDp, lensReachDp, c0, c1, c2, sat);
}

export type BackdropFrameListener = (frameSeq: number) => void;

class BackdropSlotState {
  public readonly slotId: string;
  public componentId: string = "";
  public uiContext: UIContext | null = null;
  public density: number = 3.0;
  public isDark: boolean = false;
  public originXpx: number = 0;
  public originYpx: number = 0;
  public fullWpx: number = 0;
  public fullHpx: number = 0;
  public frameSeq: number = 0;
  public inFlight: boolean = false;
  public pendingDirty: boolean = false;
  public burstTimerId: number = -1;
  public burstDeadlineMs: number = 0;
  public lastCaptureMs: number = 0;
  public readonly listeners: Set<BackdropFrameListener> = new Set<BackdropFrameListener>();

  public constructor(slotId: string) {
    this.slotId = slotId;
  }
}

/**
 * Shared per-frame backdrop pyramid hub (`liquid-glass.md` §1 "分组共享底图"):
 * - Captures each registered backdrop host ONCE at `scale = 0.5` (excluding sibling glass controls).
 * - Uploads into `libliquid_glass.so` to build the shared `1/2 -> 1/4 -> 1/8 + Gaussian` pyramid on GPU.
 * - Notifies subscribed glass controls so every control samples from the exact same frame & coordinates.
 * - Stops capturing completely when content is idle (0% idle capture overhead).
 */
export class LiquidGlassBackdropHub {
  private static instance: LiquidGlassBackdropHub | null = null;
  private readonly slots: Map<string, BackdropSlotState> = new Map<string, BackdropSlotState>();
  private readonly paramScratch: Float32Array = new Float32Array(19);
  private readonly softEdgeScratch: Float32Array = new Float32Array(14);
  private loggedBackend: boolean = false;

  public static getInstance(): LiquidGlassBackdropHub {
    if (LiquidGlassBackdropHub.instance === null) {
      LiquidGlassBackdropHub.instance = new LiquidGlassBackdropHub();
    }
    return LiquidGlassBackdropHub.instance;
  }

  public getBackendInfo(): string {
    try {
      return liquidGlassNative.getBackendInfo();
    } catch (err) {
      return "unavailable:" + String(err);
    }
  }

  private ensureSlot(slotId: string): BackdropSlotState {
    let st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      st = new BackdropSlotState(slotId);
      this.slots.set(slotId, st);
    }
    return st;
  }

  public registerHost(
    slotId: string,
    componentId: string,
    uiContext: UIContext,
    isDark: boolean,
  ): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.componentId = componentId;
    st.uiContext = uiContext;
    st.isDark = isDark;
    try {
      st.density = Math.max(1.0, uiContext.vp2px(1));
    } catch (_e) {
      st.density = 3.0;
    }
    if (!this.loggedBackend) {
      this.loggedBackend = true;
      hilog.info(LOG_DOMAIN, LOG_TAG, "LiquidGlass native backend: %{public}s", this.getBackendInfo());
    }
    this.refreshHostGeometry(st);
  }

  public updateHostTheme(slotId: string, isDark: boolean): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      return;
    }
    if (st.isDark !== isDark) {
      st.isDark = isDark;
      this.requestCapture(slotId);
    }
  }

  public updateHostGeometry(
    slotId: string,
    originXvp: number,
    originYvp: number,
    widthVp: number,
    heightVp: number,
    density: number,
  ): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.density = Math.max(1.0, density);
    st.originXpx = originXvp * st.density;
    st.originYpx = originYvp * st.density;
    st.fullWpx = widthVp * st.density;
    st.fullHpx = heightVp * st.density;
  }

  public unregisterHost(slotId: string, componentId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.componentId !== componentId) {
      return;
    }
    if (st.burstTimerId >= 0) {
      clearInterval(st.burstTimerId);
      st.burstTimerId = -1;
    }
    st.uiContext = null;
    st.componentId = "";
    try {
      liquidGlassNative.releaseBackdrop(slotId);
    } catch (_e) {
      // ignore teardown errors
    }
  }

  public subscribe(slotId: string, listener: BackdropFrameListener): number {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.listeners.add(listener);
    return st.frameSeq;
  }

  public unsubscribe(slotId: string, listener: BackdropFrameListener): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.listeners.delete(listener);
    }
  }

  public getFrameSeq(slotId: string): number {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    return st !== undefined ? st.frameSeq : 0;
  }

  private refreshHostGeometry(st: BackdropSlotState): void {
    if (st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    try {
      const info = st.uiContext.getComponentUtils().getRectangleById(st.componentId);
      if (info.size.width >= 2 && info.size.height >= 2) {
        st.originXpx = info.windowOffset.x;
        st.originYpx = info.windowOffset.y;
        st.fullWpx = info.size.width;
        st.fullHpx = info.size.height;
      }
    } catch (_e) {
      // Geometry also updated from onAreaChange when attached
    }
  }

  /**
   * Triggers a single non-overlapping half-scale backdrop capture.
   * Coalesces concurrent requests so fast scrolling never builds up a capture backlog.
   */
  public requestCapture(slotId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    if (st.listeners.size === 0) {
      return;
    }
    if (st.inFlight) {
      st.pendingDirty = true;
      return;
    }
    this.runCapture(st);
  }

  /**
   * Triggers immediate capture plus a short decaying capture window during touch/scroll/fling,
   * automatically stopping when motion ends so idle pages consume 0% backdrop capture power.
   */
  public notifyMotion(slotId: string, durationMs: number = 320): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    const now: number = Date.now();
    st.burstDeadlineMs = Math.max(st.burstDeadlineMs, now + durationMs);
    this.requestCapture(slotId);
    if (st.burstTimerId < 0) {
      st.burstTimerId = setInterval(() => {
        if (Date.now() >= st.burstDeadlineMs || st.uiContext === null || st.listeners.size === 0) {
          clearInterval(st.burstTimerId);
          st.burstTimerId = -1;
          return;
        }
        this.requestCapture(slotId);
      }, 32);
    }
  }

  /**
   * Schedules a delayed settling capture (e.g. after Web page paint, route switch, or theme switch).
   */
  public scheduleSettleCaptures(slotId: string): void {
    this.requestCapture(slotId);
    setTimeout(() => this.requestCapture(slotId), 90);
    setTimeout(() => this.requestCapture(slotId), 260);
    setTimeout(() => this.requestCapture(slotId), 600);
  }

  private runCapture(st: BackdropSlotState): void {
    if (st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    st.inFlight = true;
    st.pendingDirty = false;
    this.refreshHostGeometry(st);

    const captureStart: number = Date.now();
    const targetId: string = st.componentId;
    const defaultSigma: number = st.isDark ? 14.35 : 14.60;
    const density: number = st.density;

    try {
      st.uiContext
        .getComponentSnapshot()
        .get(targetId, {
          scale: 0.5,
          waitUntilRenderFinished: false,
        })
        .then((pm: image.PixelMap) => {
          st.inFlight = false;
          try {
            const ok: boolean = liquidGlassNative.updateBackdrop(st.slotId, pm, defaultSigma, density);
            if (ok) {
              st.frameSeq += 1;
              st.lastCaptureMs = Date.now() - captureStart;
              if (st.frameSeq === 1) {
                hilog.info(
                  LOG_DOMAIN,
                  LOG_TAG,
                  "First backdrop frame captured: slot=%{public}s id=%{public}s bg=%{public}dx%{public}d time=%{public}dms",
                  st.slotId,
                  targetId,
                  Math.round(st.fullWpx),
                  Math.round(st.fullHpx),
                  st.lastCaptureMs,
                );
              }
              st.listeners.forEach((fn: BackdropFrameListener) => {
                fn(st.frameSeq);
              });
            }
          } finally {
            pm.release().catch(() => {});
          }
          if (st.pendingDirty && st.uiContext !== null && st.listeners.size > 0) {
            this.runCapture(st);
          }
        })
        .catch((err: Error) => {
          st.inFlight = false;
          if (st.frameSeq === 0) {
            hilog.warn(
              LOG_DOMAIN,
              LOG_TAG,
              "componentSnapshot failed for slot=%{public}s id=%{public}s: %{public}s",
              st.slotId,
              targetId,
              String(err),
            );
          }
        });
    } catch (err) {
      st.inFlight = false;
      hilog.warn(LOG_DOMAIN, LOG_TAG, "componentSnapshot threw: %{public}s", String(err));
    }
  }

  /**
   * Allocates a reusable editable RGBA_8888 premultiplied PixelMap for a glass control's
   * full-resolution interior output.
   */
  public createInteriorPixelMap(widthPx: number, heightPx: number): image.PixelMap | null {
    const w: number = Math.max(2, Math.round(widthPx));
    const h: number = Math.max(2, Math.round(heightPx));
    try {
      const buf: ArrayBuffer = new ArrayBuffer(w * h * 4);
      return image.createPixelMapSync(buf, {
        size: { width: w, height: h },
        srcPixelFormat: image.PixelMapFormat.RGBA_8888,
        pixelFormat: image.PixelMapFormat.RGBA_8888,
        alphaType: image.AlphaType.PREMUL,
        editable: true,
      });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "createInteriorPixelMap(%{public}dx%{public}d) failed: %{public}s", w, h, String(err));
      return null;
    }
  }

  /**
   * Executes the GPU GLSL ES 3.00 / C++ `Interior.agsl` synthesis into `outPixelMap` at full
   * physical output resolution using exact fractional coordinates inside the shared backdrop.
   */
  public renderControlInterior(
    slotId: string,
    outPixelMap: image.PixelMap,
    ctrlWindowXpx: number,
    ctrlWindowYpx: number,
    widthPx: number,
    heightPx: number,
    cornerRadiusPx: number,
    density: number,
    isDark: boolean,
    frost: number,
    isSheet: boolean = false,
  ): boolean {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frameSeq === 0 || st.fullWpx < 2 || st.fullHpx < 2) {
      return false;
    }
    const safeDensity: number = Math.max(1.0, density);
    const opt: LiquidGlassOpticalParams = computeLiquidGlassOpticalParams(
      widthPx / safeDensity,
      heightPx / safeDensity,
      isDark,
      frost,
      isSheet,
    );
    const r: number = Math.min(cornerRadiusPx, widthPx * 0.5, heightPx * 0.5);
    const p: Float32Array = this.paramScratch;
    // Exact fractional origin relative to backdrop top-left (never round prematurely!)
    p[0] = ctrlWindowXpx - st.originXpx;
    p[1] = ctrlWindowYpx - st.originYpx;
    p[2] = st.fullWpx;
    p[3] = st.fullHpx;
    p[4] = r;
    p[5] = r;
    p[6] = r;
    p[7] = r;
    p[8] = safeDensity;
    p[9] = isDark ? 1.0 : 0.0;
    p[10] = clamp(frost, 0, 1);
    p[11] = opt.lensBandDp;
    p[12] = opt.lensReachDp;
    p[13] = opt.wideSigmaDp;
    p[14] = opt.detailSigmaDp;
    p[15] = opt.toneC0;
    p[16] = opt.toneC1;
    p[17] = opt.toneC2;
    p[18] = opt.toneSat;

    try {
      return liquidGlassNative.renderInterior(slotId, outPixelMap, p);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "renderInterior threw: %{public}s", String(err));
      return false;
    }
  }

  /**
   * Executes Android's exact `IOSSoftEdge` dual-scale progressive blur (`σ_core = 2.5vp` on 0.50x +
   * `σ_halo = 30.0vp` on 0.125x + cosine S-curve scrim) into a half-res output PixelMap.
   */
  public renderSoftEdge(
    slotId: string,
    outPixelMap: image.PixelMap,
    stripWindowXpx: number,
    stripWindowYpx: number,
    stripFullWpx: number,
    stripFullHpx: number,
    safeInsetPx: number,
    density: number,
    isDark: boolean,
    fromBottom: boolean,
    scrimR: number,
    scrimG: number,
    scrimB: number,
    visibilityAlpha: number,
  ): boolean {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frameSeq === 0 || st.fullWpx < 2 || st.fullHpx < 2) {
      return false;
    }
    const p: Float32Array = this.softEdgeScratch;
    p[0] = stripWindowXpx - st.originXpx;
    p[1] = stripWindowYpx - st.originYpx;
    p[2] = stripFullWpx;
    p[3] = stripFullHpx;
    p[4] = st.fullWpx;
    p[5] = st.fullHpx;
    p[6] = safeInsetPx;
    p[7] = Math.max(1.0, density);
    p[8] = isDark ? 1.0 : 0.0;
    p[9] = fromBottom ? 1.0 : 0.0;
    p[10] = scrimR;
    p[11] = scrimG;
    p[12] = scrimB;
    p[13] = clamp(visibilityAlpha, 0, 1);

    try {
      return liquidGlassNative.renderSoftEdge(slotId, outPixelMap, p);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "renderSoftEdge threw: %{public}s", String(err));
      return false;
    }
  }
}
