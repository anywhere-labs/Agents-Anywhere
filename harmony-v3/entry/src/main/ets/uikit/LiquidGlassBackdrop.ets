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

/**
 * Double-buffered glass control target rendered off the UI thread in one batched GL worker call.
 */
export class InteriorRenderTarget {
  public winXpx: number = 0;
  public winYpx: number = 0;
  public widthPx: number = 0;
  public heightPx: number = 0;
  public cornerRadiusVp: number = 24;
  public density: number = 3.0;
  public isDark: boolean = false;
  public frost: number = 0.50;
  public isSheet: boolean = false;
  public active: boolean = true;

  private pm0: image.PixelMap | null = null;
  private pm1: image.PixelMap | null = null;
  private allocW: number = 0;
  private allocH: number = 0;
  private frontIdx: number = 0;
  public readonly onPresented: (pm: image.PixelMap) => void;

  public constructor(onPresented: (pm: image.PixelMap) => void) {
    this.onPresented = onPresented;
  }

  public getBackBuffer(hub: LiquidGlassBackdropHub): image.PixelMap | null {
    if (!this.active || this.widthPx < 2 || this.heightPx < 2) {
      return null;
    }
    const tw: number = Math.max(2, Math.round(this.widthPx));
    const th: number = Math.max(2, Math.round(this.heightPx));
    if (this.pm0 === null || this.pm1 === null || this.allocW !== tw || this.allocH !== th) {
      this.releaseBuffers();
      this.pm0 = hub.createEditablePixelMap(tw, th);
      this.pm1 = hub.createEditablePixelMap(tw, th);
      if (this.pm0 === null || this.pm1 === null) {
        this.releaseBuffers();
        return null;
      }
      this.allocW = tw;
      this.allocH = th;
      this.frontIdx = 0;
    }
    return this.frontIdx === 0 ? this.pm1 : this.pm0;
  }

  public flipAndPresent(): void {
    this.frontIdx = this.frontIdx === 0 ? 1 : 0;
    const front: image.PixelMap | null = this.frontIdx === 0 ? this.pm0 : this.pm1;
    if (front !== null) {
      this.onPresented(front);
    }
  }

  public releaseBuffers(): void {
    if (this.pm0 !== null) {
      this.pm0.release().catch(() => {});
      this.pm0 = null;
    }
    if (this.pm1 !== null) {
      this.pm1.release().catch(() => {});
      this.pm1 = null;
    }
    this.allocW = 0;
    this.allocH = 0;
  }
}

/**
 * Double-buffered quarter-resolution (`0.25×`) `IOSSoftEdge` target rendered in the same async batch.
 */
export class SoftEdgeRenderTarget {
  public winXpx: number = 0;
  public winYpx: number = 0;
  public fullWpx: number = 0;
  public fullHpx: number = 0;
  public safeInsetPx: number = 0;
  public density: number = 3.0;
  public isDark: boolean = false;
  public fromBottom: boolean = false;
  public scrimR: number = 0;
  public scrimG: number = 0;
  public scrimB: number = 0;
  public visibilityAlpha: number = 1.0;
  public active: boolean = true;

  private pm0: image.PixelMap | null = null;
  private pm1: image.PixelMap | null = null;
  private allocW: number = 0;
  private allocH: number = 0;
  private frontIdx: number = 0;
  public readonly onPresented: (pm: image.PixelMap) => void;

  public constructor(onPresented: (pm: image.PixelMap) => void) {
    this.onPresented = onPresented;
  }

  public getBackBuffer(hub: LiquidGlassBackdropHub): image.PixelMap | null {
    if (!this.active || this.visibilityAlpha <= 0.005 || this.fullWpx < 2 || this.fullHpx < 2) {
      return null;
    }
    // 0.25x linear output (1/16 pixels) — pure smooth Gaussian + cosine scrim, 4x faster readback!
    const tw: number = Math.max(4, Math.round(this.fullWpx * 0.25));
    const th: number = Math.max(4, Math.round(this.fullHpx * 0.25));
    if (this.pm0 === null || this.pm1 === null || this.allocW !== tw || this.allocH !== th) {
      this.releaseBuffers();
      this.pm0 = hub.createEditablePixelMap(tw, th);
      this.pm1 = hub.createEditablePixelMap(tw, th);
      if (this.pm0 === null || this.pm1 === null) {
        this.releaseBuffers();
        return null;
      }
      this.allocW = tw;
      this.allocH = th;
      this.frontIdx = 0;
    }
    return this.frontIdx === 0 ? this.pm1 : this.pm0;
  }

  public flipAndPresent(): void {
    this.frontIdx = this.frontIdx === 0 ? 1 : 0;
    const front: image.PixelMap | null = this.frontIdx === 0 ? this.pm0 : this.pm1;
    if (front !== null) {
      this.onPresented(front);
    }
  }

  public releaseBuffers(): void {
    if (this.pm0 !== null) {
      this.pm0.release().catch(() => {});
      this.pm0 = null;
    }
    if (this.pm1 !== null) {
      this.pm1.release().catch(() => {});
      this.pm1 = null;
    }
    this.allocW = 0;
    this.allocH = 0;
  }
}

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
  public frozen: boolean = false;

  // Scroll-offset prediction state (eliminates componentSnapshot IPC lag during live scrolling!)
  public liveScrollYVp: number = 0;
  public capturedScrollYVp: number = 0;
  public lastSnapStartMs: number = 0;
  public settleTimerId: number = -1;

  // Snapshot & async GL worker pipeline guards (non-overlapping, latest-wins coalescing)
  public snapInFlight: boolean = false;
  public snapDirty: boolean = false;
  public pendingSharpPm: image.PixelMap | null = null;
  public pendingSnapScrollYVp: number = 0;
  public pendingSnapMs: number = 0;

  public gpuInFlight: boolean = false;
  public gpuDirty: boolean = false;

  public readonly interiors: Set<InteriorRenderTarget> = new Set<InteriorRenderTarget>();
  public readonly softEdges: Set<SoftEdgeRenderTarget> = new Set<SoftEdgeRenderTarget>();

  public constructor(slotId: string) {
    this.slotId = slotId;
  }
}

/**
 * High-performance asynchronous Liquid Glass & IOSSoftEdge backdrop hub:
 * 1. **Zero UI-thread GL stalls**: all texture uploads, `1/2 -> 1/4 -> 1/8` pyramids, Gaussian blurs,
 *    refraction shaders, and readbacks execute off-thread on `libliquid_glass.so`'s dedicated C++ GL thread
 *    in ONE batched async Promise per frame, writing into double-buffered `PixelMap`s.
 * 2. **Zero-lag scroll prediction**: between `componentSnapshot` frames, scrolling shifts sampling by exact
 *    `(liveScrollY - capturedScrollY) * density` in VRAM (~2–4ms off-thread, 0 IPC wait!), while snapshots
 *    refresh smoothly in the background and settle crisply when scrolling stops.
 * 3. **Drawer freeze**: freezes completely (`0ms` work) while sliding `SidebarDrawer`.
 */
export class LiquidGlassBackdropHub {
  private static instance: LiquidGlassBackdropHub | null = null;
  private readonly slots: Map<string, BackdropSlotState> = new Map<string, BackdropSlotState>();
  private loggedBackend: boolean = false;
  private perfLogCounter: number = 0;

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

  public getLastPerfStats(): string {
    try {
      return liquidGlassNative.getLastPerfStats();
    } catch (_e) {
      return "";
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

  public setFrozen(slotId: string, frozen: boolean): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen === frozen) {
      return;
    }
    st.frozen = frozen;
    if (!frozen && st.uiContext !== null) {
      this.refreshHostGeometry(st);
      if (st.snapDirty) {
        this.requestCapture(slotId);
      } else if (st.gpuDirty && st.frameSeq > 0) {
        this.scheduleGpuBatch(st);
      }
    }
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
    if (st.frozen) {
      return;
    }
    st.density = Math.max(1.0, density);
    const nx: number = originXvp * st.density;
    const ny: number = originYvp * st.density;
    const nw: number = widthVp * st.density;
    const nh: number = heightVp * st.density;
    const sizeChanged: boolean = Math.abs(nw - st.fullWpx) > 1.0 || Math.abs(nh - st.fullHpx) > 1.0;
    st.originXpx = nx;
    st.originYpx = ny;
    st.fullWpx = nw;
    st.fullHpx = nh;
    if (sizeChanged && nw >= 2 && nh >= 2) {
      this.requestCapture(slotId);
    }
  }

  public unregisterHost(slotId: string, componentId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.componentId !== componentId) {
      return;
    }
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
      st.settleTimerId = -1;
    }
    if (st.pendingSharpPm !== null) {
      st.pendingSharpPm.release().catch(() => {});
      st.pendingSharpPm = null;
    }
    st.uiContext = null;
    st.componentId = "";
    try {
      liquidGlassNative.releaseBackdrop(slotId);
    } catch (_e) {
      // ignore teardown errors
    }
  }

  public registerInterior(slotId: string, target: InteriorRenderTarget): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.interiors.add(target);
    if (st.frameSeq > 0 && !st.frozen) {
      this.scheduleGpuBatch(st);
    } else if (st.uiContext !== null && !st.frozen) {
      this.requestCapture(slotId);
    }
  }

  public unregisterInterior(slotId: string, target: InteriorRenderTarget): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.interiors.delete(target);
    }
  }

  public registerSoftEdge(slotId: string, target: SoftEdgeRenderTarget): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.softEdges.add(target);
    if (st.frameSeq > 0 && !st.frozen) {
      this.scheduleGpuBatch(st);
    } else if (st.uiContext !== null && !st.frozen) {
      this.requestCapture(slotId);
    }
  }

  public unregisterSoftEdge(slotId: string, target: SoftEdgeRenderTarget): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.softEdges.delete(target);
    }
  }

  /**
   * Called when a glass control's visual params (frost/theme/size/local position) change without
   * changing the underlying page content: re-renders off-thread from VRAM in ~2ms (ZERO snapshot!).
   */
  public requestFastRedraw(slotId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.frameSeq === 0) {
      return;
    }
    this.scheduleGpuBatch(st);
  }

  /**
   * High-frequency live scroll hook (60/120Hz):
   * - Immediately shifts VRAM sampling by `(scrollYVp - capturedScrollYVp) * density` off-thread (~2–4ms)
   *   so glass interiors track scrolling with near-zero visual lag!
   * - Refreshes the underlying `componentSnapshot` only when travel exceeds `~64vp` or `~110ms`,
   *   plus one crisp settle capture `90ms` after scrolling stops.
   */
  public notifyScrollPosition(slotId: string, scrollYVp: number): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    if (st.interiors.size === 0 && st.softEdges.size === 0) {
      return;
    }
    st.liveScrollYVp = scrollYVp;
    if (st.frameSeq > 0) {
      this.scheduleGpuBatch(st);
    }

    const travelVp: number = Math.abs(scrollYVp - st.capturedScrollYVp);
    const elapsedMs: number = Date.now() - st.lastSnapStartMs;
    if (st.frameSeq === 0 || travelVp >= 64 || elapsedMs >= 110) {
      this.requestCapture(slotId);
    }

    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
    }
    st.settleTimerId = setTimeout(() => {
      st.settleTimerId = -1;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId);
      }
    }, 95);
  }

  /**
   * Fallback motion notification when exact scrollY isn't known (e.g. touch fling without scrollTop).
   */
  public notifyMotion(slotId: string, durationMs: number = 220): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    const elapsedMs: number = Date.now() - st.lastSnapStartMs;
    if (elapsedMs >= 90) {
      this.requestCapture(slotId);
    }
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
    }
    st.settleTimerId = setTimeout(() => {
      st.settleTimerId = -1;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId);
      }
    }, Math.min(260, Math.max(95, durationMs)));
  }

  public scheduleSettleCaptures(slotId: string): void {
    this.requestCapture(slotId);
    setTimeout(() => this.requestCapture(slotId), 120);
    setTimeout(() => this.requestCapture(slotId), 420);
  }

  public resetScrollAnchor(slotId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.liveScrollYVp = 0;
      st.capturedScrollYVp = 0;
    }
  }

  public requestCapture(slotId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    if (st.interiors.size === 0 && st.softEdges.size === 0) {
      return;
    }
    if (st.frozen) {
      st.snapDirty = true;
      return;
    }
    if (st.snapInFlight) {
      st.snapDirty = true;
      return;
    }
    this.runSnapshotCapture(st);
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
      // Geometry also populated from onAreaChange
    }
  }

  private runSnapshotCapture(st: BackdropSlotState): void {
    if (st.uiContext === null || st.componentId.length === 0 || st.frozen) {
      return;
    }
    st.snapInFlight = true;
    st.snapDirty = false;
    this.refreshHostGeometry(st);

    const startMs: number = Date.now();
    st.lastSnapStartMs = startMs;
    const snapScrollYVp: number = st.liveScrollYVp;
    const targetId: string = st.componentId;

    try {
      st.uiContext
        .getComponentSnapshot()
        .get(targetId, {
          scale: 0.5,
          waitUntilRenderFinished: false,
        })
        .then((pm: image.PixelMap) => {
          st.snapInFlight = false;
          const snapMs: number = Date.now() - startMs;
          if (st.uiContext === null) {
            pm.release().catch(() => {});
            return;
          }
          // Replace any unconsumed previous snapshot (latest-wins, zero queue backlog!)
          if (st.pendingSharpPm !== null) {
            st.pendingSharpPm.release().catch(() => {});
          }
          st.pendingSharpPm = pm;
          st.pendingSnapScrollYVp = snapScrollYVp;
          st.pendingSnapMs = snapMs;
          this.scheduleGpuBatch(st);

          if (st.snapDirty && !st.frozen && st.uiContext !== null) {
            this.runSnapshotCapture(st);
          }
        })
        .catch((err: Error) => {
          st.snapInFlight = false;
          if (st.frameSeq === 0) {
            hilog.warn(
              LOG_DOMAIN,
              LOG_TAG,
              "componentSnapshot failed: slot=%{public}s id=%{public}s err=%{public}s",
              st.slotId,
              targetId,
              String(err),
            );
          }
        });
    } catch (err) {
      st.snapInFlight = false;
      hilog.warn(LOG_DOMAIN, LOG_TAG, "componentSnapshot threw: %{public}s", String(err));
    }
  }

  private scheduleGpuBatch(st: BackdropSlotState): void {
    if (st.frozen) {
      st.gpuDirty = true;
      return;
    }
    if (st.gpuInFlight) {
      st.gpuDirty = true;
      return;
    }
    const sharpPm: image.PixelMap | null = st.pendingSharpPm;
    if (sharpPm === null && st.frameSeq === 0) {
      return;
    }
    if (st.fullWpx < 2 || st.fullHpx < 2) {
      return;
    }

    // Consume pending snapshot (if any) and advance captured scroll anchor
    let snapMs: number = 0;
    if (sharpPm !== null) {
      st.pendingSharpPm = null;
      st.capturedScrollYVp = st.pendingSnapScrollYVp;
      snapMs = st.pendingSnapMs;
    }

    // Exact live scroll-offset prediction delta (clamped to safe margin so overscroll never clips blank!)
    const rawDeltaPx: number = (st.liveScrollYVp - st.capturedScrollYVp) * st.density;
    const maxShiftPx: number = Math.max(96.0 * st.density, st.fullHpx * 0.25);
    const scrollDeltaYpx: number = clamp(rawDeltaPx, -maxShiftPx, maxShiftPx);

    // Pack all active interior targets & their back buffers
    const intTargets: Array<InteriorRenderTarget> = [];
    const intPms: Array<image.PixelMap> = [];
    st.interiors.forEach((t: InteriorRenderTarget) => {
      const pm: image.PixelMap | null = t.getBackBuffer(this);
      if (pm !== null) {
        intTargets.push(t);
        intPms.push(pm);
      }
    });

    const intParams: Float32Array = new Float32Array(intTargets.length * 19);
    for (let i = 0; i < intTargets.length; i++) {
      const t: InteriorRenderTarget = intTargets[i];
      const safeD: number = Math.max(1.0, t.density);
      const opt: LiquidGlassOpticalParams = computeLiquidGlassOpticalParams(
        t.widthPx / safeD,
        t.heightPx / safeD,
        t.isDark,
        t.frost,
        t.isSheet,
      );
      const r: number = Math.min(t.cornerRadiusVp * safeD, t.widthPx * 0.5, t.heightPx * 0.5);
      const base: number = i * 19;
      intParams[base + 0] = t.winXpx - st.originXpx;
      intParams[base + 1] = (t.winYpx - st.originYpx) + scrollDeltaYpx;
      intParams[base + 2] = st.fullWpx;
      intParams[base + 3] = st.fullHpx;
      intParams[base + 4] = r;
      intParams[base + 5] = r;
      intParams[base + 6] = r;
      intParams[base + 7] = r;
      intParams[base + 8] = safeD;
      intParams[base + 9] = t.isDark ? 1.0 : 0.0;
      intParams[base + 10] = clamp(t.frost, 0, 1);
      intParams[base + 11] = opt.lensBandDp;
      intParams[base + 12] = opt.lensReachDp;
      intParams[base + 13] = opt.wideSigmaDp;
      intParams[base + 14] = opt.detailSigmaDp;
      intParams[base + 15] = opt.toneC0;
      intParams[base + 16] = opt.toneC1;
      intParams[base + 17] = opt.toneC2;
      intParams[base + 18] = opt.toneSat;
    }

    // Pack all active SoftEdge targets & their quarter-res back buffers
    const edgeTargets: Array<SoftEdgeRenderTarget> = [];
    const edgePms: Array<image.PixelMap> = [];
    st.softEdges.forEach((e: SoftEdgeRenderTarget) => {
      const pm: image.PixelMap | null = e.getBackBuffer(this);
      if (pm !== null) {
        edgeTargets.push(e);
        edgePms.push(pm);
      }
    });

    const edgeParams: Float32Array = new Float32Array(edgeTargets.length * 14);
    for (let i = 0; i < edgeTargets.length; i++) {
      const e: SoftEdgeRenderTarget = edgeTargets[i];
      const base: number = i * 14;
      edgeParams[base + 0] = e.winXpx - st.originXpx;
      edgeParams[base + 1] = (e.winYpx - st.originYpx) + scrollDeltaYpx;
      edgeParams[base + 2] = e.fullWpx;
      edgeParams[base + 3] = e.fullHpx;
      edgeParams[base + 4] = st.fullWpx;
      edgeParams[base + 5] = st.fullHpx;
      edgeParams[base + 6] = e.safeInsetPx;
      edgeParams[base + 7] = Math.max(1.0, e.density);
      edgeParams[base + 8] = e.isDark ? 1.0 : 0.0;
      edgeParams[base + 9] = e.fromBottom ? 1.0 : 0.0;
      edgeParams[base + 10] = e.scrimR;
      edgeParams[base + 11] = e.scrimG;
      edgeParams[base + 12] = e.scrimB;
      edgeParams[base + 13] = clamp(e.visibilityAlpha, 0, 1);
    }

    if (sharpPm === null && intPms.length === 0 && edgePms.length === 0) {
      return;
    }

    st.gpuInFlight = true;
    st.gpuDirty = false;
    const defaultSigma: number = st.isDark ? 14.35 : 14.60;
    const density: number = st.density;

    liquidGlassNative
      .renderFrameAsync(
        st.slotId,
        sharpPm,
        defaultSigma,
        density,
        intPms,
        intParams,
        edgePms,
        edgeParams,
      )
      .then((ok: boolean) => {
        if (sharpPm !== null) {
          sharpPm.release().catch(() => {});
        }
        st.gpuInFlight = false;
        if (ok) {
          if (sharpPm !== null) {
            st.frameSeq += 1;
          }
          // Atomically flip all double-buffered PixelMaps on UI thread (~0.05ms, zero GL block!)
          for (let i = 0; i < intTargets.length; i++) {
            intTargets[i].flipAndPresent();
          }
          for (let i = 0; i < edgeTargets.length; i++) {
            edgeTargets[i].flipAndPresent();
          }
          this.perfLogCounter += 1;
          if (this.perfLogCounter <= 5 || this.perfLogCounter % 15 === 0) {
            hilog.info(
              LOG_DOMAIN,
              LOG_TAG,
              "Frame perf [%{public}s] snap=%{public}dms dY=%{public}dpx %{public}s",
              st.slotId,
              snapMs,
              Math.round(scrollDeltaYpx),
              this.getLastPerfStats(),
            );
          }
        }
        if ((st.gpuDirty || st.pendingSharpPm !== null) && !st.frozen && st.uiContext !== null) {
          this.scheduleGpuBatch(st);
        }
      })
      .catch((err: Error) => {
        if (sharpPm !== null) {
          sharpPm.release().catch(() => {});
        }
        st.gpuInFlight = false;
        hilog.warn(LOG_DOMAIN, LOG_TAG, "renderFrameAsync failed: %{public}s", String(err));
      });
  }

  public createEditablePixelMap(widthPx: number, heightPx: number): image.PixelMap | null {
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
      hilog.warn(LOG_DOMAIN, LOG_TAG, "createEditablePixelMap(%{public}dx%{public}d) failed: %{public}s", w, h, String(err));
      return null;
    }
  }
}
