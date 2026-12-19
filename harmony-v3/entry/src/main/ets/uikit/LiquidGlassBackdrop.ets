import { systemDateTime } from "@kit.BasicServicesKit";
import { displaySync } from "@kit.ArkGraphics2D";
import { image } from "@kit.ImageKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { UIContext } from "@kit.ArkUI";
import liquidGlassNative, { NativeFrameBatchResult } from "libliquid_glass.so";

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

function monoNowMs(): number {
  try {
    return systemDateTime.getUptime(systemDateTime.TimeType.ACTIVE, false);
  } catch (_e) {
    return Date.now();
  }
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

class ScrollSample {
  public readonly tsMs: number;
  public readonly offsetVp: number;

  public constructor(tsMs: number, offsetVp: number) {
    this.tsMs = tsMs;
    this.offsetVp = offsetVp;
  }
}

/**
 * Glass control target supporting BOTH:
 * 1. Zero-readback direct `XComponent(XComponentType.TEXTURE)` GPU composition (`surfaceLayerId` set),
 *    where Shadow + Interior.agsl + PressGlow + Rim.agsl render in ONE GPU pass (0 PixelMaps!).
 * 2. Race-free double-buffered `PixelMap` fallback (`surfaceLayerId === ""`), with deferred release
 *    so `aboutToDisappear` never releases a PixelMap while native worker holds `AccessPixels`.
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

  // Surface-composited mode fields (used when rendered into XComponent(TEXTURE))
  public surfaceLayerId: string = "";
  public pressProgress: number = 0;
  public touchLocalXpx: number = -1;
  public touchLocalYpx: number = -1;
  public pressScale: number = 1.0;
  public includeLightInnerBevel: boolean = true;
  public drawShadow: boolean = true;

  // PixelMap fallback double-buffer state with safe deferred release
  private pm0: image.PixelMap | null = null;
  private pm1: image.PixelMap | null = null;
  private allocW: number = 0;
  private allocH: number = 0;
  private frontIdx: number = 0;
  private inFlightCount: number = 0;
  private readonly retiredBuffers: Array<image.PixelMap> = [];
  private disposed: boolean = false;
  public targetGeneration: number = 0;

  public readonly onPresented: (pm: image.PixelMap) => void;
  public onSurfaceModeChanged: (usingSurface: boolean) => void = () => {};

  public constructor(onPresented: (pm: image.PixelMap) => void) {
    this.onPresented = onPresented;
  }

  public retainInFlight(): void {
    this.inFlightCount += 1;
  }

  public releaseInFlight(): void {
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    if (this.inFlightCount === 0) {
      this.drainRetired();
    }
  }

  private drainRetired(): void {
    while (this.retiredBuffers.length > 0) {
      const pm: image.PixelMap | undefined = this.retiredBuffers.pop();
      if (pm !== undefined) {
        pm.release().catch(() => {});
      }
    }
  }

  private retireOrRelease(pm: image.PixelMap | null): void {
    if (pm === null) {
      return;
    }
    if (this.inFlightCount > 0) {
      this.retiredBuffers.push(pm);
    } else {
      pm.release().catch(() => {});
    }
  }

  public getBackBuffer(hub: LiquidGlassBackdropHub): image.PixelMap | null {
    if (this.disposed || !this.active || this.widthPx < 2 || this.heightPx < 2) {
      return null;
    }
    const tw: number = Math.max(2, Math.round(this.widthPx));
    const th: number = Math.max(2, Math.round(this.heightPx));
    if (this.pm0 === null || this.pm1 === null || this.allocW !== tw || this.allocH !== th) {
      this.retireOrRelease(this.pm0);
      this.retireOrRelease(this.pm1);
      this.pm0 = null;
      this.pm1 = null;
      this.pm0 = hub.createEditablePixelMap(tw, th);
      this.pm1 = hub.createEditablePixelMap(tw, th);
      if (this.pm0 === null || this.pm1 === null) {
        this.retireOrRelease(this.pm0);
        this.retireOrRelease(this.pm1);
        this.pm0 = null;
        this.pm1 = null;
        this.allocW = 0;
        this.allocH = 0;
        return null;
      }
      this.allocW = tw;
      this.allocH = th;
      this.frontIdx = 0;
      this.targetGeneration += 1;
    }
    return this.frontIdx === 0 ? this.pm1 : this.pm0;
  }

  public flipAndPresent(expectedGen: number): void {
    if (this.disposed || expectedGen !== this.targetGeneration) {
      return;
    }
    this.frontIdx = this.frontIdx === 0 ? 1 : 0;
    const front: image.PixelMap | null = this.frontIdx === 0 ? this.pm0 : this.pm1;
    if (front !== null) {
      this.onPresented(front);
    }
  }

  public resetBuffers(): void {
    this.targetGeneration += 1;
    this.retireOrRelease(this.pm0);
    this.retireOrRelease(this.pm1);
    this.pm0 = null;
    this.pm1 = null;
    this.allocW = 0;
    this.allocH = 0;
    if (this.inFlightCount === 0) {
      this.drainRetired();
    }
  }

  public releaseBuffers(): void {
    this.disposed = true;
    this.resetBuffers();
  }
}

/**
 * `IOSSoftEdge` target supporting BOTH direct `XComponent(TEXTURE)` GPU composition and
 * `0.25×` double-buffered `PixelMap` fallback with deferred release.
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
  public surfaceLayerId: string = "";

  private pm0: image.PixelMap | null = null;
  private pm1: image.PixelMap | null = null;
  private allocW: number = 0;
  private allocH: number = 0;
  private frontIdx: number = 0;
  private inFlightCount: number = 0;
  private readonly retiredBuffers: Array<image.PixelMap> = [];
  private disposed: boolean = false;
  public targetGeneration: number = 0;

  public readonly onPresented: (pm: image.PixelMap) => void;
  public onSurfaceModeChanged: (usingSurface: boolean) => void = () => {};

  public constructor(onPresented: (pm: image.PixelMap) => void) {
    this.onPresented = onPresented;
  }

  public retainInFlight(): void {
    this.inFlightCount += 1;
  }

  public releaseInFlight(): void {
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    if (this.inFlightCount === 0) {
      this.drainRetired();
    }
  }

  private drainRetired(): void {
    while (this.retiredBuffers.length > 0) {
      const pm: image.PixelMap | undefined = this.retiredBuffers.pop();
      if (pm !== undefined) {
        pm.release().catch(() => {});
      }
    }
  }

  private retireOrRelease(pm: image.PixelMap | null): void {
    if (pm === null) {
      return;
    }
    if (this.inFlightCount > 0) {
      this.retiredBuffers.push(pm);
    } else {
      pm.release().catch(() => {});
    }
  }

  public getBackBuffer(hub: LiquidGlassBackdropHub): image.PixelMap | null {
    if (this.disposed || !this.active || this.visibilityAlpha <= 0.005 || this.fullWpx < 2 || this.fullHpx < 2) {
      return null;
    }
    const tw: number = Math.max(4, Math.round(this.fullWpx * 0.25));
    const th: number = Math.max(4, Math.round(this.fullHpx * 0.25));
    if (this.pm0 === null || this.pm1 === null || this.allocW !== tw || this.allocH !== th) {
      this.retireOrRelease(this.pm0);
      this.retireOrRelease(this.pm1);
      this.pm0 = null;
      this.pm1 = null;
      this.pm0 = hub.createEditablePixelMap(tw, th);
      this.pm1 = hub.createEditablePixelMap(tw, th);
      if (this.pm0 === null || this.pm1 === null) {
        this.retireOrRelease(this.pm0);
        this.retireOrRelease(this.pm1);
        this.pm0 = null;
        this.pm1 = null;
        this.allocW = 0;
        this.allocH = 0;
        return null;
      }
      this.allocW = tw;
      this.allocH = th;
      this.frontIdx = 0;
      this.targetGeneration += 1;
    }
    return this.frontIdx === 0 ? this.pm1 : this.pm0;
  }

  public flipAndPresent(expectedGen: number): void {
    if (this.disposed || expectedGen !== this.targetGeneration) {
      return;
    }
    this.frontIdx = this.frontIdx === 0 ? 1 : 0;
    const front: image.PixelMap | null = this.frontIdx === 0 ? this.pm0 : this.pm1;
    if (front !== null) {
      this.onPresented(front);
    }
  }

  public resetBuffers(): void {
    this.targetGeneration += 1;
    this.retireOrRelease(this.pm0);
    this.retireOrRelease(this.pm1);
    this.pm0 = null;
    this.pm1 = null;
    this.allocW = 0;
    this.allocH = 0;
    if (this.inFlightCount === 0) {
      this.drainRetired();
    }
  }

  public releaseBuffers(): void {
    this.disposed = true;
    this.resetBuffers();
  }
}

class SurfaceLayerState {
  public readonly layerId: string;
  public readonly slotId: string;
  public surfaceId: string = "";
  public generation: number = 0;
  public ready: boolean = false;
  public originXpx: number = 0;
  public originYpx: number = 0;
  public widthPx: number = 0;
  public heightPx: number = 0;

  public constructor(layerId: string, slotId: string) {
    this.layerId = layerId;
    this.slotId = slotId;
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
  public hostGeneration: number = 0;
  public frozen: boolean = false;

  // Monotonic scroll prediction + NCC optical alignment anchor state
  public liveScrollYVp: number = 0;
  public capturedScrollYVp: number = 0;
  public scrollAnchorValid: boolean = false;
  public lastScrollSampleMs: number = 0;
  public readonly scrollSamples: Array<ScrollSample> = [];
  public lastSnapStartMs: number = 0;
  public lastContentDirtySnapMs: number = 0;
  public settleTimerId: number = -1;
  public contentSettleTimerId: number = -1;

  // Snapshot & async GL worker pipeline guards (latest-wins coalescing)
  public snapInFlight: boolean = false;
  public snapDirty: boolean = false;
  public snapIsSettle: boolean = false;
  public pendingSharpPm: image.PixelMap | null = null;
  public pendingSnapScrollYVp: number = 0;
  public pendingSnapMs: number = 0;
  public pendingSnapHostGen: number = 0;
  public pendingSnapIsSettle: boolean = false;

  public gpuInFlight: boolean = false;
  public gpuDirty: boolean = false;

  // Optional zero-copy GPU backdrop source (ArkWeb `WebviewController.getSurfaceId()` -> `EGLImageKHR`)
  public directSourceSurfaceId: string = "";
  public directSurfaceFailedCount: number = 0;
  public directSurfaceBackdropDirty: boolean = false;

  // Unified single-surface zero-lag compositor mailbox state
  public unifiedLayerId: string = "";
  public unifiedLayoutDirty: boolean = false;
  public unifiedPumpUntilMs: number = 0;

  public readonly interiors: Set<InteriorRenderTarget> = new Set<InteriorRenderTarget>();
  public readonly softEdges: Set<SoftEdgeRenderTarget> = new Set<SoftEdgeRenderTarget>();
  public readonly surfaceLayers: Map<string, SurfaceLayerState> = new Map<string, SurfaceLayerState>();

  public constructor(slotId: string) {
    this.slotId = slotId;
  }
}

/**
 * High-performance VSync-paced asynchronous Liquid Glass & IOSSoftEdge hub:
 * - Single on-demand `DisplaySync` frame clock (0 renders when idle!).
 * - Zero-readback `XComponent(XComponentType.TEXTURE)` GPU surface composition for `TopChrome` & `BottomChrome`
 *   (Shadow + Interior.agsl + PressGlow + Rim.agsl in ONE pass, 0 `glReadPixels`, 0 dynamic output PixelMaps!).
 * - Monotonic scroll sample ring buffer + max 1-frame velocity extrapolation + C++ 1D horizontal-gradient NCC
 *   optical anchor alignment (eliminates componentSnapshot 1-frame snap jumps!).
 * - Race-free generation guards, per-target success masks, deferred PixelMap release, and single cancellable settle timer.
 */
export class LiquidGlassBackdropHub {
  private static instance: LiquidGlassBackdropHub | null = null;
  private readonly slots: Map<string, BackdropSlotState> = new Map<string, BackdropSlotState>();
  private readonly layerToSlot: Map<string, string> = new Map<string, string>();
  private loggedBackend: boolean = false;
  private perfLogCounter: number = 0;
  private globalEnabled: boolean = true;
  public snapshotScale: number = 0.5;

  // Shared on-demand VSync clock
  private frameSync: displaySync.DisplaySync | null = null;
  private frameSyncRunning: boolean = false;
  private idleTickCount: number = 0;
  private lastFramePeriodMs: number = 16.67;

  public static getInstance(): LiquidGlassBackdropHub {
    if (LiquidGlassBackdropHub.instance === null) {
      LiquidGlassBackdropHub.instance = new LiquidGlassBackdropHub();
    }
    return LiquidGlassBackdropHub.instance;
  }

  private constructor() {
    try {
      liquidGlassNative.warmup();
    } catch (_e) {
      // Ignore if native library unavailable
    }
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

  public async probeSurfaceBuffer(surfaceId: string): Promise<string> {
    try {
      return await liquidGlassNative.probeSurfaceBufferAsync(surfaceId);
    } catch (err) {
      return "probe_err:" + String(err);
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

  public isGlobalEnabled(): boolean {
    return this.globalEnabled;
  }

  /**
   * Globally enables or disables the custom Liquid Glass backdrop pipeline.
   * When disabled, stops `DisplaySync`, cancels all settle timers, clears unified layouts,
   * and releases GPU backdrop memory so native system effects run with zero overhead.
   */
  public setGlobalEnabled(enabled: boolean): void {
    if (this.globalEnabled === enabled) {
      return;
    }
    this.globalEnabled = enabled;
    hilog.info(LOG_DOMAIN, LOG_TAG, "LiquidGlassBackdropHub setGlobalEnabled=%{public}s", String(enabled));
    if (!enabled) {
      this.stopFrameClock();
      this.slots.forEach((st: BackdropSlotState, slotId: string) => {
        this.clearSlotTimers(st);
        st.gpuDirty = false;
        st.snapDirty = false;
        st.unifiedLayoutDirty = false;
        st.directSurfaceBackdropDirty = false;
        st.unifiedPumpUntilMs = 0;
        st.frameSeq = 0;
        st.scrollSamples.length = 0;
        st.scrollAnchorValid = false;
        st.directSourceSurfaceId = "";
        if (st.pendingSharpPm !== null) {
          st.pendingSharpPm.release().catch(() => {});
          st.pendingSharpPm = null;
        }
        try {
          liquidGlassNative.clearUnifiedLayout(slotId);
          liquidGlassNative.releaseBackdrop(slotId);
        } catch (_e) {
          // ignore cleanup errors
        }
      });
    }
  }

  private ensureFrameClockStarted(): void {
    if (!this.globalEnabled) {
      return;
    }
    this.idleTickCount = 0;
    if (this.frameSyncRunning) {
      return;
    }
    try {
      if (this.frameSync === null) {
        const sync: displaySync.DisplaySync = displaySync.create();
        sync.setExpectedFrameRateRange({ min: 30, expected: 60, max: 120 });
        sync.on("frame", (info: displaySync.IntervalInfo) => {
          this.onVsyncFrame(info);
        });
        this.frameSync = sync;
      }
      this.frameSync.start();
      this.frameSyncRunning = true;
    } catch (err) {
      // Fallback if DisplaySync unavailable in headless test
      hilog.warn(LOG_DOMAIN, LOG_TAG, "DisplaySync start fallback: %{public}s", String(err));
      this.flushAllDirtySlots(monoNowMs(), 16.67);
    }
  }

  private stopFrameClock(): void {
    if (!this.frameSyncRunning || this.frameSync === null) {
      return;
    }
    try {
      this.frameSync.stop();
    } catch (_e) {
      // ignore
    }
    this.frameSyncRunning = false;
  }

  private onVsyncFrame(info: displaySync.IntervalInfo): void {
    const periodMs: number =
      info.targetTimestamp > info.timestamp
        ? clamp((info.targetTimestamp - info.timestamp) * 1e-6, 6.0, 34.0)
        : 16.67;
    this.lastFramePeriodMs = periodMs;
    const nowMs: number = monoNowMs();
    const didWork: boolean = this.flushAllDirtySlots(nowMs, periodMs);
    if (didWork) {
      this.idleTickCount = 0;
    } else {
      this.idleTickCount += 1;
      if (this.idleTickCount >= 2) {
        this.stopFrameClock();
      }
    }
  }

  private flushAllDirtySlots(nowMs: number, framePeriodMs: number): boolean {
    if (!this.globalEnabled) {
      return false;
    }
    let anyActive: boolean = false;
    this.slots.forEach((st: BackdropSlotState) => {
      if (st.frozen || st.uiContext === null) {
        return;
      }

      // Fast path: Unified single-surface zero-lag compositor (ArkWeb Draw 0 + 0.25x SoftEdge + All Glass in ONE swap!)
      if (this.isUnifiedDirectActive(st)) {
        const pumping: boolean = nowMs < st.unifiedPumpUntilMs;
        if (st.unifiedLayoutDirty) {
          this.pushUnifiedLayout(st);
          anyActive = true;
          return;
        }
        if (pumping || st.directSurfaceBackdropDirty || st.gpuDirty) {
          st.directSurfaceBackdropDirty = false;
          st.gpuDirty = false;
          try {
            liquidGlassNative.triggerUnifiedFrame(st.slotId);
          } catch (_e) {
            // ignore
          }
          anyActive = true;
        }
        return;
      }

      const hasPendingWork: boolean =
        st.gpuDirty || st.pendingSharpPm !== null || (st.directSourceSurfaceId.length > 0 && st.directSurfaceBackdropDirty);
      if (st.gpuInFlight) {
        anyActive = true;
        return;
      }
      if (
        hasPendingWork &&
        (st.pendingSharpPm !== null || st.frameSeq > 0 || (st.directSourceSurfaceId.length > 0 && st.directSurfaceBackdropDirty))
      ) {
        anyActive = true;
        this.dispatchGpuBatch(st, nowMs, framePeriodMs);
      }
    });
    return anyActive;
  }

  private isUnifiedDirectActive(st: BackdropSlotState): boolean {
    if (st.unifiedLayerId.length === 0 || st.directSourceSurfaceId.length === 0) {
      return false;
    }
    const layer: SurfaceLayerState | undefined = st.surfaceLayers.get(st.unifiedLayerId);
    return layer !== undefined && layer.ready && st.fullWpx >= 2 && st.fullHpx >= 2;
  }

  public setUnifiedLayerId(slotId: string, layerId: string): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.unifiedLayerId = layerId;
    st.unifiedLayoutDirty = true;
    this.markSlotGpuDirty(st);
  }

  public clearUnifiedLayerId(slotId: string, layerId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined && st.unifiedLayerId === layerId) {
      st.unifiedLayerId = "";
      st.unifiedPumpUntilMs = 0;
      try {
        liquidGlassNative.clearUnifiedLayout(slotId);
      } catch (_e) {
        // ignore
      }
    }
  }

  /**
   * Wakes the zero-allocation C++ unified VSync pump for `durationMs` (called immediately on
   * ArkWeb `onTouch` Down/Move/Up, `onScroll`, `ui.content_dirty`, or route change) so every VSync
   * composites ArkWeb + SoftEdge + Glass in ONE atomic frame with 0.000ms relative lag!
   */
  public wakeUnifiedPump(slotId: string, durationMs: number = 700): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    if (!this.isUnifiedDirectActive(st)) {
      return;
    }
    const until: number = monoNowMs() + Math.max(80, durationMs);
    if (until > st.unifiedPumpUntilMs) {
      st.unifiedPumpUntilMs = until;
    }
    st.directSurfaceBackdropDirty = true;
    // Immediately kick one frame on C++ glThread right now (zero wait for next VSync!) + keep VSync pump active!
    if (st.unifiedLayoutDirty) {
      this.pushUnifiedLayout(st);
    } else {
      try {
        liquidGlassNative.triggerUnifiedFrame(st.slotId);
      } catch (_e) {
        // ignore
      }
    }
    this.ensureFrameClockStarted();
  }

  private pushUnifiedLayout(st: BackdropSlotState): void {
    const layer: SurfaceLayerState | undefined = st.surfaceLayers.get(st.unifiedLayerId);
    if (layer === undefined || !layer.ready) {
      return;
    }
    st.unifiedLayoutDirty = false;
    st.gpuDirty = false;
    st.directSurfaceBackdropDirty = false;

    const seRaw: Array<number> = [];
    st.softEdges.forEach((se: SoftEdgeRenderTarget) => {
      if (!se.active || se.visibilityAlpha <= 0.005 || se.fullWpx < 2 || se.fullHpx < 2) {
        return;
      }
      if (se.surfaceLayerId !== st.unifiedLayerId) {
        return;
      }
      seRaw.push(
        se.winXpx - st.originXpx,
        se.winYpx - st.originYpx,
        se.fullWpx,
        se.fullHpx,
        st.fullWpx,
        st.fullHpx,
        se.safeInsetPx,
        Math.max(1.0, se.density),
        se.isDark ? 1.0 : 0.0,
        se.fromBottom ? 1.0 : 0.0,
        se.scrimR,
        se.scrimG,
        se.scrimB,
        clamp(se.visibilityAlpha, 0, 1),
        se.winXpx - layer.originXpx,
        se.winYpx - layer.originYpx,
      );
    });

    const glRaw: Array<number> = [];
    st.interiors.forEach((t: InteriorRenderTarget) => {
      if (!t.active || t.widthPx < 2 || t.heightPx < 2 || t.surfaceLayerId !== st.unifiedLayerId) {
        return;
      }
      const safeD: number = Math.max(1.0, t.density);
      const opt: LiquidGlassOpticalParams = computeLiquidGlassOpticalParams(
        t.widthPx / safeD,
        t.heightPx / safeD,
        t.isDark,
        t.frost,
        t.isSheet,
      );
      const r: number = Math.min(t.cornerRadiusVp * safeD, t.widthPx * 0.5, t.heightPx * 0.5);
      glRaw.push(
        t.winXpx - layer.originXpx,
        t.winYpx - layer.originYpx,
        t.widthPx,
        t.heightPx,
        t.winXpx - st.originXpx,
        t.winYpx - st.originYpx,
        st.fullWpx,
        st.fullHpx,
        r,
        r,
        r,
        r,
        safeD,
        t.isDark ? 1.0 : 0.0,
        clamp(t.frost, 0, 1),
        opt.lensBandDp,
        opt.lensReachDp,
        opt.wideSigmaDp,
        opt.detailSigmaDp,
        opt.toneC0,
        opt.toneC1,
        opt.toneC2,
        opt.toneSat,
        clamp(t.pressProgress, 0, 1),
        t.touchLocalXpx,
        t.touchLocalYpx,
        t.pressScale,
        t.includeLightInnerBevel ? 1.0 : 0.0,
        t.drawShadow ? 1.0 : 0.0,
      );
    });

    const defaultSigma: number = st.isDark ? 14.35 : 14.60;
    const drawSrc: boolean = st.directSourceSurfaceId.length > 0;
    try {
      liquidGlassNative.setUnifiedLayout(
        st.slotId,
        st.unifiedLayerId,
        st.directSourceSurfaceId,
        drawSrc,
        st.fullWpx,
        st.fullHpx,
        defaultSigma,
        st.density,
        new Float32Array(seRaw),
        new Float32Array(glRaw),
      );
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "setUnifiedLayout failed: %{public}s", String(err));
    }
  }

  private markSlotGpuDirty(st: BackdropSlotState): void {
    st.gpuDirty = true;
    if (st.unifiedLayerId.length > 0) {
      st.unifiedLayoutDirty = true;
    }
    if (
      !st.frozen &&
      st.uiContext !== null &&
      (st.frameSeq > 0 || st.pendingSharpPm !== null || st.directSourceSurfaceId.length > 0)
    ) {
      this.ensureFrameClockStarted();
    }
  }

  /**
   * Binds or clears a zero-copy GPU backdrop source surface (e.g. ArkWeb `WebviewController.getSurfaceId()`).
   * When paired with a unified `XComponent(TEXTURE)`, ArkWeb + SoftEdge + Glass render in ONE atomic
   * GPU frame with 0.000ms relative lag!
   */
  public setDirectSourceSurface(slotId: string, surfaceId: string): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    const effectiveId: string = this.globalEnabled ? surfaceId : "";
    if (st.directSourceSurfaceId === effectiveId) {
      return;
    }
    st.directSourceSurfaceId = effectiveId;
    st.directSurfaceFailedCount = 0;
    st.directSurfaceBackdropDirty = effectiveId.length > 0;
    st.unifiedLayoutDirty = true;
    if (!this.globalEnabled) {
      st.unifiedPumpUntilMs = 0;
      return;
    }
    if (effectiveId.length > 0 && !st.frozen && st.uiContext !== null) {
      this.wakeUnifiedPump(slotId, 900);
    } else if (effectiveId.length === 0 && !st.frozen && st.uiContext !== null) {
      st.unifiedPumpUntilMs = 0;
      if (st.unifiedLayerId.length > 0) {
        // Immediately clear opaque ArkWeb Draw 0 back to transparent overlay (e.g. switching to NewSession)!
        this.pushUnifiedLayout(st);
      }
      this.requestCapture(slotId, true);
    }
  }

  // MARK: - XComponent(TEXTURE) Output Surface Lifecycle

  public registerSurfaceLayer(slotId: string, layerId: string, surfaceId: string, generation: number): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    let layer: SurfaceLayerState | undefined = st.surfaceLayers.get(layerId);
    if (layer === undefined) {
      layer = new SurfaceLayerState(layerId, slotId);
      st.surfaceLayers.set(layerId, layer);
    }
    if (generation < layer.generation) {
      return;
    }
    layer.surfaceId = surfaceId;
    layer.generation = generation;
    layer.ready = surfaceId.length > 0;
    this.layerToSlot.set(layerId, slotId);

    this.notifyTargetsSurfaceMode(st, layerId, layer.ready);
    if (st.frozen && st.unifiedLayerId === layerId && this.isUnifiedDirectActive(st)) {
      this.pushUnifiedLayout(st);
      return;
    }
    this.markSlotGpuDirty(st);
    if (st.frameSeq === 0 && st.uiContext !== null && !st.frozen) {
      this.requestCapture(slotId, false);
    }
  }

  public updateSurfaceLayerGeometry(
    slotId: string,
    layerId: string,
    originXpx: number,
    originYpx: number,
    widthPx: number,
    heightPx: number,
  ): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    let layer: SurfaceLayerState | undefined = st.surfaceLayers.get(layerId);
    if (layer === undefined) {
      layer = new SurfaceLayerState(layerId, slotId);
      st.surfaceLayers.set(layerId, layer);
    }
    const changed: boolean =
      Math.abs(originXpx - layer.originXpx) > 0.25 ||
      Math.abs(originYpx - layer.originYpx) > 0.25 ||
      Math.abs(widthPx - layer.widthPx) > 0.5 ||
      Math.abs(heightPx - layer.heightPx) > 0.5;
    layer.originXpx = originXpx;
    layer.originYpx = originYpx;
    layer.widthPx = widthPx;
    layer.heightPx = heightPx;
    if (changed && layer.ready) {
      this.markSlotGpuDirty(st);
    }
  }

  public unregisterSurfaceLayer(slotId: string, layerId: string, generation: number): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      return;
    }
    const layer: SurfaceLayerState | undefined = st.surfaceLayers.get(layerId);
    if (layer === undefined || generation < layer.generation) {
      return;
    }
    layer.ready = false;
    layer.surfaceId = "";
    this.notifyTargetsSurfaceMode(st, layerId, false);
  }

  public isSurfaceLayerReady(slotId: string, layerId: string): boolean {
    if (slotId.length === 0 || layerId.length === 0) {
      return false;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      return false;
    }
    const layer: SurfaceLayerState | undefined = st.surfaceLayers.get(layerId);
    return layer !== undefined && layer.ready;
  }

  private notifyTargetsSurfaceMode(st: BackdropSlotState, layerId: string, ready: boolean): void {
    st.interiors.forEach((t: InteriorRenderTarget) => {
      if (t.surfaceLayerId === layerId) {
        t.onSurfaceModeChanged(ready);
      }
    });
    st.softEdges.forEach((e: SoftEdgeRenderTarget) => {
      if (e.surfaceLayerId === layerId) {
        e.onSurfaceModeChanged(ready);
      }
    });
  }

  // MARK: - Backdrop Host Registration & Controls

  public registerHost(
    slotId: string,
    componentId: string,
    uiContext: UIContext,
    isDark: boolean,
  ): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.hostGeneration += 1;
    st.componentId = componentId;
    st.uiContext = uiContext;
    st.isDark = isDark;
    st.scrollSamples.length = 0;
    st.scrollAnchorValid = false;
    try {
      st.density = Math.max(1.0, uiContext.vp2px(1));
    } catch (_e) {
      st.density = 3.0;
    }
    if (!this.loggedBackend) {
      this.loggedBackend = true;
      // Non-blocking read of cached status string!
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
      if (this.isUnifiedDirectActive(st)) {
        st.unifiedLayoutDirty = true;
        this.wakeUnifiedPump(slotId, 450);
      } else if (st.snapDirty) {
        this.requestCapture(slotId, false);
      } else if (st.gpuDirty && st.frameSeq > 0) {
        this.ensureFrameClockStarted();
      }
    }
  }

  public refreshFrozenUnifiedOnce(slotId: string): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.uiContext === null) {
      return;
    }
    if (this.isUnifiedDirectActive(st)) {
      this.pushUnifiedLayout(st);
    }
  }

  public updateHostTheme(slotId: string, isDark: boolean): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      return;
    }
    if (st.isDark !== isDark) {
      st.isDark = isDark;
      this.scheduleSettleCaptures(slotId);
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
    const posChanged: boolean = Math.abs(nx - st.originXpx) > 0.5 || Math.abs(ny - st.originYpx) > 0.5;
    st.originXpx = nx;
    st.originYpx = ny;
    st.fullWpx = nw;
    st.fullHpx = nh;
    if (sizeChanged && nw >= 2 && nh >= 2) {
      // Viewport resized (e.g. keyboard or rotation): cancel scroll velocity extrapolation & refresh
      st.scrollSamples.length = 0;
      st.scrollAnchorValid = false;
      this.requestCapture(slotId, true);
    } else if (posChanged && st.frameSeq > 0) {
      this.markSlotGpuDirty(st);
    }
  }

  public unregisterHost(slotId: string, componentId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.componentId !== componentId) {
      return;
    }
    st.hostGeneration += 1;
    this.clearSlotTimers(st);
    if (st.pendingSharpPm !== null) {
      st.pendingSharpPm.release().catch(() => {});
      st.pendingSharpPm = null;
    }
    st.uiContext = null;
    st.componentId = "";
    st.frameSeq = 0;
    st.scrollSamples.length = 0;
    st.scrollAnchorValid = false;
    st.directSourceSurfaceId = "";
    st.directSurfaceBackdropDirty = false;
    st.directSurfaceFailedCount = 0;
    st.unifiedPumpUntilMs = 0;
    try {
      liquidGlassNative.clearUnifiedLayout(slotId);
      liquidGlassNative.releaseBackdrop(slotId);
    } catch (_e) {
      // ignore teardown errors
    }
  }

  private clearSlotTimers(st: BackdropSlotState): void {
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
      st.settleTimerId = -1;
    }
    if (st.contentSettleTimerId >= 0) {
      clearTimeout(st.contentSettleTimerId);
      st.contentSettleTimerId = -1;
    }
  }

  public registerInterior(slotId: string, target: InteriorRenderTarget): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.interiors.add(target);
    if (target.surfaceLayerId.length > 0) {
      target.onSurfaceModeChanged(this.isSurfaceLayerReady(slotId, target.surfaceLayerId));
    }
    if (st.frameSeq > 0 && !st.frozen) {
      this.markSlotGpuDirty(st);
    } else if (st.uiContext !== null && !st.frozen) {
      this.requestCapture(slotId, false);
    }
  }

  public unregisterInterior(slotId: string, target: InteriorRenderTarget): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.interiors.delete(target);
      if (target.surfaceLayerId.length > 0 && st.frameSeq > 0 && !st.frozen) {
        // Re-composite layer so removed pill disappears cleanly from XComponent!
        this.markSlotGpuDirty(st);
      }
    }
  }

  public registerSoftEdge(slotId: string, target: SoftEdgeRenderTarget): void {
    const st: BackdropSlotState = this.ensureSlot(slotId);
    st.softEdges.add(target);
    if (target.surfaceLayerId.length > 0) {
      target.onSurfaceModeChanged(this.isSurfaceLayerReady(slotId, target.surfaceLayerId));
    }
    if (st.frameSeq > 0 && !st.frozen) {
      this.markSlotGpuDirty(st);
    } else if (st.uiContext !== null && !st.frozen) {
      this.requestCapture(slotId, false);
    }
  }

  public unregisterSoftEdge(slotId: string, target: SoftEdgeRenderTarget): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.softEdges.delete(target);
      if (target.surfaceLayerId.length > 0 && st.frameSeq > 0 && !st.frozen) {
        this.markSlotGpuDirty(st);
      }
    }
  }

  public requestFastRedraw(slotId: string): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen) {
      return;
    }
    if (this.isUnifiedDirectActive(st)) {
      st.unifiedLayoutDirty = true;
      this.ensureFrameClockStarted();
      return;
    }
    if (st.frameSeq === 0) {
      return;
    }
    this.markSlotGpuDirty(st);
  }

  /**
   * Authoritative native scroll hook (60/120Hz):
   * Records monotonic scroll sample for 1-frame velocity extrapolation, schedules VSync-coalesced
   * zero-readback GPU update, and triggers background snapshot refresh + single cancellable settle capture.
   */
  public notifyScrollPosition(slotId: string, scrollYVp: number): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    if (st.interiors.size === 0 && st.softEdges.size === 0) {
      return;
    }
    const nowMs: number = monoNowMs();
    const prevY: number = st.liveScrollYVp;
    st.liveScrollYVp = scrollYVp;
    st.lastScrollSampleMs = nowMs;

    // Detect abrupt direction reversal -> clear history so velocity extrapolation never overshoots!
    if (st.scrollSamples.length >= 2) {
      const prevSample: ScrollSample = st.scrollSamples[st.scrollSamples.length - 1];
      const prevPrevSample: ScrollSample = st.scrollSamples[st.scrollSamples.length - 2];
      const prevDir: number = prevSample.offsetVp - prevPrevSample.offsetVp;
      const currDir: number = scrollYVp - prevY;
      if ((prevDir > 0.5 && currDir < -0.5) || (prevDir < -0.5 && currDir > 0.5)) {
        st.scrollSamples.length = 0;
      }
    }
    st.scrollSamples.push(new ScrollSample(nowMs, scrollYVp));
    if (st.scrollSamples.length > 10) {
      st.scrollSamples.shift();
    }

    if (st.directSourceSurfaceId.length > 0) {
      // Zero-copy GPU path: wake direct C++ unified pump (0 JS Promise/Float32Array overhead!)
      st.capturedScrollYVp = scrollYVp;
      st.scrollAnchorValid = true;
      if (this.isUnifiedDirectActive(st)) {
        this.wakeUnifiedPump(slotId, 650);
        return;
      }
      st.directSurfaceBackdropDirty = true;
      this.markSlotGpuDirty(st);
      if (st.settleTimerId >= 0) {
        clearTimeout(st.settleTimerId);
      }
      st.settleTimerId = setTimeout(() => {
        st.settleTimerId = -1;
        st.scrollSamples.length = 0;
        if (!st.frozen && st.uiContext !== null) {
          st.directSurfaceBackdropDirty = true;
          this.markSlotGpuDirty(st);
        }
      }, 65);
      return;
    }

    if (st.frameSeq > 0) {
      this.markSlotGpuDirty(st);
    }

    const travelVp: number = Math.abs(scrollYVp - st.capturedScrollYVp);
    const elapsedMs: number = nowMs - st.lastSnapStartMs;
    if (st.frameSeq === 0 || travelVp >= 64 || elapsedMs >= 100) {
      this.requestCapture(slotId, false);
    }

    // Single cancellable settle timer per slot
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
    }
    st.settleTimerId = setTimeout(() => {
      st.settleTimerId = -1;
      st.scrollSamples.length = 0;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId, true);
      }
    }, 95);
  }

  /**
   * Called by `MutationObserver` / `ResizeObserver` in ArkWeb during streaming markdown or image load
   * so backdrop refreshes smoothly at ~18Hz without polling when idle!
   */
  public notifyContentDirty(slotId: string): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    if (st.interiors.size === 0 && st.softEdges.size === 0) {
      return;
    }
    if (st.directSourceSurfaceId.length > 0) {
      if (this.isUnifiedDirectActive(st)) {
        this.wakeUnifiedPump(slotId, 400);
        return;
      }
      st.directSurfaceBackdropDirty = true;
      this.markSlotGpuDirty(st);
      if (st.contentSettleTimerId >= 0) {
        clearTimeout(st.contentSettleTimerId);
      }
      st.contentSettleTimerId = setTimeout(() => {
        st.contentSettleTimerId = -1;
        if (!st.frozen && st.uiContext !== null) {
          st.directSurfaceBackdropDirty = true;
          this.markSlotGpuDirty(st);
        }
      }, 90);
      return;
    }
    const nowMs: number = monoNowMs();
    if (nowMs - st.lastContentDirtySnapMs >= 55) {
      st.lastContentDirtySnapMs = nowMs;
      this.requestCapture(slotId, false);
    }
    if (st.contentSettleTimerId >= 0) {
      clearTimeout(st.contentSettleTimerId);
    }
    st.contentSettleTimerId = setTimeout(() => {
      st.contentSettleTimerId = -1;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId, true);
      }
    }, 150);
  }

  public notifyMotion(slotId: string, durationMs: number = 220): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.frozen || st.uiContext === null) {
      return;
    }
    const elapsedMs: number = monoNowMs() - st.lastSnapStartMs;
    if (elapsedMs >= 90) {
      this.requestCapture(slotId, false);
    }
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
    }
    st.settleTimerId = setTimeout(() => {
      st.settleTimerId = -1;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId, true);
      }
    }, Math.min(260, Math.max(95, durationMs)));
  }

  /**
   * Single cancellable settle sequence (fixes timer pile-up on rapid route/theme switches).
   */
  public scheduleSettleCaptures(slotId: string): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined) {
      return;
    }
    if (st.settleTimerId >= 0) {
      clearTimeout(st.settleTimerId);
      st.settleTimerId = -1;
    }
    this.requestCapture(slotId, false);
    st.settleTimerId = setTimeout(() => {
      st.settleTimerId = -1;
      if (!st.frozen && st.uiContext !== null) {
        this.requestCapture(slotId, true);
      }
    }, 240);
  }

  public resetScrollAnchor(slotId: string): void {
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st !== undefined) {
      st.liveScrollYVp = 0;
      st.capturedScrollYVp = 0;
      st.scrollSamples.length = 0;
      st.scrollAnchorValid = false;
    }
  }

  public requestCapture(slotId: string, isSettle: boolean = false): void {
    if (!this.globalEnabled) {
      return;
    }
    const st: BackdropSlotState | undefined = this.slots.get(slotId);
    if (st === undefined || st.uiContext === null || st.componentId.length === 0) {
      return;
    }
    if (st.interiors.size === 0 && st.softEdges.size === 0) {
      return;
    }
    if (st.directSourceSurfaceId.length > 0) {
      if (st.frozen) {
        st.snapDirty = true;
      } else if (this.isUnifiedDirectActive(st)) {
        this.wakeUnifiedPump(slotId, 500);
      } else {
        st.directSurfaceBackdropDirty = true;
        this.markSlotGpuDirty(st);
      }
      return;
    }
    if (st.frozen) {
      st.snapDirty = true;
      st.snapIsSettle = st.snapIsSettle || isSettle;
      return;
    }
    if (st.snapInFlight) {
      st.snapDirty = true;
      st.snapIsSettle = st.snapIsSettle || isSettle;
      return;
    }
    this.runSnapshotCapture(st, isSettle);
  }

  private estimatePredictedScrollYVp(st: BackdropSlotState, nowMs: number, framePeriodMs: number): number {
    const baseY: number = st.liveScrollYVp;
    if (st.scrollSamples.length < 2) {
      return baseY;
    }
    const latest: ScrollSample = st.scrollSamples[st.scrollSamples.length - 1];
    const ageMs: number = nowMs - latest.tsMs;
    // Stop extrapolating as soon as scroll events stop arriving (> 40ms gap)
    if (ageMs > 40 || ageMs < 0) {
      return baseY;
    }
    // Pick oldest sample inside recent 45ms window
    let older: ScrollSample = st.scrollSamples[0];
    for (let i = st.scrollSamples.length - 2; i >= 0; i--) {
      const s: ScrollSample = st.scrollSamples[i];
      if (latest.tsMs - s.tsMs <= 48) {
        older = s;
      } else {
        break;
      }
    }
    const dtMs: number = latest.tsMs - older.tsMs;
    if (dtMs < 6) {
      return baseY;
    }
    const velVpPerMs: number = (latest.offsetVp - older.offsetVp) / dtMs;
    // Ignore tiny jitter or absurd spikes (> 6 vp/ms = 6000 vp/s)
    if (Math.abs(velVpPerMs) < 0.04 || Math.abs(velVpPerMs) > 6.0) {
      return baseY;
    }
    // Extrapolate at most 1 display frame ahead (`<= framePeriodMs`)
    const predDurationMs: number = clamp(ageMs + framePeriodMs * 0.5, 0, framePeriodMs);
    return baseY + velVpPerMs * predDurationMs;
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

  private runSnapshotCapture(st: BackdropSlotState, isSettle: boolean): void {
    if (st.uiContext === null || st.componentId.length === 0 || st.frozen) {
      return;
    }
    st.snapInFlight = true;
    st.snapDirty = false;
    st.snapIsSettle = false;
    this.refreshHostGeometry(st);

    const startMs: number = monoNowMs();
    st.lastSnapStartMs = startMs;
    const snapScrollYVp: number = st.liveScrollYVp;
    const targetId: string = st.componentId;
    const captureHostGen: number = st.hostGeneration;

    try {
      st.uiContext
        .getComponentSnapshot()
        .get(targetId, {
          scale: this.snapshotScale,
          waitUntilRenderFinished: false,
        })
        .then((pm: image.PixelMap) => {
          st.snapInFlight = false;
          const snapMs: number = monoNowMs() - startMs;
          if (st.uiContext === null || st.hostGeneration !== captureHostGen) {
            pm.release().catch(() => {});
            return;
          }
          if (st.pendingSharpPm !== null) {
            st.pendingSharpPm.release().catch(() => {});
          }
          st.pendingSharpPm = pm;
          st.pendingSnapScrollYVp = snapScrollYVp;
          st.pendingSnapMs = snapMs;
          st.pendingSnapHostGen = captureHostGen;
          st.pendingSnapIsSettle = isSettle;
          this.markSlotGpuDirty(st);

          if (st.snapDirty && !st.frozen && st.uiContext !== null) {
            const nextSettle: boolean = st.snapIsSettle;
            this.runSnapshotCapture(st, nextSettle);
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

  private dispatchGpuBatch(st: BackdropSlotState, nowMs: number, framePeriodMs: number): void {
    if (st.frozen || st.gpuInFlight) {
      st.gpuDirty = true;
      return;
    }
    const useDirectSurfaceBg: boolean =
      st.directSourceSurfaceId.length > 0 && (st.directSurfaceBackdropDirty || st.frameSeq === 0);
    const sourceSurfaceIdForBatch: string = useDirectSurfaceBg ? st.directSourceSurfaceId : "";
    const sharpPm: image.PixelMap | null = useDirectSurfaceBg ? null : st.pendingSharpPm;
    if (useDirectSurfaceBg) {
      st.directSurfaceBackdropDirty = false;
      if (st.pendingSharpPm !== null) {
        st.pendingSharpPm.release().catch(() => {});
        st.pendingSharpPm = null;
      }
    }
    if (!useDirectSurfaceBg && sharpPm === null && st.frameSeq === 0) {
      return;
    }
    if (st.fullWpx < 2 || st.fullHpx < 2) {
      return;
    }

    const batchHostGen: number = st.hostGeneration;
    let snapMs: number = 0;
    let snapReqScrollYVp: number = st.capturedScrollYVp;
    let snapIsSettle: boolean = false;
    const prevCapturedYVp: number = st.capturedScrollYVp;
    const canOpticalAlign: boolean = sharpPm !== null && st.frameSeq > 0 && st.scrollAnchorValid;

    if (sharpPm !== null) {
      st.pendingSharpPm = null;
      if (st.pendingSnapHostGen !== batchHostGen) {
        sharpPm.release().catch(() => {});
        return;
      }
      snapReqScrollYVp = st.pendingSnapScrollYVp;
      snapMs = st.pendingSnapMs;
      snapIsSettle = st.pendingSnapIsSettle;
    }

    // When using zero-copy ArkWeb GPU buffer (`useDirectSurfaceBg`), the GPU reads the LIVE flushed frame
    // directly -> ZERO scroll-offset delta needed!
    const predictedYVp: number = useDirectSurfaceBg ? st.liveScrollYVp : this.estimatePredictedScrollYVp(st, nowMs, framePeriodMs);
    const activeAnchorYVp: number = useDirectSurfaceBg ? st.liveScrollYVp : (sharpPm !== null ? snapReqScrollYVp : st.capturedScrollYVp);
    const rawDeltaPx: number = (predictedYVp - activeAnchorYVp) * st.density;
    const maxShiftPx: number = Math.max(96.0 * st.density, st.fullHpx * 0.25);
    const scrollDeltaYpx: number = clamp(rawDeltaPx, -maxShiftPx, maxShiftPx);
    const predictedShiftFullPx: number = (snapReqScrollYVp - prevCapturedYVp) * st.density;

    // Partition targets into:
    // A) Zero-readback XComponent(TEXTURE) surface layers (0 PixelMaps, 0 glReadPixels!)
    // B) Double-buffered PixelMap fallback targets (e.g. GlassLab / Sidebar)
    const intTargets: Array<InteriorRenderTarget> = [];
    const intTargetGens: Array<number> = [];
    const intPms: Array<image.PixelMap> = [];

    const edgeTargets: Array<SoftEdgeRenderTarget> = [];
    const edgeTargetGens: Array<number> = [];
    const edgePms: Array<image.PixelMap> = [];

    const layerGlasses: Map<string, Array<InteriorRenderTarget>> = new Map<string, Array<InteriorRenderTarget>>();
    const layerSoftEdge: Map<string, SoftEdgeRenderTarget> = new Map<string, SoftEdgeRenderTarget>();

    st.surfaceLayers.forEach((layer: SurfaceLayerState, lid: string) => {
      if (layer.ready) {
        layerGlasses.set(lid, []);
      }
    });

    st.interiors.forEach((t: InteriorRenderTarget) => {
      if (!t.active || t.widthPx < 2 || t.heightPx < 2) {
        return;
      }
      if (t.surfaceLayerId.length > 0 && layerGlasses.has(t.surfaceLayerId)) {
        layerGlasses.get(t.surfaceLayerId)!.push(t);
        return;
      }
      const pm: image.PixelMap | null = t.getBackBuffer(this);
      if (pm !== null) {
        t.retainInFlight();
        intTargets.push(t);
        intTargetGens.push(t.targetGeneration);
        intPms.push(pm);
      }
    });

    st.softEdges.forEach((e: SoftEdgeRenderTarget) => {
      if (!e.active || e.visibilityAlpha <= 0.005 || e.fullWpx < 2 || e.fullHpx < 2) {
        return;
      }
      if (e.surfaceLayerId.length > 0 && layerGlasses.has(e.surfaceLayerId)) {
        layerSoftEdge.set(e.surfaceLayerId, e);
        return;
      }
      const pm: image.PixelMap | null = e.getBackBuffer(this);
      if (pm !== null) {
        e.retainInFlight();
        edgeTargets.push(e);
        edgeTargetGens.push(e.targetGeneration);
        edgePms.push(pm);
      }
    });

    // Pack fallback PixelMap interior params (19 floats each)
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

    // Pack fallback PixelMap SoftEdge params (14 floats each)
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

    // Pack direct XComponent(TEXTURE) surface layer jobs
    const surfLayerIds: Array<string> = [];
    const surfCountsRaw: Array<number> = [];
    const surfSeRaw: Array<number> = [];
    const surfGlassRaw: Array<number> = [];

    layerGlasses.forEach((glasses: Array<InteriorRenderTarget>, lid: string) => {
      const layer: SurfaceLayerState | undefined = st.surfaceLayers.get(lid);
      if (layer === undefined || !layer.ready) {
        return;
      }
      const se: SoftEdgeRenderTarget | undefined = layerSoftEdge.get(lid);
      surfLayerIds.push(lid);
      surfCountsRaw.push(se !== undefined ? 1 : 0);
      surfCountsRaw.push(glasses.length);

      if (se !== undefined) {
        surfSeRaw.push(
          se.winXpx - st.originXpx,
          (se.winYpx - st.originYpx) + scrollDeltaYpx,
          se.fullWpx,
          se.fullHpx,
          st.fullWpx,
          st.fullHpx,
          se.safeInsetPx,
          Math.max(1.0, se.density),
          se.isDark ? 1.0 : 0.0,
          se.fromBottom ? 1.0 : 0.0,
          se.scrimR,
          se.scrimG,
          se.scrimB,
          clamp(se.visibilityAlpha, 0, 1),
          se.winXpx - layer.originXpx,
          se.winYpx - layer.originYpx,
        );
      }

      for (let i = 0; i < glasses.length; i++) {
        const t: InteriorRenderTarget = glasses[i];
        const safeD: number = Math.max(1.0, t.density);
        const opt: LiquidGlassOpticalParams = computeLiquidGlassOpticalParams(
          t.widthPx / safeD,
          t.heightPx / safeD,
          t.isDark,
          t.frost,
          t.isSheet,
        );
        const r: number = Math.min(t.cornerRadiusVp * safeD, t.widthPx * 0.5, t.heightPx * 0.5);
        surfGlassRaw.push(
          t.winXpx - layer.originXpx,
          t.winYpx - layer.originYpx,
          t.widthPx,
          t.heightPx,
          t.winXpx - st.originXpx,
          (t.winYpx - st.originYpx) + scrollDeltaYpx,
          st.fullWpx,
          st.fullHpx,
          r,
          r,
          r,
          r,
          safeD,
          t.isDark ? 1.0 : 0.0,
          clamp(t.frost, 0, 1),
          opt.lensBandDp,
          opt.lensReachDp,
          opt.wideSigmaDp,
          opt.detailSigmaDp,
          opt.toneC0,
          opt.toneC1,
          opt.toneC2,
          opt.toneSat,
          clamp(t.pressProgress, 0, 1),
          t.touchLocalXpx,
          t.touchLocalYpx,
          t.pressScale,
          t.includeLightInnerBevel ? 1.0 : 0.0,
          t.drawShadow ? 1.0 : 0.0,
        );
      }
    });

    if (!useDirectSurfaceBg && sharpPm === null && intPms.length === 0 && edgePms.length === 0 && surfLayerIds.length === 0) {
      st.gpuDirty = false;
      return;
    }

    const surfLayerCounts: Int32Array = new Int32Array(surfCountsRaw);
    const surfSeParams: Float32Array = new Float32Array(surfSeRaw);
    const surfGlassParams: Float32Array = new Float32Array(surfGlassRaw);

    st.gpuInFlight = true;
    st.gpuDirty = false;
    const defaultSigma: number = st.isDark ? 14.35 : 14.60;
    const density: number = st.density;

    liquidGlassNative
      .renderFrameAsync(
        st.slotId,
        sharpPm,
        st.fullWpx,
        st.fullHpx,
        defaultSigma,
        density,
        canOpticalAlign,
        predictedShiftFullPx,
        intPms,
        intParams,
        edgePms,
        edgeParams,
        surfLayerIds,
        surfLayerCounts,
        surfSeParams,
        surfGlassParams,
        sourceSurfaceIdForBatch,
      )
      .then((res: NativeFrameBatchResult) => {
        if (sharpPm !== null) {
          sharpPm.release().catch(() => {});
        }
        for (let i = 0; i < intTargets.length; i++) {
          intTargets[i].releaseInFlight();
        }
        for (let i = 0; i < edgeTargets.length; i++) {
          edgeTargets[i].releaseInFlight();
        }
        st.gpuInFlight = false;

        if (st.hostGeneration !== batchHostGen) {
          return;
        }

        if (useDirectSurfaceBg) {
          if (res.bgOk) {
            st.frameSeq += 1;
            st.directSurfaceFailedCount = 0;
            st.capturedScrollYVp = st.liveScrollYVp;
            st.scrollAnchorValid = true;
          } else {
            st.directSurfaceFailedCount += 1;
            if (st.directSurfaceFailedCount >= 3) {
              hilog.warn(LOG_DOMAIN, LOG_TAG, "Zero-copy ArkWeb surface failed 3x, falling back to componentSnapshot");
              st.directSourceSurfaceId = "";
              this.requestCapture(st.slotId, true);
            }
          }
        } else if (sharpPm !== null && res.bgOk) {
          // Commit backdrop anchor ONLY when native confirmed `bgOk === true`!
          st.frameSeq += 1;
          if (snapIsSettle) {
            // Settle frame recalibrates exact absolute anchor so optical integration never drifts
            st.capturedScrollYVp = snapReqScrollYVp;
          } else if (res.opticalAligned && res.opticalConfidence >= 0.72) {
            st.capturedScrollYVp = prevCapturedYVp + res.opticalShiftPx / Math.max(1.0, density);
          } else {
            st.capturedScrollYVp = snapReqScrollYVp;
          }
          st.scrollAnchorValid = true;
        }

        // Flip ONLY individual PixelMap targets that actually succeeded in C++!
        if (res.interiorOkMask !== 0) {
          for (let i = 0; i < intTargets.length; i++) {
            if ((res.interiorOkMask & (1 << i)) !== 0) {
              intTargets[i].flipAndPresent(intTargetGens[i]);
            }
          }
        }
        if (res.softEdgeOkMask !== 0) {
          for (let i = 0; i < edgeTargets.length; i++) {
            if ((res.softEdgeOkMask & (1 << i)) !== 0) {
              edgeTargets[i].flipAndPresent(edgeTargetGens[i]);
            }
          }
        }

        this.perfLogCounter += 1;
        if (this.perfLogCounter <= 10 || this.perfLogCounter % 15 === 0) {
          const nccTag: string =
            sharpPm !== null && res.opticalAligned
              ? (" ncc=" + Math.round(res.opticalShiftPx) + "px(" + Math.round(res.opticalConfidence * 100) + "%)")
              : "";
          hilog.info(
            LOG_DOMAIN,
            LOG_TAG,
            "Frame perf [%{public}s] snap=%{public}dms dY=%{public}dpx%{public}s %{public}s",
            st.slotId,
            Math.round(snapMs),
            Math.round(scrollDeltaYpx),
            nccTag,
            this.getLastPerfStats(),
          );
        }

        if ((st.gpuDirty || st.pendingSharpPm !== null) && !st.frozen && st.uiContext !== null) {
          this.ensureFrameClockStarted();
        }
      })
      .catch((err: Error) => {
        if (sharpPm !== null) {
          sharpPm.release().catch(() => {});
        }
        for (let i = 0; i < intTargets.length; i++) {
          intTargets[i].releaseInFlight();
        }
        for (let i = 0; i < edgeTargets.length; i++) {
          edgeTargets[i].releaseInFlight();
        }
        st.gpuInFlight = false;
        hilog.warn(LOG_DOMAIN, LOG_TAG, "renderFrameAsync failed: %{public}s", String(err));
      });
  }

  public createEditablePixelMap(w: number, h: number): image.PixelMap | null {
    try {
      const buf: ArrayBuffer = new ArrayBuffer(w * h * 4);
      return image.createPixelMapFromPixelsSync(buf, {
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
