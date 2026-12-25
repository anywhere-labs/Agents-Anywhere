import {
  AgentsListResponseAgentInfo,
  createAapClientId,
  deriveInitialClientMsgId,
  ListDevicesResponseDeviceRecord,
} from "@aa/core";
import { AppSymbol, SessionAgentIcon } from "../components/AppSymbol";
import { ChatComposer } from "../components/ChatComposer";
import { DeviceStatusIcon } from "../components/DeviceStatusIcon";
import { SheetHeader } from "../components/SheetHeader";
import { UnderlinedTextField } from "../components/UnderlinedTextField";
import { AppStore, ChatSelectionGroup } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GroupedDivider, GroupedSection } from "../uikit/InsetGroupedList";

/**
 * Page 4 — 1:1 port of `ios-v3/AgentsAnywhere/Views/NewSessionView.swift` & `NewSessionPickerSheets.swift`:
 * - Centered `"新对话"` title + subtitle
 * - Web-v3 / iOS monochrome outlined wireframe capsules (`设备` · `Agent` · `工作目录`)
 * - `.insetGrouped` bottom sheets (`在线设备`/`离线设备` split, Agent version metadata, Directory icons + custom path)
 * - Plan B Floating Liquid Glass morphing `ChatComposer` with standalone `[+]` glass circle + `Model · Thinking` sheet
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
  private pendingCreateKey: string = "";
  private pendingCreateRequestId: string = "";

  @State private activePicker: string = "none";
  @State private pickerOpen: boolean = false;
  @State private customDirInput: string = "";

  @State private liveSelections: Array<ChatSelectionGroup> = [];
  private draftPicks: Map<string, string> = new Map<string, string>();
  private inspectGen: number = 0;
  private agentGen: number = 0;

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  aboutToAppear(): void {
    this.applyDestinationPreset();
    this.ensureDefaultDevice();
  }

  private applyDestinationPreset(): void {
    const dest = AppStore.getInstance().destination;
    if (dest.kind === "newSession") {
      if (dest.deviceId.length > 0 && dest.deviceId !== this.selectedDeviceId) {
        this.pickDevice(dest.deviceId);
      }
      if (dest.presetCwd.length > 0) {
        this.selectedCwd = dest.presetCwd;
      }
    }
  }

  private directoryChipIcon(): string {
    if (this.selectedCwd.length === 0) {
      return "bubble.left";
    }
    if (this.selectedCwd === "~") {
      return "house";
    }
    return "folder";
  }

  private directoryChipLabel(): string {
    if (this.selectedCwd.length === 0) {
      return "不选择项目";
    }
    if (this.selectedCwd === "~") {
      return "主目录 (~)";
    }
    const parts: Array<string> = this.selectedCwd.split("/");
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].length > 0) {
        return parts[i];
      }
    }
    return this.selectedCwd;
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

  private onlineDevices(): Array<ListDevicesResponseDeviceRecord> {
    const _r: number = this.storeRev;
    const all: Array<ListDevicesResponseDeviceRecord> = AppStore.getInstance().devices;
    const out: Array<ListDevicesResponseDeviceRecord> = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].presence === "online") {
        out.push(all[i]);
      }
    }
    return out;
  }

  private offlineDevices(): Array<ListDevicesResponseDeviceRecord> {
    const _r: number = this.storeRev;
    const all: Array<ListDevicesResponseDeviceRecord> = AppStore.getInstance().devices;
    const out: Array<ListDevicesResponseDeviceRecord> = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].presence !== "online") {
        out.push(all[i]);
      }
    }
    return out;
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

  /**
   * Pulls the selected agent's real conversation options so a DeepSeek Harness composer lists
   * DeepSeek models instead of the hard-coded Claude/GPT fallback. `draft` re-inspects with the
   * user's picks applied so dependent options stay consistent (mirrors iOS `inspectContext`).
   */
  private async refreshSelections(draft?: Map<string, string>): Promise<void> {
    const store: AppStore = AppStore.getInstance();
    if (store.isPreviewMode() || store.tunnels === null) {
      this.liveSelections = [];
      return;
    }
    if (this.selectedDeviceId.length === 0 || this.selectedAgentId.length === 0) {
      this.liveSelections = [];
      return;
    }
    this.inspectGen += 1;
    const gen: number = this.inspectGen;
    try {
      const groups: Array<ChatSelectionGroup> = await store.inspectContextSelections(
        this.selectedDeviceId,
        this.selectedAgentId,
        this.selectedCwd,
        draft,
      );
      if (gen !== this.inspectGen) {
        return;
      }
      this.liveSelections = groups;
    } catch (err) {
      if (gen !== this.inspectGen) {
        return;
      }
      this.liveSelections = [];
    }
  }

  private onSelectAgentOption(groupId: string, value: string): void {
    this.draftPicks.set(groupId, value);
    this.liveSelections = AppStore.withSelectionValue(this.liveSelections, groupId, value);
    this.refreshSelections(this.draftPicks);
  }

  /** Explicit picks changed from the agent's baseline, sent as `selections` on create. */
  private createSelections(): Map<string, string> | undefined {
    if (this.draftPicks.size === 0) {
      return undefined;
    }
    const out: Map<string, string> = new Map<string, string>();
    this.draftPicks.forEach((value: string, key: string) => {
      out.set(key, value);
    });
    return out;
  }

  private deviceTrailingStatus(dev: ListDevicesResponseDeviceRecord): string {
    if (dev.presence !== "online") {
      return "离线";
    }
    if (AppStore.getInstance().isDeviceDowngraded(dev)) {
      return "安全异常";
    }
    if (dev.modeHint === "encrypted") {
      return AppStore.getInstance().isDevicePaired(dev.id) ? "已加密" : "待配对";
    }
    return "在线";
  }

  private isDeviceStatusWarning(dev: ListDevicesResponseDeviceRecord): boolean {
    if (dev.presence !== "online") {
      return false;
    }
    if (AppStore.getInstance().isDeviceDowngraded(dev)) {
      return true;
    }
    return dev.modeHint === "encrypted" && !AppStore.getInstance().isDevicePaired(dev.id);
  }

  private async pickDevice(deviceId: string): Promise<void> {
    this.selectedDeviceId = deviceId;
    this.selectedAgentId = "";
    this.agents = [];
    this.agentsError = "";
    this.draftPicks.clear();
    this.liveSelections = [];
    this.inspectGen += 1;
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
    const cached: Array<AgentsListResponseAgentInfo> | null = AppStore.getInstance().cachedAgentList(deviceId);
    if (cached !== null && cached.length > 0) {
      this.agents = cached;
      this.selectedAgentId = cached[0].agentId;
      this.loadingAgents = false;
      this.refreshSelections();
      this.loadAgentsForSelectedDevice(false);
      return;
    }
    this.loadAgentsForSelectedDevice(true);
  }

  private async loadAgentsForSelectedDevice(showSpinner: boolean): Promise<void> {
    const deviceId: string = this.selectedDeviceId;
    if (deviceId.length === 0) {
      return;
    }
    this.agentGen += 1;
    const gen: number = this.agentGen;
    if (showSpinner) {
      this.loadingAgents = true;
    }
    try {
      const list: Array<AgentsListResponseAgentInfo> = await AppStore.getInstance().listAgentsForDevice(deviceId);
      if (gen !== this.agentGen || this.selectedDeviceId !== deviceId) {
        return;
      }
      this.agents = list;
      let keepCurrent: boolean = false;
      for (let i = 0; i < this.agents.length; i++) {
        if (this.agents[i].agentId === this.selectedAgentId) {
          keepCurrent = true;
          break;
        }
      }
      if (!keepCurrent) {
        this.selectedAgentId = this.agents.length > 0 ? this.agents[0].agentId : "";
      }
      this.agentsError = "";
    } catch (err) {
      if (gen !== this.agentGen) {
        return;
      }
      if (this.agents.length === 0) {
        this.agentsError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (gen === this.agentGen) {
        this.loadingAgents = false;
        this.refreshSelections();
      }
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
    if (AppStore.getInstance().isPreviewMode()) {
      this.draftText = "";
      AppStore.getInstance().showToast("本地预览模式：已在演示会话中创建任务");
      return;
    }
    this.isCreating = true;
    this.createError = "";
    const text: string = this.draftText;
    const attemptKey: string =
      this.selectedDeviceId + "\u0000" + this.selectedAgentId + "\u0000" + this.selectedCwd + "\u0000" + text;
    if (this.pendingCreateKey !== attemptKey || this.pendingCreateRequestId.length === 0) {
      this.pendingCreateKey = attemptKey;
      this.pendingCreateRequestId = createAapClientId("req");
    }
    const requestId: string = this.pendingCreateRequestId;
    const initialMsgId: string = deriveInitialClientMsgId(requestId);
    try {
      await AppStore.getInstance().createSessionAndSend(
        this.selectedDeviceId,
        this.selectedAgentId,
        this.selectedCwd,
        text,
        requestId,
        initialMsgId,
        this.createSelections(),
      );
      this.draftText = "";
      this.pendingCreateKey = "";
      this.pendingCreateRequestId = "";
      this.draftPicks.clear();
    } catch (err) {
      this.createError = err instanceof Error ? err.message : String(err);
    } finally {
      this.isCreating = false;
    }
  }

  @Builder
  private buildDeviceRow(dev: ListDevicesResponseDeviceRecord) {
    Row({ space: 12 }) {
      Column() {
        DeviceStatusIcon({
          deviceId: dev.id,
          customColor: dev.color ?? "",
          presence: dev.presence,
          modeHint: dev.modeHint,
          isPaired: AppStore.getInstance().isDevicePaired(dev.id),
          isDowngraded: AppStore.getInstance().isDeviceDowngraded(dev),
          isDark: this.isDark(),
        })
      }
      .width(22)
      .alignItems(HorizontalAlign.Center)

      Text(AppStore.getInstance().deviceDisplayName(dev))
        .fontSize(16)
        .fontWeight(dev.id === this.selectedDeviceId ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(
          dev.presence === "online"
            ? AppTheme.primaryText(this.isDark())
            : AppTheme.secondaryText(this.isDark()),
        )
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)

      Text(this.deviceTrailingStatus(dev))
        .fontSize(14)
        .fontColor(
          this.isDeviceStatusWarning(dev)
            ? AppTheme.STATUS_WARNING
            : AppTheme.secondaryText(this.isDark()),
        )

      if (dev.id === this.selectedDeviceId) {
        AppSymbol({
          name: "checkmark",
          iconSize: 16,
          iconColor: AppTheme.primaryText(this.isDark()),
        })
      }
    }
    .width("100%")
    .height(50)
    .padding({ left: 16, right: 16 })
    .opacity(dev.presence === "online" ? 1.0 : 0.62)
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      if (dev.presence !== "online") {
        return;
      }
      this.pickerOpen = false;
      this.pickDevice(dev.id);
    })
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
        Column({ space: 14 }) {
          if (AppStore.getInstance().devices.length === 0) {
            GroupedSection({ isDark: this.isDark() }) {
              Text("当前账号下还没有已连接的工作设备。")
                .fontSize(15)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding(16)
            }
          } else {
            if (this.onlineDevices().length > 0) {
              GroupedSection({
                header: this.offlineDevices().length > 0 ? "在线设备" : "",
                isDark: this.isDark(),
              }) {
                ForEach(
                  this.onlineDevices(),
                  (dev: ListDevicesResponseDeviceRecord, idx: number) => {
                    Column() {
                      if (idx > 0) {
                        GroupedDivider({ isDark: this.isDark() })
                      }
                      this.buildDeviceRow(dev)
                    }
                  },
                  (dev: ListDevicesResponseDeviceRecord) => dev.id,
                )
              }
            }

            if (this.offlineDevices().length > 0) {
              GroupedSection({
                header: this.onlineDevices().length > 0 ? "离线设备" : "设备",
                isDark: this.isDark(),
              }) {
                ForEach(
                  this.offlineDevices(),
                  (dev: ListDevicesResponseDeviceRecord, idx: number) => {
                    Column() {
                      if (idx > 0) {
                        GroupedDivider({ isDark: this.isDark() })
                      }
                      this.buildDeviceRow(dev)
                    }
                  },
                  (dev: ListDevicesResponseDeviceRecord) => dev.id,
                )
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
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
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
        Column({ space: 14 }) {
          if (this.loadingAgents) {
            GroupedSection({ isDark: this.isDark() }) {
              Row({ space: 10 }) {
                LoadingProgress()
                  .width(18)
                  .height(18)
                  .color(AppTheme.secondaryText(this.isDark()))
                Text("正在获取设备上的 Agent 列表…")
                  .fontSize(15)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
              }
              .padding(16)
            }
          } else if (this.agentsError.length > 0) {
            GroupedSection({ isDark: this.isDark() }) {
              Text(this.agentsError)
                .fontSize(14)
                .fontColor(AppTheme.danger(this.isDark()))
                .padding(16)
            }
          } else if (this.agents.length === 0) {
            GroupedSection({ isDark: this.isDark() }) {
              Text("该设备暂未发现可用的 Agent。")
                .fontSize(15)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding(16)
            }
          } else {
            GroupedSection({
              header: this.selectedDevice()?.name ?? "",
              isDark: this.isDark(),
            }) {
              ForEach(
                this.agents,
                (ag: AgentsListResponseAgentInfo, idx: number) => {
                  Column() {
                    if (idx > 0) {
                      GroupedDivider({ isDark: this.isDark() })
                    }
                    Row({ space: 12 }) {
                      Column() {
                        SessionAgentIcon({
                          agent: ag.agentId,
                          iconSize: 20,
                          iconColor: AppTheme.primaryText(this.isDark()),
                        })
                      }
                      .width(22)
                      .alignItems(HorizontalAlign.Center)

                      Text(ag.name)
                        .fontSize(16)
                        .fontWeight(ag.agentId === this.selectedAgentId ? FontWeight.Medium : FontWeight.Regular)
                        .fontColor(AppTheme.primaryText(this.isDark()))
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .layoutWeight(1)

                      if (ag.version !== null && ag.version.length > 0) {
                        Text("v" + ag.version)
                          .fontSize(14)
                          .fontColor(AppTheme.secondaryText(this.isDark()))
                      }

                      if (ag.agentId === this.selectedAgentId) {
                        AppSymbol({
                          name: "checkmark",
                          iconSize: 16,
                          iconColor: AppTheme.primaryText(this.isDark()),
                        })
                      }
                    }
                    .width("100%")
                    .height(50)
                    .padding({ left: 16, right: 16 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      this.selectedAgentId = ag.agentId;
                      this.pickerOpen = false;
                      this.draftPicks.clear();
                      this.liveSelections = [];
                      this.refreshSelections();
                    })
                  }
                },
                (ag: AgentsListResponseAgentInfo) => ag.agentId,
              )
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
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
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
      Scroll() {
        Column({ space: 14 }) {
          GroupedSection({ isDark: this.isDark() }) {
            Row({ space: 12 }) {
              Column() {
                AppSymbol({
                  name: "bubble.left",
                  iconSize: 18,
                  iconColor: AppTheme.mutedForeground(this.isDark()),
                })
              }
              .width(22)
              .alignItems(HorizontalAlign.Center)

              Text("不选择项目")
                .fontSize(16)
                .fontWeight(this.selectedCwd.length === 0 ? FontWeight.Medium : FontWeight.Regular)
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
            .height(50)
            .padding({ left: 16, right: 16 })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.selectedCwd = "";
              this.pickerOpen = false;
              this.refreshSelections();
            })

            GroupedDivider({ isDark: this.isDark() })

            Row({ space: 12 }) {
              Column() {
                AppSymbol({
                  name: "folder",
                  iconSize: 18,
                  iconColor: AppTheme.mutedForeground(this.isDark()),
                })
              }
              .width(22)
              .alignItems(HorizontalAlign.Center)

              Text("用户主目录 (~)")
                .fontSize(16)
                .fontWeight(this.selectedCwd === "~" ? FontWeight.Medium : FontWeight.Regular)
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
            .height(50)
            .padding({ left: 16, right: 16 })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.selectedCwd = "~";
              this.pickerOpen = false;
              this.refreshSelections();
            })
          }

          GroupedSection({ header: "自定义路径", isDark: this.isDark() }) {
            Column({ space: 14 }) {
              UnderlinedTextField({
                label: "目录路径",
                placeholder: "/Users/name/project",
                value: $customDirInput,
                isDark: this.isDark(),
                onSubmitAction: () => {
                  this.selectedCwd = this.customDirInput.trim();
                  this.pickerOpen = false;
                  this.refreshSelections();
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
                  this.refreshSelections();
                })
            }
            .width("100%")
            .padding(16)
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
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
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
            .fontSize(28)
            .fontWeight(600)
            .fontColor(AppTheme.primaryText(this.isDark()))
          Text("选好设备、Agent 和工作目录，然后写下第一条消息。")
            .fontSize(15)
            .fontColor(AppTheme.secondaryText(this.isDark()))
            .textAlign(TextAlign.Center)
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
              name: this.directoryChipIcon(),
              iconSize: 14,
              iconColor: AppTheme.secondaryText(this.isDark()),
            })
            Text(this.directoryChipLabel())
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

      // Bottom Plan B Floating Liquid Glass Morphing Composer
      ChatComposer({
        draftText: $draftText,
        placeholder: "询问 " + this.selectedAgentLabel() + "…",
        agentLabel: this.selectedAgentLabel(),
        sending: this.isCreating,
        streaming: false,
        showScrollToBottom: false,
        showContextRing: false,
        contextLimitK: 0,
        bottomInsetVp: this.bottomInsetVp,
        keyboardVp: this.keyboardVp,
        isDark: this.isDark(),
        allowDefaultSelectionFallback: AppStore.getInstance().isPreviewMode(),
        selectionGroups: this.liveSelections,
        onSelectOption: (groupId: string, value: string) => {
          this.onSelectAgentOption(groupId, value);
        },
        onSend: () => {
          this.handleCreateSession();
        },
        onAttachmentAction: (kind: string) => {
          AppStore.getInstance().showToast("已选择插入方式：" + kind);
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
      blurStyle: BlurStyle.NONE,
      backgroundColor: AppTheme.groupedCanvas(this.isDark()),
      onDisappear: () => {
        this.pickerOpen = false;
      },
    })
  }
}
