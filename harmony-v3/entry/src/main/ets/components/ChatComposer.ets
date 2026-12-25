import { vibrator } from "@kit.SensorServiceKit";
import { AppSymbol } from "./AppSymbol";
import { buildDefaultSelectionGroups, ModelAndThinkingSheet } from "./ModelAndThinkingSheet";
import { ChatSelectionChoice, ChatSelectionGroup } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GlassCapsule } from "../uikit/GlassButtons";
import { GlassKind, STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import { GlassTextureLayer } from "../uikit/GlassTextureLayer";
import { LiquidGlassCircleFrame, LiquidGlassContainer } from "../uikit/LiquidGlassSurface";

class SlashCommandItem {
  public readonly name: string;
  public readonly desc: string;
  public readonly symbol: string;

  public constructor(name: string, desc: string, symbol: string) {
    this.name = name;
    this.desc = desc;
    this.symbol = symbol;
  }
}

const SLASH_COMMANDS: Array<SlashCommandItem> = [
  new SlashCommandItem("/plan", "进入只读规划模式，先起草修改方案", "doc.text"),
  new SlashCommandItem("/compact", "压缩早期对话上下文，释放 token 空间", "shrink"),
  new SlashCommandItem("/review", "审查当前工作区的未提交改动", "checkmark.shield"),
  new SlashCommandItem("/clear", "开启全新一轮上下文", "sparkles"),
];

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Conversation/Composer/ChatComposer.swift` ("Plan B"):
 * - **Resting (unfocused & empty)**: Standalone `48vp` circular Liquid Glass `[+]` insert Menu button + `9vp` gap +
 *   compact `48vp` single-row Liquid Glass capsule pill (`@ 上下文, / 指令`, compact permission shield, `ContextRing`,
 *   pure-circle `34vp` Send `[↑]` / Stop `[■]`).
 * - **Expanded (focused or non-empty)**: Smooth `260ms` morph into a unified 2-row Liquid Glass card (`r = 24vp`)
 *   where `[+]` glides into the bottom-left `34vp` slot, revealing the concentric shared-arc
 *   `[ (🛡️) Model · Thinking ⌄ ]` pill, `ContextRing` menu, `/` slash-command popover, and `ModelAndThinkingSheet`.
 */
@Component
export struct ChatComposer {
  @Link draftText: string;
  @Prop placeholder: string = "询问 Claude Code…";
  @Prop agentLabel: string = "Claude Code";
  @Prop sending: boolean = false;
  @Prop streaming: boolean = false;
  @Prop showScrollToBottom: boolean = false;
  @Prop showContextRing: boolean = true;
  @Prop contextUsedK: number = 68;
  @Prop contextLimitK: number = 200;
  @Prop bottomInsetVp: number = 28;
  @Prop keyboardVp: number = 0;
  @Prop isDark: boolean = false;
  @Prop backdropSlot: string = "";
  @Prop surfaceLayerId: string = "";
  @Prop selectionGroups: Array<ChatSelectionGroup> = [];
  @Prop allowDefaultSelectionFallback: boolean = false;
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) customLiquidGlass: boolean = true;

  onSend: () => void = () => {};
  onStop: () => void = () => {};
  onScrollToBottom: () => void = () => {};
  onCompactContext: () => void = () => {};
  onAttachmentAction: (kind: string) => void = () => {};
  onSelectOption: (groupId: string, value: string) => void = () => {};

  @State private editorFocused: boolean = false;
  @State private showInsertMenu: boolean = false;
  @State private showOptionsSheet: boolean = false;

  // Exact `ChatControlMetrics.swift` tokens
  private readonly DIAMETER: number = 48;
  private readonly SPLIT_GAP: number = 9;
  private readonly CORNER_RADIUS: number = 24;
  private readonly TOOLBAR_ROW_H: number = 34;
  private readonly ACTION_CIRCLE_D: number = 34;
  private readonly EXPANDED_SIDE_INSET: number = 10;
  private readonly EXPANDED_BOTTOM_INSET: number = 10;

  private isExpanded(): boolean {
    return this.editorFocused || this.draftText.length > 0;
  }

  private canSend(): boolean {
    return !this.sending && this.draftText.trim().length > 0;
  }

  private bottomPad(): number {
    return this.keyboardVp > 0 ? this.keyboardVp + 10 : Math.max(12, this.bottomInsetVp) + 12;
  }

  private bottomLayerId(): string {
    if (this.surfaceLayerId.length > 0) {
      return this.surfaceLayerId;
    }
    return this.backdropSlot.length > 0 ? (this.backdropSlot + "_bottom") : "";
  }

  /**
   * Compact fixed-height transparent XComponent(TEXTURE) surface covering Composer +
   * Scroll-to-Bottom + Slash Popover + shadows (lifted cleanly above the system keyboard via margin
   * so we never shade pixels hidden behind the keyboard or reallocate EGLSurface during 240ms morph!).
   */
  private bottomLayerHeightVp(): number {
    const safeBase: number = this.keyboardVp > 0 ? 12 : Math.max(12, this.bottomInsetVp);
    return safeBase + 250;
  }

  private effectiveSelectionGroups(): Array<ChatSelectionGroup> {
    if (this.selectionGroups.length > 0) {
      return this.selectionGroups;
    }
    if (this.allowDefaultSelectionFallback) {
      return buildDefaultSelectionGroups();
    }
    return new Array<ChatSelectionGroup>();
  }

  private findSelectionGroup(roles: Array<string>, ids: Array<string>): ChatSelectionGroup | null {
    const groups: Array<ChatSelectionGroup> = this.effectiveSelectionGroups();
    for (let r = 0; r < roles.length; r++) {
      for (let i = 0; i < groups.length; i++) {
        if (groups[i].role === roles[r]) {
          return groups[i];
        }
      }
    }
    for (let d = 0; d < ids.length; d++) {
      for (let i = 0; i < groups.length; i++) {
        if (groups[i].id === ids[d]) {
          return groups[i];
        }
      }
    }
    return null;
  }

  private modelLabel(): string {
    const group: ChatSelectionGroup | null = this.findSelectionGroup(["model"], ["model"]);
    if (group === null) {
      return "";
    }
    const cur: ChatSelectionChoice | null = group.currentChoice();
    return cur === null ? "" : cur.shortLabel;
  }

  private effortLabel(): string {
    const group: ChatSelectionGroup | null =
      this.findSelectionGroup(["thought_level", "effort", "reasoning"], ["effort", "reasoning_effort", "thought_level", "thinking"]);
    if (group === null) {
      return "";
    }
    const cur: ChatSelectionChoice | null = group.currentChoice();
    return cur === null ? "" : cur.shortLabel;
  }

  private modeChoice(): ChatSelectionChoice | null {
    const group: ChatSelectionGroup | null = this.findSelectionGroup(["permission", "mode"], ["permission", "mode"]);
    if (group === null) {
      return null;
    }
    return group.currentChoice();
  }

  private permissionSymbol(): string {
    const group: ChatSelectionGroup | null = this.findSelectionGroup(["permission", "mode"], ["permission", "mode"]);
    if (group === null) {
      return "checkmark.shield";
    }
    const value: string = group.current;
    if (value.indexOf("bypass") >= 0 || value.indexOf("full") >= 0 || value.indexOf("yolo") >= 0) {
      return "exclamationmark.shield";
    }
    if (value.indexOf("plan") >= 0 || value.indexOf("read") >= 0) {
      return "doc.text";
    }
    if (value.indexOf("accept") >= 0 || value.indexOf("auto") >= 0 || value.indexOf("edit") >= 0) {
      return "shield";
    }
    return "checkmark.shield";
  }

  private permissionWarning(): boolean {
    const cur: ChatSelectionChoice | null = this.modeChoice();
    return cur !== null && cur.warning;
  }

  private contextPercent(): number {
    if (this.contextLimitK <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round((this.contextUsedK / this.contextLimitK) * 100)));
  }

  private chipFill(): string {
    return this.isDark ? "#14FFFFFF" : "#0C000000";
  }

  private matchingSlashCommands(): Array<SlashCommandItem> {
    if (!this.isExpanded()) {
      return [];
    }
    const trimmed: string = this.draftText.trimStart();
    if (!trimmed.startsWith("/") || trimmed.includes(" ")) {
      return [];
    }
    const q: string = trimmed.toLowerCase();
    const out: Array<SlashCommandItem> = [];
    for (let i = 0; i < SLASH_COMMANDS.length; i++) {
      if (SLASH_COMMANDS[i].name.startsWith(q)) {
        out.push(SLASH_COMMANDS[i]);
      }
    }
    return out;
  }

  private lightHaptic(): void {
    try {
      vibrator.startVibration({ type: "time", duration: 8 }, { id: 0, usage: "touch" });
    } catch (_e) {
      // Ignore on emulator without vibrator
    }
  }

  private dispatchInsertMenu(kind: number): void {
    if (kind === 0) {
      this.onAttachmentAction("camera");
    } else if (kind === 1) {
      this.onAttachmentAction("photos");
    } else if (kind === 2) {
      this.onAttachmentAction("files");
    } else if (kind === 3) {
      this.onAttachmentAction("deviceFile");
    } else if (kind === 4) {
      this.draftText = this.draftText + (this.draftText.length > 0 && !this.draftText.endsWith(" ") ? " @" : "@");
    } else if (kind === 5) {
      if (!this.draftText.trimStart().startsWith("/")) {
        this.draftText = "/";
      }
    }
  }

  @Builder
  private insertMenuItem(label: string, kind: number) {
    Row() {
      Text(label)
        .fontSize(16)
        .fontColor(AppTheme.primaryText(this.isDark))
        .layoutWeight(1)
    }
    .width("100%")
    .height(48)
    .padding({ left: 18, right: 18 })
    .onClick(() => {
      this.lightHaptic();
      this.dispatchInsertMenu(kind);
      this.showInsertMenu = false;
    })
  }

  @Builder
  private buildInsertPanel() {
    Column() {
      this.insertMenuItem("拍照", 0)
      this.insertMenuItem("照片图库", 1)
      this.insertMenuItem("本地文件", 2)
      this.insertMenuItem("引用设备文件", 3)
      this.insertMenuItem("@ 引用资源", 4)
      this.insertMenuItem("/ 斜杠命令", 5)
    }
    .width(224)
    .padding({ top: 8, bottom: 8 })
    .borderRadius(18)
    .backgroundColor(this.isDark ? "#1F1F22" : "#FFFFFF")
    .shadow({ radius: 24, color: "#33000000", offsetX: 0, offsetY: 8 })
  }

  @Builder
  private buildContextMenu() {
    Menu() {
      MenuItem({
        content:
          "已用 " +
          this.contextPercent().toString() +
          "% · " +
          this.contextUsedK.toString() +
          "k / " +
          this.contextLimitK.toString() +
          "k",
      })
        .enabled(false)
      MenuItem({ content: "对话选项与模型" })
        .onClick(() => {
          this.showOptionsSheet = true;
        })
      MenuItem({ content: "压缩上下文" })
        .onClick(() => {
          this.lightHaptic();
          this.onCompactContext();
        })
    }
  }

  @Builder
  private buildContextRingIcon() {
    Progress({ value: this.contextPercent(), total: 100, type: ProgressType.Ring })
      .width(16)
      .height(16)
      .style({ strokeWidth: 1.8 })
      .color(
        this.contextPercent() > 80
          ? AppTheme.STATUS_WARNING
          : AppTheme.primaryText(this.isDark),
      )
      .backgroundColor(this.isDark ? "#40FFFFFF" : "#30000000")
  }

  /**
   * Concentric shared-arc `[ (🛡️) Model · Effort ⌄ ]` pill matching `ChatComposer.swift:478`.
   */
  @Builder
  private buildCombinedPermissionModelPill() {
    Row({ space: 0 }) {
      // Flush left 34×34 circular permission shield badge
      Column() {
        AppSymbol({
          name: this.permissionSymbol(),
          iconSize: 16,
          iconColor: this.permissionWarning()
            ? AppTheme.STATUS_WARNING
            : AppTheme.primaryText(this.isDark),
        })
      }
      .width(34)
      .height(34)
      .borderRadius(17)
      .backgroundColor(
        this.permissionWarning()
          ? (this.isDark ? "#2EFF9500" : "#1DFF9500")
          : (this.isDark ? "#17FFFFFF" : "#E0FFFFFF"),
      )
      .justifyContent(FlexAlign.Center)
      .alignItems(HorizontalAlign.Center)

      // Model + Effort + Chevron
      Row({ space: 5 }) {
        if (this.modelLabel().length > 0) {
          Text(this.modelLabel())
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(AppTheme.primaryText(this.isDark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .constraintSize({ maxWidth: 112 })
        }
        if (this.effortLabel().length > 0) {
          Text(this.effortLabel())
            .fontSize(14)
            .fontColor(AppTheme.secondaryText(this.isDark))
            .maxLines(1)
        }
        if (this.modelLabel().length === 0 && this.effortLabel().length === 0) {
          Text(this.agentLabel)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(AppTheme.primaryText(this.isDark))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .constraintSize({ maxWidth: 112 })
        }
        AppSymbol({
          name: "chevron.down",
          iconSize: 12,
          iconColor: AppTheme.secondaryText(this.isDark),
        })
      }
      .height(34)
      .padding({ left: 9, right: 11 })
      .alignItems(VerticalAlign.Center)
    }
    .height(34)
    .borderRadius(17)
    .backgroundColor(this.chipFill())
    .clip(true)
    .onClick(() => {
      this.lightHaptic();
      this.showOptionsSheet = true;
    })
  }

  /**
   * Pure-circle trailing action cluster (`[🛡️][◔][↑]` when collapsed; `[↑]` or `[■]` when expanded).
   */
  @Builder
  private buildTrailingActionCluster() {
    Row({ space: this.isExpanded() ? 0 : 4 }) {
      if (!this.isExpanded()) {
        // Collapsed permission shield indicator
        Column() {
          AppSymbol({
            name: this.permissionSymbol(),
            iconSize: 17,
            iconColor: this.permissionWarning()
              ? AppTheme.STATUS_WARNING
              : AppTheme.secondaryText(this.isDark),
          })
        }
        .width(30)
        .height(34)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .onClick(() => {
          this.lightHaptic();
          this.showOptionsSheet = true;
        })

        if (this.showContextRing && this.contextLimitK > 0) {
          Column() {
            this.buildContextRingIcon()
          }
          .width(28)
          .height(34)
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)
          .onClick(() => {
            this.lightHaptic();
            this.showOptionsSheet = true;
          })
        }
      }

      if (this.streaming && !this.canSend()) {
        Button({ type: ButtonType.Circle, stateEffect: false }) {
          Row()
            .width(11)
            .height(11)
            .borderRadius(2.5)
            .backgroundColor(AppTheme.primaryControlForeground(this.isDark))
        }
        .width(this.ACTION_CIRCLE_D)
        .height(this.ACTION_CIRCLE_D)
        .backgroundColor(AppTheme.primaryControlBackground(this.isDark))
        .onClick(() => {
          this.lightHaptic();
          this.onStop();
        })
      } else {
        Button({ type: ButtonType.Circle, stateEffect: false }) {
          if (this.sending) {
            LoadingProgress()
              .width(15)
              .height(15)
              .color(AppTheme.primaryControlForeground(this.isDark))
          } else {
            AppSymbol({
              name: "arrow.up",
              iconSize: 18,
              iconColor: AppTheme.primaryControlForeground(this.isDark),
            })
          }
        }
        .width(this.ACTION_CIRCLE_D)
        .height(this.ACTION_CIRCLE_D)
        .backgroundColor(AppTheme.primaryControlBackground(this.isDark))
        .opacity(this.canSend() || this.sending ? 1.0 : 0.34)
        .enabled(this.canSend())
        .onClick(() => {
          if (this.canSend()) {
            this.lightHaptic();
            this.onSend();
          }
        })
      }
    }
    .height(this.ACTION_CIRCLE_D)
    .alignItems(VerticalAlign.Center)
  }

  /**
   * Inner content of the morphing Liquid Glass capsule/card (Row 1 persistent TextArea + Row 2 toolbar).
   */
  @Builder
  private buildCardInner() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      Column({ space: 0 }) {
        // Row 1: Persistent `TextArea` (never unmounts across collapse <-> expand morph!)
        TextArea({ text: this.draftText, placeholder: this.placeholder })
          .fontSize(16)
          .fontColor(AppTheme.primaryText(this.isDark))
          .placeholderColor(this.isDark ? "#9E9EA4" : "#76767C")
          .caretColor(AppTheme.primaryText(this.isDark))
          .backgroundColor(Color.Transparent)
          .width("100%")
          .constraintSize({
            minHeight: this.isExpanded() ? 42 : this.DIAMETER,
            maxHeight: 140,
          })
          .padding({
            left: 16,
            right: this.isExpanded() ? 16 : (this.showContextRing ? 110 : 80),
            top: this.isExpanded() ? 14 : 13,
            bottom: this.isExpanded() ? 10 : 12,
          })
          .onFocus(() => {
            this.editorFocused = true;
          })
          .onBlur(() => {
            this.editorFocused = false;
          })
          .onChange((val: string) => {
            this.draftText = val;
          })

        // Row 2: Expanded bottom toolbar (`+` reserved slot + concentric `[ (🛡️) Model · Effort ⌄ ]` + `ContextRing`)
        Row({ space: 8 }) {
          // Reserve exact 34vp width for the gliding `+` button overlaid on BottomStart
          Row()
            .width(34)
            .height(this.TOOLBAR_ROW_H)
            .hitTestBehavior(HitTestMode.None)

          this.buildCombinedPermissionModelPill()

          Blank()

          if (this.showContextRing && this.contextLimitK > 0) {
            Column() {
              this.buildContextRingIcon()
            }
            .width(30)
            .height(this.TOOLBAR_ROW_H)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .bindMenu(this.buildContextMenu())
          }

          // Reserve exact room for bottom-right Send/Stop circle
          Row()
            .width(this.ACTION_CIRCLE_D)
            .height(this.TOOLBAR_ROW_H)
            .hitTestBehavior(HitTestMode.None)
        }
        .width("100%")
        .height(this.isExpanded() ? (this.TOOLBAR_ROW_H + this.EXPANDED_BOTTOM_INSET) : 0)
        .padding({
          left: this.EXPANDED_SIDE_INSET,
          right: this.EXPANDED_SIDE_INSET,
          bottom: this.isExpanded() ? this.EXPANDED_BOTTOM_INSET : 0,
        })
        .opacity(this.isExpanded() ? 1 : 0)
        .clip(true)
        .hitTestBehavior(this.isExpanded() ? HitTestMode.Default : HitTestMode.None)
        .alignItems(VerticalAlign.Center)
        .animation({ duration: 240, curve: Curve.FastOutSlowIn })
      }
      .width("100%")
      .constraintSize({ minHeight: this.DIAMETER })

      // Bottom-trailing action cluster (glides seamlessly from 7vp pill inset -> 10vp card inset)
      Column() {
        this.buildTrailingActionCluster()
      }
      .padding({
        right: this.isExpanded() ? this.EXPANDED_SIDE_INSET : 7,
        bottom: this.isExpanded() ? this.EXPANDED_BOTTOM_INSET : 7,
      })
      .animation({ duration: 240, curve: Curve.FastOutSlowIn })
    }
    .width("100%")
  }

  /**
   * Floating `/` Slash Command Liquid Glass Popover above the composer card.
   */
  @Builder
  private buildSlashPopover() {
    LiquidGlassContainer({
      kind: GlassKind.COMPOSER,
      cornerRadiusVp: 20,
      isDark: this.isDark,
      interactive: false,
      fillWidth: true,
      backdropSlot: this.backdropSlot,
      surfaceLayerId: this.bottomLayerId(),
    }) {
      Column({ space: 2 }) {
        ForEach(
          this.matchingSlashCommands(),
          (cmd: SlashCommandItem) => {
            Row({ space: 10 }) {
              AppSymbol({
                name: cmd.symbol,
                iconSize: 16,
                iconColor: AppTheme.secondaryText(this.isDark),
              })
              Column({ space: 1 }) {
                Text(cmd.name)
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.primaryText(this.isDark))
                Text(cmd.desc)
                  .fontSize(12)
                  .fontColor(AppTheme.secondaryText(this.isDark))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width("100%")
            .padding({ left: 14, right: 14, top: 10, bottom: 10 })
            .borderRadius(14)
            .onClick(() => {
              this.lightHaptic();
              if (cmd.name === "/compact") {
                this.draftText = "";
                this.onCompactContext();
              } else {
                this.draftText = cmd.name + " ";
              }
            })
          },
          (cmd: SlashCommandItem) => cmd.name,
        )
      }
      .width("100%")
      .padding(6)
    }
  }

  @Builder
  private buildOptionsSheetContent() {
    ModelAndThinkingSheet({
      agentLabel: this.agentLabel,
      contextUsedK: this.contextUsedK,
      contextLimitK: this.contextLimitK,
      canCompact: this.showContextRing,
      isDark: this.isDark,
      selections: this.selectionGroups,
      allowDefaultFallback: this.allowDefaultSelectionFallback,
      onSelectOption: (groupId: string, value: string) => {
        this.onSelectOption(groupId, value);
      },
      onCompactContext: () => {
        this.onCompactContext();
      },
      onDismiss: () => {
        this.showOptionsSheet = false;
      },
    })
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      // Mount own local layer only if parent didn't supply a unified shared layer
      if (this.customLiquidGlass && this.backdropSlot.length > 0 && this.surfaceLayerId.length === 0) {
        GlassTextureLayer({
          slotId: this.backdropSlot,
          layerId: this.bottomLayerId(),
          layerHeightVp: this.bottomLayerHeightVp(),
        })
          .margin({ bottom: this.keyboardVp })
      }

      // 1:1 iOS (`WebViewPool.swift:233` `bottomEdgeEffect.isHidden = true`) & Android (`ConversationScreen.kt`):
      // No bottom SoftEdge haze — scrolling content stays crisp right up to and behind the floating Composer glass.
      Column({ space: 8 }) {
        // Floating Scroll-to-Bottom Liquid Glass Pill (1:1 iOS `TodoDockPill.swift`)
        if (this.showScrollToBottom) {
          GlassCapsule({
            isDark: this.isDark,
            minHeightVp: 36,
            horizontalPadVp: 14,
            interactive: true,
            backdropSlot: this.backdropSlot,
            surfaceLayerId: this.bottomLayerId(),
          }) {
            Row({ space: 5 }) {
              AppSymbol({
                name: "arrow.down",
                iconSize: 15,
                iconColor: AppTheme.primaryText(this.isDark),
              })
              Text("到底部")
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(AppTheme.primaryText(this.isDark))
            }
            .onClick(() => {
              this.lightHaptic();
              this.onScrollToBottom();
            })
          }
        }

        // Slash Command Popover
        if (this.matchingSlashCommands().length > 0) {
          this.buildSlashPopover()
        }

        // Main Plan B Split-Capsule <-> Unified-Card Row
        Stack({ alignContent: Alignment.BottomStart }) {
          // 1. Main Liquid Glass Capsule / Card (glides leading margin 57vp -> 0vp on expand!)
          Column() {
            LiquidGlassContainer({
              kind: GlassKind.COMPOSER,
              cornerRadiusVp: this.CORNER_RADIUS,
              isDark: this.isDark,
              interactive: false,
              fillWidth: true,
              backdropSlot: this.backdropSlot,
              surfaceLayerId: this.bottomLayerId(),
            }) {
              this.buildCardInner()
            }
          }
          .width("100%")
          .padding({ left: this.isExpanded() ? 0 : (this.DIAMETER + this.SPLIT_GAP) })
          .animation({ duration: 240, curve: Curve.FastOutSlowIn })

          // 2. Single persistent `[+]` insert Menu button:
          //    - Collapsed: standalone `48×48` interactive Liquid Glass circle
          //    - Expanded: `34×34` subtle circle inside bottom-left toolbar slot (no double glass!)
          if (this.isExpanded()) {
            Button({ type: ButtonType.Circle, stateEffect: false }) {
              AppSymbol({
                name: "plus",
                iconSize: 18,
                iconColor: AppTheme.primaryText(this.isDark),
              })
            }
            .width(34)
            .height(34)
            .backgroundColor(this.chipFill())
            .focusable(false)
            .focusOnTouch(false)
            .margin({ left: this.EXPANDED_SIDE_INSET, bottom: this.EXPANDED_BOTTOM_INSET })
            .onClick(() => {
              this.showInsertMenu = !this.showInsertMenu;
            })
            .bindPopup(this.showInsertMenu, {
              builder: this.buildInsertPanel,
              placement: Placement.Top,
              focusable: false,
              autoCancel: true,
              onStateChange: (event) => {
                if (!event.isVisible) {
                  this.showInsertMenu = false;
                }
              },
            })
            .animation({ duration: 240, curve: Curve.FastOutSlowIn })
          } else {
            Column() {
              LiquidGlassCircleFrame({
                diameter: this.DIAMETER,
                isDark: this.isDark,
                emitClick: false,
                passThrough: true,
                backdropSlot: this.backdropSlot,
                surfaceLayerId: this.bottomLayerId(),
              }) {
                AppSymbol({
                  name: "plus",
                  iconSize: 21,
                  iconColor: AppTheme.primaryText(this.isDark),
                })
              }
            }
            .width(this.DIAMETER)
            .height(this.DIAMETER)
            .onClick(() => {
              this.showInsertMenu = !this.showInsertMenu;
            })
            .bindPopup(this.showInsertMenu, {
              builder: this.buildInsertPanel,
              placement: Placement.Top,
              focusable: false,
              autoCancel: true,
              onStateChange: (event) => {
                if (!event.isVisible) {
                  this.showInsertMenu = false;
                }
              },
            })
          }
        }
        .width("100%")
        .hitTestBehavior(HitTestMode.Transparent)
      }
      .width("100%")
      .padding({ left: 14, right: 14, bottom: this.bottomPad() })
      .alignItems(HorizontalAlign.Center)
      .hitTestBehavior(HitTestMode.Transparent)
    }
    .width("100%")
    .hitTestBehavior(HitTestMode.Transparent)
    .bindSheet($$this.showOptionsSheet, this.buildOptionsSheetContent(), {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      showClose: false,
      radius: {
        topLeft: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
        topRight: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
      },
      maskColor: this.isDark ? "#B0000000" : "#44000000",
      blurStyle: BlurStyle.NONE,
      backgroundColor: AppTheme.groupedCanvas(this.isDark),
      onDisappear: () => {
        this.showOptionsSheet = false;
      },
    })
  }
}
