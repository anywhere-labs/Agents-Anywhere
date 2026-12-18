import { AppSymbol } from "./AppSymbol";
import { AppTheme } from "../theme/AppTheme";

/**
 * Consistent iOS-style Sheet top navigation header (optional back button, title, glass close button).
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
    Column({ space: this.largeTitle ? 8 : 0 }) {
      Row() {
        if (this.showBack) {
          Button({ type: ButtonType.Circle }) {
            AppSymbol({
              name: "chevron.left",
              iconSize: 18,
              iconColor: AppTheme.primaryText(this.isDark),
              iconWeight: FontWeight.Medium,
            })
          }
          .width(34)
          .height(34)
          .backgroundColor(AppTheme.cardFill(this.isDark))
          .onClick(() => this.onBack())
        } else {
          Blank().width(34)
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

        Button({ type: ButtonType.Circle }) {
          AppSymbol({
            name: "xmark",
            iconSize: 15,
            iconColor: AppTheme.secondaryText(this.isDark),
            iconWeight: FontWeight.Medium,
          })
        }
        .width(34)
        .height(34)
        .backgroundColor(AppTheme.cardFill(this.isDark))
        .onClick(() => this.onClose())
      }
      .width("100%")
      .height(48)
      .alignItems(VerticalAlign.Center)

      if (this.largeTitle && this.title.length > 0) {
        Text(this.title)
          .fontSize(30)
          .fontWeight(FontWeight.Bold)
          .fontColor(AppTheme.primaryText(this.isDark))
          .width("100%")
          .padding({ top: 4, bottom: 2 })
      }
    }
    .width("100%")
    .padding({ left: 20, right: 20, top: 10, bottom: 4 })
  }
}
