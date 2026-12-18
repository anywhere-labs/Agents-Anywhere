import { DevicePalette } from "@aa/core";
import { AppSymbol } from "./AppSymbol";
import { AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/DevicePalette.swift` (`DeviceStatusIconView`),
 * using crisp HarmonyOS `SymbolGlyph` vectors and SDK-12+ rounded dot primitives.
 */
@Component
export struct DeviceStatusIcon {
  @Prop deviceId: string = "";
  @Prop customColor: string = "";
  @Prop presence: string = "offline";
  @Prop modeHint: string = "normal";
  @Prop isPaired: boolean = false;
  @Prop isDowngraded: boolean = false;
  @Prop isShared: boolean = false;
  @Prop isLan: boolean = false;
  @Prop isDark: boolean = false;

  private isOnline(): boolean {
    return this.presence === "online";
  }

  private isEncrypted(): boolean {
    return this.modeHint === "encrypted";
  }

  private swatchHex(): string {
    return DevicePalette.resolve(this.deviceId, this.customColor.length > 0 ? this.customColor : undefined).color(
      this.isDark,
    );
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      if (this.isLan) {
        Stack({ alignContent: Alignment.BottomEnd }) {
          AppSymbol({
            name: "wifi",
            iconSize: 14,
            iconColor: this.isOnline() ? AppTheme.primaryText(this.isDark) : AppTheme.secondaryText(this.isDark),
          })
          Row()
            .width(6)
            .height(6)
            .borderRadius(3)
            .backgroundColor(this.isOnline() ? this.swatchHex() : AppTheme.tertiaryText(this.isDark))
            .border({ width: 1.2, color: AppTheme.appBackground(this.isDark) })
        }
        .width(18)
        .height(18)
      } else if (this.isShared) {
        Stack({ alignContent: Alignment.BottomEnd }) {
          AppSymbol({
            name: "person.2",
            iconSize: 14,
            iconColor: this.isOnline() ? AppTheme.primaryText(this.isDark) : AppTheme.secondaryText(this.isDark),
          })
          Row()
            .width(6)
            .height(6)
            .borderRadius(3)
            .backgroundColor(
              !this.isOnline()
                ? AppTheme.tertiaryText(this.isDark)
                : (this.isDowngraded ? AppTheme.warning(this.isDark) : this.swatchHex()),
            )
            .border({ width: 1.2, color: AppTheme.appBackground(this.isDark) })
        }
        .width(18)
        .height(18)
      } else if (!this.isOnline()) {
        Row()
          .width(8)
          .height(8)
          .borderRadius(4)
          .backgroundColor(AppTheme.tertiaryText(this.isDark))
      } else if (this.isDowngraded) {
        Row()
          .width(8)
          .height(8)
          .borderRadius(4)
          .backgroundColor(AppTheme.warning(this.isDark))
      } else if (this.isEncrypted() && !this.isPaired) {
        AppSymbol({
          name: "lock",
          iconSize: 14,
          iconColor: AppTheme.primaryText(this.isDark),
        })
      } else if (this.isEncrypted() && this.isPaired) {
        Stack({ alignContent: Alignment.BottomEnd }) {
          AppSymbol({
            name: "lock.open",
            iconSize: 14,
            iconColor: AppTheme.primaryText(this.isDark),
          })
          Row()
            .width(6)
            .height(6)
            .borderRadius(3)
            .backgroundColor(this.swatchHex())
            .border({ width: 1.2, color: AppTheme.appBackground(this.isDark) })
        }
        .width(18)
        .height(18)
      } else {
        Row()
          .width(8)
          .height(8)
          .borderRadius(4)
          .backgroundColor(this.swatchHex())
      }
    }
    .width(18)
    .height(18)
  }
}

/**
 * Monochrome agent badge with optional 7vp device semantic dot (`SessionAgentBadgedIcon`).
 */
@Component
export struct SessionAgentBadge {
  @Prop agentId: string = "";
  @Prop deviceId: string = "";
  @Prop deviceColor: string = "";
  @Prop showDeviceDot: boolean = true;
  @Prop isDark: boolean = false;

  private agentGlyph(): string {
    const lower: string = this.agentId.toLowerCase();
    if (lower.includes("claude")) {
      return "C";
    }
    if (lower.includes("codex") || lower.includes("openai")) {
      return "X";
    }
    if (lower.includes("gemini") || lower.includes("antigravity") || lower.includes("agy")) {
      return "G";
    }
    if (lower.includes("dsh") || lower.includes("deepseek")) {
      return "D";
    }
    if (lower.includes("opencode")) {
      return "O";
    }
    if (lower.includes("cursor")) {
      return "K";
    }
    if (this.agentId.length > 0) {
      return this.agentId.charAt(0).toUpperCase();
    }
    return "A";
  }

  build() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      Column() {
        Text(this.agentGlyph())
          .fontSize(11)
          .fontWeight(FontWeight.Bold)
          .fontColor(AppTheme.secondaryText(this.isDark))
      }
      .width(20)
      .height(20)
      .borderRadius(6)
      .backgroundColor(AppTheme.secondaryFill(this.isDark))
      .justifyContent(FlexAlign.Center)
      .alignItems(HorizontalAlign.Center)

      if (this.showDeviceDot && this.deviceId.length > 0) {
        Row()
          .width(7)
          .height(7)
          .borderRadius(3.5)
          .backgroundColor(
            DevicePalette.resolve(this.deviceId, this.deviceColor.length > 0 ? this.deviceColor : undefined).color(
              this.isDark,
            ),
          )
          .border({ width: 1.5, color: AppTheme.sidebarBackground(this.isDark) })
          .offset({ x: 2, y: 2 })
      }
    }
    .width(22)
    .height(22)
  }
}
