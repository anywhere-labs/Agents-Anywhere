import { DevicePalette, DeviceSwatch, ListDevicesResponseDeviceRecord, PinnedDeviceRecord } from "@aa/core";
import { AppGlassButton } from "../components/AppGlassButton";
import { AppSymbol } from "../components/AppSymbol";
import { DeviceStatusIcon } from "../components/DeviceStatusIcon";
import { SheetHeader } from "../components/SheetHeader";
import { UnderlinedTextField } from "../components/UnderlinedTextField";
import { AppearanceMode, AppStore, HELP_CENTER_URL } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";

/**
 * Page 6 — 1:1 port of `ios-v3/AgentsAnywhere/Views/AccountSettingsSheet.swift`:
 * Grouped inset cards: Account hero, 外观 (跟随系统 / 浅色 / 深色), 语言, 加密与信任, 帮助与关于, 退出登录.
 */
@Component
export struct AccountSettingsSheet {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_system_dark") systemDark: boolean = false;
  onDismiss: () => void = () => {};

  @State private signingOut: boolean = false;

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private appearanceLabel(mode: AppearanceMode): string {
    if (mode === "light") {
      return "浅色";
    }
    if (mode === "dark") {
      return "深色";
    }
    return "跟随系统";
  }

  private userInitial(): string {
    const u = AppStore.getInstance().user;
    if (u !== null) {
      return u.initials;
    }
    return "A";
  }

  @Builder
  private buildGroupTitle(title: string) {
    Text(title)
      .fontSize(12)
      .fontWeight(600)
      .fontColor(AppTheme.secondaryText(this.isDark()))
      .width("100%")
      .padding({ left: 12, top: 8, bottom: 4 })
  }

  build() {
    Column() {
      SheetHeader({
        title: "设置",
        largeTitle: false,
        isDark: this.isDark(),
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 12 }) {
          // Account Hero Card
          Row({ space: 14 }) {
            Column() {
              Text(this.userInitial())
                .fontSize(24)
                .fontWeight(600)
                .fontColor(AppTheme.primaryControlForeground(this.isDark()))
            }
            .width(56)
            .height(56)
            .borderRadius(28)
            .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)

            Column({ space: 3 }) {
              Text(AppStore.getInstance().user?.label ?? "工作区账号")
                .fontSize(18)
                .fontWeight(FontWeight.Bold)
                .fontColor(AppTheme.primaryText(this.isDark()))
              Text(AppStore.getInstance().user?.email ?? "")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
              Text(AppStore.getInstance().serverUrl)
                .fontSize(11)
                .fontColor(AppTheme.tertiaryText(this.isDark()))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width("100%")
          .padding(16)
          .borderRadius(20)
          .backgroundColor(AppTheme.cardFill(this.isDark()))

          // Appearance Section
          this.buildGroupTitle("外观")
          Row({ space: 8 }) {
            ForEach(
              ["system", "light", "dark"] as Array<AppearanceMode>,
              (mode: AppearanceMode) => {
                Button(this.appearanceLabel(mode), { type: ButtonType.Capsule })
                  .height(38)
                  .layoutWeight(1)
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .backgroundColor(
                    AppStore.getInstance().appearance === mode
                      ? AppTheme.primaryControlBackground(this.isDark())
                      : AppTheme.cardFill(this.isDark()),
                  )
                  .fontColor(
                    AppStore.getInstance().appearance === mode
                      ? AppTheme.primaryControlForeground(this.isDark())
                      : AppTheme.primaryText(this.isDark()),
                  )
                  .onClick(() => {
                    AppStore.getInstance().setAppearance(mode);
                  })
              },
              (mode: AppearanceMode) => mode,
            )
          }
          .width("100%")

          // Language Section
          this.buildGroupTitle("界面语言")
          Row({ space: 8 }) {
            Button("简体中文", { type: ButtonType.Capsule })
              .height(38)
              .layoutWeight(1)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .backgroundColor(
                AppStore.getInstance().locale === "zh-CN"
                  ? AppTheme.primaryControlBackground(this.isDark())
                  : AppTheme.cardFill(this.isDark()),
              )
              .fontColor(
                AppStore.getInstance().locale === "zh-CN"
                  ? AppTheme.primaryControlForeground(this.isDark())
                  : AppTheme.primaryText(this.isDark()),
              )
              .onClick(() => {
                AppStore.getInstance().setLocale("zh-CN");
              })

            Button("English", { type: ButtonType.Capsule })
              .height(38)
              .layoutWeight(1)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .backgroundColor(
                AppStore.getInstance().locale === "en"
                  ? AppTheme.primaryControlBackground(this.isDark())
                  : AppTheme.cardFill(this.isDark()),
              )
              .fontColor(
                AppStore.getInstance().locale === "en"
                  ? AppTheme.primaryControlForeground(this.isDark())
                  : AppTheme.primaryText(this.isDark()),
              )
              .onClick(() => {
                AppStore.getInstance().setLocale("en");
              })
          }
          .width("100%")

          // Encryption & Trust Section
          this.buildGroupTitle("加密与信任")
          Column({ space: 8 }) {
            if (AppStore.getInstance().trustedDevices().length === 0) {
              Text("尚未配对端到端加密设备。配对后，设备的公钥指纹会保存在此。")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .width("100%")
            } else {
              ForEach(
                AppStore.getInstance().trustedDevices(),
                (rec: PinnedDeviceRecord) => {
                  Row({ space: 10 }) {
                    Column({ space: 2 }) {
                      Text(AppStore.getInstance().deviceById(rec.deviceId)?.name ?? rec.deviceId)
                        .fontSize(14)
                        .fontWeight(FontWeight.Medium)
                        .fontColor(AppTheme.primaryText(this.isDark()))
                      Text(rec.devicePub.slice(0, 20) + "…")
                        .fontSize(11)
                        .fontColor(AppTheme.tertiaryText(this.isDark()))
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)

                    Button("取消配对", { type: ButtonType.Capsule })
                      .height(30)
                      .fontSize(12)
                      .backgroundColor(AppTheme.secondaryFill(this.isDark()))
                      .fontColor(AppTheme.danger(this.isDark()))
                      .onClick(() => {
                        AppStore.getInstance().unpairDevice(rec.deviceId);
                      })
                  }
                  .width("100%")
                  .alignItems(VerticalAlign.Center)
                },
                (rec: PinnedDeviceRecord) => rec.deviceId,
              )
            }
          }
          .width("100%")
          .padding(16)
          .borderRadius(18)
          .backgroundColor(AppTheme.cardFill(this.isDark()))

          // About & Help
          this.buildGroupTitle("关于")
          Column() {
            Row() {
              Text("帮助中心")
                .fontSize(15)
                .fontColor(AppTheme.primaryText(this.isDark()))
                .layoutWeight(1)
              AppSymbol({
                name: "arrow.up.right",
                iconSize: 14,
                iconColor: AppTheme.secondaryText(this.isDark()),
              })
            }
            .width("100%")
            .height(46)
            .padding({ left: 16, right: 16 })
            .onClick(() => {
              AppStore.getInstance().openExternalUrl(HELP_CENTER_URL);
            })

            Divider().strokeWidth(0.5).color(AppTheme.border(this.isDark())).margin({ left: 16 })

            Row() {
              Text("客户端版本")
                .fontSize(15)
                .fontColor(AppTheme.primaryText(this.isDark()))
                .layoutWeight(1)
              Text("3.0.0-harmony")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark()))
            }
            .width("100%")
            .height(46)
            .padding({ left: 16, right: 16 })
          }
          .width("100%")
          .borderRadius(18)
          .backgroundColor(AppTheme.cardFill(this.isDark()))

          // Sign out
          Column() {
            Button(this.signingOut ? "正在退出…" : "退出登录", { type: ButtonType.Capsule })
              .width("100%")
              .height(48)
              .fontSize(15)
              .fontWeight(600)
              .backgroundColor(AppTheme.cardFill(this.isDark()))
              .fontColor(AppTheme.danger(this.isDark()))
              .enabled(!this.signingOut)
              .onClick(() => {
                this.signingOut = true;
                AppStore.getInstance().signOut().finally(() => {
                  this.signingOut = false;
                  this.onDismiss();
                });
              })
          }
          .width("100%")
          .padding({ top: 10 })

          Text("Agents Anywhere · HarmonyOS")
            .fontSize(12)
            .fontColor(AppTheme.tertiaryText(this.isDark()))
            .padding({ top: 8, bottom: 20 })
        }
        .width("100%")
        .padding({ left: 18, right: 18, top: 6, bottom: 32 })
        .alignItems(HorizontalAlign.Center)
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }
}

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Views/DeviceSettingsSheet.swift`:
 * Device rename, 16-color semantic swatch picker, E2EE pairing/unpairing, and device deletion.
 */
@Component
export struct DeviceSettingsSheet {
  device: ListDevicesResponseDeviceRecord | null = null;
  @Prop isDark: boolean = false;
  onStartPairing: (device: ListDevicesResponseDeviceRecord) => void = () => {};
  onDismiss: () => void = () => {};

  @State private nameInput: string = "";
  @State private selectedColor: string = "";
  @State private saving: boolean = false;
  @State private errorMsg: string = "";

  aboutToAppear(): void {
    if (this.device !== null) {
      this.nameInput = this.device.name;
      this.selectedColor = this.device.color ?? "";
    }
  }

  private async saveChanges(): Promise<void> {
    const target: ListDevicesResponseDeviceRecord | null = this.device;
    if (target === null) {
      return;
    }
    const trimmed: string = this.nameInput.trim();
    if (trimmed.length === 0) {
      this.errorMsg = "设备名称不能为空";
      return;
    }
    this.saving = true;
    this.errorMsg = "";
    try {
      if (trimmed !== target.name) {
        await AppStore.getInstance().renameDevice(target.id, trimmed);
      }
      const nextColor: string | null = this.selectedColor.length > 0 ? this.selectedColor : null;
      if (nextColor !== (target.color ?? null)) {
        await AppStore.getInstance().setDeviceColor(target.id, nextColor);
      }
      AppStore.getInstance().showToast("已保存设备设置");
      this.onDismiss();
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      this.saving = false;
    }
  }

  build() {
    Column() {
      SheetHeader({
        title: "设备设置",
        isDark: this.isDark,
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 20 }) {
          if (this.device !== null) {
          // Device status header
          Row({ space: 10 }) {
            DeviceStatusIcon({
              deviceId: this.device.id,
              customColor: this.selectedColor,
              presence: this.device.presence,
              modeHint: this.device.modeHint,
              isPaired: AppStore.getInstance().isDevicePaired(this.device.id),
              isDowngraded: AppStore.getInstance().isDeviceDowngraded(this.device),
              isDark: this.isDark,
            })
            Text(this.device.platform + " · Connector " + this.device.connectorVersion)
              .fontSize(13)
              .fontColor(AppTheme.secondaryText(this.isDark))
          }
          .width("100%")
          .alignItems(VerticalAlign.Center)
          }

          UnderlinedTextField({
            label: "设备名称",
            placeholder: "输入设备显示名",
            value: $nameInput,
            isDark: this.isDark,
          })

          // 16-color DevicePalette swatch grid
          Column({ space: 10 }) {
            Text("标识颜色")
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.secondaryText(this.isDark))
              .width("100%")

            Flex({ wrap: FlexWrap.Wrap }) {
              ForEach(
                DevicePalette.ALL,
                (swatch: DeviceSwatch) => {
                  Stack({ alignContent: Alignment.Center }) {
                    Row()
                      .width(32)
                      .height(32)
                      .borderRadius(16)
                      .backgroundColor(swatch.color(this.isDark))
                    if (this.selectedColor === swatch.id) {
                      Row()
                        .width(38)
                        .height(38)
                        .borderRadius(19)
                        .backgroundColor(Color.Transparent)
                        .border({ width: 2, color: AppTheme.primaryText(this.isDark) })
                    }
                  }
                  .width(42)
                  .height(42)
                  .margin(3)
                  .onClick(() => {
                    this.selectedColor = swatch.id;
                  })
                },
                (swatch: DeviceSwatch) => swatch.id,
              )
            }
            .width("100%")
          }
          .width("100%")

          if (this.errorMsg.length > 0) {
            Text(this.errorMsg)
              .fontSize(13)
              .fontColor(AppTheme.danger(this.isDark))
              .width("100%")
          }

          AppGlassButton({
            title: "保存修改",
            prominent: true,
            loading: this.saving,
            isDark: this.isDark,
            onPress: () => {
              this.saveChanges();
            },
          })

          if (this.device !== null && this.device.modeHint === "encrypted") {
            if (AppStore.getInstance().isDevicePaired(this.device.id)) {
              Button("取消端到端配对", { type: ButtonType.Capsule })
                .width("100%")
                .height(44)
                .backgroundColor(AppTheme.cardFill(this.isDark))
                .fontColor(AppTheme.warning(this.isDark))
                .onClick(() => {
                  if (this.device !== null) {
                    AppStore.getInstance().unpairDevice(this.device.id);
                  }
                  this.onDismiss();
                })
            } else if (this.device.presence === "online") {
              AppGlassButton({
                title: "核对 8 位安全码配对",
                iconSymbol: "key",
                prominent: false,
                isDark: this.isDark,
                onPress: () => {
                  const target: ListDevicesResponseDeviceRecord | null = this.device;
                  this.onDismiss();
                  if (target !== null) {
                    this.onStartPairing(target);
                  }
                },
              })
            }
          }

          Button("移除设备", { type: ButtonType.Capsule })
            .width("100%")
            .height(44)
            .backgroundColor(AppTheme.cardFill(this.isDark))
            .fontColor(AppTheme.danger(this.isDark))
            .onClick(() => {
              if (this.device === null) {
                return;
              }
              AppStore.getInstance().deleteDevice(this.device.id).then(() => {
                AppStore.getInstance().showToast("已移除设备");
                this.onDismiss();
              }).catch((err: Error) => {
                this.errorMsg = err.message;
              });
            })
        }
        .width("100%")
        .padding({ left: 22, right: 22, top: 8, bottom: 36 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark))
  }
}
