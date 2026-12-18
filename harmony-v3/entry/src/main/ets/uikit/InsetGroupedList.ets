import { AppSymbol } from "../components/AppSymbol";
import { AppMetrics, AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `android-v3/ui-kit/InsetGroupedList.kt` & SwiftUI `.insetGrouped`:
 * Standardized section header, borderless `24vp` grouped card container, `0.5vp` indented hairline,
 * disclosure row, and monochrome native HarmonyOS `Toggle` row.
 */
@Component
export struct GroupedSection {
  @Prop header: string = "";
  @Prop footer: string = "";
  @Prop isDark: boolean = false;
  @BuilderParam content: () => void;

  build() {
    Column({ space: 6 }) {
      if (this.header.length > 0) {
        Text(this.header)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(AppTheme.secondaryText(this.isDark))
          .width("100%")
          .padding({ left: 16, top: 8, bottom: 2 })
      }

      Column() {
        this.content()
      }
      .width("100%")
      .borderRadius(AppMetrics.SHEET_CARD_CORNER_RADIUS)
      .backgroundColor(AppTheme.groupedCard(this.isDark))
      .clip(true)

      if (this.footer.length > 0) {
        Text(this.footer)
          .fontSize(12)
          .lineHeight(17)
          .fontColor(AppTheme.secondaryText(this.isDark))
          .width("100%")
          .padding({ left: 16, right: 16, top: 2 })
      }
    }
    .width("100%")
  }
}

@Component
export struct GroupedDivider {
  @Prop indentVp: number = 50;
  @Prop isDark: boolean = false;

  build() {
    Divider()
      .strokeWidth(0.5)
      .color(AppTheme.border(this.isDark))
      .margin({ left: this.indentVp, right: 16 })
  }
}

@Component
export struct GroupedNavigationRow {
  @Prop title: string = "";
  @Prop symbol: string = "";
  @Prop value: string = "";
  @Prop trailingSymbol: string = "chevron.right";
  @Prop destructive: boolean = false;
  @Prop isDark: boolean = false;
  onPress: () => void = () => {};

  build() {
    Row({ space: 12 }) {
      if (this.symbol.length > 0) {
        Column() {
          AppSymbol({
            name: this.symbol,
            iconSize: 18,
            iconColor: this.destructive
              ? AppTheme.danger(this.isDark)
              : AppTheme.mutedForeground(this.isDark),
          })
        }
        .width(22)
        .alignItems(HorizontalAlign.Center)
      }

      Text(this.title)
        .fontSize(16)
        .fontColor(
          this.destructive ? AppTheme.danger(this.isDark) : AppTheme.primaryText(this.isDark),
        )
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .flexShrink(this.value.length > 0 ? 0 : 1)
        .layoutWeight(this.value.length > 0 ? 0 : 1)

      if (this.value.length > 0) {
        Text(this.value)
          .fontSize(15)
          .fontColor(AppTheme.secondaryText(this.isDark))
          .textAlign(TextAlign.End)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
      }

      if (this.trailingSymbol.length > 0) {
        AppSymbol({
          name: this.trailingSymbol,
          iconSize: 15,
          iconColor: AppTheme.tertiaryText(this.isDark),
        })
      }
    }
    .width("100%")
    .height(50)
    .padding({ left: 16, right: 16 })
    .alignItems(VerticalAlign.Center)
    .onClick(() => this.onPress())
  }
}

@Component
export struct GroupedToggleRow {
  @Prop title: string = "";
  @Prop symbol: string = "";
  @Prop checked: boolean = false;
  @Prop isDark: boolean = false;
  onToggle: (isOn: boolean) => void = () => {};

  build() {
    Row({ space: 12 }) {
      if (this.symbol.length > 0) {
        Column() {
          AppSymbol({
            name: this.symbol,
            iconSize: 18,
            iconColor: AppTheme.mutedForeground(this.isDark),
          })
        }
        .width(22)
        .alignItems(HorizontalAlign.Center)
      }

      Text(this.title)
        .fontSize(16)
        .fontColor(AppTheme.primaryText(this.isDark))
        .layoutWeight(1)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })

      Toggle({ type: ToggleType.Switch, isOn: this.checked })
        .selectedColor(AppTheme.primaryControlBackground(this.isDark))
        .switchPointColor(AppTheme.primaryControlForeground(this.isDark))
        .onChange((v: boolean) => this.onToggle(v))
    }
    .width("100%")
    .height(50)
    .padding({ left: 16, right: 16 })
    .alignItems(VerticalAlign.Center)
  }
}
