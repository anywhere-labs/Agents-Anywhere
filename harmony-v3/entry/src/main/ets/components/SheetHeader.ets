import { AppGlassCircleButton } from "./AppGlassButton";
import { AppMetrics, AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of iOS 26 / Android `:ui-kit` concentric sheet header:
 * - Concentric `44vp` circular Liquid Glass Back & Close buttons at `16vp` margin (`38 - 44/2 = 16vp`)
 * - Optional Large Title (`32fp` bold) below the toolbar row, or Inline centered `17fp` semibold title.
 */
@Component
export struct SheetHeader {
  @Prop title: string = "";
  @Prop largeTitle: boolean = false;
  @Prop showBack: boolean = false;
  @Prop isDark: boolean = false;
  onBack: () => void = () => {};
  onClose: () => void = () => {};

  build() {
    Column({ space: this.largeTitle ? 10 : 0 }) {
      Row() {
        if (this.showBack) {
          AppGlassCircleButton({
            iconSymbol: "chevron.left",
            iconSize: 21,
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            isDark: this.isDark,
            staticBackdrop: true,
            onPress: () => this.onBack(),
          })
        } else {
          Blank().width(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
        }

        if (!this.largeTitle) {
          Text(this.title)
            .fontSize(17)
            .fontWeight(600)
            .fontColor(AppTheme.primaryText(this.isDark))
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        } else {
          Blank().layoutWeight(1)
        }

        AppGlassCircleButton({
          iconSymbol: "xmark",
          iconSize: 20,
          diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
          isDark: this.isDark,
          staticBackdrop: true,
          onPress: () => this.onClose(),
        })
      }
      .width("100%")
      .height(52)
      .alignItems(VerticalAlign.Center)

      if (this.largeTitle && this.title.length > 0) {
        Text(this.title)
          .fontSize(32)
          .fontWeight(FontWeight.Bold)
          .fontColor(AppTheme.primaryText(this.isDark))
          .width("100%")
          .padding({ left: 4, top: 2, bottom: 2 })
      }
    }
    .width("100%")
    .padding({
      left: AppMetrics.SHEET_BUTTON_INSET,
      right: AppMetrics.SHEET_BUTTON_INSET,
      top: 12,
      bottom: 6,
    })
  }
}
