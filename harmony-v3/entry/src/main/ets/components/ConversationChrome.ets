import { NativeBarAction } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppSymbol } from "./AppSymbol";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { AppGlassCircleButton } from "../uikit/GlassButtons";
import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "../uikit/GlassMaterial";
import { SoftEdgeOverlay } from "../uikit/SoftEdgeOverlay";

/**
 * Page 3 (Top Floating Liquid Glass NavBar + Soft Edge) — 1:1 port of
 * `ios-v3/AgentsAnywhere/Shell/EmbeddedWebPageViewController.swift` & Android `GlassToolbarGroup`.
 */
@Component
export struct FloatingTopBar {
  @Prop title: string = "";
  @Prop subtitle: string = "";
  @Prop showWordmark: boolean = false;
  @Prop showMenuButton: boolean = true;
  @Prop actions: Array<NativeBarAction> = [];
  @Prop topInsetVp: number = 44;
  @Prop isDark: boolean = false;

  onToggleSidebar: () => void = () => {};
  onTriggerAction: (actionId: string) => void = () => {};

  private symbolName(symbol: string): string {
    if (symbol.includes("plus")) {
      return "plus";
    }
    if (symbol.includes("refresh") || symbol.includes("clockwise")) {
      return "arrow.clockwise";
    }
    if (symbol.includes("share")) {
      return "square.and.arrow.up";
    }
    if (symbol.includes("gear") || symbol.includes("slider")) {
      return "gearshape";
    }
    if (symbol.includes("terminal")) {
      return "terminal";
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
        safePlateauRatio:
          (this.topInsetVp + 8) / (this.topInsetVp + AppMetrics.TOOLBAR_HEIGHT + AppMetrics.TOP_EDGE_SKIRT),
        isDark: this.isDark,
      })

      Row({ space: 12 }) {
        if (this.showMenuButton) {
          AppGlassCircleButton({
            iconSymbol: "sidebar.left",
            iconSize: AppMetrics.TOOLBAR_ICON_SIZE,
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            isDark: this.isDark,
            onPress: () => this.onToggleSidebar(),
          })
        }

        if (this.showWordmark) {
          AAWordmark({ wordSize: 24, isDark: this.isDark })
            .layoutWeight(1)
        } else {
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

        if (this.actions.length === 1) {
          AppGlassCircleButton({
            iconSymbol: this.symbolName(this.actions[0].symbol),
            iconSize: 20,
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            iconColor: this.actions[0].destructive ? AppTheme.danger(this.isDark) : "",
            disabledBtn: this.actions[0].disabled,
            isDark: this.isDark,
            onPress: () => this.onTriggerAction(this.actions[0].id),
          })
        } else if (this.actions.length > 1) {
          if (supportsImmersiveGlass()) {
            Row({ space: 4 }) {
              this.buildGroupActionButtons()
            }
            .height(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
            .padding({ left: 4, right: 4 })
            .borderRadius(AppMetrics.TOOLBAR_BUTTON_DIAMETER / 2)
            .backgroundColor(Color.Transparent)
            .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark, true))
          } else {
            Row({ space: 4 }) {
              this.buildGroupActionButtons()
            }
            .height(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
            .padding({ left: 4, right: 4 })
            .borderRadius(AppMetrics.TOOLBAR_BUTTON_DIAMETER / 2)
            .backgroundColor(Color.Transparent)
            .backgroundEffect(
              GlassMaterial.gpuEffect(GlassKind.THIN, this.isDark, false),
              { disableSystemAdaptation: true },
            )
            .border({ width: 0.6, color: GlassMaterial.rimColor(this.isDark, false) })
            .shadow(GlassMaterial.shadow(GlassKind.THIN, this.isDark))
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

/**
 * Page 3 (Bottom Floating Liquid Glass Composer + Scroll-to-Bottom Pill + Soft Edge) —
 * 1:1 port of iOS `ChatComposer.swift` & Android `Composer.kt`.
 */
@Component
export struct FloatingChatComposer {
  @Link draftText: string;
  @Prop placeholder: string = "发送消息…";
  @Prop sending: boolean = false;
  @Prop showScrollToBottom: boolean = false;
  @Prop bottomInsetVp: number = 28;
  @Prop keyboardVp: number = 0;
  @Prop isDark: boolean = false;

  onSend: () => void = () => {};
  onScrollToBottom: () => void = () => {};
  onAttachmentPress: () => void = () => {};

  private canSend(): boolean {
    return !this.sending && this.draftText.trim().length > 0;
  }

  private bottomPad(): number {
    return this.keyboardVp > 0 ? this.keyboardVp + 10 : Math.max(14, this.bottomInsetVp);
  }

  @Builder
  private buildComposerInnerRow() {
    Button({ type: ButtonType.Circle, stateEffect: false }) {
      AppSymbol({
        name: "plus",
        iconSize: 19,
        iconColor: AppTheme.secondaryText(this.isDark),
      })
    }
    .width(36)
    .height(36)
    .backgroundColor(Color.Transparent)
    .onClick(() => this.onAttachmentPress())

    TextArea({ text: this.draftText, placeholder: this.placeholder })
      .fontSize(16)
      .fontColor(AppTheme.primaryText(this.isDark))
      .placeholderColor(this.isDark ? "#9E9EA4" : "#76767C")
      .caretColor(AppTheme.primaryText(this.isDark))
      .backgroundColor(Color.Transparent)
      .layoutWeight(1)
      .constraintSize({ minHeight: 36, maxHeight: 128 })
      .padding({ left: 2, right: 4, top: 8, bottom: 8 })
      .onChange((val: string) => {
        this.draftText = val;
      })

    Button({ type: ButtonType.Circle, stateEffect: false }) {
      if (this.sending) {
        LoadingProgress()
          .width(16)
          .height(16)
          .color(AppTheme.primaryControlForeground(this.isDark))
      } else {
        AppSymbol({
          name: "arrow.up",
          iconSize: 18,
          iconColor: this.canSend()
            ? AppTheme.primaryControlForeground(this.isDark)
            : AppTheme.tertiaryText(this.isDark),
        })
      }
    }
    .width(36)
    .height(36)
    .backgroundColor(
      this.canSend() || this.sending
        ? AppTheme.primaryControlBackground(this.isDark)
        : AppTheme.secondaryFill(this.isDark),
    )
    .enabled(this.canSend())
    .onClick(() => {
      if (this.canSend()) {
        this.onSend();
      }
    })
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      SoftEdgeOverlay({
        edge: "bottom",
        totalHeightVp: this.bottomPad() + 86,
        safePlateauRatio: 0.35,
        isDark: this.isDark,
      })

      Column({ space: 10 }) {
        if (this.showScrollToBottom) {
          AppGlassCircleButton({
            iconSymbol: "arrow.down",
            iconSize: 18,
            diameter: 38,
            isDark: this.isDark,
            onPress: () => this.onScrollToBottom(),
          })
        }

        if (supportsImmersiveGlass()) {
          Row({ space: 6 }) {
            this.buildComposerInnerRow()
          }
          .width("100%")
          .padding({ left: 6, right: 6, top: 6, bottom: 6 })
          .borderRadius(26)
          .backgroundColor(Color.Transparent)
          .systemMaterial(GlassMaterial.immersiveFor(GlassKind.COMPOSER, this.isDark, false))
          .alignItems(VerticalAlign.Bottom)
        } else {
          Row({ space: 6 }) {
            this.buildComposerInnerRow()
          }
          .width("100%")
          .padding({ left: 6, right: 6, top: 6, bottom: 6 })
          .borderRadius(26)
          .backgroundColor(Color.Transparent)
          .backgroundEffect(
            GlassMaterial.gpuEffect(GlassKind.COMPOSER, this.isDark, false),
            { disableSystemAdaptation: true },
          )
          .border({ width: 0.6, color: GlassMaterial.rimColor(this.isDark, false) })
          .shadow(GlassMaterial.shadow(GlassKind.COMPOSER, this.isDark))
          .alignItems(VerticalAlign.Bottom)
        }
      }
      .width("100%")
      .padding({ left: 14, right: 14, bottom: this.bottomPad() })
      .alignItems(HorizontalAlign.Center)
    }
    .width("100%")
  }
}
