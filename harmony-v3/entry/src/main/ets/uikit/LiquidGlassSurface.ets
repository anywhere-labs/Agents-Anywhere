import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "./GlassMaterial";
import { LiquidGlassDrawModifier } from "./LiquidGlassDrawModifier";
import { RimVariant } from "./LiquidGlassRimCache";

/**
 * Reusable circular Liquid Glass button frame (44vp toolbar / sheet chrome, 48vp composer `+`, Sidebar Avatar):
 * - Real HarmonyOS 7 flagship hardware: native `uiMaterial.ImmersiveMaterial` (without conflicting `backgroundColor`)
 * - Emulator & API 12–25 / SMOOTH devices: Android-ported `Static` or `Live` single-pass backdrop +
 *   `LiquidGlassDrawModifier` (`ctx.sizeInPixel` native-resolution `RIM_COMBINED_AGSL` + finger radial press glow) +
 *   calibrated `vp2px` floating shadow.
 */
@Component
export struct LiquidGlassCircleFrame {
  @Prop diameter: number = 44;
  @Prop @Watch("syncModifier") isDark: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop emitClick: boolean = true;
  @Prop @Watch("syncModifier") staticBackdrop: boolean = false;
  onPress: () => void = () => {};
  @BuilderParam content: () => void;

  @State private pressed: boolean = false;
  private density: number = 3.0;
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncModifier();
  }

  private syncModifier(): void {
    this.glassModifier.sync(
      this.density,
      this.diameter * 0.5,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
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
      // Outer wrapper holds unclipped `vp2px` drop shadow + press spring scale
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
 * Uses `DrawModifier.drawBehind` reading exact `ctx.sizeInPixel` + 9-patch `Canvas.drawImageNine`
 * (eliminating all `.overlay(Image)` stretch defects and initial placeholder dimensions).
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
  @BuilderParam content: () => void;

  private density: number = 3.0;
  private readonly glassModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncModifier();
  }

  private syncModifier(): void {
    this.glassModifier.sync(
      this.density,
      this.cornerRadiusVp,
      this.isDark,
      RimVariant.GLASS,
      true,
    );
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
    }
  }
}
