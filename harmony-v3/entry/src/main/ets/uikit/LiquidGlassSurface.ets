import { image } from "@kit.ImageKit";
import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "./GlassMaterial";
import { InteriorRenderTarget, LiquidGlassBackdropHub } from "./LiquidGlassBackdrop";
import { LiquidGlassDrawModifier } from "./LiquidGlassDrawModifier";
import { RimVariant } from "./LiquidGlassRimCache";

function areaLenToNumber(val: Length | undefined): number {
  if (typeof val === "number") {
    return val;
  }
  return 0;
}

/**
 * Reusable circular Liquid Glass button frame (44vp toolbar / sheet chrome, 48vp composer `+`, Sidebar Avatar):
 * - Real HarmonyOS 7 flagship hardware: native `uiMaterial.ImmersiveMaterial`
 * - When bound to a live `backdropSlot`: double-buffered off-thread GLES 3.00 dual-layer `sharp` (refracted)
 *   + `wide` (1/8 Gaussian) + 3-line channel mix + quadratic tone + 9-patch `Rim.agsl` contour (`liquid-glass.md`),
 *   with ZERO UI-thread GL blocking and live scroll-offset prediction.
 */
@Component
export struct LiquidGlassCircleFrame {
  @Prop diameter: number = 44;
  @Prop @Watch("syncModifier") isDark: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop emitClick: boolean = true;
  @Prop @Watch("syncModifier") staticBackdrop: boolean = false;
  @Prop @Watch("onBackdropPropChanged") backdropSlot: string = "";
  @Prop @Watch("onBackdropPropChanged") frost: number = 0.50;
  onPress: () => void = () => {};
  @BuilderParam content: () => void;

  @State private pressed: boolean = false;
  @State private hasLiveInterior: boolean = false;
  private density: number = 3.0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly renderTarget: InteriorRenderTarget = new InteriorRenderTarget((pm: image.PixelMap) => {
    this.hasLiveInterior = true;
    this.glassModifier.setInteriorPixelMap(pm);
  });

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncTargetParams();
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.glassModifier.setInteriorPixelMap(null);
    this.renderTarget.releaseBuffers();
    this.hasLiveInterior = false;
  }

  private syncTargetParams(): void {
    this.renderTarget.density = this.density;
    this.renderTarget.cornerRadiusVp = this.diameter * 0.5;
    this.renderTarget.isDark = this.isDark;
    this.renderTarget.frost = this.frost;
    this.renderTarget.isSheet = false;
    this.renderTarget.active = this.backdropSlot.length > 0 && !this.staticBackdrop && !supportsImmersiveGlass();
  }

  private attachBackdropSlot(): void {
    const desired: string = !this.staticBackdrop && !supportsImmersiveGlass() ? this.backdropSlot : "";
    if (this.subscribedSlot === desired) {
      return;
    }
    this.detachBackdropSlot();
    if (desired.length > 0) {
      this.subscribedSlot = desired;
      LiquidGlassBackdropHub.getInstance().registerInterior(desired, this.renderTarget);
    }
  }

  private detachBackdropSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unregisterInterior(this.subscribedSlot, this.renderTarget);
      this.subscribedSlot = "";
    }
  }

  private onBackdropPropChanged(): void {
    this.syncTargetParams();
    this.attachBackdropSlot();
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    } else if (this.hasLiveInterior) {
      this.glassModifier.setInteriorPixelMap(null);
      this.hasLiveInterior = false;
    }
  }

  private syncModifier(): void {
    this.syncTargetParams();
    this.glassModifier.sync(
      this.density,
      this.diameter * 0.5,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    }
  }

  private handleTouch(event: TouchEvent): void {
    if (this.disabledBtn) {
      return;
    }
    const tx: number = event.touches.length > 0 ? event.touches[0].x : this.diameter * 0.5;
    const ty: number = event.touches.length > 0 ? event.touches[0].y : this.diameter * 0.5;
    if (event.type === TouchType.Down || event.type === TouchType.Move) {
      this.pressed = true;
      this.glassModifier.setPress(1.0, tx, ty);
    } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      this.pressed = false;
      this.glassModifier.setPress(0.0, tx, ty);
    }
  }

  build() {
    if (supportsImmersiveGlass()) {
      Button({ type: ButtonType.Circle, stateEffect: false }) {
        this.content()
      }
      .width(this.diameter)
      .height(this.diameter)
      .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark, !this.disabledBtn))
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .enabled(!this.disabledBtn)
      .onClick(() => {
        if (this.emitClick && !this.disabledBtn) {
          this.onPress();
        }
      })
    } else {
      Column() {
        if (this.staticBackdrop) {
          Stack({ alignContent: Alignment.Center }) {
            this.content()
          }
          .width(this.diameter)
          .height(this.diameter)
          .borderRadius(this.diameter / 2)
          .clip(true)
          .backgroundColor(GlassMaterial.staticFillColor(GlassKind.THIN, this.isDark))
          .drawModifier(this.glassModifier)
        } else if (this.hasLiveInterior) {
          Stack({ alignContent: Alignment.Center }) {
            this.content()
          }
          .width(this.diameter)
          .height(this.diameter)
          .borderRadius(this.diameter / 2)
          .clip(true)
          .backgroundColor(Color.Transparent)
          .drawModifier(this.glassModifier)
        } else {
          Stack({ alignContent: Alignment.Center }) {
            this.content()
          }
          .width(this.diameter)
          .height(this.diameter)
          .borderRadius(this.diameter / 2)
          .clip(true)
          .backgroundColor(Color.Transparent)
          .backgroundEffect(
            GlassMaterial.liveBackdropEffect(GlassKind.THIN, this.isDark),
            { disableSystemAdaptation: true },
          )
          .drawModifier(this.glassModifier)
        }
      }
      .width(this.diameter)
      .height(this.diameter)
      .borderRadius(this.diameter / 2)
      .shadow(GlassMaterial.shadow(GlassKind.THIN, this.isDark, this.density))
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .scale(this.pressed && !this.disabledBtn ? { x: 0.94, y: 0.94 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.disabledBtn)
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const nx: number = areaLenToNumber(newArea.globalPosition.x) * this.density;
        const ny: number = areaLenToNumber(newArea.globalPosition.y) * this.density;
        const nw: number = areaLenToNumber(newArea.width) * this.density;
        const nh: number = areaLenToNumber(newArea.height) * this.density;
        if (
          Math.abs(nx - this.renderTarget.winXpx) > 0.25 ||
          Math.abs(ny - this.renderTarget.winYpx) > 0.25 ||
          Math.abs(nw - this.renderTarget.widthPx) > 0.5 ||
          Math.abs(nh - this.renderTarget.heightPx) > 0.5
        ) {
          this.renderTarget.winXpx = nx;
          this.renderTarget.winYpx = ny;
          this.renderTarget.widthPx = nw;
          this.renderTarget.heightPx = nh;
          if (this.subscribedSlot.length > 0) {
            LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
          }
        }
      })
      .onTouch((event: TouchEvent) => this.handleTouch(event))
      .onClick(() => {
        if (this.emitClick && !this.disabledBtn) {
          this.onPress();
        }
      })
    }
  }
}

/**
 * Auto-sizing Liquid Glass container for capsules, toolbar button groups, floating Composer cards,
 * slash-command popovers, and toasts.
 * Double-buffered & off-thread GLES 3.00 rendered when `backdropSlot` is provided.
 */
@Component
export struct LiquidGlassContainer {
  @Prop kind: GlassKind = GlassKind.REGULAR;
  @Prop @Watch("syncModifier") cornerRadiusVp: number = 24;
  @Prop @Watch("syncModifier") isDark: boolean = false;
  @Prop @Watch("syncPress") pressed: boolean = false;
  @Prop touchXvp: number = -1;
  @Prop touchYvp: number = -1;
  @Prop interactive: boolean = false;
  @Prop fillWidth: boolean = false;
  @Prop @Watch("syncModifier") staticBackdrop: boolean = false;
  @Prop @Watch("onBackdropPropChanged") backdropSlot: string = "";
  @Prop @Watch("onBackdropPropChanged") frost: number = 0.50;
  @Prop isSheet: boolean = false;
  @BuilderParam content: () => void;

  @State private hasLiveInterior: boolean = false;
  private density: number = 3.0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly renderTarget: InteriorRenderTarget = new InteriorRenderTarget((pm: image.PixelMap) => {
    this.hasLiveInterior = true;
    this.glassModifier.setInteriorPixelMap(pm);
  });

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncTargetParams();
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.glassModifier.setInteriorPixelMap(null);
    this.renderTarget.releaseBuffers();
    this.hasLiveInterior = false;
  }

  private syncTargetParams(): void {
    this.renderTarget.density = this.density;
    this.renderTarget.cornerRadiusVp = this.cornerRadiusVp;
    this.renderTarget.isDark = this.isDark;
    this.renderTarget.frost = this.frost;
    this.renderTarget.isSheet = this.isSheet;
    this.renderTarget.active = this.backdropSlot.length > 0 && !this.staticBackdrop && !supportsImmersiveGlass();
  }

  private attachBackdropSlot(): void {
    const desired: string = !this.staticBackdrop && !supportsImmersiveGlass() ? this.backdropSlot : "";
    if (this.subscribedSlot === desired) {
      return;
    }
    this.detachBackdropSlot();
    if (desired.length > 0) {
      this.subscribedSlot = desired;
      LiquidGlassBackdropHub.getInstance().registerInterior(desired, this.renderTarget);
    }
  }

  private detachBackdropSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unregisterInterior(this.subscribedSlot, this.renderTarget);
      this.subscribedSlot = "";
    }
  }

  private onBackdropPropChanged(): void {
    this.syncTargetParams();
    this.attachBackdropSlot();
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    } else if (this.hasLiveInterior) {
      this.glassModifier.setInteriorPixelMap(null);
      this.hasLiveInterior = false;
    }
  }

  private syncModifier(): void {
    this.syncTargetParams();
    this.glassModifier.sync(
      this.density,
      this.cornerRadiusVp,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    }
  }

  private syncPress(): void {
    this.glassModifier.setPress(this.pressed ? 1.0 : 0.0, this.touchXvp, this.touchYvp);
  }

  build() {
    if (supportsImmersiveGlass()) {
      Column() {
        this.content()
      }
      .width(this.fillWidth ? "100%" : "auto")
      .borderRadius(this.cornerRadiusVp)
      .systemMaterial(GlassMaterial.immersiveFor(this.kind, this.isDark, this.interactive))
    } else {
      Column() {
        if (this.staticBackdrop) {
          Column() {
            this.content()
          }
          .width(this.fillWidth ? "100%" : "auto")
          .borderRadius(this.cornerRadiusVp)
          .clip(true)
          .backgroundColor(GlassMaterial.staticFillColor(this.kind, this.isDark))
          .drawModifier(this.glassModifier)
        } else if (this.hasLiveInterior) {
          Column() {
            this.content()
          }
          .width(this.fillWidth ? "100%" : "auto")
          .borderRadius(this.cornerRadiusVp)
          .clip(true)
          .backgroundColor(Color.Transparent)
          .drawModifier(this.glassModifier)
        } else {
          Column() {
            this.content()
          }
          .width(this.fillWidth ? "100%" : "auto")
          .borderRadius(this.cornerRadiusVp)
          .clip(true)
          .backgroundColor(Color.Transparent)
          .backgroundEffect(
            GlassMaterial.liveBackdropEffect(this.kind, this.isDark),
            { disableSystemAdaptation: true },
          )
          .drawModifier(this.glassModifier)
        }
      }
      .width(this.fillWidth ? "100%" : "auto")
      .borderRadius(this.cornerRadiusVp)
      .shadow(GlassMaterial.shadow(this.kind, this.isDark, this.density))
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const nx: number = areaLenToNumber(newArea.globalPosition.x) * this.density;
        const ny: number = areaLenToNumber(newArea.globalPosition.y) * this.density;
        const nw: number = areaLenToNumber(newArea.width) * this.density;
        const nh: number = areaLenToNumber(newArea.height) * this.density;
        if (
          Math.abs(nx - this.renderTarget.winXpx) > 0.25 ||
          Math.abs(ny - this.renderTarget.winYpx) > 0.25 ||
          Math.abs(nw - this.renderTarget.widthPx) > 0.5 ||
          Math.abs(nh - this.renderTarget.heightPx) > 0.5
        ) {
          this.renderTarget.winXpx = nx;
          this.renderTarget.winYpx = ny;
          this.renderTarget.widthPx = nw;
          this.renderTarget.heightPx = nh;
          if (this.subscribedSlot.length > 0) {
            LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
          }
        }
      })
    }
  }
}
