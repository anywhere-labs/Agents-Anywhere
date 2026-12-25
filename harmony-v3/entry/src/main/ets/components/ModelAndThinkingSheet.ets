import { AppSymbol } from "./AppSymbol";
import { SheetHeader } from "./SheetHeader";
import { AppStore } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GroupedDivider, GroupedNavigationRow, GroupedSection } from "../uikit/InsetGroupedList";
import { PillStopSlider } from "../uikit/PillStopSlider";

export class ModelOptionItem {
  public readonly id: string;
  public readonly label: string;
  public readonly shortLabel: string;
  public readonly subtitle: string;

  public constructor(id: string, label: string, shortLabel: string, subtitle: string) {
    this.id = id;
    this.label = label;
    this.shortLabel = shortLabel;
    this.subtitle = subtitle;
  }
}

export class PermissionOptionItem {
  public readonly id: string;
  public readonly label: string;
  public readonly subtitle: string;
  public readonly symbol: string;
  public readonly warning: boolean;

  public constructor(id: string, label: string, subtitle: string, symbol: string, warning: boolean) {
    this.id = id;
    this.label = label;
    this.subtitle = subtitle;
    this.symbol = symbol;
    this.warning = warning;
  }
}

export const DEFAULT_MODEL_OPTIONS: Array<ModelOptionItem> = [
  new ModelOptionItem("claude-opus-4-6", "Claude Opus 4.6", "Opus 4.6", "最强深度推理与复杂工程任务"),
  new ModelOptionItem("claude-sonnet-4-6", "Claude Sonnet 4.6", "Sonnet 4.6", "均衡速度与代码质量"),
  new ModelOptionItem("gpt-5.4", "GPT-5.4", "GPT-5.4", "通用全栈编码与工具编排"),
  new ModelOptionItem("gemini-3.1-pro", "Gemini 3.1 Pro", "Gemini 3.1", "超长上下文与多模态分析"),
];

export const DEFAULT_EFFORT_LABELS: Array<string> = ["低", "中", "高", "极高"];

export const DEFAULT_PERMISSION_OPTIONS: Array<PermissionOptionItem> = [
  new PermissionOptionItem(
    "default",
    "每次询问",
    "修改文件或运行终端命令前，都会先请你确认。",
    "checkmark.shield",
    false,
  ),
  new PermissionOptionItem(
    "acceptEdits",
    "自动编辑文件",
    "允许直接写入工作区文件；运行命令仍需确认。",
    "shield",
    false,
  ),
  new PermissionOptionItem(
    "plan",
    "仅规划（只读）",
    "只阅读分析与起草方案，不改动任何文件或执行命令。",
    "doc.text",
    false,
  ),
  new PermissionOptionItem(
    "bypassPermissions",
    "完全自主执行",
    "跳过所有权限确认直接读写和执行命令，请仅在可信环境开启。",
    "exclamationmark.shield",
    true,
  ),
];

export function resolveModelOption(id: string): ModelOptionItem {
  for (let i = 0; i < DEFAULT_MODEL_OPTIONS.length; i++) {
    if (DEFAULT_MODEL_OPTIONS[i].id === id) {
      return DEFAULT_MODEL_OPTIONS[i];
    }
  }
  return DEFAULT_MODEL_OPTIONS[0];
}

export function resolvePermissionOption(id: string): PermissionOptionItem {
  for (let i = 0; i < DEFAULT_PERMISSION_OPTIONS.length; i++) {
    if (DEFAULT_PERMISSION_OPTIONS[i].id === id) {
      return DEFAULT_PERMISSION_OPTIONS[i];
    }
  }
  return DEFAULT_PERMISSION_OPTIONS[0];
}

/**
 * 1:1 port of `ios-v3/Conversation/Composer/ModelAndThinkingSheet.swift`:
 * Native `Navigation(NavPathStack)` `.insetGrouped` sheet combining:
 * - Model selector (pushable subpage)
 * - Concentric `PillStopSlider` Thinking Effort selector
 * - Permission Mode selector (pushable subpage)
 * - Context window usage & compact trigger
 */
@Component
export struct ModelAndThinkingSheet {
  @Prop agentLabel: string = "Claude Code";
  @Prop contextUsedK: number = 68;
  @Prop contextLimitK: number = 200;
  @Prop canCompact: boolean = true;
  @Prop isDark: boolean = false;
  @StorageLink("aa_store_rev") storeRev: number = 0;

  onCompactContext: () => void = () => {};
  onDismiss: () => void = () => {};

  private readonly navStack: NavPathStack = new NavPathStack();

  private currentModel(): ModelOptionItem {
    const _r: number = this.storeRev;
    return resolveModelOption(AppStore.getInstance().selectedModelId);
  }

  private currentEffortIdx(): number {
    const _r: number = this.storeRev;
    const idx: number = AppStore.getInstance().selectedEffortIndex;
    return Math.max(0, Math.min(DEFAULT_EFFORT_LABELS.length - 1, idx));
  }

  private currentPermission(): PermissionOptionItem {
    const _r: number = this.storeRev;
    return resolvePermissionOption(AppStore.getInstance().selectedPermissionMode);
  }

  private contextPercent(): number {
    if (this.contextLimitK <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round((this.contextUsedK / this.contextLimitK) * 100)));
  }

  @Builder
  private buildRoot() {
    Column() {
      SheetHeader({
        title: "对话选项",
        isDark: this.isDark,
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 14 }) {
          GroupedSection({ header: this.agentLabel, isDark: this.isDark }) {
            GroupedNavigationRow({
              title: "模型",
              symbol: "sparkles",
              value: this.currentModel().shortLabel,
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "model" });
              },
            })

            GroupedDivider({ isDark: this.isDark })

            Column({ space: 12 }) {
              Row() {
                Row({ space: 12 }) {
                  Column() {
                    AppSymbol({
                      name: "bolt",
                      iconSize: 18,
                      iconColor: AppTheme.mutedForeground(this.isDark),
                    })
                  }
                  .width(22)
                  .alignItems(HorizontalAlign.Center)

                  Text("思考深度")
                    .fontSize(16)
                    .fontColor(AppTheme.primaryText(this.isDark))
                }
                .alignItems(VerticalAlign.Center)

                Blank()

                Text(DEFAULT_EFFORT_LABELS[this.currentEffortIdx()])
                  .fontSize(15)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.secondaryText(this.isDark))
              }
              .width("100%")

              PillStopSlider({
                stopCount: DEFAULT_EFFORT_LABELS.length,
                selectedIndex: this.currentEffortIdx(),
                leadingLabel: "快速",
                trailingLabel: "深度",
                isDark: this.isDark,
                onScrubIndex: (idx: number) => {
                  AppStore.getInstance().selectedEffortIndex = idx;
                  AppStore.getInstance().bump();
                },
                onCommitIndex: (idx: number) => {
                  AppStore.getInstance().selectedEffortIndex = idx;
                  AppStore.getInstance().bump();
                },
              })
            }
            .width("100%")
            .padding({ left: 16, right: 16, top: 14, bottom: 16 })

            GroupedDivider({ isDark: this.isDark })

            Row({ space: 12 }) {
              Column() {
                AppSymbol({
                  name: this.currentPermission().symbol,
                  iconSize: 18,
                  iconColor: this.currentPermission().warning
                    ? AppTheme.STATUS_WARNING
                    : AppTheme.mutedForeground(this.isDark),
                })
              }
              .width(22)
              .alignItems(HorizontalAlign.Center)

              Text("权限")
                .fontSize(16)
                .fontColor(AppTheme.primaryText(this.isDark))
                .flexShrink(0)

              Text(this.currentPermission().label)
                .fontSize(15)
                .fontColor(
                  this.currentPermission().warning
                    ? AppTheme.STATUS_WARNING
                    : AppTheme.secondaryText(this.isDark),
                )
                .textAlign(TextAlign.End)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)

              AppSymbol({
                name: "chevron.right",
                iconSize: 15,
                iconColor: AppTheme.tertiaryText(this.isDark),
              })
            }
            .width("100%")
            .height(50)
            .padding({ left: 16, right: 16 })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.navStack.pushPath({ name: "permission" });
            })
          }

          if (this.contextLimitK > 0) {
            GroupedSection({ header: "上下文窗口", isDark: this.isDark }) {
              Column({ space: 10 }) {
                Row() {
                  Text("已用 " + this.contextPercent().toString() + "%")
                    .fontSize(15)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(
                      this.contextPercent() > 80 ? AppTheme.STATUS_WARNING : AppTheme.primaryText(this.isDark),
                    )
                  Blank()
                  Text(this.contextUsedK.toString() + "k / " + this.contextLimitK.toString() + "k tokens")
                    .fontSize(13)
                    .fontColor(AppTheme.secondaryText(this.isDark))
                }
                .width("100%")

                Progress({ value: this.contextPercent(), total: 100, type: ProgressType.Linear })
                  .width("100%")
                  .height(6)
                  .color(
                    this.contextPercent() > 80
                      ? AppTheme.STATUS_WARNING
                      : AppTheme.primaryControlBackground(this.isDark),
                  )
                  .backgroundColor(this.isDark ? "#262629" : "#E5E5EA")
              }
              .width("100%")
              .padding({ left: 16, right: 16, top: 14, bottom: 14 })

              if (this.canCompact) {
                GroupedDivider({ indentVp: 16, isDark: this.isDark })
                GroupedNavigationRow({
                  title: "压缩当前上下文",
                  symbol: "shrink",
                  trailingSymbol: "",
                  isDark: this.isDark,
                  onPress: () => {
                    this.onCompactContext();
                    this.onDismiss();
                  },
                })
              }
            }
          }
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 6, bottom: 32 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildModelListDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "模型",
          showBack: true,
          isDark: this.isDark,
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark }) {
              ForEach(
                DEFAULT_MODEL_OPTIONS,
                (opt: ModelOptionItem, idx: number) => {
                  Column() {
                    if (idx > 0) {
                      GroupedDivider({ indentVp: 16, isDark: this.isDark })
                    }
                    Row({ space: 12 }) {
                      Column({ space: 2 }) {
                        Text(opt.label)
                          .fontSize(16)
                          .fontWeight(
                            this.currentModel().id === opt.id ? FontWeight.Medium : FontWeight.Regular,
                          )
                          .fontColor(AppTheme.primaryText(this.isDark))
                        Text(opt.subtitle)
                          .fontSize(12)
                          .fontColor(AppTheme.secondaryText(this.isDark))
                      }
                      .layoutWeight(1)
                      .alignItems(HorizontalAlign.Start)

                      if (this.currentModel().id === opt.id) {
                        AppSymbol({
                          name: "checkmark",
                          iconSize: 17,
                          iconColor: AppTheme.primaryText(this.isDark),
                        })
                      }
                    }
                    .width("100%")
                    .padding({ left: 16, right: 16, top: 12, bottom: 12 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      AppStore.getInstance().selectedModelId = opt.id;
                      AppStore.getInstance().bump();
                      this.navStack.pop();
                    })
                  }
                },
                (opt: ModelOptionItem) => opt.id,
              )
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildPermissionListDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: this.agentLabel + " 可以做什么",
          showBack: true,
          isDark: this.isDark,
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark }) {
              ForEach(
                DEFAULT_PERMISSION_OPTIONS,
                (opt: PermissionOptionItem, idx: number) => {
                  Column() {
                    if (idx > 0) {
                      GroupedDivider({ indentVp: 50, isDark: this.isDark })
                    }
                    Row({ space: 12 }) {
                      Column() {
                        AppSymbol({
                          name: opt.symbol,
                          iconSize: 18,
                          iconColor: opt.warning
                            ? AppTheme.STATUS_WARNING
                            : AppTheme.mutedForeground(this.isDark),
                        })
                      }
                      .width(22)
                      .alignItems(HorizontalAlign.Center)

                      Column({ space: 2 }) {
                        Text(opt.label)
                          .fontSize(16)
                          .fontWeight(
                            this.currentPermission().id === opt.id ? FontWeight.Medium : FontWeight.Regular,
                          )
                          .fontColor(opt.warning ? AppTheme.STATUS_WARNING : AppTheme.primaryText(this.isDark))
                        Text(opt.subtitle)
                          .fontSize(12)
                          .lineHeight(17)
                          .fontColor(AppTheme.secondaryText(this.isDark))
                      }
                      .layoutWeight(1)
                      .alignItems(HorizontalAlign.Start)

                      if (this.currentPermission().id === opt.id) {
                        AppSymbol({
                          name: "checkmark",
                          iconSize: 17,
                          iconColor: AppTheme.primaryText(this.isDark),
                        })
                      }
                    }
                    .width("100%")
                    .padding({ left: 16, right: 16, top: 12, bottom: 12 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      AppStore.getInstance().selectedPermissionMode = opt.id;
                      AppStore.getInstance().bump();
                      this.navStack.pop();
                    })
                  }
                },
                (opt: PermissionOptionItem) => opt.id,
              )
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildDest(name: string) {
    if (name === "model") {
      this.buildModelListDest()
    } else {
      this.buildPermissionListDest()
    }
  }

  build() {
    Navigation(this.navStack) {
      this.buildRoot()
    }
    .hideTitleBar(true)
    .hideToolBar(true)
    .mode(NavigationMode.Stack)
    .navDestination(this.buildDest)
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }
}
