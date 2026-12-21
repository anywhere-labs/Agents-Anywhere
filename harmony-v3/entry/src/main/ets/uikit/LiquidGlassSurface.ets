import { image } from "@kit.ImageKit";
import {
  GlassKind,
  GlassMaterial,
  isHardwareImmersiveSupported,
  STORAGE_KEY_CUSTOM_LIQUID_GLASS,
} from "./GlassMaterial";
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
 * - When `surfaceLayerId` is bound to a shared transparent `XComponent(TEXTURE)`: zero-readback GPU pass
 *   rendering Shadow + Interior.agsl + PressGlow + Rim.agsl directly onto `EGLWindowSurface`!
 * - Fallback when `surfaceLayerId` is empty: race-free double-buffered off-thread GLES 3.00 `PixelMap`.
 */
@Component
export struct LiquidGlassCircleFrame {
  @Prop diameter: number = 44;
  @Prop @Watch("syncModifier") isDark: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop emitClick: boolean = true;
  @Prop passThrough: boolean = false;
  @Prop @Watch("syncModifier") staticBackdrop: boolean = false;
  @Prop @Watch("onBackdropPropChanged") backdropSlot: string = "";
  @Prop @Watch("onBackdropPropChanged") surfaceLayerId: string = "";
  @Prop @Watch("onBackdropPropChanged") frost: number = 0.50;
  onPress: () => void = () => {};
  @BuilderParam content: () => void;

  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) @Watch("onGlassModeChanged") customLiquidGlass: boolean = true;
  @State private pressed: boolean = false;
  @State private hasLiveInterior: boolean = false;
  @State private usingSurfaceLayer: boolean = false;
  private density: number = 3.0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly renderTarget: InteriorRenderTarget = new InteriorRenderTarget((pm: image.PixelMap) => {
    if (!this.customLiquidGlass) {
      return;
    }
    this.hasLiveInterior = true;
    this.glassModifier.setInteriorPixelMap(pm);
  });

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.renderTarget.onSurfaceModeChanged = (usingSurf: boolean) => {
      this.usingSurfaceLayer = usingSurf && !this.staticBackdrop && this.customLiquidGlass;
      if (this.usingSurfaceLayer && this.hasLiveInterior) {
        this.glassModifier.setInteriorPixelMap(null);
        this.hasLiveInterior = false;
      }
    };
    this.syncTargetParams();
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.glassModifier.setInteriorPixelMap(null);
    this.renderTarget.releaseBuffers();
    this.hasLiveInterior = false;
    this.usingSurfaceLayer = false;
  }

  private onGlassModeChanged(): void {
    this.syncTargetParams();
    this.attachBackdropSlot();
    if (!this.customLiquidGlass) {
      this.glassModifier.setInteriorPixelMap(null);
      this.renderTarget.resetBuffers();
      this.hasLiveInterior = false;
      this.usingSurfaceLayer = false;
    } else {
      this.syncModifier();
    }
  }

  private syncTargetParams(): void {
    this.renderTarget.density = this.density;
    this.renderTarget.cornerRadiusVp = this.diameter * 0.5;
    this.renderTarget.isDark = this.isDark;
    this.renderTarget.frost = this.frost;
    this.renderTarget.isSheet = false;
    this.renderTarget.surfaceLayerId =
      !this.staticBackdrop && this.customLiquidGlass ? this.surfaceLayerId : "";
    this.renderTarget.includeLightInnerBevel = true;
    this.renderTarget.drawShadow = true;
    this.renderTarget.active = this.backdropSlot.length > 0 && !this.staticBackdrop && this.customLiquidGlass;
  }

  private attachBackdropSlot(): void {
    const desired: string = !this.staticBackdrop && this.customLiquidGlass ? this.backdropSlot : "";
    if (this.subscribedSlot === desired) {
      if (desired.length > 0 && this.renderTarget.surfaceLayerId.length > 0) {
        this.usingSurfaceLayer = LiquidGlassBackdropHub.getInstance().isSurfaceLayerReady(
          desired,
          this.renderTarget.surfaceLayerId,
        );
      } else {
        this.usingSurfaceLayer = false;
      }
      return;
    }
    this.detachBackdropSlot();
    if (desired.length > 0) {
      this.subscribedSlot = desired;
      LiquidGlassBackdropHub.getInstance().registerInterior(desired, this.renderTarget);
    } else {
      this.usingSurfaceLayer = false;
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
      this.renderTarget.pressProgress = 1.0;
      this.renderTarget.touchLocalXpx = tx * this.density;
      this.renderTarget.touchLocalYpx = ty * this.density;
      this.renderTarget.pressScale = 0.94;
      if (this.usingSurfaceLayer && this.subscribedSlot.length > 0) {
        LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
      } else {
        this.glassModifier.setPress(1.0, tx, ty);
      }
    } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      this.pressed = false;
      this.renderTarget.pressProgress = 0.0;
      this.renderTarget.pressScale = 1.0;
      if (this.usingSurfaceLayer && this.subscribedSlot.length > 0) {
        LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
      } else {
        this.glassModifier.setPress(0.0, tx, ty);
      }
    }
  }

  private handleCircleAreaChange(newArea: Area): void {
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
      if (this.customLiquidGlass && this.subscribedSlot.length > 0) {
        LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
      }
    }
  }

  build() {
    if (!this.customLiquidGlass && isHardwareImmersiveSupported()) {
      Button({ type: ButtonType.Circle, stateEffect: false }) {
        this.content()
      }
      .width(this.diameter)
      .height(this.diameter)
      .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark, !this.disabledBtn))
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .enabled(!this.disabledBtn)
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleCircleAreaChange(newArea))
      .onClick(() => {
        if (this.emitClick && !this.disabledBtn) {
          this.onPress();
        }
      })
      .hitTestBehavior(this.passThrough ? HitTestMode.None : HitTestMode.Default)
    } else if (!this.customLiquidGlass) {
      // Native ArkUI system blur fallback when custom Liquid Glass is OFF on emulator / API 12–25 / SMOOTH devices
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
          .border({ width: 0.6, color: GlassMaterial.nativeFallbackBorderColor(this.isDark) })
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
          .border({ width: 0.6, color: GlassMaterial.nativeFallbackBorderColor(this.isDark) })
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
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleCircleAreaChange(newArea))
      .onTouch((event: TouchEvent) => this.handleTouch(event))
      .onClick(() => {
        if (this.emitClick && !this.disabledBtn) {
          this.onPress();
        }
      })
      .hitTestBehavior(this.passThrough ? HitTestMode.None : HitTestMode.Default)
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
        } else if (this.usingSurfaceLayer) {
          // Zero-readback XComponent(TEXTURE) underneath renders Shadow + Interior + PressGlow + Rim!
          Stack({ alignContent: Alignment.Center }) {
            this.content()
          }
          .width(this.diameter)
          .height(this.diameter)
          .borderRadius(this.diameter / 2)
          .backgroundColor(Color.Transparent)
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
      .shadow(
        this.usingSurfaceLayer
          ? { radius: 0, color: Color.Transparent, offsetX: 0, offsetY: 0 }
          : GlassMaterial.shadow(GlassKind.THIN, this.isDark, this.density),
      )
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .scale(this.pressed && !this.disabledBtn ? { x: 0.94, y: 0.94 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.disabledBtn)
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleCircleAreaChange(newArea))
      .onTouch((event: TouchEvent) => this.handleTouch(event))
      .onClick(() => {
        if (this.emitClick && !this.disabledBtn) {
          this.onPress();
        }
      })
      .hitTestBehavior(this.passThrough ? HitTestMode.None : HitTestMode.Default)
    }
  }
}

/**
 * Auto-sizing Liquid Glass container for capsules, toolbar button groups, floating Composer cards,
 * slash-command popovers, and toasts.
 * Renders directly onto a shared transparent `XComponent(TEXTURE)` GPU layer when `surfaceLayerId`
 * is provided (0 `glReadPixels`, 0 dynamic PixelMaps, 0 `RimCache` morph stalls).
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
  @Prop @Watch("onBackdropPropChanged") surfaceLayerId: string = "";
  @Prop @Watch("onBackdropPropChanged") frost: number = 0.50;
  @Prop isSheet: boolean = false;
  @BuilderParam content: () => void;

  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) @Watch("onGlassModeChanged") customLiquidGlass: boolean = true;
  @State private hasLiveInterior: boolean = false;
  @State private usingSurfaceLayer: boolean = false;
  private density: number = 3.0;
  private subscribedSlot: string = "";
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();
  private readonly renderTarget: InteriorRenderTarget = new InteriorRenderTarget((pm: image.PixelMap) => {
    if (!this.customLiquidGlass) {
      return;
    }
    this.hasLiveInterior = true;
    this.glassModifier.setInteriorPixelMap(pm);
  });

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.renderTarget.onSurfaceModeChanged = (usingSurf: boolean) => {
      this.usingSurfaceLayer = usingSurf && !this.staticBackdrop && this.customLiquidGlass;
      if (this.usingSurfaceLayer && this.hasLiveInterior) {
        this.glassModifier.setInteriorPixelMap(null);
        this.hasLiveInterior = false;
      }
    };
    this.syncTargetParams();
    this.syncModifier();
    this.attachBackdropSlot();
  }

  aboutToDisappear(): void {
    this.detachBackdropSlot();
    this.glassModifier.setInteriorPixelMap(null);
    this.renderTarget.releaseBuffers();
    this.hasLiveInterior = false;
    this.usingSurfaceLayer = false;
  }

  private onGlassModeChanged(): void {
    this.syncTargetParams();
    this.attachBackdropSlot();
    if (!this.customLiquidGlass) {
      this.glassModifier.setInteriorPixelMap(null);
      this.renderTarget.resetBuffers();
      this.hasLiveInterior = false;
      this.usingSurfaceLayer = false;
    } else {
      this.syncModifier();
    }
  }

  private syncTargetParams(): void {
    this.renderTarget.density = this.density;
    this.renderTarget.cornerRadiusVp = this.cornerRadiusVp;
    this.renderTarget.isDark = this.isDark;
    this.renderTarget.frost = this.frost;
    this.renderTarget.isSheet = this.isSheet;
    this.renderTarget.surfaceLayerId =
      !this.staticBackdrop && this.customLiquidGlass ? this.surfaceLayerId : "";
    this.renderTarget.includeLightInnerBevel = true;
    this.renderTarget.drawShadow = true;
    this.renderTarget.active = this.backdropSlot.length > 0 && !this.staticBackdrop && this.customLiquidGlass;
  }

  private attachBackdropSlot(): void {
    const desired: string = !this.staticBackdrop && this.customLiquidGlass ? this.backdropSlot : "";
    if (this.subscribedSlot === desired) {
      if (desired.length > 0 && this.renderTarget.surfaceLayerId.length > 0) {
        this.usingSurfaceLayer = LiquidGlassBackdropHub.getInstance().isSurfaceLayerReady(
          desired,
          this.renderTarget.surfaceLayerId,
        );
      } else {
        this.usingSurfaceLayer = false;
      }
      return;
    }
    this.detachBackdropSlot();
    if (desired.length > 0) {
      this.subscribedSlot = desired;
      LiquidGlassBackdropHub.getInstance().registerInterior(desired, this.renderTarget);
    } else {
      this.usingSurfaceLayer = false;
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
    const p: number = this.pressed ? 1.0 : 0.0;
    this.renderTarget.pressProgress = p;
    this.renderTarget.touchLocalXpx = this.touchXvp >= 0 ? this.touchXvp * this.density : -1;
    this.renderTarget.touchLocalYpx = this.touchYvp >= 0 ? this.touchYvp * this.density : -1;
    this.renderTarget.pressScale = this.interactive && this.pressed ? 0.97 : 1.0;
    if (this.usingSurfaceLayer && this.subscribedSlot.length > 0) {
      LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
    } else {
      this.glassModifier.setPress(p, this.touchXvp, this.touchYvp);
    }
  }

  private handleContainerAreaChange(newArea: Area): void {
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
      if (this.customLiquidGlass && this.subscribedSlot.length > 0) {
        LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.subscribedSlot);
      }
    }
  }

  build() {
    if (!this.customLiquidGlass && isHardwareImmersiveSupported()) {
      Column() {
        this.content()
      }
      .width(this.fillWidth ? "100%" : "auto")
      .borderRadius(this.cornerRadiusVp)
      .systemMaterial(GlassMaterial.immersiveFor(this.kind, this.isDark, this.interactive))
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleContainerAreaChange(newArea))
    } else if (!this.customLiquidGlass) {
      // Native ArkUI system blur fallback when custom Liquid Glass is OFF on emulator / API 12–25 / SMOOTH devices
      Column() {
        if (this.staticBackdrop) {
          Column() {
            this.content()
          }
          .width(this.fillWidth ? "100%" : "auto")
          .borderRadius(this.cornerRadiusVp)
          .clip(true)
          .backgroundColor(GlassMaterial.staticFillColor(this.kind, this.isDark))
          .border({ width: 0.6, color: GlassMaterial.nativeFallbackBorderColor(this.isDark) })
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
          .border({ width: 0.6, color: GlassMaterial.nativeFallbackBorderColor(this.isDark) })
        }
      }
      .width(this.fillWidth ? "100%" : "auto")
      .borderRadius(this.cornerRadiusVp)
      .shadow(GlassMaterial.shadow(this.kind, this.isDark, this.density))
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleContainerAreaChange(newArea))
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
        } else if (this.usingSurfaceLayer) {
          // Zero-readback XComponent(TEXTURE) underneath renders Shadow + Interior + PressGlow + Rim!
          Column() {
            this.content()
          }
          .width(this.fillWidth ? "100%" : "auto")
          .borderRadius(this.cornerRadiusVp)
          .clip(true)
          .backgroundColor(Color.Transparent)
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
      .shadow(
        this.usingSurfaceLayer
          ? { radius: 0, color: Color.Transparent, offsetX: 0, offsetY: 0 }
          : GlassMaterial.shadow(this.kind, this.isDark, this.density),
      )
      .onAreaChange((_oldArea: Area, newArea: Area) => this.handleContainerAreaChange(newArea))
    }
  }
}
