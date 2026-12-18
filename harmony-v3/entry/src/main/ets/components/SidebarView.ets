import { ListDevicesResponseDeviceRecord } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppSymbol } from "./AppSymbol";
import { DeviceStatusIcon, SessionAgentBadge } from "./DeviceStatusIcon";
import { AppStore, MainDestination, MergedSessionItem } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";

/**
 * Page 2 (Sidebar) — 1:1 port of `ios-v3/AgentsAnywhere/Shell/SidebarView.swift`:
 * - `AAWordmark(24)` top header
 * - `+ 新对话` outlined wireframe capsule + `云盘` capsule row
 * - Collapsible `工作设备` section with `DeviceStatusIcon` + `+` button
 * - Collapsible `置顶` & `最近` merged sessions with `SessionAgentBadge` & capsule selection fill
 * - Signature bottom floating Liquid Glass `[新对话] + [Account Avatar / 设置]` bar
 */
@Component
export struct SidebarView {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_system_dark") systemDark: boolean = false;

  @State private devicesExpanded: boolean = true;
  @State private pinnedExpanded: boolean = true;
  @State private recentExpanded: boolean = true;

  onSelectDestination: (dest: MainDestination) => void = () => {};
  onOpenSettings: () => void = () => {};
  onOpenAddDevice: () => void = () => {};
  onOpenDeviceSettings: (device: ListDevicesResponseDeviceRecord) => void = () => {};
  onOpenPairing: (device: ListDevicesResponseDeviceRecord) => void = () => {};

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private userInitial(): string {
    const u = AppStore.getInstance().user;
    if (u !== null) {
      return u.initials;
    }
    return "A";
  }

  private pinnedSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const all: Array<MergedSessionItem> = AppStore.getInstance().sessions;
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].pinned) {
        out.push(all[i]);
      }
    }
    return out;
  }

  private recentSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const all: Array<MergedSessionItem> = AppStore.getInstance().sessions;
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < all.length; i++) {
      if (!all[i].pinned) {
        out.push(all[i]);
      }
    }
    return out;
  }

  @Builder
  private buildSectionHeader(title: string, expanded: boolean, onToggle: () => void, showAdd: boolean) {
    Row() {
      Row({ space: 6 }) {
        AppSymbol({
          name: expanded ? "chevron.down" : "chevron.right",
          iconSize: 12,
          iconColor: AppTheme.tertiaryText(this.isDark()),
        })
        Text(title)
          .fontSize(12)
          .fontWeight(600)
          .fontColor(AppTheme.secondaryText(this.isDark()))
      }
      .layoutWeight(1)
      .height(32)
      .alignItems(VerticalAlign.Center)
      .onClick(() => onToggle())

      if (showAdd) {
        Button({ type: ButtonType.Circle }) {
          AppSymbol({
            name: "plus",
            iconSize: 15,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .width(28)
        .height(28)
        .backgroundColor(Color.Transparent)
        .onClick(() => this.onOpenAddDevice())
      }
    }
    .width("100%")
    .padding({ left: 10, right: 6, top: 10, bottom: 2 })
  }

  @Builder
  private buildSessionRow(item: MergedSessionItem) {
    Row({ space: 10 }) {
      SessionAgentBadge({
        agentId: item.agent,
        deviceId: item.deviceId,
        deviceColor: AppStore.getInstance().deviceById(item.deviceId)?.color ?? "",
        showDeviceDot: true,
        isDark: this.isDark(),
      })

      Column({ space: 2 }) {
        Text(item.title)
          .fontSize(14)
          .fontWeight(
            AppStore.getInstance().destination.kind === "chat" &&
              AppStore.getInstance().destination.sessionId === item.sessionId
              ? 600
              : FontWeight.Regular,
          )
          .fontColor(AppTheme.primaryText(this.isDark()))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width("100%")

        if (item.cwd.length > 0) {
          Text(item.cwd)
            .fontSize(11)
            .fontColor(AppTheme.tertiaryText(this.isDark()))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width("100%")
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      if (item.unread) {
        Row()
          .width(7)
          .height(7)
          .borderRadius(3.5)
          .backgroundColor(AppTheme.STATUS_POSITIVE)
      }
    }
    .width("100%")
    .height(44)
    .padding({ left: 12, right: 12 })
    .borderRadius(22)
    .backgroundColor(
      AppStore.getInstance().destination.kind === "chat" &&
        AppStore.getInstance().destination.sessionId === item.sessionId
        ? AppTheme.sidebarSelectionFill(this.isDark())
        : Color.Transparent,
    )
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      this.onSelectDestination(MainDestination.chat(item.deviceId, item.sessionId));
    })
  }

  build() {
    Column() {
      // Top Wordmark header
      Row() {
        AAWordmark({ wordSize: 24, isDark: this.isDark() })
        Blank()
      }
      .width("100%")
      .padding({ left: 18, right: 16, top: this.topInsetVp + 8, bottom: 8 })
      .alignItems(VerticalAlign.Center)

      // Scrollable navigation body
      Scroll() {
        Column({ space: 4 }) {
          // 1. Outlined `+ 新对话` capsule
          Row({ space: 10 }) {
            AppSymbol({
              name: "plus",
              iconSize: 16,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
            Text("新对话")
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
            Blank()
          }
          .width("100%")
          .height(42)
          .padding({ left: 14, right: 14 })
          .borderRadius(21)
          .backgroundColor(
            AppStore.getInstance().destination.kind === "newSession"
              ? AppTheme.sidebarSelectionFill(this.isDark())
              : Color.Transparent,
          )
          .border({ width: 0.8, color: AppTheme.borderStrong(this.isDark()) })
          .onClick(() => {
            this.onSelectDestination(MainDestination.newSession());
          })

          // 2. `云盘` capsule row
          Row({ space: 10 }) {
            AppSymbol({
              name: "cloud",
              iconSize: 16,
              iconColor: AppTheme.secondaryText(this.isDark()),
            })
            Text("云盘")
              .fontSize(15)
              .fontWeight(
                AppStore.getInstance().destination.kind === "drive" ? 600 : FontWeight.Regular,
              )
              .fontColor(AppTheme.primaryText(this.isDark()))
            Blank()
          }
          .width("100%")
          .height(42)
          .padding({ left: 14, right: 14 })
          .borderRadius(21)
          .backgroundColor(
            AppStore.getInstance().destination.kind === "drive"
              ? AppTheme.sidebarSelectionFill(this.isDark())
              : Color.Transparent,
          )
          .onClick(() => {
            this.onSelectDestination(MainDestination.drive("/"));
          })

          // 3. `工作设备` section
          this.buildSectionHeader(
            "工作设备",
            this.devicesExpanded,
            () => {
              this.devicesExpanded = !this.devicesExpanded;
            },
            true,
          )

          if (this.devicesExpanded) {
            if (AppStore.getInstance().devicesError.length > 0 && AppStore.getInstance().devices.length === 0) {
              Text(AppStore.getInstance().devicesError)
                .fontSize(12)
                .fontColor(AppTheme.danger(this.isDark()))
                .padding({ left: 12, right: 12, top: 4, bottom: 4 })
                .width("100%")
            } else if (!AppStore.getInstance().devicesLoaded && AppStore.getInstance().devices.length === 0) {
              Row({ space: 8 }) {
                LoadingProgress()
                  .width(14)
                  .height(14)
                  .color(AppTheme.secondaryText(this.isDark()))
                Text("正在连接设备…")
                  .fontSize(13)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
              }
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .width("100%")
            } else if (AppStore.getInstance().devices.length === 0) {
              Text("还没有已连接的工作设备")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                .width("100%")
            } else {
              ForEach(
                AppStore.getInstance().devices,
                (device: ListDevicesResponseDeviceRecord) => {
                  Row({ space: 10 }) {
                    DeviceStatusIcon({
                      deviceId: device.id,
                      customColor: device.color ?? "",
                      presence: device.presence,
                      modeHint: device.modeHint,
                      isPaired: AppStore.getInstance().isDevicePaired(device.id),
                      isDowngraded: AppStore.getInstance().isDeviceDowngraded(device),
                      isShared: device.ownership === "shared",
                      isDark: this.isDark(),
                    })

                    Column({ space: 1 }) {
                      Text(device.name)
                        .fontSize(14)
                        .fontWeight(
                          AppStore.getInstance().destination.kind === "device" &&
                            AppStore.getInstance().destination.deviceId === device.id
                            ? 600
                            : FontWeight.Regular,
                        )
                        .fontColor(AppTheme.primaryText(this.isDark()))
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .width("100%")

                      Text(
                        device.presence === "online"
                          ? (device.modeHint === "encrypted"
                              ? (AppStore.getInstance().isDevicePaired(device.id) ? "端到端加密 · 在线" : "需核对安全码")
                              : "在线")
                          : "离线",
                      )
                        .fontSize(11)
                        .fontColor(AppTheme.tertiaryText(this.isDark()))
                        .width("100%")
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)

                    Button({ type: ButtonType.Circle }) {
                      AppSymbol({
                        name: "gear",
                        iconSize: 15,
                        iconColor: AppTheme.tertiaryText(this.isDark()),
                      })
                    }
                    .width(28)
                    .height(28)
                    .backgroundColor(Color.Transparent)
                    .onClick(() => {
                      this.onOpenDeviceSettings(device);
                    })
                  }
                  .width("100%")
                  .height(44)
                  .padding({ left: 12, right: 6 })
                  .borderRadius(22)
                  .backgroundColor(
                    AppStore.getInstance().destination.kind === "device" &&
                      AppStore.getInstance().destination.deviceId === device.id
                      ? AppTheme.sidebarSelectionFill(this.isDark())
                      : Color.Transparent,
                  )
                  .alignItems(VerticalAlign.Center)
                  .onClick(() => {
                    if (
                      device.modeHint === "encrypted" &&
                      !AppStore.getInstance().isDevicePaired(device.id) &&
                      device.presence === "online"
                    ) {
                      this.onOpenPairing(device);
                    } else {
                      this.onSelectDestination(MainDestination.device(device.id));
                    }
                  })
                },
                (device: ListDevicesResponseDeviceRecord) =>
                  device.id + "|" + device.presence + "|" + device.name + "|" + (device.color ?? ""),
              )
            }
          }

          // 4. `置顶` section
          if (this.pinnedSessions().length > 0) {
            this.buildSectionHeader(
              "置顶",
              this.pinnedExpanded,
              () => {
                this.pinnedExpanded = !this.pinnedExpanded;
              },
              false,
            )
            if (this.pinnedExpanded) {
              ForEach(
                this.pinnedSessions(),
                (item: MergedSessionItem) => {
                  this.buildSessionRow(item)
                },
                (item: MergedSessionItem) => item.key() + "|" + item.updatedAt,
              )
            }
          }

          // 5. `最近` section
          this.buildSectionHeader(
            "最近",
            this.recentExpanded,
            () => {
              this.recentExpanded = !this.recentExpanded;
            },
            false,
          )

          if (this.recentExpanded) {
            if (AppStore.getInstance().sessionsLoading && this.recentSessions().length === 0) {
              Row({ space: 8 }) {
                LoadingProgress()
                  .width(14)
                  .height(14)
                  .color(AppTheme.secondaryText(this.isDark()))
                Text("正在同步对话…")
                  .fontSize(13)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
              }
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .width("100%")
            } else if (this.recentSessions().length === 0) {
              Text("还没有最近的对话")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                .width("100%")
            } else {
              ForEach(
                this.recentSessions(),
                (item: MergedSessionItem) => {
                  this.buildSessionRow(item)
                },
                (item: MergedSessionItem) => item.key() + "|" + item.updatedAt,
              )
            }
          }
        }
        .width("100%")
        .padding({ left: 10, right: 10, bottom: 16 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
      .scrollBar(BarState.Off)

      // Bottom Floating Liquid Glass bar: Account Avatar/Name -> Settings
      Row({ space: 10 }) {
        Row({ space: 10 }) {
          Column() {
            Text(this.userInitial())
              .fontSize(14)
              .fontWeight(600)
              .fontColor(AppTheme.primaryControlForeground(this.isDark()))
          }
          .width(32)
          .height(32)
          .borderRadius(16)
          .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)

          Column({ space: 1 }) {
            Text(AppStore.getInstance().user?.label ?? "工作区账号")
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width("100%")
            Text(AppStore.getInstance().user?.email ?? AppStore.getInstance().serverUrl)
              .fontSize(11)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width("100%")
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          AppSymbol({
            name: "gear",
            iconSize: 18,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .layoutWeight(1)
        .height(48)
        .padding({ left: 8, right: 14 })
        .borderRadius(24)
        .backgroundColor(AppTheme.glassSurface(this.isDark()))
        .backgroundBlurStyle(BlurStyle.Thin)
        .border({ width: 0.8, color: AppTheme.glassBorder(this.isDark()) })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.onOpenSettings();
        })
      }
      .width("100%")
      .padding({ left: 12, right: 12, top: 8, bottom: Math.max(14, this.bottomInsetVp) })
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.sidebarBackground(this.isDark()))
  }
}
