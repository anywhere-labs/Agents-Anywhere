import { NativeBarAction } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppSymbol } from "./AppSymbol";
import { SessionAgentBadge } from "./DeviceStatusIcon";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { AppGlassCircleButton } from "../uikit/GlassButtons";
import { GlassKind } from "../uikit/GlassMaterial";
import { LiquidGlassCircleFrame, LiquidGlassContainer } from "../uikit/LiquidGlassSurface";
import { SoftEdgeOverlay } from "../uikit/SoftEdgeOverlay";

export { ChatComposer } from "./ChatComposer";

/**
 * Page 3 (Top Floating Liquid Glass NavBar + Soft Edge) — 1:1 port of
 * `ios-v3/AgentsAnywhere/Conversation/ConversationChrome.swift` (`PageLeadingTitleView`)
 * & `android-v3/ui-kit/GlassToolbarGroup`:
 * - Left `44vp` circular Liquid Glass sidebar trigger
 * - Brand `AAWordmark(24)` on NewSession, OR `SessionAgentBadge` (Agent SVG + 6vp device color dot)
 *   + single-line bold title + secondary subtitle on Conversation / Device / Drive
 * - Right `44vp` circular Liquid Glass button or merged pill `GlassToolbarGroup` (`panel.bottom` + `ellipsis`)
 */
@Component
export struct FloatingTopBar {
  @Prop title: string = "";
  @Prop subtitle: string = "";
  @Prop showTitle: boolean = true;
  @Prop showWordmark: boolean = false;
  @Prop showAccountAvatar: boolean = false;
  @Prop userInitial: string = "A";
  @Prop showIdentityMark: boolean = false;
  @Prop agentId: string = "";
  @Prop deviceId: string = "";
  @Prop deviceColor: string = "";
  @Prop showMenuButton: boolean = true;
  @Prop actions: Array<NativeBarAction> = [];
  @Prop topInsetVp: number = 44;
  @Prop isDark: boolean = false;
  @Prop backdropSlot: string = "";

  onToggleSidebar: () => void = () => {};
  onTriggerAction: (actionId: string) => void = () => {};
  onOpenSettings: () => void = () => {};

  private symbolName(symbol: string): string {
    if (symbol === "slider.horizontal.2" || symbol === "sliders.horizontal") {
      return symbol;
    }
    if (symbol === "folder.badge.plus" || symbol === "arrow.up.to.line") {
      return symbol;
    }
    if (symbol.includes("plus")) {
      return "plus";
    }
    if (symbol.includes("refresh") || symbol.includes("clockwise")) {
      return "arrow.clockwise";
    }
    if (symbol.includes("share")) {
      return "square.and.arrow.up";
    }
    if (symbol.includes("gear")) {
      return "gearshape";
    }
    if (symbol.includes("terminal")) {
      return "terminal";
    }
    if (symbol.includes("panel") || symbol.includes("sidebar.right") || symbol.includes("rectangle.bottomhalf")) {
      return "panel.bottom";
    }
    return symbol.length > 0 ? symbol : "ellipsis";
  }

  @Builder
  private buildGroupActionButtons() {
    ForEach(
      this.actions,
      (act: NativeBarAction) => {
        Button({ type: ButtonType.Circle, stateEffect: false }) {
          AppSymbol({
            name: this.symbolName(act.symbol),
            iconSize: 20,
            iconColor: act.destructive ? AppTheme.danger(this.isDark) : AppTheme.primaryText(this.isDark),
          })
        }
        .width(40)
        .height(40)
        .backgroundColor(Color.Transparent)
        .enabled(!act.disabled)
        .opacity(act.disabled ? 0.38 : 1.0)
        .onClick(() => this.onTriggerAction(act.id))
      },
      (act: NativeBarAction) => act.id,
    )
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      SoftEdgeOverlay({
        edge: "top",
        totalHeightVp: this.topInsetVp + AppMetrics.TOOLBAR_HEIGHT + AppMetrics.TOP_EDGE_SKIRT,
        safeInsetVp: this.topInsetVp,
        safePlateauRatio:
          this.topInsetVp / (this.topInsetVp + AppMetrics.TOOLBAR_HEIGHT + AppMetrics.TOP_EDGE_SKIRT),
        isDark: this.isDark,
        backdropSlot: this.backdropSlot,
      })

      Row({ space: 10 }) {
        if (this.showMenuButton) {
          AppGlassCircleButton({
            iconSymbol: "sidebar.left",
            iconSize: AppMetrics.TOOLBAR_ICON_SIZE,
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            isDark: this.isDark,
            backdropSlot: this.backdropSlot,
            onPress: () => this.onToggleSidebar(),
          })
        }

        if (this.showWordmark) {
          AAWordmark({ wordSize: 24, isDark: this.isDark })
            .layoutWeight(1)
        } else if (this.showTitle) {
          Row({ space: 9 }) {
            if (this.showIdentityMark && this.agentId.length > 0) {
              SessionAgentBadge({
                agentId: this.agentId,
                deviceId: this.deviceId,
                deviceColor: this.deviceColor,
                showDeviceDot: true,
                isDark: this.isDark,
              })
            }

            Column({ space: 1 }) {
              Text(this.title.length > 0 ? this.title : "Agents Anywhere")
                .fontSize(17)
                .fontWeight(600)
                .fontColor(AppTheme.primaryText(this.isDark))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .width("100%")
              if (this.subtitle.length > 0) {
                Text(this.subtitle)
                  .fontSize(12)
                  .fontColor(AppTheme.secondaryText(this.isDark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .width("100%")
              }
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .layoutWeight(1)
          .alignItems(VerticalAlign.Center)
        } else {
          // Device & Cloud Drive pages render their own in-page header (1:1 iOS `syncTitleView(nil)`)
          Blank()
        }

        if (this.showAccountAvatar) {
          LiquidGlassCircleFrame({
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            isDark: this.isDark,
            backdropSlot: this.backdropSlot,
            onPress: () => this.onOpenSettings(),
          }) {
            Column() {
              Text(this.userInitial)
                .fontSize(14)
                .fontWeight(600)
                .fontColor(AppTheme.primaryControlForeground(this.isDark))
            }
            .width(34)
            .height(34)
            .borderRadius(17)
            .backgroundColor(AppTheme.primaryControlBackground(this.isDark))
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
          }
        } else if (this.actions.length === 1) {
          AppGlassCircleButton({
            iconSymbol: this.symbolName(this.actions[0].symbol),
            iconSize: 20,
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            iconColor: this.actions[0].destructive ? AppTheme.danger(this.isDark) : "",
            disabledBtn: this.actions[0].disabled,
            isDark: this.isDark,
            backdropSlot: this.backdropSlot,
            onPress: () => this.onTriggerAction(this.actions[0].id),
          })
        } else if (this.actions.length > 1) {
          LiquidGlassContainer({
            kind: GlassKind.THIN,
            cornerRadiusVp: AppMetrics.TOOLBAR_BUTTON_DIAMETER / 2,
            isDark: this.isDark,
            interactive: true,
            fillWidth: false,
            backdropSlot: this.backdropSlot,
          }) {
            Row({ space: 4 }) {
              this.buildGroupActionButtons()
            }
            .height(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
            .padding({ left: 4, right: 4 })
            .alignItems(VerticalAlign.Center)
          }
        }
      }
      .width("100%")
      .padding({
        left: AppMetrics.TOOLBAR_HORIZONTAL_INSET,
        right: AppMetrics.TOOLBAR_HORIZONTAL_INSET,
        top: this.topInsetVp + 6,
        bottom: 8,
      })
      .alignItems(VerticalAlign.Center)
    }
    .width("100%")
  }
}
