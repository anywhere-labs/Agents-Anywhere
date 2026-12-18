import { image } from "@kit.ImageKit";
import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "./GlassMaterial";
import { BackdropFrameListener, LiquidGlassBackdropHub } from "./LiquidGlassBackdrop";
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
 * - When bound to a live `backdropSlot`: GPU GLSL ES 3.00 dual-layer `sharp` (refracted) + `wide`
 *   (1/8 Gaussian) + 3-line channel mix + quadratic tone + 9-patch `Rim.agsl` contour (`liquid-glass.md`).
 * - Otherwise: clean Static or fallback `.backgroundEffect` + `LiquidGlassDrawModifier` rim + `vp2px` shadow.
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
  private winXpx: number = 0;
  private winYpx: number = 0;
  private boxWpx: number = 0;
  private boxHpx: number = 0;
  private interiorPm: image.PixelMap | null = null;
  private interiorW: number = 0;
  private interiorH: number = 0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly onFrameListener: BackdropFrameListener = (_seq: number) => {
    this.redrawLiveInterior();
  };

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.releaseInterior();
  }

  private releaseInterior(): void {
    this.glassModifier.setInteriorPixelMap(null);
    if (this.interiorPm !== null) {
      this.interiorPm.release().catch(() => {});
      this.interiorPm = null;
    }
    this.interiorW = 0;
    this.interiorH = 0;
    this.hasLiveInterior = false;
  }

  private attachBackdropSlot(): void {
    if (this.subscribedSlot === this.backdropSlot) {
      return;
    }
    this.detachBackdropSlot();
    if (this.backdropSlot.length > 0 && !this.staticBackdrop && !supportsImmersiveGlass()) {
      this.subscribedSlot = this.backdropSlot;
      const seq: number = LiquidGlassBackdropHub.getInstance().subscribe(this.backdropSlot, this.onFrameListener);
      if (seq > 0) {
        this.redrawLiveInterior();
      }
    }
  }

  private detachBackdropSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unsubscribe(this.subscribedSlot, this.onFrameListener);
      this.subscribedSlot = "";
    }
  }

  private onBackdropPropChanged(): void {
    this.attachBackdropSlot();
    this.redrawLiveInterior();
  }

  private syncModifier(): void {
    this.glassModifier.sync(
      this.density,
      this.diameter * 0.5,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
    this.redrawLiveInterior();
  }

  private redrawLiveInterior(): void {
    if (this.backdropSlot.length === 0 || this.staticBackdrop || supportsImmersiveGlass()) {
      if (this.hasLiveInterior) {
        this.releaseInterior();
      }
      return;
    }
    if (this.boxWpx < 2 || this.boxHpx < 2) {
      return;
    }
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (hub.getFrameSeq(this.backdropSlot) === 0) {
      return;
    }
    const tw: number = Math.max(2, Math.round(this.boxWpx));
    const th: number = Math.max(2, Math.round(this.boxHpx));
    if (this.interiorPm === null || this.interiorW !== tw || this.interiorH !== th) {
      if (this.interiorPm !== null) {
        this.interiorPm.release().catch(() => {});
      }
      this.interiorPm = hub.createInteriorPixelMap(tw, th);
      this.interiorW = tw;
      this.interiorH = th;
    }
    if (this.interiorPm === null) {
      return;
    }
    const ok: boolean = hub.renderControlInterior(
      this.backdropSlot,
      this.interiorPm,
      this.winXpx,
      this.winYpx,
      tw,
      th,
      (this.diameter * 0.5) * this.density,
      this.density,
      this.isDark,
      this.frost,
      false,
    );
    if (ok) {
      this.hasLiveInterior = true;
      this.glassModifier.setInteriorPixelMap(this.interiorPm);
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
          // Pure live shader backdrop (no redundant `.backgroundEffect` blur or wash!)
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
          Math.abs(nx - this.winXpx) > 0.25 ||
          Math.abs(ny - this.winYpx) > 0.25 ||
          Math.abs(nw - this.boxWpx) > 0.5 ||
          Math.abs(nh - this.boxHpx) > 0.5
        ) {
          this.winXpx = nx;
          this.winYpx = ny;
          this.boxWpx = nw;
          this.boxHpx = nh;
          this.redrawLiveInterior();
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
 * When `backdropSlot` is provided, renders the exact dual-layer refracted & wide-blurred interior
 * from `libliquid_glass.so` underneath the 9-patch `Rim.agsl` contour and foreground content.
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
  private winXpx: number = 0;
  private winYpx: number = 0;
  private boxWpx: number = 0;
  private boxHpx: number = 0;
  private interiorPm: image.PixelMap | null = null;
  private interiorW: number = 0;
  private interiorH: number = 0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly onFrameListener: BackdropFrameListener = (_seq: number) => {
    this.redrawLiveInterior();
  };

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.releaseInterior();
  }

  private releaseInterior(): void {
    this.glassModifier.setInteriorPixelMap(null);
    if (this.interiorPm !== null) {
      this.interiorPm.release().catch(() => {});
      this.interiorPm = null;
    }
    this.interiorW = 0;
    this.interiorH = 0;
    this.hasLiveInterior = false;
  }

  private attachBackdropSlot(): void {
    if (this.subscribedSlot === this.backdropSlot) {
      return;
    }
    this.detachBackdropSlot();
    if (this.backdropSlot.length > 0 && !this.staticBackdrop && !supportsImmersiveGlass()) {
      this.subscribedSlot = this.backdropSlot;
      const seq: number = LiquidGlassBackdropHub.getInstance().subscribe(this.backdropSlot, this.onFrameListener);
      if (seq > 0) {
        this.redrawLiveInterior();
      }
    }
  }

  private detachBackdropSlot(): void {
    if (this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().unsubscribe(this.subscribedSlot, this.onFrameListener);
      this.subscribedSlot = "";
    }
  }

  private onBackdropPropChanged(): void {
    this.attachBackdropSlot();
    this.redrawLiveInterior();
  }

  private syncModifier(): void {
    this.glassModifier.sync(
      this.density,
      this.cornerRadiusVp,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
    this.redrawLiveInterior();
  }

  private syncPress(): void {
    this.glassModifier.setPress(this.pressed ? 1.0 : 0.0, this.touchXvp, this.touchYvp);
  }

  private redrawLiveInterior(): void {
    if (this.backdropSlot.length === 0 || this.staticBackdrop || supportsImmersiveGlass()) {
      if (this.hasLiveInterior) {
        this.releaseInterior();
      }
      return;
    }
    if (this.boxWpx < 2 || this.boxHpx < 2) {
      return;
    }
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (hub.getFrameSeq(this.backdropSlot) === 0) {
      return;
    }
    const tw: number = Math.max(2, Math.round(this.boxWpx));
    const th: number = Math.max(2, Math.round(this.boxHpx));
    if (this.interiorPm === null || this.interiorW !== tw || this.interiorH !== th) {
      if (this.interiorPm !== null) {
        this.interiorPm.release().catch(() => {});
      }
      this.interiorPm = hub.createInteriorPixelMap(tw, th);
      this.interiorW = tw;
      this.interiorH = th;
    }
    if (this.interiorPm === null) {
      return;
    }
    const ok: boolean = hub.renderControlInterior(
      this.backdropSlot,
      this.interiorPm,
      this.winXpx,
      this.winYpx,
      tw,
      th,
      this.cornerRadiusVp * this.density,
      this.density,
      this.isDark,
      this.frost,
      this.isSheet,
    );
    if (ok) {
      this.hasLiveInterior = true;
      this.glassModifier.setInteriorPixelMap(this.interiorPm);
    }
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
          // Live GLES3 / C++ dual-layer refracted & wide-blurred interior (no redundant system blur!)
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
          Math.abs(nx - this.winXpx) > 0.25 ||
          Math.abs(ny - this.winYpx) > 0.25 ||
          Math.abs(nw - this.boxWpx) > 0.5 ||
          Math.abs(nh - this.boxHpx) > 0.5
        ) {
          this.winXpx = nx;
          this.winYpx = ny;
          this.boxWpx = nw;
          this.boxHpx = nh;
          this.redrawLiveInterior();
        }
      })
    }
  }
}
