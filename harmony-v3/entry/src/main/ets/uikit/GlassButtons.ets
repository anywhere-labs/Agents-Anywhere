import { AppSymbol } from "../components/AppSymbol";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import {
  GlassKind,
  GlassMaterial,
  isHardwareImmersiveSupported,
  STORAGE_KEY_CUSTOM_LIQUID_GLASS,
} from "./GlassMaterial";
import { LiquidGlassDrawModifier } from "./LiquidGlassDrawModifier";
import { RimVariant } from "./LiquidGlassRimCache";
import { LiquidGlassCircleFrame, LiquidGlassContainer } from "./LiquidGlassSurface";

/**
 * 1:1 HarmonyOS UIKit port of `ios-v3/Components/AppGlassButton.swift` and `android-v3/ui-kit/Glass.kt`:
 * - Exact iOS capsule geometry (`48vp` large, `42vp` compact, `20vp` Lucide icon, `10vp` gap)
 * - Real HarmonyOS 7 flagship GPUs: native `uiMaterial.ImmersiveMaterial`
 * - Emulator & API 12–25 / SMOOTH devices: Android-verified `Static` / `Live` / `Prominent`
 *   Liquid Glass rendered via `LiquidGlassDrawModifier` (`ctx.sizeInPixel` + 9-patch `RIM_COMBINED_AGSL`
 *   + finger-tracking radial press glow + `vp2px` floating shadow).
 */
@Component
export struct AppGlassButton {
  @Prop title: string = "";
  @Prop iconSymbol: string = "";
  @Prop @Watch("syncProminentModifier") prominent: boolean = false;
  @Prop @Watch("syncProminentModifier") destructive: boolean = false;
  @Prop loading: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop @Watch("syncProminentModifier") isDark: boolean = false;
  @Prop @Watch("syncProminentModifier") compact: boolean = false;
  @Prop fullWidth: boolean = true;
  @Prop staticBackdrop: boolean = true;
  @Prop backdropSlot: string = "";
  @Prop frost: number = 0.50;
  onPress: () => void = () => {};

  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) customLiquidGlass: boolean = true;
  @State private pressed: boolean = false;
  @State private touchXvp: number = -1;
  @State private touchYvp: number = -1;
  private density: number = 3.0;
  private readonly prominentModifier: LiquidGlassDrawModifier = new LiquidGlassDrawModifier();

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncProminentModifier();
  }

  private syncProminentModifier(): void {
    this.prominentModifier.sync(
      this.density,
      this.btnHeight() * 0.5,
      this.isDark,
      this.prominentRimVariant(),
      true,
    );
  }

  private isDisabled(): boolean {
    return this.disabledBtn || this.loading;
  }

  private btnHeight(): number {
    return this.compact ? AppMetrics.GLASS_BUTTON_COMPACT_HEIGHT : AppMetrics.GLASS_BUTTON_HEIGHT;
  }

  private fgColor(): string {
    if (this.prominent && this.destructive) {
      return "#FFFFFF";
    }
    if (this.prominent) {
      return AppTheme.primaryControlForeground(this.isDark);
    }
    if (this.destructive) {
      return AppTheme.danger(this.isDark);
    }
    return AppTheme.primaryText(this.isDark);
  }

  private prominentBg(): string {
    if (this.destructive) {
      return AppTheme.danger(this.isDark);
    }
    return this.isDark ? "#FFFFFF" : "#171717";
  }

  private glassKind(): GlassKind {
    if (this.prominent && this.destructive) {
      return GlassKind.DESTRUCTIVE_PROMINENT;
    }
    if (this.prominent) {
      return GlassKind.PROMINENT;
    }
    return GlassKind.REGULAR;
  }

  private prominentRimVariant(): RimVariant {
    if (!this.destructive && this.isDark) {
      return RimVariant.PROMINENT_LIGHT;
    }
    return RimVariant.PROMINENT_DARK;
  }

  private handleTouch(event: TouchEvent): void {
    if (this.isDisabled()) {
      return;
    }
    const tx: number = event.touches.length > 0 ? event.touches[0].x : -1;
    const ty: number = event.touches.length > 0 ? event.touches[0].y : -1;
    if (event.type === TouchType.Down || event.type === TouchType.Move) {
      this.touchXvp = tx;
      this.touchYvp = ty;
      this.pressed = true;
      if (this.prominent) {
        this.prominentModifier.setPress(1.0, tx, ty);
      }
    } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      this.pressed = false;
      if (this.prominent) {
        this.prominentModifier.setPress(0.0, tx, ty);
      }
    }
  }

  @Builder
  private buildLabel() {
    Row({ space: AppMetrics.GLASS_BUTTON_ICON_GAP }) {
      if (this.loading) {
        LoadingProgress()
          .width(18)
          .height(18)
          .color(this.fgColor())
      } else if (this.iconSymbol.length > 0) {
        AppSymbol({
          name: this.iconSymbol,
          iconSize: this.compact ? 18 : AppMetrics.ICON_DEFAULT,
          iconColor: this.fgColor(),
        })
      }
      if (this.title.length > 0) {
        Text(this.title)
          .fontSize(this.compact ? 15 : 17)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.fgColor())
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
    }
    .width(this.fullWidth ? "100%" : "auto")
    .height(this.btnHeight())
    .justifyContent(FlexAlign.Center)
    .alignItems(VerticalAlign.Center)
    .padding({ left: this.compact ? 16 : 20, right: this.compact ? 16 : 20 })
  }

  build() {
    if (!this.customLiquidGlass && isHardwareImmersiveSupported()) {
      Button({ type: ButtonType.Capsule, stateEffect: false }) {
        this.buildLabel()
      }
      .width(this.fullWidth ? "100%" : "auto")
      .height(this.btnHeight())
      .systemMaterial(GlassMaterial.immersiveFor(this.glassKind(), this.isDark, !this.isDisabled()))
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .enabled(!this.isDisabled())
      .onClick(() => {
        if (!this.isDisabled()) {
          this.onPress();
        }
      })
    } else if (this.prominent) {
      // Prominent capsule: custom Liquid Glass rim when ON, clean native capsule when OFF
      Column() {
        if (this.customLiquidGlass) {
          Column() {
            this.buildLabel()
          }
          .width(this.fullWidth ? "100%" : "auto")
          .height(this.btnHeight())
          .borderRadius(this.btnHeight() / 2)
          .clip(true)
          .backgroundColor(this.prominentBg())
          .drawModifier(this.prominentModifier)
        } else {
          Column() {
            this.buildLabel()
          }
          .width(this.fullWidth ? "100%" : "auto")
          .height(this.btnHeight())
          .borderRadius(this.btnHeight() / 2)
          .clip(true)
          .backgroundColor(this.prominentBg())
        }
      }
      .width(this.fullWidth ? "100%" : "auto")
      .height(this.btnHeight())
      .borderRadius(this.btnHeight() / 2)
      .shadow(GlassMaterial.shadow(this.glassKind(), this.isDark, this.density))
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .scale(this.pressed && !this.isDisabled() ? { x: 0.975, y: 0.975 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.isDisabled())
      .onTouch((event: TouchEvent) => this.handleTouch(event))
      .onClick(() => {
        if (!this.isDisabled()) {
          this.onPress();
        }
      })
    } else {
      // Exact port of `android-v3/ui-kit/Glass.kt` regular Liquid Glass capsule (`static` or `live`)
      Column() {
        LiquidGlassContainer({
          kind: GlassKind.REGULAR,
          cornerRadiusVp: this.btnHeight() / 2,
          isDark: this.isDark,
          pressed: this.pressed,
          touchXvp: this.touchXvp,
          touchYvp: this.touchYvp,
          interactive: !this.isDisabled(),
          fillWidth: this.fullWidth,
          staticBackdrop: this.staticBackdrop,
          backdropSlot: this.backdropSlot,
          frost: this.frost,
        }) {
          this.buildLabel()
        }
      }
      .width(this.fullWidth ? "100%" : "auto")
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .scale(this.pressed && !this.isDisabled() ? { x: 0.975, y: 0.975 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.isDisabled())
      .onTouch((event: TouchEvent) => this.handleTouch(event))
      .onClick(() => {
        if (!this.isDisabled()) {
          this.onPress();
        }
      })
    }
  }
}

/**
 * Circular `44vp` Liquid Glass toolbar / sheet action button (`GlassCircleButton` / `.buttonStyle(.glass)`).
 */
@Component
export struct AppGlassCircleButton {
  @Prop iconSymbol: string = "";
  @Prop iconSize: number = 20;
  @Prop diameter: number = 44;
  @Prop iconColor: string = "";
  @Prop disabledBtn: boolean = false;
  @Prop isDark: boolean = false;
  @Prop staticBackdrop: boolean = false;
  @Prop backdropSlot: string = "";
  @Prop surfaceLayerId: string = "";
  @Prop frost: number = 0.50;
  onPress: () => void = () => {};

  private resolvedColor(): string {
    if (this.iconColor.length > 0) {
      return this.iconColor;
    }
    return AppTheme.primaryText(this.isDark);
  }

  build() {
    LiquidGlassCircleFrame({
      diameter: this.diameter,
      isDark: this.isDark,
      disabledBtn: this.disabledBtn,
      staticBackdrop: this.staticBackdrop,
      backdropSlot: this.backdropSlot,
      surfaceLayerId: this.surfaceLayerId,
      frost: this.frost,
      onPress: () => {
        this.onPress();
      },
    }) {
      AppSymbol({
        name: this.iconSymbol,
        iconSize: this.iconSize,
        iconColor: this.resolvedColor(),
      })
    }
  }
}

/**
 * Liquid Glass floating capsule container (scroll-to-bottom badge, todo pill, toast pill).
 */
@Component
export struct GlassCapsule {
  @Prop isDark: boolean = false;
  @Prop minHeightVp: number = 38;
  @Prop horizontalPadVp: number = 14;
  @Prop interactive: boolean = false;
  @Prop backdropSlot: string = "";
  @Prop surfaceLayerId: string = "";
  @Prop frost: number = 0.50;
  @BuilderParam content: () => void;

  @State private pressed: boolean = false;
  @State private touchXvp: number = -1;
  @State private touchYvp: number = -1;

  build() {
    Column() {
      LiquidGlassContainer({
        kind: GlassKind.THIN,
        cornerRadiusVp: this.minHeightVp / 2,
        isDark: this.isDark,
        pressed: this.pressed,
        touchXvp: this.touchXvp,
        touchYvp: this.touchYvp,
        interactive: this.interactive,
        fillWidth: false,
        staticBackdrop: false,
        backdropSlot: this.backdropSlot,
        surfaceLayerId: this.surfaceLayerId,
        frost: this.frost,
      }) {
        Row() {
          this.content()
        }
        .constraintSize({ minHeight: this.minHeightVp })
        .padding({ left: this.horizontalPadVp, right: this.horizontalPadVp, top: 6, bottom: 6 })
        .alignItems(VerticalAlign.Center)
      }
    }
    .scale(this.interactive && this.pressed ? { x: 0.97, y: 0.97 } : { x: 1.0, y: 1.0 })
    .animation({ duration: 140, curve: Curve.FastOutSlowIn })
    .onTouch((event: TouchEvent) => {
      if (!this.interactive) {
        return;
      }
      if (event.type === TouchType.Down || event.type === TouchType.Move) {
        this.touchXvp = event.touches.length > 0 ? event.touches[0].x : -1;
        this.touchYvp = event.touches.length > 0 ? event.touches[0].y : -1;
        this.pressed = true;
      } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
        this.pressed = false;
      }
    })
  }
}
