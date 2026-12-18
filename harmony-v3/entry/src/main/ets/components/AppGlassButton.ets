import { AppSymbol } from "./AppSymbol";
import { AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/AppGlassButton.swift`:
 * - `prominent`: high-contrast monochrome capsule (`#171717` / `#FFFFFF`) with inverted label
 * - `regular`: translucent Liquid Glass capsule with subtle border & blur material
 */
@Component
export struct AppGlassButton {
  @Prop title: string = "";
  @Prop iconSymbol: string = "";
  @Prop prominent: boolean = false;
  @Prop loading: boolean = false;
  @Prop disabledBtn: boolean = false;
  @Prop isDark: boolean = false;
  @Prop compact: boolean = false;
  onPress: () => void = () => {};

  @State private pressed: boolean = false;

  private isDisabled(): boolean {
    return this.disabledBtn || this.loading;
  }

  private fgColor(): string {
    if (this.prominent) {
      return AppTheme.primaryControlForeground(this.isDark);
    }
    return AppTheme.primaryText(this.isDark);
  }

  private bgColor(): string {
    if (this.prominent) {
      return AppTheme.primaryControlBackground(this.isDark);
    }
    return AppTheme.glassSurface(this.isDark);
  }

  build() {
    Button({ type: ButtonType.Capsule, stateEffect: false }) {
      Row({ space: 8 }) {
        if (this.loading) {
          LoadingProgress()
            .width(18)
            .height(18)
            .color(this.fgColor())
        } else if (this.iconSymbol.length > 0) {
          AppSymbol({
            name: this.iconSymbol,
            iconSize: this.compact ? 17 : 18,
            iconColor: this.fgColor(),
            iconWeight: FontWeight.Medium,
          })
        }
        Text(this.title)
          .fontSize(this.compact ? 15 : 16)
          .fontWeight(600)
          .fontColor(this.fgColor())
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .width("100%")
      .height(this.compact ? 44 : 52)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .padding({ left: 20, right: 20 })
    }
    .width("100%")
    .height(this.compact ? 44 : 52)
    .backgroundColor(this.bgColor())
    .backgroundBlurStyle(this.prominent ? BlurStyle.NONE : BlurStyle.Thin)
    .border({
      width: this.prominent ? 0 : 0.8,
      color: this.prominent ? "#00000000" : AppTheme.glassBorder(this.isDark),
    })
    .shadow(this.prominent ? {
      radius: 14,
      color: this.isDark ? "#28000000" : "#18000000",
      offsetX: 0,
      offsetY: 4,
    } : {
      radius: 8,
      color: this.isDark ? "#20000000" : "#0E000000",
      offsetX: 0,
      offsetY: 2,
    })
    .opacity(this.isDisabled() ? 0.45 : (this.pressed ? 0.82 : 1.0))
    .scale({ x: this.pressed ? 0.985 : 1.0, y: this.pressed ? 0.985 : 1.0 })
    .animation({ duration: 130, curve: Curve.EaseOut })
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
