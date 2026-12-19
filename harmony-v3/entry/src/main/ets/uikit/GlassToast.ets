import { AppTheme } from "../theme/AppTheme";
import { GlassCapsule } from "./GlassButtons";

export type ToastTone = "neutral" | "success" | "warning" | "danger";

/**
 * 1:1 port of `android-v3/ui-kit/GlassToast.kt`:
 * Top-floating Liquid Glass toast capsule with high-contrast label copy and optional semantic dot.
 */
@Component
export struct GlassToastOverlay {
  @Prop message: string = "";
  @Prop tone: ToastTone = "neutral";
  @Prop topInsetVp: number = 44;
  @Prop isDark: boolean = false;

  private dotColor(): string {
    if (this.tone === "danger") {
      return AppTheme.danger(this.isDark);
    }
    if (this.tone === "warning") {
      return AppTheme.warning(this.isDark);
    }
    if (this.tone === "success") {
      return AppTheme.STATUS_POSITIVE;
    }
    return "";
  }

  build() {
    if (this.message.length > 0) {
      Column() {
        GlassCapsule({
          isDark: this.isDark,
          minHeightVp: 38,
          horizontalPadVp: 16,
          interactive: false,
        }) {
          Row({ space: 9 }) {
            if (this.dotColor().length > 0) {
              Row()
                .width(7)
                .height(7)
                .borderRadius(3.5)
                .backgroundColor(this.dotColor())
            }
            Text(this.message)
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(
                this.tone === "danger"
                  ? AppTheme.danger(this.isDark)
                  : AppTheme.primaryText(this.isDark),
              )
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .alignItems(VerticalAlign.Center)
        }
      }
      .width("100%")
      .padding({ left: 20, right: 20, top: this.topInsetVp + 10 })
      .alignItems(HorizontalAlign.Center)
      .hitTestBehavior(HitTestMode.None)
      .transition(
        TransitionEffect.OPACITY
          .combine(TransitionEffect.translate({ y: -14 }))
          .animation({ duration: 200, curve: Curve.FastOutSlowIn }),
      )
    }
  }
}
