import { AgentsListResponseAgentInfo, ListDevicesResponseDeviceRecord } from "@aa/core";
import { AppSymbol, SessionAgentIcon } from "../components/AppSymbol";
import { FloatingChatComposer } from "../components/ConversationChrome";
import { DeviceStatusIcon } from "../components/DeviceStatusIcon";
import { SheetHeader } from "../components/SheetHeader";
import { UnderlinedTextField } from "../components/UnderlinedTextField";
import { AppStore } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";

/**
 * Page 4 — 1:1 port of `ios-v3/AgentsAnywhere/Views/NewSessionView.swift`:
 * - Centered `"新对话"` title + subtitle
 * - Web-v3 / iOS monochrome outlined wireframe capsules (`设备` · `Agent` · `工作目录`)
 * - Native bottom sheets for Device picker, Agent picker (loaded live from `aa.v3.Agents/list`), and Directory picker
 * - Floating Liquid Glass bottom composer that creates & opens a real AAP session
 */
@Component
export struct NewSessionView {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_keyboard_vp") keyboardVp: number = 0;
  @StorageLink("aa_system_dark") systemDark: boolean = false;

  @State private selectedDeviceId: string = "";
  @State private selectedAgentId: string = "";
  @State private selectedCwd: string = "";
  @State private agents: Array<AgentsListResponseAgentInfo> = [];
  @State private loadingAgents: boolean = false;
  @State private agentsError: string = "";

  @State private draftText: string = "";
  @State private isCreating: boolean = false;
  @State private createError: string = "";

  @State private activePicker: string = "none";
  @State private pickerOpen: boolean = false;
  @State private customDirInput: string = "";

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  aboutToAppear(): void {
    this.ensureDefaultDevice();
  }

  private ensureDefaultDevice(): void {
    const store: AppStore = AppStore.getInstance();
    if (this.selectedDeviceId.length === 0 && store.devices.length > 0) {
      let chosen: ListDevicesResponseDeviceRecord = store.devices[0];
      for (let i = 0; i < store.devices.length; i++) {
        if (store.devices[i].presence === "online") {
          chosen = store.devices[i];
          break;
        }
      }
      this.pickDevice(chosen.id);
    }
  }

  private selectedDevice(): ListDevicesResponseDeviceRecord | null {
    const _r: number = this.storeRev;
    if (this.selectedDeviceId.length === 0) {
      return null;
    }
    return AppStore.getInstance().deviceById(this.selectedDeviceId);
  }

  private selectedAgentLabel(): string {
    if (this.loadingAgents) {
      return "加载中…";
    }
    for (let i = 0; i < this.agents.length; i++) {
      if (this.agents[i].agentId === this.selectedAgentId) {
        return this.agents[i].name;
      }
    }
    return this.selectedAgentId.length > 0 ? this.selectedAgentId : "选择 Agent";
  }

  private async pickDevice(deviceId: string): Promise<void> {
    this.selectedDeviceId = deviceId;
    this.selectedAgentId = "";
    this.agents = [];
    this.agentsError = "";
    const dev: ListDevicesResponseDeviceRecord | null = AppStore.getInstance().deviceById(deviceId);
    if (dev === null || dev.presence !== "online") {
      return;
    }
    const previewAgents: Array<AgentsListResponseAgentInfo> | null = AppStore.getInstance().previewAgentsIfEnabled();
    if (previewAgents !== null) {
      this.agents = previewAgents;
      if (this.agents.length > 0) {
        this.selectedAgentId = this.agents[0].agentId;
      }
      return;
    }
    this.loadingAgents = true;
    try {
      const list: Array<AgentsListResponseAgentInfo> = await AppStore.getInstance().listAgentsForDevice(deviceId);
      const enabled: Array<AgentsListResponseAgentInfo> = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].enabled && list[i].installed) {
          enabled.push(list[i]);
        }
      }
      this.agents = enabled.length > 0 ? enabled : list;
      if (this.agents.length > 0) {
        this.selectedAgentId = this.agents[0].agentId;
      }
    } catch (err) {
      this.agentsError = err instanceof Error ? err.message : String(err);
    } finally {
      this.loadingAgents = false;
    }
  }

  private async handleCreateSession(): Promise<void> {
    if (this.selectedDeviceId.length === 0) {
      this.createError = "请先选择一台在线的工作设备";
      return;
    }
    if (this.selectedAgentId.length === 0) {
      this.createError = "请先选择要运行的 Agent";
      return;
    }
    this.isCreating = true;
    this.createError = "";
    const text: string = this.draftText;
    try {
      await AppStore.getInstance().createSessionAndSend(
        this.selectedDeviceId,
        this.selectedAgentId,
        this.selectedCwd,
        text,
      );
      this.draftText = "";
    } catch (err) {
      this.createError = err instanceof Error ? err.message : String(err);
    } finally {
      this.isCreating = false;
    }
  }

  @Builder
  private buildWireframeCapsule(label: string, value: string, onTap: () => void) {
    Row({ space: 6 }) {
      Text(label)
        .fontSize(12)
        .fontColor(AppTheme.secondaryText(this.isDark()))
      Text(value)
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(AppTheme.primaryText(this.isDark()))
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .constraintSize({ maxWidth: 160 })
      AppSymbol({
        name: "chevron.down",
        iconSize: 12,
        iconColor: AppTheme.tertiaryText(this.isDark()),
      })
    }
    .height(34)
    .padding({ left: 12, right: 12 })
    .borderRadius(17)
    .backgroundColor(Color.Transparent)
    .border({ width: 0.8, color: AppTheme.borderStrong(this.isDark()) })
    .alignItems(VerticalAlign.Center)
    .onClick(() => onTap())
  }

  @Builder
  private buildDevicePickerSheet() {
    Column() {
      SheetHeader({
        title: "选择设备",
        isDark: this.isDark(),
        onClose: () => {
          this.pickerOpen = false;
        },
      })
      Scroll() {
        Column({ space: 6 }) {
          if (AppStore.getInstance().devices.length === 0) {
            Text("当前账号下还没有已连接的工作设备。")
              .fontSize(14)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .padding(20)
          } else {
            ForEach(
              AppStore.getInstance().devices,
              (dev: ListDevicesResponseDeviceRecord) => {
                Row({ space: 12 }) {
                  DeviceStatusIcon({
                    deviceId: dev.id,
                    customColor: dev.color ?? "",
                    presence: dev.presence,
                    modeHint: dev.modeHint,
                    isPaired: AppStore.getInstance().isDevicePaired(dev.id),
                    isDowngraded: AppStore.getInstance().isDeviceDowngraded(dev),
                    isDark: this.isDark(),
                  })
                  Column({ space: 2 }) {
                    Text(dev.name)
                      .fontSize(15)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(AppTheme.primaryText(this.isDark()))
                    Text(dev.presence === "online" ? dev.platform + " · 在线" : dev.platform + " · 离线")
                      .fontSize(12)
                      .fontColor(AppTheme.secondaryText(this.isDark()))
                  }
                  .layoutWeight(1)
                  .alignItems(HorizontalAlign.Start)

                  if (dev.id === this.selectedDeviceId) {
                    AppSymbol({
                      name: "checkmark",
                      iconSize: 16,
                      iconColor: AppTheme.primaryText(this.isDark()),
                    })
                  }
                }
                .width("100%")
                .padding({ left: 16, right: 16, top: 12, bottom: 12 })
                .borderRadius(14)
                .backgroundColor(
                  dev.id === this.selectedDeviceId
                    ? AppTheme.sidebarSelectionFill(this.isDark())
                    : AppTheme.cardFill(this.isDark()),
                )
                .onClick(() => {
                  this.pickerOpen = false;
                  this.pickDevice(dev.id);
                })
              },
              (dev: ListDevicesResponseDeviceRecord) => dev.id,
            )
          }
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 8, bottom: 32 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildAgentPickerSheet() {
    Column() {
      SheetHeader({
        title: "选择 Agent",
        isDark: this.isDark(),
        onClose: () => {
          this.pickerOpen = false;
        },
      })
      Scroll() {
        Column({ space: 6 }) {
          if (this.loadingAgents) {
            Row({ space: 10 }) {
              LoadingProgress()
                .width(18)
                .height(18)
                .color(AppTheme.secondaryText(this.isDark()))
              Text("正在获取设备上的 Agent 列表…")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark()))
            }
            .padding(20)
          } else if (this.agentsError.length > 0) {
            Text(this.agentsError)
              .fontSize(14)
              .fontColor(AppTheme.danger(this.isDark()))
              .padding(20)
          } else if (this.agents.length === 0) {
            Text("该设备暂未发现可用的 Agent。")
              .fontSize(14)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .padding(20)
          } else {
            ForEach(
              this.agents,
              (ag: AgentsListResponseAgentInfo) => {
                Row({ space: 12 }) {
                  SessionAgentIcon({
                    agent: ag.agentId,
                    iconSize: 18,
                    iconColor: AppTheme.primaryText(this.isDark()),
                  })
                  Column({ space: 2 }) {
                    Text(ag.name)
                      .fontSize(15)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(AppTheme.primaryText(this.isDark()))
                    Text(ag.protocol.toUpperCase() + (ag.version !== null ? " · " + ag.version : ""))
                      .fontSize(12)
                      .fontColor(AppTheme.secondaryText(this.isDark()))
                  }
                  .layoutWeight(1)
                  .alignItems(HorizontalAlign.Start)

                  if (ag.agentId === this.selectedAgentId) {
                    AppSymbol({
                      name: "checkmark",
                      iconSize: 16,
                      iconColor: AppTheme.primaryText(this.isDark()),
                    })
                  }
                }
                .width("100%")
                .padding({ left: 16, right: 16, top: 12, bottom: 12 })
                .borderRadius(14)
                .backgroundColor(
                  ag.agentId === this.selectedAgentId
                    ? AppTheme.sidebarSelectionFill(this.isDark())
                    : AppTheme.cardFill(this.isDark()),
                )
                .onClick(() => {
                  this.selectedAgentId = ag.agentId;
                  this.pickerOpen = false;
                })
              },
              (ag: AgentsListResponseAgentInfo) => ag.agentId,
            )
          }
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 8, bottom: 32 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildDirectoryPickerSheet() {
    Column() {
      SheetHeader({
        title: "工作目录",
        isDark: this.isDark(),
        onClose: () => {
          this.pickerOpen = false;
        },
      })
      Column({ space: 16 }) {
        Row() {
          Text("默认（临时会话）")
            .fontSize(15)
            .fontColor(AppTheme.primaryText(this.isDark()))
            .layoutWeight(1)
          if (this.selectedCwd.length === 0) {
            AppSymbol({
              name: "checkmark",
              iconSize: 16,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
          }
        }
        .width("100%")
        .padding(14)
        .borderRadius(14)
        .backgroundColor(AppTheme.cardFill(this.isDark()))
        .onClick(() => {
          this.selectedCwd = "";
          this.pickerOpen = false;
        })

        Row() {
          Text("用户主目录 (~)")
            .fontSize(15)
            .fontColor(AppTheme.primaryText(this.isDark()))
            .layoutWeight(1)
          if (this.selectedCwd === "~") {
            AppSymbol({
              name: "checkmark",
              iconSize: 16,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
          }
        }
        .width("100%")
        .padding(14)
        .borderRadius(14)
        .backgroundColor(AppTheme.cardFill(this.isDark()))
        .onClick(() => {
          this.selectedCwd = "~";
          this.pickerOpen = false;
        })

        UnderlinedTextField({
          label: "自定义路径",
          placeholder: "/Users/name/project",
          value: $customDirInput,
          isDark: this.isDark(),
          onSubmitAction: () => {
            this.selectedCwd = this.customDirInput.trim();
            this.pickerOpen = false;
          },
        })

        Button("使用该路径", { type: ButtonType.Capsule })
          .width("100%")
          .height(44)
          .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
          .fontColor(AppTheme.primaryControlForeground(this.isDark()))
          .onClick(() => {
            this.selectedCwd = this.customDirInput.trim();
            this.pickerOpen = false;
          })
      }
      .width("100%")
      .padding({ left: 20, right: 20, top: 8, bottom: 32 })
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildActivePicker() {
    if (this.activePicker === "device") {
      this.buildDevicePickerSheet()
    } else if (this.activePicker === "agent") {
      this.buildAgentPickerSheet()
    } else if (this.activePicker === "dir") {
      this.buildDirectoryPickerSheet()
    }
  }

  build() {
    Column() {
      // Center hero + wireframe selection capsules
      Column({ space: 20 }) {
        Blank()

        Column({ space: 8 }) {
          Text("新对话")
            .fontSize(30)
            .fontWeight(FontWeight.Bold)
            .fontColor(AppTheme.primaryText(this.isDark()))
          Text("选择设备与 Agent，开始一项新任务。")
            .fontSize(15)
            .fontColor(AppTheme.secondaryText(this.isDark()))
        }
        .alignItems(HorizontalAlign.Center)

        // Monochrome wireframe capsules (`设备` · `Agent` · `工作目录`) with real icons (1:1 iOS NewSessionView)
        Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Center, alignItems: ItemAlign.Center }) {
          Row({ space: 6 }) {
            if (this.selectedDevice() !== null) {
              DeviceStatusIcon({
                deviceId: this.selectedDevice()!.id,
                customColor: this.selectedDevice()!.color ?? "",
                presence: this.selectedDevice()!.presence,
                modeHint: this.selectedDevice()!.modeHint,
                isPaired: AppStore.getInstance().isDevicePaired(this.selectedDevice()!.id),
                isDowngraded: AppStore.getInstance().isDeviceDowngraded(this.selectedDevice()!),
                isDark: this.isDark(),
              })
            } else {
              AppSymbol({
                name: "desktopcomputer",
                iconSize: 14,
                iconColor: AppTheme.secondaryText(this.isDark()),
              })
            }
            Text(this.selectedDevice()?.name ?? "选择设备")
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .constraintSize({ maxWidth: 160 })
            AppSymbol({
              name: "chevron.down",
              iconSize: 13,
              iconColor: AppTheme.tertiaryText(this.isDark()),
            })
          }
          .height(36)
          .padding({ left: 12, right: 12 })
          .margin(4)
          .borderRadius(18)
          .backgroundColor(Color.Transparent)
          .border({ width: 1, color: AppTheme.borderStrong(this.isDark()) })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.activePicker = "device";
            this.pickerOpen = true;
          })

          Row({ space: 6 }) {
            if (this.selectedAgentId.length > 0) {
              SessionAgentIcon({
                agent: this.selectedAgentId,
                iconSize: 15,
                iconColor: AppTheme.primaryText(this.isDark()),
              })
            } else {
              AppSymbol({
                name: "sparkles",
                iconSize: 14,
                iconColor: AppTheme.secondaryText(this.isDark()),
              })
            }
            Text(this.selectedAgentLabel())
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .constraintSize({ maxWidth: 150 })
            AppSymbol({
              name: "chevron.down",
              iconSize: 13,
              iconColor: AppTheme.tertiaryText(this.isDark()),
            })
          }
          .height(36)
          .padding({ left: 12, right: 12 })
          .margin(4)
          .borderRadius(18)
          .backgroundColor(Color.Transparent)
          .border({ width: 1, color: AppTheme.borderStrong(this.isDark()) })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.activePicker = "agent";
            this.pickerOpen = true;
          })

          Row({ space: 6 }) {
            AppSymbol({
              name: "folder",
              iconSize: 14,
              iconColor: AppTheme.secondaryText(this.isDark()),
            })
            Text(this.selectedCwd.length > 0 ? this.selectedCwd : "工作目录")
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .constraintSize({ maxWidth: 150 })
            AppSymbol({
              name: "chevron.down",
              iconSize: 13,
              iconColor: AppTheme.tertiaryText(this.isDark()),
            })
          }
          .height(36)
          .padding({ left: 12, right: 12 })
          .margin(4)
          .borderRadius(18)
          .backgroundColor(Color.Transparent)
          .border({ width: 1, color: AppTheme.borderStrong(this.isDark()) })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.customDirInput = this.selectedCwd;
            this.activePicker = "dir";
            this.pickerOpen = true;
          })
        }
        .width("100%")
        .constraintSize({ maxWidth: 460 })

        if (this.createError.length > 0) {
          Text(this.createError)
            .fontSize(13)
            .fontColor(AppTheme.danger(this.isDark()))
            .textAlign(TextAlign.Center)
            .padding({ left: 20, right: 20 })
        }

        Blank()
      }
      .width("100%")
      .layoutWeight(1)
      .padding({ left: 20, right: 20, top: 72 })
      .alignItems(HorizontalAlign.Center)

      // Bottom Floating Liquid Glass Composer
      FloatingChatComposer({
        draftText: $draftText,
        placeholder: "描述你想让 Agent 完成的任务…",
        sending: this.isCreating,
        showScrollToBottom: false,
        bottomInsetVp: this.bottomInsetVp,
        keyboardVp: this.keyboardVp,
        isDark: this.isDark(),
        onSend: () => {
          this.handleCreateSession();
        },
      })
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
    .bindSheet($$this.pickerOpen, this.buildActivePicker(), {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      showClose: false,
      radius: {
        topLeft: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
        topRight: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
      },
      maskColor: this.isDark() ? "#B0000000" : "#44000000",
      backgroundColor: AppTheme.appBackground(this.isDark()),
      onDisappear: () => {
        this.pickerOpen = false;
      },
    })
  }
}
