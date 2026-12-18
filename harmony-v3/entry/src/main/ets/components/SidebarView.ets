import { ListDevicesResponseDeviceRecord } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppGlassButton, AppGlassCircleButton } from "./AppGlassButton";
import { AppSymbol } from "./AppSymbol";
import { DeviceStatusIcon, SessionAgentBadge } from "./DeviceStatusIcon";
import { SoftEdgeOverlay } from "./SoftEdgeOverlay";
import { AppStore, MainDestination, MergedSessionItem } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GlassKind, GlassMaterial, supportsImmersiveGlass } from "../uikit/GlassMaterial";

/**
 * Page 2 (Sidebar) — 1:1 pixel-aligned port of `ios-v3/AgentsAnywhere/Shell/SidebarView.swift`
 * and `android-v3/app/.../ui/Sidebar.kt`:
 * - Floating `AAWordmark(24)` header over cosine-eased `SoftEdgeOverlay` (`.scrollEdgeEffectStyle(.soft)`)
 * - 2-pane horizontal slide (`Home Pane` <-> `Encrypted Device Pane`)
 * - Outlined `+ 新对话` (`42vp` capsule) + `云盘` (`40vp` capsule row)
 * - Collapsible `工作设备`, `置顶`, and day-bucketed `最近` (`今天 / 昨天 / 过去 7 天 / 更早` + relative time)
 * - Real 26 Agent SVG brand marks (`SessionAgentBadge`) + native `bindMenu` device actions
 * - Signature bottom floating Liquid Glass bar: natural-width prominent `[✏ 新对话]` + circular Liquid Glass `[Avatar]`
 */
@Component
export struct SidebarView {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_system_dark") systemDark: boolean = false;
  @Prop isSplitWide: boolean = false;

  @State private devicesExpanded: boolean = true;
  @State private pinnedExpanded: boolean = true;
  @State private projectsExpanded: boolean = true;
  @State private recentExpanded: boolean = true;
  @State private drillDeviceId: string = "";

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

  private surfaceBg(): string {
    return AppTheme.sidebarBackground(this.isDark(), this.isSplitWide);
  }

  private selectionFill(): string {
    return AppTheme.sidebarSelectionFill(this.isDark(), this.isSplitWide);
  }

  private userInitial(): string {
    const u = AppStore.getInstance().user;
    if (u !== null) {
      return u.initials;
    }
    return "A";
  }

  private isIsolatedDevice(dev: ListDevicesResponseDeviceRecord): boolean {
    return dev.modeHint === "encrypted" || AppStore.getInstance().isDeviceDowngraded(dev) || dev.ownership === "shared";
  }

  private homePinnedSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const store: AppStore = AppStore.getInstance();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      const s: MergedSessionItem = store.sessions[i];
      const dev = store.deviceById(s.deviceId);
      if (s.pinned && (dev === null || !this.isIsolatedDevice(dev))) {
        out.push(s);
      }
    }
    return out;
  }

  private homeProjectPaths(): Array<string> {
    const _r: number = this.storeRev;
    const store: AppStore = AppStore.getInstance();
    const seen: Set<string> = new Set<string>();
    const out: Array<string> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      const s: MergedSessionItem = store.sessions[i];
      const dev = store.deviceById(s.deviceId);
      if (s.cwd.length > 0 && (dev === null || !this.isIsolatedDevice(dev)) && !seen.has(s.cwd)) {
        seen.add(s.cwd);
        out.push(s.cwd);
      }
    }
    return out;
  }

  private projectDisplayName(cwd: string): string {
    const parts: Array<string> = cwd.split("/");
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].length > 0) {
        return parts[i];
      }
    }
    return cwd;
  }

  private projectSessionCount(cwd: string): number {
    const store: AppStore = AppStore.getInstance();
    let count: number = 0;
    for (let i = 0; i < store.sessions.length; i++) {
      if (store.sessions[i].cwd === cwd) {
        count += 1;
      }
    }
    return count;
  }

  private homeRecentSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const store: AppStore = AppStore.getInstance();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      const s: MergedSessionItem = store.sessions[i];
      const dev = store.deviceById(s.deviceId);
      if (!s.pinned && (dev === null || !this.isIsolatedDevice(dev))) {
        out.push(s);
      }
    }
    return out;
  }

  private drillDevice(): ListDevicesResponseDeviceRecord | null {
    if (this.drillDeviceId.length === 0) {
      return null;
    }
    return AppStore.getInstance().deviceById(this.drillDeviceId);
  }

  private drillSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const store: AppStore = AppStore.getInstance();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      if (store.sessions[i].deviceId === this.drillDeviceId) {
        out.push(store.sessions[i]);
      }
    }
    return out;
  }

  private formatRelativeAge(iso: string): string {
    const ts: number = Date.parse(iso);
    if (Number.isNaN(ts)) {
      return "";
    }
    const diffSec: number = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) {
      return "刚刚";
    }
    const mins: number = Math.floor(diffSec / 60);
    if (mins < 60) {
      return mins.toString() + " 分钟前";
    }
    const hrs: number = Math.floor(mins / 60);
    if (hrs < 24) {
      return hrs.toString() + " 小时前";
    }
    const days: number = Math.floor(hrs / 24);
    if (days === 1) {
      return "昨天";
    }
    if (days < 7) {
      return days.toString() + " 天前";
    }
    const d: Date = new Date(ts);
    return (d.getMonth() + 1).toString() + "/" + d.getDate().toString();
  }

  @Builder
  private buildSectionHeader(title: string, expanded: boolean, onToggle: () => void, showAdd: boolean) {
    Row({ space: 4 }) {
      Text(title)
        .fontSize(14)
        .fontWeight(600)
        .fontColor(AppTheme.secondaryText(this.isDark()))
        .onClick(() => onToggle())

      Blank()

      if (showAdd) {
        Column() {
          AppSymbol({
            name: "plus",
            iconSize: 15,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .width(28)
        .height(28)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .onClick(() => this.onOpenAddDevice())
      }

      Column() {
        AppSymbol({
          name: "chevron.right",
          iconSize: 14,
          iconColor: AppTheme.secondaryText(this.isDark()),
        })
          .rotate({ angle: expanded ? 90 : 0 })
          .animation({ duration: 220, curve: Curve.FastOutSlowIn })
      }
      .width(28)
      .height(28)
      .justifyContent(FlexAlign.Center)
      .alignItems(HorizontalAlign.Center)
      .onClick(() => onToggle())
    }
    .width("100%")
    .height(34)
    .padding({ left: 12, right: 6 })
    .margin({ top: 10 })
    .alignItems(VerticalAlign.Center)
  }

  @Builder
  private buildDeviceMenu(device: ListDevicesResponseDeviceRecord) {
    Menu() {
      MenuItem({ content: "打开设备概览" })
        .onClick(() => {
          this.onSelectDestination(MainDestination.device(device.id));
        })
      MenuItem({ content: "在此设备新建对话" })
        .onClick(() => {
          this.onSelectDestination(MainDestination.newSession(device.id));
        })
      if (device.modeHint === "encrypted" && !AppStore.getInstance().isDevicePaired(device.id) && device.presence === "online") {
        MenuItem({ content: "核对 8 位安全码配对" })
          .onClick(() => {
            this.onOpenPairing(device);
          })
      }
      MenuItem({ content: "设备设置" })
        .onClick(() => {
          this.onOpenDeviceSettings(device);
        })
    }
  }

  @Builder
  private buildSessionRow(item: MergedSessionItem, showAge: boolean) {
    Row({ space: 10 }) {
      SessionAgentBadge({
        agentId: item.agent,
        deviceId: item.deviceId,
        deviceColor: AppStore.getInstance().deviceById(item.deviceId)?.color ?? "",
        showDeviceDot: this.drillDeviceId.length === 0,
        isDark: this.isDark(),
      })

      Column({ space: 2 }) {
        Row({ space: 6 }) {
          Text(item.title)
            .fontSize(16)
            .fontWeight(
              AppStore.getInstance().destination.kind === "chat" &&
                AppStore.getInstance().destination.sessionId === item.sessionId
                ? FontWeight.Medium
                : FontWeight.Regular,
            )
            .fontColor(AppTheme.primaryText(this.isDark()))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          if (item.unread) {
            Row()
              .width(7)
              .height(7)
              .borderRadius(3.5)
              .backgroundColor(AppTheme.STATUS_POSITIVE)
          } else if (showAge) {
            Text(this.formatRelativeAge(item.updatedAt))
              .fontSize(12)
              .fontColor(AppTheme.tertiaryText(this.isDark()))
          }
        }
        .width("100%")
        .alignItems(VerticalAlign.Center)

        if (item.cwd.length > 0) {
          Text(item.cwd)
            .fontSize(12)
            .fontColor(AppTheme.tertiaryText(this.isDark()))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width("100%")
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
    }
    .width("100%")
    .constraintSize({ minHeight: 46 })
    .padding({ left: 12, right: 12, top: 6, bottom: 6 })
    .borderRadius(23)
    .backgroundColor(
      AppStore.getInstance().destination.kind === "chat" &&
        AppStore.getInstance().destination.sessionId === item.sessionId
        ? this.selectionFill()
        : Color.Transparent,
    )
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      this.onSelectDestination(MainDestination.chat(item.deviceId, item.sessionId));
    })
  }

  @Builder
  private buildHomePane() {
    Scroll() {
      Column({ space: 4 }) {
        // 1. Outlined `+ 新对话` capsule (exact iOS 42vp height, 17fp medium, Lucide `plus` 18vp)
        Row({ space: 9 }) {
          AppSymbol({
            name: "plus",
            iconSize: 18,
            iconColor: AppTheme.primaryText(this.isDark()),
          })
          Text("新对话")
            .fontSize(16)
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
            ? this.selectionFill()
            : Color.Transparent,
        )
        .border({ width: 1, color: AppTheme.border(this.isDark()) })
        .onClick(() => {
          this.onSelectDestination(MainDestination.newSession());
        })

        // 2. `云盘` capsule row (exact iOS 40vp height, Lucide `cloud` 18vp)
        Row({ space: 10 }) {
          AppSymbol({
            name: "cloud",
            iconSize: 18,
            iconColor: AppTheme.primaryText(this.isDark()),
          })
          Text("云盘")
            .fontSize(16)
            .fontWeight(
              AppStore.getInstance().destination.kind === "drive" ? FontWeight.Medium : FontWeight.Regular,
            )
            .fontColor(AppTheme.primaryText(this.isDark()))
          Blank()
        }
        .width("100%")
        .height(40)
        .padding({ left: 12, right: 12 })
        .borderRadius(20)
        .backgroundColor(
          AppStore.getInstance().destination.kind === "drive"
            ? this.selectionFill()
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
              .fontSize(13)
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

                  Text(device.name)
                    .fontSize(16)
                    .fontWeight(
                      AppStore.getInstance().destination.kind === "device" &&
                        AppStore.getInstance().destination.deviceId === device.id
                        ? FontWeight.Medium
                        : FontWeight.Regular,
                    )
                    .fontColor(
                      device.presence === "online"
                        ? AppTheme.primaryText(this.isDark())
                        : AppTheme.secondaryText(this.isDark()),
                    )
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)

                  if (this.isIsolatedDevice(device)) {
                    AppSymbol({
                      name: "chevron.right",
                      iconSize: 15,
                      iconColor: AppTheme.tertiaryText(this.isDark()),
                    })
                  } else {
                    Column() {
                      AppSymbol({
                        name: "ellipsis",
                        iconSize: 15,
                        iconColor: AppTheme.tertiaryText(this.isDark()),
                      })
                    }
                    .width(28)
                    .height(28)
                    .justifyContent(FlexAlign.Center)
                    .alignItems(HorizontalAlign.Center)
                    .bindMenu(this.buildDeviceMenu(device))
                  }
                }
                .width("100%")
                .height(42)
                .padding({ left: 12, right: 8 })
                .borderRadius(21)
                .backgroundColor(
                  AppStore.getInstance().destination.kind === "device" &&
                    AppStore.getInstance().destination.deviceId === device.id
                    ? this.selectionFill()
                    : Color.Transparent,
                )
                .alignItems(VerticalAlign.Center)
                .bindContextMenu(this.buildDeviceMenu(device), ResponseType.LongPress)
                .onClick(() => {
                  if (this.isIsolatedDevice(device)) {
                    this.drillDeviceId = device.id;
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
        if (this.homePinnedSessions().length > 0) {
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
              this.homePinnedSessions(),
              (item: MergedSessionItem) => {
                this.buildSessionRow(item, false)
              },
              (item: MergedSessionItem) => item.key() + "|" + item.updatedAt,
            )
          }
        }

        // 4.5 `项目` section (matches iOS SidebarView hierarchy: 工作设备 -> 置顶 -> 项目 -> 最近)
        if (this.homeProjectPaths().length > 0) {
          this.buildSectionHeader(
            "项目",
            this.projectsExpanded,
            () => {
              this.projectsExpanded = !this.projectsExpanded;
            },
            false,
          )
          if (this.projectsExpanded) {
            ForEach(
              this.homeProjectPaths(),
              (cwd: string) => {
                Row({ space: 10 }) {
                  AppSymbol({
                    name: "folder",
                    iconSize: 17,
                    iconColor: AppTheme.secondaryText(this.isDark()),
                  })
                  Text(this.projectDisplayName(cwd))
                    .fontSize(15)
                    .fontColor(AppTheme.primaryText(this.isDark()))
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .layoutWeight(1)
                  Text(this.projectSessionCount(cwd).toString())
                    .fontSize(12)
                    .fontColor(AppTheme.tertiaryText(this.isDark()))
                }
                .width("100%")
                .height(40)
                .padding({ left: 12, right: 12 })
                .borderRadius(20)
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  this.onSelectDestination(MainDestination.newSession("", cwd));
                })
              },
              (cwd: string) => cwd,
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
          if (AppStore.getInstance().sessionsLoading && this.homeRecentSessions().length === 0) {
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
          } else if (this.homeRecentSessions().length === 0) {
            Text("还没有最近的对话")
              .fontSize(13)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .width("100%")
          } else {
            ForEach(
              this.homeRecentSessions(),
              (item: MergedSessionItem) => {
                this.buildSessionRow(item, true)
              },
              (item: MergedSessionItem) => item.key() + "|" + item.updatedAt,
            )
          }
        }
      }
      .width("100%")
      .padding({
        left: 10,
        right: 10,
        top: this.topInsetVp + 58,
        bottom: Math.max(24, this.bottomInsetVp) + 78,
      })
    }
    .align(Alignment.TopStart)
    .width("100%")
    .height("100%")
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  private buildEncryptedDrillPane() {
    Scroll() {
      Column({ space: 12 }) {
        // Back button + Device header
        Row({ space: 8 }) {
          Row({ space: 4 }) {
            AppSymbol({
              name: "chevron.left",
              iconSize: 17,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
            Text("工作区")
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.primaryText(this.isDark()))
          }
          .height(34)
          .padding({ left: 6, right: 10 })
          .borderRadius(17)
          .backgroundColor(this.selectionFill())
          .onClick(() => {
            this.drillDeviceId = "";
          })

          Blank()

          if (this.drillDevice() !== null) {
            Column() {
              AppSymbol({
                name: "gearshape",
                iconSize: 17,
                iconColor: AppTheme.secondaryText(this.isDark()),
              })
            }
            .width(34)
            .height(34)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .onClick(() => {
              const d = this.drillDevice();
              if (d !== null) {
                this.onOpenDeviceSettings(d);
              }
            })
          }
        }
        .width("100%")
        .padding({ left: 4, right: 4 })

        if (this.drillDevice() !== null) {
          Column({ space: 6 }) {
            Row({ space: 8 }) {
              DeviceStatusIcon({
                deviceId: this.drillDevice()!.id,
                customColor: this.drillDevice()!.color ?? "",
                presence: this.drillDevice()!.presence,
                modeHint: this.drillDevice()!.modeHint,
                isPaired: AppStore.getInstance().isDevicePaired(this.drillDevice()!.id),
                isDowngraded: AppStore.getInstance().isDeviceDowngraded(this.drillDevice()!),
                isShared: this.drillDevice()!.ownership === "shared",
                isDark: this.isDark(),
              })
              Text(this.drillDevice()!.name)
                .fontSize(20)
                .fontWeight(FontWeight.Bold)
                .fontColor(AppTheme.primaryText(this.isDark()))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
            }
            .width("100%")

            Text(
              this.drillDevice()!.presence !== "online"
                ? "端到端加密 · 离线"
                : (AppStore.getInstance().isDevicePaired(this.drillDevice()!.id)
                    ? "端到端加密 · 已连接"
                    : "端到端加密 · 未配对"),
            )
              .fontSize(13)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .width("100%")
          }
          .width("100%")
          .padding({ left: 10, right: 10, top: 4, bottom: 4 })

          if (!AppStore.getInstance().isDevicePaired(this.drillDevice()!.id)) {
            Column({ space: 12 }) {
              Text("此设备已开启端到端加密，核对 8 位安全码后可在此独立查看对话与项目。")
                .fontSize(13)
                .lineHeight(19)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .width("100%")

              if (this.drillDevice()!.presence === "online") {
                AppGlassButton({
                  title: "核对 8 位安全码",
                  iconSymbol: "checkmark.shield",
                  prominent: true,
                  compact: true,
                  isDark: this.isDark(),
                  onPress: () => {
                    const d = this.drillDevice();
                    if (d !== null) {
                      this.onOpenPairing(d);
                    }
                  },
                })
              }
            }
            .width("100%")
            .padding(14)
            .borderRadius(18)
            .backgroundColor(AppTheme.cardFill(this.isDark()))
          } else {
            // Paired encrypted device actions + sessions
            Row({ space: 9 }) {
              AppSymbol({
                name: "desktopcomputer",
                iconSize: 17,
                iconColor: AppTheme.primaryText(this.isDark()),
              })
              Text("设备概览与终端")
                .fontSize(15)
                .fontWeight(FontWeight.Medium)
                .fontColor(AppTheme.primaryText(this.isDark()))
              Blank()
            }
            .width("100%")
            .height(40)
            .padding({ left: 12, right: 12 })
            .borderRadius(20)
            .backgroundColor(this.selectionFill())
            .onClick(() => {
              const d = this.drillDevice();
              if (d !== null) {
                this.onSelectDestination(MainDestination.device(d.id));
              }
            })

            if (this.drillSessions().length === 0) {
              Text("此加密设备上还没有对话")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding({ left: 12, top: 12 })
                .width("100%")
            } else {
              ForEach(
                this.drillSessions(),
                (item: MergedSessionItem) => {
                  this.buildSessionRow(item, true)
                },
                (item: MergedSessionItem) => item.key() + "|" + item.updatedAt,
              )
            }
          }
        }
      }
      .width("100%")
      .padding({
        left: 10,
        right: 10,
        top: this.topInsetVp + 58,
        bottom: Math.max(24, this.bottomInsetVp) + 78,
      })
    }
    .align(Alignment.TopStart)
    .width("100%")
    .height("100%")
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      // 2-pane horizontal slide track (Home Pane <-> Encrypted Device Drill-down)
      Stack() {
        Column() {
          this.buildHomePane()
        }
        .width("100%")
        .height("100%")
        .translate({ x: this.drillDeviceId.length > 0 ? -320 : 0 })
        .opacity(this.drillDeviceId.length > 0 ? 0 : 1)
        .hitTestBehavior(this.drillDeviceId.length > 0 ? HitTestMode.None : HitTestMode.Default)
        .animation({ duration: 260, curve: Curve.FastOutSlowIn })

        if (this.drillDeviceId.length > 0) {
          Column() {
            this.buildEncryptedDrillPane()
          }
          .width("100%")
          .height("100%")
          .transition(
            TransitionEffect.translate({ x: 280 })
              .combine(TransitionEffect.OPACITY)
              .animation({ duration: 260, curve: Curve.FastOutSlowIn }),
          )
        }
      }
      .width("100%")
      .height("100%")
      .clip(true)

      // Top soft edge blur + floating `AAWordmark(24)` (1:1 iOS `.scrollEdgeEffectStyle(.soft)`)
      SoftEdgeOverlay({
        edge: "top",
        totalHeightVp: this.topInsetVp + 66,
        safePlateauRatio: 0.56,
        isDark: this.isDark(),
        surfaceHex: this.surfaceBg(),
      })

      Row() {
        AAWordmark({ wordSize: 24, isDark: this.isDark() })
        Blank()
      }
      .width("100%")
      .height(this.topInsetVp + 52)
      .padding({ left: 16, right: 16, top: this.topInsetVp + 4 })
      .alignItems(VerticalAlign.Center)
      .hitTestBehavior(HitTestMode.None)

      // Bottom Signature Floating Liquid Glass Bar (`[✏ 新对话]` + `[Avatar]`)
      // Exact iOS `SidebarView.swift:133`: `.scrollEdgeEffectHidden(true, for: .bottom)` (zero muddy bottom haze)
      Column() {
        Blank()
        Row({ space: 10 }) {
            // Left: Natural-width prominent Liquid Glass `[✏ 新对话]` capsule (exact iOS SidebarView:1307!)
            AppGlassButton({
              title: "新对话",
              iconSymbol: "square.and.pencil",
              prominent: true,
              compact: false,
              fullWidth: false,
              isDark: this.isDark(),
              onPress: () => {
                this.onSelectDestination(
                  MainDestination.newSession(this.drillDeviceId.length > 0 ? this.drillDeviceId : ""),
                );
              },
            })

            Blank()

            // Right: Circular `44vp` Liquid Glass `[Account Avatar]` button (exact iOS SidebarView:1318!)
            if (supportsImmersiveGlass()) {
              Button({ type: ButtonType.Circle, stateEffect: false }) {
                Column() {
                  Text(this.userInitial())
                    .fontSize(15)
                    .fontWeight(600)
                    .fontColor(AppTheme.primaryControlForeground(this.isDark()))
                }
                .width(36)
                .height(36)
                .borderRadius(18)
                .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
                .justifyContent(FlexAlign.Center)
                .alignItems(HorizontalAlign.Center)
              }
              .width(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
              .height(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
              .backgroundColor(Color.Transparent)
              .systemMaterial(GlassMaterial.immersiveFor(GlassKind.THIN, this.isDark(), true))
              .onClick(() => {
                this.onOpenSettings();
              })
            } else {
              Button({ type: ButtonType.Circle, stateEffect: false }) {
                Column() {
                  Text(this.userInitial())
                    .fontSize(15)
                    .fontWeight(600)
                    .fontColor(AppTheme.primaryControlForeground(this.isDark()))
                }
                .width(36)
                .height(36)
                .borderRadius(18)
                .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
                .justifyContent(FlexAlign.Center)
                .alignItems(HorizontalAlign.Center)
              }
              .width(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
              .height(AppMetrics.TOOLBAR_BUTTON_DIAMETER)
              .backgroundColor(Color.Transparent)
              .backgroundEffect(
                GlassMaterial.gpuEffect(GlassKind.THIN, this.isDark(), false),
                { disableSystemAdaptation: true },
              )
              .border({ width: 0.6, color: GlassMaterial.rimColor(this.isDark(), false) })
              .shadow(GlassMaterial.shadow(GlassKind.THIN, this.isDark()))
              .onClick(() => {
                this.onOpenSettings();
              })
            }
          }
          .width("100%")
          .padding({ left: 14, right: 14, bottom: Math.max(14, this.bottomInsetVp) })
          .alignItems(VerticalAlign.Center)
      }
      .width("100%")
      .height("100%")
      .hitTestBehavior(HitTestMode.Transparent)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(this.surfaceBg())
  }
}
