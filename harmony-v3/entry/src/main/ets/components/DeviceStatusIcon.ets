import { DevicePalette } from "@aa/core";
import { AppSymbol, SessionAgentIcon } from "./AppSymbol";
import { AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/DevicePalette.swift` (`DeviceStatusIconView`),
 * backed by the unified Lucide SVG template icon library (`AppSymbol`).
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
 * 1:1 port of `SessionAgentBadgedIcon` in `ios-v3/AgentsAnywhere/Components/DevicePalette.swift`:
 * Real Agent vector brand mark (`16vp`) + optional bottom-trailing 6vp semantic device color dot.
 */
@Component
export struct SessionAgentBadge {
  @Prop agentId: string = "";
  @Prop deviceId: string = "";
  @Prop deviceColor: string = "";
  @Prop showDeviceDot: boolean = true;
  @Prop isDark: boolean = false;

  build() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      SessionAgentIcon({
        agent: this.agentId,
        iconSize: 17,
        iconColor: AppTheme.secondaryText(this.isDark),
      })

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
          .offset({ x: 2.5, y: 2.5 })
      }
    }
    .width(20)
    .height(20)
  }
}
