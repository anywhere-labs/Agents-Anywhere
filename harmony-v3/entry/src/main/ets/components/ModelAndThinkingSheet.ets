import { AppSymbol } from "./AppSymbol";
import { SheetHeader } from "./SheetHeader";
import {
  AppStore,
  ChatSelectionChoice,
  ChatSelectionGroup,
} from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { GroupedDivider, GroupedNavigationRow, GroupedSection } from "../uikit/InsetGroupedList";
import { PillStopSlider } from "../uikit/PillStopSlider";

class ChoiceSection {
  public readonly name: string;
  public readonly items: Array<ChatSelectionChoice>;

  public constructor(name: string, items: Array<ChatSelectionChoice>) {
    this.name = name;
    this.items = items;
  }
}

/** Groups consecutive choices that share a provider `group`, matching web `config-pickers`. */
function groupChoices(choices: Array<ChatSelectionChoice>): Array<ChoiceSection> {
  const groups: Array<ChoiceSection> = [];
  for (let i = 0; i < choices.length; i++) {
    const c: ChatSelectionChoice = choices[i];
    const last: ChoiceSection | null = groups.length > 0 ? groups[groups.length - 1] : null;
    if (last !== null && last.name === c.group) {
      last.items.push(c);
    } else {
      groups.push(new ChoiceSection(c.group, [c]));
    }
  }
  return groups;
}

/**
 * Static fallback options, used only where no live AAP selection exists yet
 * (new-session composer / local preview mode). Live conversations render exactly what the
 * running agent reports through `session.selections`.
 */
export const DEFAULT_MODEL_OPTIONS: Array<ChatSelectionChoice> = [
  new ChatSelectionChoice("claude-opus-4-6", "Claude Opus 4.6", "Opus 4.6", "最强深度推理与复杂工程任务", false),
  new ChatSelectionChoice("claude-sonnet-4-6", "Claude Sonnet 4.6", "Sonnet 4.6", "均衡速度与代码质量", false),
  new ChatSelectionChoice("gpt-5.4", "GPT-5.4", "GPT-5.4", "通用全栈编码与工具编排", false),
  new ChatSelectionChoice("gemini-3.1-pro", "Gemini 3.1 Pro", "Gemini 3.1", "超长上下文与多模态分析", false),
];

export const DEFAULT_EFFORT_LABELS: Array<string> = ["低", "中", "高", "极高"];

export const DEFAULT_PERMISSION_OPTIONS: Array<ChatSelectionChoice> = [
  new ChatSelectionChoice(
    "default",
    "每次询问",
    "每次询问",
    "修改文件或运行终端命令前，都会先请你确认。",
    false,
  ),
  new ChatSelectionChoice(
    "acceptEdits",
    "自动编辑文件",
    "自动编辑文件",
    "允许直接写入工作区文件；运行命令仍需确认。",
    false,
  ),
  new ChatSelectionChoice(
    "plan",
    "仅规划（只读）",
    "仅规划",
    "只阅读分析与起草方案，不改动任何文件或执行命令。",
    false,
  ),
  new ChatSelectionChoice(
    "bypassPermissions",
    "完全自主执行",
    "完全自主",
    "跳过所有权限确认直接读写和执行命令，请仅在可信环境开启。",
    true,
  ),
];

/** Builds the fallback groups (only for new-session / preview where the agent has not reported yet). */
export function buildDefaultSelectionGroups(
  modelId: string = "claude-opus-4-6",
  effortIndex: number = 2,
  permissionId: string = "default",
): Array<ChatSelectionGroup> {
  const effortChoices: Array<ChatSelectionChoice> = [];
  for (let i = 0; i < DEFAULT_EFFORT_LABELS.length; i++) {
    const label: string = DEFAULT_EFFORT_LABELS[i];
    effortChoices.push(new ChatSelectionChoice(i.toString(), label, label, "", false));
  }
  const safeEffort: number = effortIndex >= 0 && effortIndex < effortChoices.length ? effortIndex : 0;
  return [
    new ChatSelectionGroup("model", "模型", "model", "select", modelId, DEFAULT_MODEL_OPTIONS, false),
    new ChatSelectionGroup(
      "effort",
      "思考深度",
      "effort",
      "select",
      safeEffort.toString(),
      effortChoices,
      false,
    ),
    new ChatSelectionGroup(
      "permission",
      "权限",
      "permission",
      "mode",
      permissionId,
      DEFAULT_PERMISSION_OPTIONS,
      false,
    ),
  ];
}

/**
 * 1:1 port of `ios-v3/Conversation/Composer/ModelAndThinkingSheet.swift`:
 * Native `Navigation(NavPathStack)` `.insetGrouped` sheet combining:
 * - Model selector (pushable subpage)
 * - Concentric `PillStopSlider` Thinking Effort selector
 * - Permission Mode selector (pushable subpage)
 * - Context window usage & compact trigger
 *
 * Options come from the live AAP `session.selections`, so a DeepSeek conversation lists DeepSeek
 * models instead of a hard-coded Claude/GPT set.
 */
@Component
export struct ModelAndThinkingSheet {
  @Prop agentLabel: string = "Claude Code";
  @Prop contextUsedK: number = 68;
  @Prop contextLimitK: number = 200;
  @Prop canCompact: boolean = true;
  @Prop isDark: boolean = false;
  @Prop selections: Array<ChatSelectionGroup> = [];
  @Prop allowDefaultFallback: boolean = false;

  onSelectOption: (groupId: string, value: string) => void = () => {};
  onCompactContext: () => void = () => {};
  onDismiss: () => void = () => {};

  // `bindSheet` content is not re-rendered when the parent's `selections` prop
  // changes, so keep a local mirror and mutate it optimistically. Without this
  // the slider thumb / permission label would snap back to the stale value
  // every time the user drags or picks an option.
  @State private localSelections: Array<ChatSelectionGroup> = [];
  @State private localReady: boolean = false;

  private readonly navStack: NavPathStack = new NavPathStack();

  aboutToAppear(): void {
    this.localSelections = this.selections;
    this.localReady = true;
  }

  private effectiveGroups(): Array<ChatSelectionGroup> {
    if (this.localReady) {
      if (this.localSelections.length > 0) {
        return this.localSelections;
      }
      if (!this.allowDefaultFallback) {
        return new Array<ChatSelectionGroup>();
      }
      return buildDefaultSelectionGroups();
    }
    if (this.selections.length > 0) {
      return this.selections;
    }
    if (!this.allowDefaultFallback) {
      return new Array<ChatSelectionGroup>();
    }
    return buildDefaultSelectionGroups();
  }

  private applySelection(groupId: string, value: string): void {
    this.localSelections = AppStore.withSelectionValue(this.localSelections, groupId, value);
    this.onSelectOption(groupId, value);
  }

  private findGroup(roles: Array<string>, ids: Array<string>): ChatSelectionGroup | null {
    const groups: Array<ChatSelectionGroup> = this.effectiveGroups();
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

  private modelGroup(): ChatSelectionGroup | null {
    return this.findGroup(["model"], ["model"]);
  }

  private thoughtGroup(): ChatSelectionGroup | null {
    return this.findGroup(
      ["thought_level", "effort", "reasoning"],
      ["effort", "reasoning_effort", "thought_level", "thinking"],
    );
  }

  private modeGroup(): ChatSelectionGroup | null {
    return this.findGroup(["permission", "mode"], ["permission", "mode"]);
  }

  private thoughtChoices(): Array<ChatSelectionChoice> {
    const group: ChatSelectionGroup | null = this.thoughtGroup();
    return group === null ? new Array<ChatSelectionChoice>() : group.choices;
  }

  private applyThoughtIndex(idx: number): void {
    const group: ChatSelectionGroup | null = this.thoughtGroup();
    if (group === null || idx < 0 || idx >= group.choices.length) {
      return;
    }
    this.applySelection(group.id, group.choices[idx].value);
  }

  private groupLabel(group: ChatSelectionGroup | null, fallback: string): string {
    if (group === null || group.label.length === 0) {
      return fallback;
    }
    return group.label;
  }

  private currentShort(group: ChatSelectionGroup | null): string {
    if (group === null) {
      return "";
    }
    const cur: ChatSelectionChoice | null = group.currentChoice();
    return cur === null ? "" : cur.shortLabel;
  }

  private currentIndex(group: ChatSelectionGroup | null): number {
    if (group === null) {
      return 0;
    }
    return group.currentIndex();
  }

  private modeWarning(group: ChatSelectionGroup | null): boolean {
    if (group === null) {
      return false;
    }
    const cur: ChatSelectionChoice | null = group.currentChoice();
    return cur !== null && cur.warning;
  }

  private modeSymbol(group: ChatSelectionGroup | null): string {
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

  private contextPercent(): number {
    if (this.contextLimitK <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round((this.contextUsedK / this.contextLimitK) * 100)));
  }

  private hasAnySelector(): boolean {
    return this.modelGroup() !== null || this.thoughtGroup() !== null || this.modeGroup() !== null;
  }

  // NOTE: `@Builder` methods must not take the group by value — ArkUI freezes a
  // by-value builder's UI after the first render, so the thumb/label never
  // reflected a new selection. These builders read `this` state instead.
  @Builder
  private buildThinkingSlider() {
    if (this.thoughtGroup() !== null) {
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

            Text(this.groupLabel(this.thoughtGroup(), "思考深度"))
              .fontSize(16)
              .fontColor(AppTheme.primaryText(this.isDark))
          }
          .alignItems(VerticalAlign.Center)

          Blank()

          Text(this.currentShort(this.thoughtGroup()))
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(AppTheme.secondaryText(this.isDark))
        }
        .width("100%")

        if (this.thoughtChoices().length >= 2) {
          PillStopSlider({
            stopCount: this.thoughtChoices().length,
            selectedIndex: this.currentIndex(this.thoughtGroup()),
            leadingLabel: this.thoughtChoices()[0].shortLabel,
            trailingLabel: this.thoughtChoices()[this.thoughtChoices().length - 1].shortLabel,
            isDark: this.isDark,
            onScrubIndex: (idx: number) => {
              this.applyThoughtIndex(idx);
            },
            onCommitIndex: (idx: number) => {
              this.applyThoughtIndex(idx);
            },
          })
        }
      }
      .width("100%")
      .padding({ left: 16, right: 16, top: 14, bottom: 16 })
    }
  }

  @Builder
  private buildModeRow() {
    if (this.modeGroup() !== null) {
      Row({ space: 12 }) {
        Column() {
          AppSymbol({
            name: this.modeSymbol(this.modeGroup()),
            iconSize: 18,
            iconColor: this.modeWarning(this.modeGroup())
              ? AppTheme.STATUS_WARNING
              : AppTheme.mutedForeground(this.isDark),
          })
        }
        .width(22)
        .alignItems(HorizontalAlign.Center)

        Text(this.groupLabel(this.modeGroup(), "权限"))
          .fontSize(16)
          .fontColor(AppTheme.primaryText(this.isDark))
          .flexShrink(0)

        Text(this.currentShort(this.modeGroup()))
          .fontSize(15)
          .fontColor(
            this.modeWarning(this.modeGroup())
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
        this.navStack.pushPath({ name: "mode" });
      })
    }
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
            if (this.modelGroup() !== null) {
              GroupedNavigationRow({
                title: this.groupLabel(this.modelGroup(), "模型"),
                symbol: "sparkles",
                value: this.currentShort(this.modelGroup()),
                isDark: this.isDark,
                onPress: () => {
                  this.navStack.pushPath({ name: "model" });
                },
              })
            }

            if (this.thoughtGroup() !== null) {
              if (this.modelGroup() !== null) {
                GroupedDivider({ isDark: this.isDark })
              }
              this.buildThinkingSlider()
            }

            if (this.modeGroup() !== null) {
              if (this.modelGroup() !== null || this.thoughtGroup() !== null) {
                GroupedDivider({ isDark: this.isDark })
              }
              this.buildModeRow()
            }

            if (!this.hasAnySelector()) {
              Row() {
                Text("这个 Agent 没有可调整的对话选项")
                  .fontSize(14)
                  .fontColor(AppTheme.secondaryText(this.isDark))
              }
              .width("100%")
              .padding({ left: 16, right: 16, top: 14, bottom: 14 })
            }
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
  private buildChoiceRow(group: ChatSelectionGroup, choice: ChatSelectionChoice, showDivider: boolean) {
    Column() {
      if (showDivider) {
        GroupedDivider({ indentVp: 16, isDark: this.isDark })
      }
      Row({ space: 12 }) {
        Column({ space: 2 }) {
          Text(choice.label)
            .fontSize(16)
            .fontWeight(group.current === choice.value ? FontWeight.Medium : FontWeight.Regular)
            .fontColor(choice.warning ? AppTheme.STATUS_WARNING : AppTheme.primaryText(this.isDark))
          if (choice.description.length > 0) {
            Text(choice.description)
              .fontSize(12)
              .lineHeight(17)
              .fontColor(AppTheme.secondaryText(this.isDark))
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        if (group.current === choice.value) {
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
        this.applySelection(group.id, choice.value);
        this.navStack.pop();
      })
    }
  }

  @Builder
  private buildChoiceListDest(title: string, group: ChatSelectionGroup | null) {
    if (group !== null) {
      NavDestination() {
        Column() {
          SheetHeader({
            title: title,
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
                  groupChoices(group.choices),
                  (section: ChoiceSection, sIdx: number) => {
                    Column() {
                      if (section.name.length > 0 && groupChoices(group.choices).length > 1) {
                        Text(section.name)
                          .fontSize(12)
                          .fontColor(AppTheme.secondaryText(this.isDark))
                          .width("100%")
                          .padding({ left: 16, right: 16, top: sIdx > 0 ? 10 : 2, bottom: 4 })
                      }
                      ForEach(
                        section.items,
                        (choice: ChatSelectionChoice, idx: number) => {
                          this.buildChoiceRow(group, choice, idx > 0)
                        },
                        (choice: ChatSelectionChoice) => choice.value,
                      )
                    }
                  },
                  (section: ChoiceSection, idx: number) => section.name + "-" + idx.toString(),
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
  }

  @Builder
  private buildDest(name: string) {
    if (name === "model") {
      this.buildChoiceListDest(this.groupLabel(this.modelGroup(), "模型"), this.modelGroup())
    } else {
      this.buildChoiceListDest(this.agentLabel + " 可以做什么", this.modeGroup())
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
