import { pasteboard } from "@kit.BasicServicesKit";
import { ListDevicesResponseDeviceRecord, SasProtocol } from "@aa/core";
import { HarmonyCrypto, newRandomHexId } from "meshcall";
import { AppGlassButton } from "../components/AppGlassButton";
import { AppSymbol } from "../components/AppSymbol";
import { SheetHeader } from "../components/SheetHeader";
import { AppStore, MainDestination } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";

type SasPhase = "idle" | "starting" | "verify" | "verifying" | "paired" | "failed";

/**
 * Page 5 — 1:1 port of `ios-v3/AgentsAnywhere/Views/SASPairingView.swift`:
 * Commit-Reveal 8-character Crockford Base32 SAS pairing + real Noise_IK verification.
 */
@Component
export struct SasPairingSheet {
  device: ListDevicesResponseDeviceRecord | null = null;
  @Prop isDark: boolean = false;
  onDismiss: () => void = () => {};

  @State private phase: SasPhase = "idle";
  @State private sasCode: string = "";
  @State private devicePub: string = "";
  @State private pairingId: string = "";
  @State private errorMessage: string = "";
  @State private showFingerprint: boolean = false;
  private cancelled: boolean = false;

  aboutToDisappear(): void {
    this.cancelled = true;
  }

  private async startPairing(): Promise<void> {
    const store: AppStore = AppStore.getInstance();
    const target: ListDevicesResponseDeviceRecord | null = this.device;
    if (store.auth === null || store.control === null || target === null) {
      this.errorMessage = "控制面未就绪";
      this.phase = "failed";
      return;
    }
    this.cancelled = false;
    this.phase = "starting";
    this.errorMessage = "";
    try {
      const kp = await store.auth.clientKeyPair();
      const pairingId: string = "p-" + newRandomHexId(HarmonyCrypto.INSTANCE).slice(0, 16);
      const nonceC: string = SasProtocol.generateNonceBase64Url();
      const commit: string = await SasProtocol.computeCommit(target.id, pairingId, kp.publicKey, nonceC);

      await store.control.pairingStart(target.id, pairingId, kp.publicKey, "HarmonyOS", commit);
      if (this.cancelled) {
        return;
      }

      // Poll until the remote device responds with `dPub` and `nonceD`
      let devPub: string = "";
      let nonceD: string = "";
      for (let i = 0; i < 60; i++) {
        if (this.cancelled) {
          return;
        }
        const st = await store.control.pairingStatus(target.id, pairingId);
        if (st.status === "rejected" || st.status === "expired") {
          throw new Error("电脑端拒绝了本次配对请求或已超时");
        }
        if (st.dPub !== undefined && st.dPub.length > 0 && st.nonceD !== undefined && st.nonceD.length > 0) {
          devPub = st.dPub;
          nonceD = st.nonceD;
          break;
        }
        await this.sleep(1000);
      }
      if (devPub.length === 0 || nonceD.length === 0) {
        throw new Error("等待电脑端响应超时");
      }

      const revealResp = await store.control.pairingReveal(target.id, pairingId, nonceC);
      if (this.cancelled) {
        return;
      }
      if (revealResp.status === "rejected") {
        this.errorMessage = "电脑端拒绝了本次配对请求。";
        this.phase = "failed";
        return;
      }

      const sas: string = await SasProtocol.deriveSasCode(
        target.id,
        pairingId,
        kp.publicKey,
        devPub,
        nonceC,
        nonceD,
      );

      this.pairingId = pairingId;
      this.devicePub = devPub;
      this.sasCode = sas;
      this.phase = "verify";
    } catch (err) {
      if (!this.cancelled) {
        this.errorMessage = err instanceof Error ? err.message : String(err);
        this.phase = "failed";
      }
    }
  }

  private async confirmAndVerify(): Promise<void> {
    const store: AppStore = AppStore.getInstance();
    const target: ListDevicesResponseDeviceRecord | null = this.device;
    if (store.control === null || store.trust === null || store.tunnels === null || target === null) {
      return;
    }
    this.phase = "verifying";
    this.errorMessage = "";
    try {
      await store.trust.pin(target.id, this.devicePub);
      for (let i = 0; i < 60; i++) {
        if (this.cancelled) {
          return;
        }
        const st = await store.control.pairingStatus(target.id, this.pairingId);
        if (st.status === "approved") {
          break;
        }
        if (st.status === "rejected" || st.status === "expired") {
          throw new Error("电脑端已取消或配对超时");
        }
        await this.sleep(1000);
      }
      // Verify real Noise_IK tunnel handshake before confirming paired!
      store.tunnels.invalidate(target.id);
      await store.tunnels.acquire(target.id);
      store.bump();
      this.phase = "paired";
    } catch (err) {
      await store.unpairDevice(target.id);
      if (!this.cancelled) {
        this.errorMessage = err instanceof Error ? err.message : String(err);
        this.phase = "failed";
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }

  build() {
    Column() {
      SheetHeader({
        title: "端到端加密配对",
        isDark: this.isDark,
        onClose: () => {
          this.cancelled = true;
          this.onDismiss();
        },
      })

      Scroll() {
        Column({ space: 24 }) {
          Column({ space: 12 }) {
            AppSymbol({
              name: "checkmark.shield",
              iconSize: 44,
              iconColor: AppTheme.STATUS_POSITIVE,
            })
            Text("与「" + (this.device !== null ? AppStore.getInstance().deviceDisplayName(this.device) : "设备") + "」建立端到端加密")
              .fontSize(20)
              .fontWeight(FontWeight.Bold)
              .fontColor(AppTheme.primaryText(this.isDark))
              .textAlign(TextAlign.Center)
            Text("核对两台屏幕上的 8 位安全码，确认一致后即可建立端到端加密连接。")
              .fontSize(14)
              .fontColor(AppTheme.secondaryText(this.isDark))
              .textAlign(TextAlign.Center)
          }
          .alignItems(HorizontalAlign.Center)
          .padding({ top: 8 })

          if (this.phase === "idle") {
            AppGlassButton({
              title: "发起配对请求",
              iconSymbol: "key",
              prominent: true,
              isDark: this.isDark,
              onPress: () => {
                this.startPairing();
              },
            })
          } else if (this.phase === "starting") {
            Column({ space: 12 }) {
              LoadingProgress()
                .width(24)
                .height(24)
                .color(AppTheme.primaryText(this.isDark))
              Text("已向「" + (this.device !== null ? AppStore.getInstance().deviceDisplayName(this.device) : "设备") + "」发起配对请求，请在电脑桌面端或终端确认响应…")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark))
                .textAlign(TextAlign.Center)
            }
            .padding({ top: 12, bottom: 12 })
          } else if (this.phase === "verify") {
            Column({ space: 18 }) {
              Text("请确认电脑与手机显示的 8 位安全码完全一致")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark))
                .textAlign(TextAlign.Center)

              Text(this.sasCode)
                .fontSize(36)
                .fontWeight(FontWeight.Bold)
                .fontColor(AppTheme.primaryText(this.isDark))
                .letterSpacing(3)
                .textAlign(TextAlign.Center)
                .width("100%")
                .padding({ top: 20, bottom: 20 })
                .borderRadius(22)
                .backgroundColor(AppTheme.cardFill(this.isDark))
                .border({ width: 0.8, color: AppTheme.border(this.isDark) })

              Column({ space: 6 }) {
                Text(this.showFingerprint ? "隐藏安全指纹 ▴" : "查看安全指纹 ▾")
                  .fontSize(13)
                  .fontColor(AppTheme.secondaryText(this.isDark))
                  .onClick(() => {
                    this.showFingerprint = !this.showFingerprint;
                  })
                if (this.showFingerprint) {
                  Text(this.devicePub)
                    .fontSize(11)
                    .fontColor(AppTheme.tertiaryText(this.isDark))
                    .copyOption(CopyOptions.LocalDevice)
                    .width("100%")
                }
              }
              .width("100%")
              .alignItems(HorizontalAlign.Start)

              AppGlassButton({
                title: "安全码一致，允许连接",
                iconSymbol: "checkmark.shield",
                prominent: true,
                isDark: this.isDark,
                onPress: () => {
                  this.confirmAndVerify();
                },
              })
            }
            .width("100%")
          } else if (this.phase === "verifying") {
            Column({ space: 14 }) {
              Text(this.sasCode)
                .fontSize(26)
                .fontWeight(600)
                .fontColor(AppTheme.secondaryText(this.isDark))
              LoadingProgress()
                .width(24)
                .height(24)
                .color(AppTheme.primaryText(this.isDark))
              Text("正在等待电脑端确认并建立端到端加密连接…")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark))
                .textAlign(TextAlign.Center)
            }
            .alignItems(HorizontalAlign.Center)
          } else if (this.phase === "paired") {
            Column({ space: 16 }) {
              Row({ space: 8 }) {
                AppSymbol({
                  name: "checkmark.circle",
                  iconSize: 20,
                  iconColor: AppTheme.STATUS_POSITIVE,
                })
                Text("端到端加密连接已建立")
                  .fontSize(17)
                  .fontWeight(600)
                  .fontColor(AppTheme.STATUS_POSITIVE)
              }

              AppGlassButton({
                title: "进入设备",
                iconSymbol: "arrow.right",
                prominent: true,
                isDark: this.isDark,
                onPress: () => {
                  if (this.device !== null) {
                    AppStore.getInstance().selectDestination(MainDestination.device(this.device.id));
                  }
                  this.onDismiss();
                },
              })
            }
            .alignItems(HorizontalAlign.Center)
            .width("100%")
          } else {
            Column({ space: 16 }) {
              Text(this.errorMessage.length > 0 ? this.errorMessage : "配对未能完成")
                .fontSize(14)
                .fontColor(AppTheme.danger(this.isDark))
                .textAlign(TextAlign.Center)

              AppGlassButton({
                title: "重新发起配对",
                iconSymbol: "arrow.clockwise",
                prominent: true,
                isDark: this.isDark,
                onPress: () => {
                  this.startPairing();
                },
              })
            }
            .width("100%")
          }
        }
        .width("100%")
        .padding({ left: 22, right: 22, top: 8, bottom: 36 })
        .alignItems(HorizontalAlign.Center)
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark))
  }
}

/**
 * 1:1 port of `AddDeviceGuideSheet` in `SASPairingView.swift`.
 */
@Component
export struct AddDeviceGuideSheet {
  @Prop isDark: boolean = false;
  onSelectPairing: (device: ListDevicesResponseDeviceRecord) => void = () => {};
  onDismiss: () => void = () => {};

  private copyCmd(cmd: string): void {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, cmd);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        AppStore.getInstance().showToast("命令已复制");
      }).catch(() => {});
    } catch (_e) {
      // Ignore
    }
  }

  private cliCommand(): string {
    const srv: string = AppStore.getInstance().serverUrl;
    return srv.length > 0 ? "anywhere-cli login --server " + srv : "anywhere-cli login";
  }

  build() {
    Column() {
      SheetHeader({
        title: "配对设备",
        largeTitle: true,
        isDark: this.isDark,
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 22 }) {
          Column({ space: 8 }) {
            Text("通过桌面应用接入")
              .fontSize(18)
              .fontWeight(FontWeight.Bold)
              .fontColor(AppTheme.primaryText(this.isDark))
            Text("在 macOS、Windows 或 Linux 上安装 Agents Anywhere Desktop，使用同一服务器地址登录当前账号，设备会自动出现在侧栏。")
              .fontSize(14)
              .lineHeight(20)
              .fontColor(AppTheme.secondaryText(this.isDark))
          }
          .width("100%")
          .alignItems(HorizontalAlign.Start)

          Column({ space: 10 }) {
            Text("通过命令行接入远程主机")
              .fontSize(18)
              .fontWeight(FontWeight.Bold)
              .fontColor(AppTheme.primaryText(this.isDark))
            Text("在无图形界面的服务器或开发机安装 anywhere-cli（npm install -g anywhere-cli）后运行：")
              .fontSize(14)
              .lineHeight(20)
              .fontColor(AppTheme.secondaryText(this.isDark))

            Row({ space: 10 }) {
              Text(this.cliCommand())
                .fontSize(13)
                .fontColor(AppTheme.primaryText(this.isDark))
                .layoutWeight(1)
                .copyOption(CopyOptions.LocalDevice)
              Button("复制", { type: ButtonType.Capsule })
                .height(30)
                .fontSize(12)
                .backgroundColor(AppTheme.secondaryFill(this.isDark))
                .fontColor(AppTheme.primaryText(this.isDark))
                .onClick(() => {
                  this.copyCmd(this.cliCommand());
                })
            }
            .width("100%")
            .padding(14)
            .borderRadius(14)
            .backgroundColor(AppTheme.cardFill(this.isDark))
            .alignItems(VerticalAlign.Center)
          }
          .width("100%")
          .alignItems(HorizontalAlign.Start)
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
