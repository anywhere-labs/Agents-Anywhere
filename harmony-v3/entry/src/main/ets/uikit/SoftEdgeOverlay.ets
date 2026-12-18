import { common2D, drawing } from "@kit.ArkGraphics2D";
import { image } from "@kit.ImageKit";
import { BackdropFrameListener, LiquidGlassBackdropHub } from "./LiquidGlassBackdrop";

function areaNum(v: Length | undefined): number {
  return typeof v === "number" ? v : 0;
}

class SoftEdgeDrawModifier extends DrawModifier {
  public pixelMap: image.PixelMap | null = null;

  public setPixelMap(pm: image.PixelMap | null): void {
    this.pixelMap = pm;
    this.invalidate();
  }

  public override drawBehind(ctx: DrawContext): void {
    if (this.pixelMap === null) {
      return;
    }
    const w: number = ctx.sizeInPixel.width;
    const h: number = ctx.sizeInPixel.height;
    if (w < 2 || h < 2) {
      return;
    }
    const dst: common2D.Rect = { left: 0, top: 0, right: w, bottom: h };
    ctx.canvas.drawImageRect(this.pixelMap, dst);
  }
}

/**
 * 1:1 port of iOS 27.2 `scrollEdgeEffectStyle(.soft)` and `android-v3/ui-kit/SoftEdge.kt` (`IOSSoftEdge`):
 * - Exact geometry (`H_edge = H_safe + H_bar + 40vp`), flat peak plateau `[0, H_safe]`, then cosine
 *   S-curve `C(u) = 0.5 * (1 + cos(π · u))` feathering to exact zero with zero slope.
 * - When bound to a shared `backdropSlot`, renders true dual-scale progressive blur via `libliquid_glass.so`
 *   using the exact Android `IOSSoftEdge` parameters:
 *   - Level 1 (`0.50×`): `σ_core = 2.5 vp`, mask `clamp(1.05 * C(u)^0.90, 0, 1)`
 *   - Level 2 (`0.125×`): `σ_halo = 30.0 vp`, mask `(0.66 Light / 0.52 Dark) * C(u)^1.15`
 *   - Level 3: breathing sRGB scrim `(0.45 Light, γ=0.86 / 0.56 Dark, γ=0.90)`
 * - Falls back cleanly to a cosine S-curve scrim (`0.84 Light / 0.86 Dark`) when no live backdrop is bound.
 */
@Component
export struct SoftEdgeOverlay {
  @Prop edge: "top" | "bottom" = "top";
  @Prop @Watch("onParamsChanged") totalHeightVp: number = 96;
  @Prop @Watch("onParamsChanged") safePlateauRatio: number = 0.42;
  @Prop @Watch("onParamsChanged") safeInsetVp: number = -1;
  @Prop @Watch("onParamsChanged") isDark: boolean = false;
  @Prop @Watch("onParamsChanged") surfaceHex: string = "";
  @Prop @Watch("onSlotChanged") backdropSlot: string = "";
  @Prop @Watch("onParamsChanged") visibilityAlpha: number = 1.0;

  @State private hasLiveBlur: boolean = false;
  private density: number = 3.0;
  private winXpx: number = 0;
  private winYpx: number = 0;
  private fullWpx: number = 0;
  private fullHpx: number = 0;
  private edgePm: image.PixelMap | null = null;
  private edgePmW: number = 0;
  private edgePmH: number = 0;
  private subscribedSlot: string = "";
  private readonly edgeModifier: SoftEdgeDrawModifier = new SoftEdgeDrawModifier();
  private readonly onFrameListener: BackdropFrameListener = (_seq: number) => {
    this.redrawSoftEdge();
  };

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.attachSlot();
  }

  aboutToDisappear(): void {
    this.detachSlot();
    this.releaseEdgePm();
  }

  private releaseEdgePm(): void {
    this.edgeModifier.setPixelMap(null);
    if (this.edgePm !== null) {
      this.edgePm.release().catch(() => {});
      this.edgePm = null;
    }
    this.edgePmW = 0;
    this.edgePmH = 0;
    this.hasLiveBlur = false;
  }

  private attachSlot(): void {
    if (this.subscribedSlot === this.backdropSlot) {
      return;
    }
    this.detachSlot();
    if (this.backdropSlot.length > 0) {
      this.subscribedSlot = this.backdropSlot;
      const seq: number = LiquidGlassBackdropHub.getInstance().subscribe(this.backdropSlot, this.onFrameListener);
      if (seq > 0) {
        this.redrawSoftEdge();
      }
    }
  }

  private detachSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unsubscribe(this.subscribedSlot, this.onFrameListener);
      this.subscribedSlot = "";
    }
  }

  private onSlotChanged(): void {
    this.attachSlot();
    this.redrawSoftEdge();
  }

  private onParamsChanged(): void {
    this.redrawSoftEdge();
  }

  private baseRgbHex(): string {
    if (this.surfaceHex.length === 7 && this.surfaceHex.startsWith("#")) {
      return this.surfaceHex.slice(1);
    }
    return this.isDark ? "000000" : "FFFFFF";
  }

  private resolvedSafeInsetPx(): number {
    if (this.safeInsetVp >= 0) {
      return this.safeInsetVp * this.density;
    }
    return this.fullHpx * Math.max(0.0, Math.min(0.8, this.safePlateauRatio));
  }

  private redrawSoftEdge(): void {
    if (this.backdropSlot.length === 0 || this.fullWpx < 2 || this.fullHpx < 2) {
      return;
    }
    if (this.visibilityAlpha <= 0.005) {
      if (this.hasLiveBlur) {
        this.edgeModifier.setPixelMap(null);
        this.hasLiveBlur = false;
      }
      return;
    }
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (hub.getFrameSeq(this.backdropSlot) === 0) {
      return;
    }
    // Render dual-scale soft edge at 0.50x resolution (pure smooth blur + cosine scrim, 4x faster!)
    const outW: number = Math.max(2, Math.round(this.fullWpx * 0.5));
    const outH: number = Math.max(2, Math.round(this.fullHpx * 0.5));
    if (this.edgePm === null || this.edgePmW !== outW || this.edgePmH !== outH) {
      if (this.edgePm !== null) {
        this.edgePm.release().catch(() => {});
      }
      this.edgePm = hub.createInteriorPixelMap(outW, outH);
      this.edgePmW = outW;
      this.edgePmH = outH;
    }
    if (this.edgePm === null) {
      return;
    }
    const hex: string = this.baseRgbHex();
    const r: number = parseInt(hex.slice(0, 2), 16) / 255.0;
    const g: number = parseInt(hex.slice(2, 4), 16) / 255.0;
    const b: number = parseInt(hex.slice(4, 6), 16) / 255.0;
    const ok: boolean = hub.renderSoftEdge(
      this.backdropSlot,
      this.edgePm,
      this.winXpx,
      this.winYpx,
      this.fullWpx,
      this.fullHpx,
      this.resolvedSafeInsetPx(),
      this.density,
      this.isDark,
      this.edge === "bottom",
      isNaN(r) ? (this.isDark ? 0 : 1) : r,
      isNaN(g) ? (this.isDark ? 0 : 1) : g,
      isNaN(b) ? (this.isDark ? 0 : 1) : b,
      this.visibilityAlpha,
    );
    if (ok) {
      this.hasLiveBlur = true;
      this.edgeModifier.setPixelMap(this.edgePm);
    }
  }

  private alphaHex(a: number): string {
    const clamped: number = Math.max(0, Math.min(255, Math.round(a * 255)));
    const hex: string = clamped.toString(16).toUpperCase();
    return hex.length === 1 ? "0" + hex : hex;
  }

  private colorWithAlpha(a: number): string {
    return "#" + this.alphaHex(a) + this.baseRgbHex();
  }

  private fallbackGradientColors(): Array<[ResourceColor, number]> {
    const safeFrac: number =
      this.safeInsetVp >= 0 && this.totalHeightVp > 0
        ? Math.max(0.0, Math.min(0.75, this.safeInsetVp / this.totalHeightVp))
        : Math.max(0.05, Math.min(0.75, this.safePlateauRatio));
    const peak: number = (this.isDark ? 0.86 : 0.84) * Math.max(0, Math.min(1, this.visibilityAlpha));
    const gamma: number = this.isDark ? 0.90 : 0.86;
    const stops: Array<[ResourceColor, number]> = [];
    stops.push([this.colorWithAlpha(peak), 0.0]);
    const steps: number = 8;
    for (let i = 0; i <= steps; i++) {
      const u: number = i / steps;
      const c: number = 0.5 * (1.0 + Math.cos(Math.PI * u));
      const a: number = peak * Math.pow(Math.max(0, c), gamma);
      const pos: number = safeFrac + (1.0 - safeFrac) * u;
      stops.push([this.colorWithAlpha(a), pos]);
    }
    return stops;
  }

  build() {
    if (this.hasLiveBlur) {
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .backgroundColor(Color.Transparent)
        .drawModifier(this.edgeModifier)
        .hitTestBehavior(HitTestMode.None)
        .onAreaChange((_oldArea: Area, newArea: Area) => {
          const nx: number = areaNum(newArea.globalPosition.x) * this.density;
          const ny: number = areaNum(newArea.globalPosition.y) * this.density;
          const nw: number = areaNum(newArea.width) * this.density;
          const nh: number = areaNum(newArea.height) * this.density;
          if (
            Math.abs(nx - this.winXpx) > 0.25 ||
            Math.abs(ny - this.winYpx) > 0.25 ||
            Math.abs(nw - this.fullWpx) > 0.5 ||
            Math.abs(nh - this.fullHpx) > 0.5
          ) {
            this.winXpx = nx;
            this.winYpx = ny;
            this.fullWpx = nw;
            this.fullHpx = nh;
            this.redrawSoftEdge();
          }
        })
    } else {
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .linearGradient({
          direction: this.edge === "top" ? GradientDirection.Bottom : GradientDirection.Top,
          colors: this.fallbackGradientColors(),
        })
        .hitTestBehavior(HitTestMode.None)
        .onAreaChange((_oldArea: Area, newArea: Area) => {
          const nx: number = areaNum(newArea.globalPosition.x) * this.density;
          const ny: number = areaNum(newArea.globalPosition.y) * this.density;
          const nw: number = areaNum(newArea.width) * this.density;
          const nh: number = areaNum(newArea.height) * this.density;
          if (
            Math.abs(nx - this.winXpx) > 0.25 ||
            Math.abs(ny - this.winYpx) > 0.25 ||
            Math.abs(nw - this.fullWpx) > 0.5 ||
            Math.abs(nh - this.fullHpx) > 0.5
          ) {
            this.winXpx = nx;
            this.winYpx = ny;
            this.fullWpx = nw;
            this.fullHpx = nh;
            this.redrawSoftEdge();
          }
        })
    }
  }
}
