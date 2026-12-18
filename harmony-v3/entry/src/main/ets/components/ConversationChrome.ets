import { NativeBarAction } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppSymbol } from "./AppSymbol";
import { AppTheme } from "../theme/AppTheme";

/**
 * Page 3 (Top Floating Liquid Glass NavBar) — 1:1 port of iOS `EmbeddedWebPageViewController.floatingNavBar`:
 * - Leading `[☰]` Liquid Glass circular trigger (hidden on wide split-pane)
 * - Leading-aligned page title + subtitle (or `AAWordmark(22)` on NewSession)
 * - Trailing dynamic `chrome.actions` glass circular buttons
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
      return "share";
    }
    if (symbol.includes("gear") || symbol.includes("slider")) {
      return "gear";
    }
    return "more";
  }

  build() {
    Row({ space: 10 }) {
      if (this.showMenuButton) {
        Button({ type: ButtonType.Circle }) {
          AppSymbol({
            name: "sidebar",
            iconSize: 18,
            iconColor: AppTheme.primaryText(this.isDark),
          })
        }
        .width(40)
        .height(40)
        .backgroundColor(AppTheme.glassSurface(this.isDark))
        .backgroundBlurStyle(BlurStyle.Thin)
        .border({ width: 0.8, color: AppTheme.glassBorder(this.isDark) })
        .shadow({ radius: 10, color: this.isDark ? "#28000000" : "#12000000", offsetX: 0, offsetY: 2 })
        .onClick(() => this.onToggleSidebar())
      }

      if (this.showWordmark) {
        AAWordmark({ wordSize: 24, isDark: this.isDark })
          .layoutWeight(1)
      } else {
        Column({ space: 1 }) {
          Text(this.title.length > 0 ? this.title : "Agents Anywhere")
            .fontSize(16)
            .fontWeight(600)
            .fontColor(AppTheme.primaryText(this.isDark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width("100%")
          if (this.subtitle.length > 0) {
            Text(this.subtitle)
              .fontSize(11)
              .fontColor(AppTheme.secondaryText(this.isDark))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width("100%")
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
      }

      if (this.actions.length > 0) {
        Row({ space: 8 }) {
          ForEach(
            this.actions,
            (act: NativeBarAction) => {
              Button({ type: ButtonType.Circle }) {
                AppSymbol({
                  name: this.symbolName(act.symbol),
                  iconSize: 17,
                  iconColor: act.destructive ? AppTheme.danger(this.isDark) : AppTheme.primaryText(this.isDark),
                })
              }
              .width(38)
              .height(38)
              .backgroundColor(AppTheme.glassSurface(this.isDark))
              .backgroundBlurStyle(BlurStyle.Thin)
              .border({ width: 0.8, color: AppTheme.glassBorder(this.isDark) })
              .enabled(!act.disabled)
              .opacity(act.disabled ? 0.4 : 1.0)
              .onClick(() => this.onTriggerAction(act.id))
            },
            (act: NativeBarAction) => act.id,
          )
        }
      }
    }
    .width("100%")
    .padding({ left: 16, right: 16, top: this.topInsetVp + 6, bottom: 8 })
    .alignItems(VerticalAlign.Center)
  }
}

/**
 * Page 3 (Bottom Floating Liquid Glass Composer + Scroll-to-Bottom Pill) — 1:1 port of iOS `ChatComposer`.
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

  private canSend(): boolean {
    return !this.sending && this.draftText.trim().length > 0;
  }

  build() {
    Column({ space: 10 }) {
      if (this.showScrollToBottom) {
        Button({ type: ButtonType.Circle }) {
          AppSymbol({
            name: "arrow.down",
            iconSize: 17,
            iconColor: AppTheme.primaryText(this.isDark),
          })
        }
        .width(36)
        .height(36)
        .backgroundColor(AppTheme.glassSurface(this.isDark))
        .backgroundBlurStyle(BlurStyle.Thin)
        .border({ width: 0.8, color: AppTheme.glassBorder(this.isDark) })
        .shadow({ radius: 10, color: "#1A000000", offsetX: 0, offsetY: 3 })
        .onClick(() => this.onScrollToBottom())
      }

      Row({ space: 8 }) {
        TextArea({ text: this.draftText, placeholder: this.placeholder })
          .fontSize(15)
          .fontColor(AppTheme.primaryText(this.isDark))
          .placeholderColor(AppTheme.secondaryText(this.isDark))
          .caretColor(AppTheme.primaryText(this.isDark))
          .backgroundColor(Color.Transparent)
          .layoutWeight(1)
          .constraintSize({ minHeight: 38, maxHeight: 120 })
          .padding({ left: 10, right: 6, top: 8, bottom: 8 })
          .onChange((val: string) => {
            this.draftText = val;
          })

        Button({ type: ButtonType.Circle }) {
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
              iconWeight: FontWeight.Bold,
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
      .width("100%")
      .padding({ left: 8, right: 8, top: 6, bottom: 6 })
      .borderRadius(26)
      .backgroundColor(AppTheme.glassSurface(this.isDark))
      .backgroundBlurStyle(BlurStyle.Thin)
      .border({ width: 0.8, color: AppTheme.glassBorder(this.isDark) })
      .shadow({ radius: 16, color: this.isDark ? "#33000000" : "#14000000", offsetX: 0, offsetY: 4 })
      .alignItems(VerticalAlign.Bottom)
    }
    .width("100%")
    .padding({
      left: 14,
      right: 14,
      bottom: this.keyboardVp > 0 ? this.keyboardVp + 10 : Math.max(14, this.bottomInsetVp),
    })
    .alignItems(HorizontalAlign.Center)
  }
}
