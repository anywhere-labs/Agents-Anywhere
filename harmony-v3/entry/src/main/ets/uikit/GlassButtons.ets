import { AppSymbol } from "../components/AppSymbol";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "./GlassMaterial";

/**
 * 1:1 HarmonyOS UIKit port of `ios-v3/Components/AppGlassButton.swift` and `android-v3/ui-kit/GlassButton`:
 * - Exact iOS capsule geometry (`48vp` large, `42vp` compact, `20vp` Lucide icon, `10vp` gap)
 * - Uses declarative native `ImmersiveMaterial` on supported HarmonyOS 7 flagship GPUs, and
 *   calibrated hardware GPU `backgroundEffect` + specular rim + soft drop shadow everywhere else.
 */
@Component
export struct AppGlassButton {
  @Prop title: string = "";
  @Prop iconSymbol: string = "";
  @Prop prominent: boolean = false;
  @Prop destructive: boolean = false;
  @Prop loading: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop isDark: boolean = false;
  @Prop compact: boolean = false;
  @Prop fullWidth: boolean = true;
  onPress: () => void = () => {};

  @State private pressed: boolean = false;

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
    if (this.isDark) {
      return this.pressed ? "#E5E5EA" : "#FFFFFF";
    }
    return this.pressed ? "#2C2C2E" : "#171717";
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
    if (supportsImmersiveGlass()) {
      Button({ type: ButtonType.Capsule, stateEffect: false }) {
        this.buildLabel()
      }
      .width(this.fullWidth ? "100%" : "auto")
      .height(this.btnHeight())
      .backgroundColor(Color.Transparent)
      .systemMaterial(GlassMaterial.immersiveFor(this.glassKind(), this.isDark, !this.isDisabled()))
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .enabled(!this.isDisabled())
      .onClick(() => {
        if (!this.isDisabled()) {
          this.onPress();
        }
      })
    } else if (this.prominent) {
      Button({ type: ButtonType.Capsule, stateEffect: false }) {
        this.buildLabel()
      }
      .width(this.fullWidth ? "100%" : "auto")
      .height(this.btnHeight())
      .backgroundColor(this.prominentBg())
      .border({
        width: 0.6,
        color: this.isDark ? "#4DFFFFFF" : "#26FFFFFF",
      })
      .shadow(GlassMaterial.shadow(this.glassKind(), this.isDark))
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .scale(this.pressed && !this.isDisabled() ? { x: 0.975, y: 0.975 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.isDisabled())
      .onTouch((event: TouchEvent) => {
        if (event.type === TouchType.Down) {
          this.pressed = true;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.pressed = false;
        }
      })
      .onClick(() => {
        if (!this.isDisabled()) {
          this.onPress();
        }
      })
    } else {
      Button({ type: ButtonType.Capsule, stateEffect: false }) {
        this.buildLabel()
      }
      .width(this.fullWidth ? "100%" : "auto")
      .height(this.btnHeight())
      .backgroundColor(Color.Transparent)
      .backgroundEffect(
        GlassMaterial.gpuEffect(GlassKind.REGULAR, this.isDark, this.pressed),
        { disableSystemAdaptation: true },
      )
      .border({
        width: 0.6,
        color: GlassMaterial.rimColor(this.isDark, this.pressed),
      })
      .shadow(GlassMaterial.shadow(GlassKind.REGULAR, this.isDark))
      .opacity(this.isDisabled() ? 0.42 : 1.0)
      .scale(this.pressed && !this.isDisabled() ? { x: 0.975, y: 0.975 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.isDisabled())
      .onTouch((event: TouchEvent) => {
        if (event.type === TouchType.Down) {
          this.pressed = true;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.pressed = false;
        }
      })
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
  onPress: () => void = () => {};

  @State private pressed: boolean = false;

  private resolvedColor(): string {
    if (this.iconColor.length > 0) {
      return this.iconColor;
    }
    return AppTheme.primaryText(this.isDark);
  }

  build() {
    if (supportsImmersiveGlass()) {
      Button({ type: ButtonType.Circle, stateEffect: false }) {
        AppSymbol({
          name: this.iconSymbol,
          iconSize: this.iconSize,
          iconColor: this.resolvedColor(),
        })
      }
      .width(this.diameter)
      .height(this.diameter)
      .backgroundColor(Color.Transparent)
      .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark, !this.disabledBtn))
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .enabled(!this.disabledBtn)
      .onClick(() => {
        if (!this.disabledBtn) {
          this.onPress();
        }
      })
    } else {
      Button({ type: ButtonType.Circle, stateEffect: false }) {
        AppSymbol({
          name: this.iconSymbol,
          iconSize: this.iconSize,
          iconColor: this.resolvedColor(),
        })
      }
      .width(this.diameter)
      .height(this.diameter)
      .backgroundColor(Color.Transparent)
      .backgroundEffect(
        GlassMaterial.gpuEffect(GlassKind.THIN, this.isDark, this.pressed),
        { disableSystemAdaptation: true },
      )
      .border({
        width: 0.6,
        color: GlassMaterial.rimColor(this.isDark, this.pressed),
      })
      .shadow(GlassMaterial.shadow(GlassKind.THIN, this.isDark))
      .opacity(this.disabledBtn ? 0.4 : 1.0)
      .scale(this.pressed && !this.disabledBtn ? { x: 0.94, y: 0.94 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .enabled(!this.disabledBtn)
      .onTouch((event: TouchEvent) => {
        if (event.type === TouchType.Down) {
          this.pressed = true;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.pressed = false;
        }
      })
      .onClick(() => {
        if (!this.disabledBtn) {
          this.onPress();
        }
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
  @BuilderParam content: () => void;

  @State private pressed: boolean = false;

  build() {
    if (supportsImmersiveGlass()) {
      Row() {
        this.content()
      }
      .constraintSize({ minHeight: this.minHeightVp })
      .padding({ left: this.horizontalPadVp, right: this.horizontalPadVp, top: 6, bottom: 6 })
      .borderRadius(this.minHeightVp / 2)
      .backgroundColor(Color.Transparent)
      .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark, this.interactive))
      .alignItems(VerticalAlign.Center)
    } else {
      Row() {
        this.content()
      }
      .constraintSize({ minHeight: this.minHeightVp })
      .padding({ left: this.horizontalPadVp, right: this.horizontalPadVp, top: 6, bottom: 6 })
      .borderRadius(this.minHeightVp / 2)
      .backgroundColor(Color.Transparent)
      .backgroundEffect(
        GlassMaterial.gpuEffect(GlassKind.THIN, this.isDark, this.pressed),
        { disableSystemAdaptation: true },
      )
      .border({
        width: 0.6,
        color: GlassMaterial.rimColor(this.isDark, this.pressed),
      })
      .shadow(GlassMaterial.shadow(GlassKind.THIN, this.isDark))
      .scale(this.interactive && this.pressed ? { x: 0.97, y: 0.97 } : { x: 1.0, y: 1.0 })
      .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      .alignItems(VerticalAlign.Center)
      .onTouch((event: TouchEvent) => {
        if (!this.interactive) {
          return;
        }
        if (event.type === TouchType.Down) {
          this.pressed = true;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.pressed = false;
        }
      })
    }
  }
}
