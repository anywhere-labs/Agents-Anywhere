import { common2D } from "@kit.ArkGraphics2D";
import { image } from "@kit.ImageKit";
import { LiquidGlassBackdropHub, SoftEdgeRenderTarget } from "./LiquidGlassBackdrop";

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
 * - Double-buffered quarter-resolution (`0.25×`) off-thread GLES 3.00 dual-scale progressive blur
 *   (`σ_core = 2.5vp` + `σ_halo = 30.0vp` + breathing cosine S-curve scrim) batched with Liquid Glass controls!
 * - Zero UI-thread GL stalls and automatic scroll-offset prediction.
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
  private subscribedSlot: string = "";
  private readonly edgeModifier: SoftEdgeDrawModifier = new SoftEdgeDrawModifier();
  private readonly edgeTarget: SoftEdgeRenderTarget = new SoftEdgeRenderTarget((pm: image.PixelMap) => {
    this.hasLiveBlur = true;
    this.edgeModifier.setPixelMap(pm);
  });

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncTargetParams();
    this.attachSlot();
  }

  aboutToDisappear(): void {
    this.detachSlot();
    this.edgeModifier.setPixelMap(null);
    this.edgeTarget.releaseBuffers();
    this.hasLiveBlur = false;
  }

  private baseRgbHex(): string {
    if (this.surfaceHex.length === 7 && this.surfaceHex.startsWith("#")) {
      return this.surfaceHex.slice(1);
    }
    return this.isDark ? "000000" : "FFFFFF";
  }

  private syncTargetParams(): void {
    const hex: string = this.baseRgbHex();
    const r: number = parseInt(hex.slice(0, 2), 16) / 255.0;
    const g: number = parseInt(hex.slice(2, 4), 16) / 255.0;
    const b: number = parseInt(hex.slice(4, 6), 16) / 255.0;
    this.edgeTarget.density = this.density;
    this.edgeTarget.isDark = this.isDark;
    this.edgeTarget.fromBottom = this.edge === "bottom";
    this.edgeTarget.scrimR = isNaN(r) ? (this.isDark ? 0 : 1) : r;
    this.edgeTarget.scrimG = isNaN(g) ? (this.isDark ? 0 : 1) : g;
    this.edgeTarget.scrimB = isNaN(b) ? (this.isDark ? 0 : 1) : b;
    this.edgeTarget.visibilityAlpha = this.visibilityAlpha;
    this.edgeTarget.safeInsetPx =
      this.safeInsetVp >= 0
        ? this.safeInsetVp * this.density
        : this.edgeTarget.fullHpx * Math.max(0.0, Math.min(0.8, this.safePlateauRatio));
    this.edgeTarget.active = this.backdropSlot.length > 0 && this.visibilityAlpha > 0.005;
  }

  private attachSlot(): void {
    if (this.subscribedSlot === this.backdropSlot) {
      return;
    }
    this.detachSlot();
    if (this.backdropSlot.length > 0) {
      this.subscribedSlot = this.backdropSlot;
      LiquidGlassBackdropHub.getInstance().registerSoftEdge(this.backdropSlot, this.edgeTarget);
    }
  }

  private detachSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unregisterSoftEdge(this.subscribedSlot, this.edgeTarget);
      this.subscribedSlot = "";
    }
  }

  private onSlotChanged(): void {
    this.syncTargetParams();
    this.attachSlot();
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    }
  }

  private onParamsChanged(): void {
    this.syncTargetParams();
    if (this.visibilityAlpha <= 0.005) {
      if (this.hasLiveBlur) {
        this.edgeModifier.setPixelMap(null);
        this.hasLiveBlur = false;
      }
      return;
    }
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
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

  private handleAreaChange(newArea: Area): void {
    const nx: number = areaNum(newArea.globalPosition.x) * this.density;
    const ny: number = areaNum(newArea.globalPosition.y) * this.density;
    const nw: number = areaNum(newArea.width) * this.density;
    const nh: number = areaNum(newArea.height) * this.density;
    if (
      Math.abs(nx - this.edgeTarget.winXpx) > 0.25 ||
      Math.abs(ny - this.edgeTarget.winYpx) > 0.25 ||
      Math.abs(nw - this.edgeTarget.fullWpx) > 0.5 ||
      Math.abs(nh - this.edgeTarget.fullHpx) > 0.5
    ) {
      this.edgeTarget.winXpx = nx;
      this.edgeTarget.winYpx = ny;
      this.edgeTarget.fullWpx = nw;
      this.edgeTarget.fullHpx = nh;
      this.syncTargetParams();
      if (this.subscribedSlot.length > 0) {
        LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
      }
    }
  }

  build() {
    if (this.hasLiveBlur) {
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .backgroundColor(Color.Transparent)
        .drawModifier(this.edgeModifier)
        .hitTestBehavior(HitTestMode.None)
        .onAreaChange((_oldArea: Area, newArea: Area) => this.handleAreaChange(newArea))
    } else {
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .linearGradient({
          direction: this.edge === "top" ? GradientDirection.Bottom : GradientDirection.Top,
          colors: this.fallbackGradientColors(),
        })
        .hitTestBehavior(HitTestMode.None)
        .onAreaChange((_oldArea: Area, newArea: Area) => this.handleAreaChange(newArea))
    }
  }
}
