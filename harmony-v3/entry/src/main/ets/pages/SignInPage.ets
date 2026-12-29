import { webview } from "@kit.ArkWeb";
import { pasteboard } from "@kit.BasicServicesKit";
import { scanBarcode, scanCore } from "@kit.ScanKit";
import {
  AuthTokenResponse,
  ControlHttpClient,
  DeviceAuthStartResponse,
  DeviceFlowPollKind,
  ResolvedControlServer,
} from "@aa/core";
import { JsonObject, JsonValue } from "meshcall";
import { AAWordmark } from "../components/AAWordmark";
import { AppGlassButton } from "../components/AppGlassButton";
import { AppSymbol } from "../components/AppSymbol";
import { SheetHeader } from "../components/SheetHeader";
import { UnderlinedTextField } from "../components/UnderlinedTextField";
import {
  AppStore,
  CLOUD_CONTROL_URL,
  HELP_CENTER_URL,
  probeControlServer,
  ServerProbeResult,
} from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { GroupedSection } from "../uikit/InsetGroupedList";

type ManualStep = "chooser" | "server" | "credentials" | "deviceFlow" | "success";

/**
 * Page 1 — 1:1 port of `ios-v3/AgentsAnywhere/Views/SignInView.swift`:
 * - Centered `AAWordmark(42)` + `"将这台设备连接到你的工作区。"`
 * - 3 Liquid Glass capsule buttons: `"扫码登录"` (prominent), `"手动登录"`, `"在局域网使用"`
 * - Bottom safe-area links: `"帮助中心 ↗ · 隐私政策"`
 * - Full native `bindSheet` flows: ManualLogin (Cloud / Self-Hosted / OIDC Device Flow / Local Login & Register / AuthResult),
 *   QRCodeLogin, PrivacyPolicy, and LAN Direct Connect.
 */
@Component
export struct SignInPage {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_system_dark") systemDark: boolean = false;

  @State private activeSheet: string = "none";
  @State private sheetOpen: boolean = false;

  // Manual login state
  @State private manualStep: ManualStep = "chooser";
  @State private serverUrlInput: string = "";
  @State private probedServer: ServerProbeResult | null = null;
  @State private isRegisterMode: boolean = false;
  @State private emailInput: string = "";
  @State private passwordInput: string = "";
  @State private displayNameInput: string = "";
  @State private setupTokenInput: string = "";
  @State private deviceFlowStarted: DeviceAuthStartResponse | null = null;
  @State private manualLoading: boolean = false;
  @State private manualError: string = "";
  private pollCancelled: boolean = false;

  // In-app auth browser sheet (keeps OAuth/device-flow approval inside the app)
  @State private browserOpen: boolean = false;
  @State private browserUrl: string = "";
  @State private browserProgress: number = 0;
  @State private browserLoading: boolean = false;
  private browserController: webview.WebviewController = new webview.WebviewController();

  // QR login state
  @State private qrPayloadInput: string = "";
  @State private qrLoading: boolean = false;
  @State private qrError: string = "";

  // LAN connect state
  @State private lanStep: string = "root"; // "root" | "manual"
  @State private lanAddressInput: string = "";
  @State private lanPortInput: string = "17420";
  @State private lanInfoMessage: string = "";

  private isDark(): boolean {
    const _rev: number = this.storeRev;
    const _sys: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private resetManualSheet(): void {
    this.pollCancelled = true;
    this.browserOpen = false;
    this.browserUrl = "";
    this.manualStep = "chooser";
    this.serverUrlInput = "";
    this.probedServer = null;
    this.isRegisterMode = false;
    this.emailInput = "";
    this.passwordInput = "";
    this.displayNameInput = "";
    this.setupTokenInput = "";
    this.deviceFlowStarted = null;
    this.manualLoading = false;
    this.manualError = "";
  }

  private async connectCloud(): Promise<void> {
    this.manualLoading = true;
    this.manualError = "";
    try {
      const probe: ServerProbeResult = await probeControlServer(CLOUD_CONTROL_URL);
      this.probedServer = probe;
      if (probe.authMode === "oidc" || probe.oidcEnabled) {
        await this.beginDeviceFlow(probe.baseUrl);
      } else {
        this.isRegisterMode = probe.needsBootstrap;
        this.manualStep = "credentials";
      }
    } catch (err) {
      this.manualError = err instanceof Error ? err.message : String(err);
    } finally {
      this.manualLoading = false;
    }
  }

  private async probeCustomServer(): Promise<void> {
    const raw: string = this.serverUrlInput.trim();
    if (raw.length === 0) {
      this.manualError = "请输入服务器地址";
      return;
    }
    this.manualLoading = true;
    this.manualError = "";
    try {
      const probe: ServerProbeResult = await probeControlServer(raw);
      this.probedServer = probe;
      if (probe.authMode === "oidc") {
        await this.beginDeviceFlow(probe.baseUrl);
      } else {
        this.isRegisterMode = probe.needsBootstrap;
        this.manualStep = "credentials";
      }
    } catch (err) {
      this.manualError = err instanceof Error ? err.message : String(err);
    } finally {
      this.manualLoading = false;
    }
  }

  private async beginDeviceFlow(baseUrl: string): Promise<void> {
    this.manualLoading = true;
    this.manualError = "";
    try {
      const client: ControlHttpClient = new ControlHttpClient(baseUrl);
      const started: DeviceAuthStartResponse = await client.startDeviceFlow("HarmonyOS");
      const target: string =
        started.verificationUriComplete !== undefined && started.verificationUriComplete.length > 0
          ? started.verificationUriComplete
          : started.verificationUri;
      this.preconnect(target);
      // Warm the in-app browser while the user reads the confirm code: the Web host is
      // mounted with the confirm page, so this URL starts loading immediately.
      this.browserController = new webview.WebviewController();
      this.browserUrl = target;
      this.browserProgress = 0;
      this.browserLoading = true;
      this.deviceFlowStarted = started;
      this.manualStep = "deviceFlow";
      this.pollCancelled = false;
      this.pollDeviceFlowLoop(baseUrl, started);
    } catch (err) {
      this.manualError = err instanceof Error ? err.message : String(err);
    } finally {
      this.manualLoading = false;
    }
  }

  private preconnect(url: string): void {
    try {
      webview.WebviewController.prepareForPageLoad(url, true, 2);
    } catch (_err) {
      // Best-effort DNS/TCP warm-up only.
    }
  }

  private showInAppBrowser(): void {
    this.browserOpen = true;
  }

  private browserHostLabel(): string {
    const url: string = this.browserUrl;
    if (url.length === 0) {
      return "授权登录";
    }
    let rest: string = url;
    const schemeIndex: number = rest.indexOf("://");
    if (schemeIndex >= 0) {
      rest = rest.substring(schemeIndex + 3);
    }
    const pathIndex: number = rest.indexOf("/");
    if (pathIndex >= 0) {
      rest = rest.substring(0, pathIndex);
    }
    return rest.length > 0 ? rest : "授权登录";
  }

  private reloadBrowserPage(): void {
    try {
      this.browserController.refresh();
    } catch (_err) {
      // Controller not attached yet; the Web component loads the URL on attach.
    }
  }

  private async pollDeviceFlowLoop(baseUrl: string, started: DeviceAuthStartResponse): Promise<void> {
    const client: ControlHttpClient = new ControlHttpClient(baseUrl);
    let intervalSec: number = Math.max(2, started.interval);
    while (!this.pollCancelled && this.sheetOpen && this.activeSheet === "manual" && this.manualStep === "deviceFlow") {
      await this.delay(intervalSec * 1000);
      if (this.pollCancelled || !this.sheetOpen || this.activeSheet !== "manual" || this.manualStep !== "deviceFlow") {
        return;
      }
      try {
        const outcome = await client.pollDeviceFlow(started.deviceCode);
        if (outcome.kind === DeviceFlowPollKind.PENDING) {
          if (outcome.interval > 0) {
            intervalSec = Math.max(2, outcome.interval);
          }
          continue;
        }
        if (outcome.kind === DeviceFlowPollKind.APPROVED && outcome.tokens !== undefined) {
          await AppStore.getInstance().completeAuthTokens(baseUrl, outcome.tokens, false);
          this.browserOpen = false;
          this.manualStep = "success";
          return;
        }
        if (outcome.kind === DeviceFlowPollKind.DENIED) {
          this.manualError = "浏览器中已拒绝本次登录授权。";
          return;
        }
        if (outcome.kind === DeviceFlowPollKind.EXPIRED) {
          this.manualError = "授权码已过期，请返回重新发起连接。";
          return;
        }
      } catch (_err) {
        intervalSec = Math.min(10, intervalSec + 1);
      }
    }
  }

  private async submitLocalCredentials(): Promise<void> {
    const probe: ServerProbeResult | null = this.probedServer;
    if (probe === null) {
      return;
    }
    const email: string = this.emailInput.trim();
    if (email.length === 0 || this.passwordInput.length === 0) {
      this.manualError = "请输入邮箱和密码";
      return;
    }
    this.manualLoading = true;
    this.manualError = "";
    try {
      const client: ControlHttpClient = new ControlHttpClient(probe.baseUrl);
      const store: AppStore = AppStore.getInstance();
      const cid: string = store.auth !== null ? await store.auth.clientId() : "hm-client";
      let tokens: AuthTokenResponse;
      if (this.isRegisterMode) {
        const tok: string = this.setupTokenInput.trim();
        tokens = await client.register(
          email,
          this.passwordInput,
          this.displayNameInput.trim(),
          cid,
          tok.length > 0 ? tok : undefined,
        );
      } else {
        tokens = await client.login(email, this.passwordInput, cid);
      }
      await AppStore.getInstance().completeAuthTokens(probe.baseUrl, tokens, false);
      this.manualStep = "success";
    } catch (err) {
      this.manualError = err instanceof Error ? err.message : String(err);
    } finally {
      this.manualLoading = false;
    }
  }

  private async submitQrPayload(): Promise<void> {
    const raw: string = this.qrPayloadInput.trim();
    if (raw.length === 0) {
      this.qrError = "请粘贴二维码内容或登录链接";
      return;
    }
    this.qrLoading = true;
    this.qrError = "";
    try {
      const parsed: JsonValue = JsonValue.parse(raw);
      const obj: JsonObject | undefined = parsed.asObject();
      if (obj === undefined) {
        throw new Error("二维码内容不是有效的 JSON 登录载荷");
      }
      const serverUrl: string = obj.get("server_url")?.asString() ?? obj.get("serverUrl")?.asString() ?? "";
      const userId: string = obj.get("user_id")?.asString() ?? obj.get("userId")?.asString() ?? "";
      const loginToken: string =
        obj.get("login_token")?.asString() ?? obj.get("token")?.asString() ?? obj.get("code")?.asString() ?? "";
      if (serverUrl.length === 0 || loginToken.length === 0 || userId.length === 0) {
        throw new Error("缺少 server_url、user_id 或 login_token");
      }
      const resolved: ResolvedControlServer = await ControlHttpClient.resolveControlServer(serverUrl, true);
      const client: ControlHttpClient = new ControlHttpClient(resolved.serverUrl);
      const store: AppStore = AppStore.getInstance();
      const cid: string = store.auth !== null ? await store.auth.clientId() : "hm-client";
      const reqResp = await client.requestMobileLogin(userId, loginToken, "HarmonyOS", cid);
      for (let i = 0; i < 60; i++) {
        const st = await client.mobileLoginStatus(loginToken, reqResp.requestSecret);
        if (st.status === "approved") {
          const tokens: AuthTokenResponse = await client.exchangeMobileLogin(userId, loginToken, reqResp.requestSecret);
          await store.completeAuthTokens(resolved.serverUrl, tokens, true);
          this.sheetOpen = false;
          this.activeSheet = "none";
          return;
        }
        if (st.status === "rejected" || st.status === "expired") {
          throw new Error("桌面端已拒绝或二维码已过期");
        }
        await this.delay(1500);
      }
      throw new Error("等待桌面端确认超时");
    } catch (err) {
      this.qrError = err instanceof Error ? err.message : String(err);
    } finally {
      this.qrLoading = false;
    }
  }

  private async launchHarmonyScanKit(target: string): Promise<void> {
    const ctx = AppStore.getInstance().abilityContext;
    if (ctx === null) {
      return;
    }
    try {
      const result: scanBarcode.ScanResult = await scanBarcode.startScanForResult(ctx, {
        scanTypes: [scanCore.ScanType.QR_CODE],
        enableMultiMode: false,
        enableAlbum: true,
      });
      if (result.originalValue !== undefined && result.originalValue.length > 0) {
        if (target === "qr") {
          this.qrPayloadInput = result.originalValue;
          this.qrError = "";
          this.submitQrPayload();
        } else {
          this.lanAddressInput = result.originalValue;
          this.lanInfoMessage = "已识别局域网二维码载荷。";
        }
      }
    } catch (err) {
      const msg: string = err instanceof Error ? err.message : String(err);
      if (target === "qr") {
        this.qrError = "当前设备无法调起相机扫码（" + msg + "），可直接从剪贴板粘贴登录载荷。";
      } else {
        this.lanInfoMessage = "当前设备无法调起相机扫码，请改用「手动添加」输入电脑局域网地址。";
      }
    }
  }

  private async pasteFromClipboardToQr(): Promise<void> {
    try {
      const sysBoard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      const data: pasteboard.PasteData = await sysBoard.getData();
      const text: string = data.getPrimaryText();
      if (text.length > 0) {
        this.qrPayloadInput = text;
        this.qrError = "";
      }
    } catch (_e) {
      this.qrError = "读取剪贴板失败，请手动粘贴";
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }

  // MARK: - Sheet Builders

  @Builder
  private buildManualLoginSheet() {
    Column() {
      if (this.manualStep === "chooser") {
        SheetHeader({
          title: "手动登录",
          largeTitle: true,
          showBack: false,
          isDark: this.isDark(),
          onClose: () => {
            this.sheetOpen = false;
            this.resetManualSheet();
          },
        })

        Scroll() {
          Column({ space: 22 }) {
            Text("选择要连接的工作区服务器。")
              .fontSize(17)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .width("100%")

            Column({ space: 12 }) {
              AppGlassButton({
                title: "连接 Anywhere Cloud",
                iconSymbol: "cloud",
                prominent: true,
                loading: this.manualLoading,
                isDark: this.isDark(),
                onPress: () => {
                  this.connectCloud();
                },
              })

              AppGlassButton({
                title: "连接自托管服务器",
                iconSymbol: "server.rack",
                prominent: false,
                disabledBtn: this.manualLoading,
                isDark: this.isDark(),
                onPress: () => {
                  this.manualError = "";
                  this.manualStep = "server";
                },
              })
            }
            .width("100%")

            if (this.manualError.length > 0) {
              Text(this.manualError)
                .fontSize(13)
                .fontColor(AppTheme.danger(this.isDark()))
                .width("100%")
            }
          }
          .width("100%")
          .padding({ left: 22, right: 22, top: 12, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
      } else if (this.manualStep === "server") {
        SheetHeader({
          title: "服务器地址",
          largeTitle: true,
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.manualError = "";
            this.manualStep = "chooser";
          },
          onClose: () => {
            this.sheetOpen = false;
            this.resetManualSheet();
          },
        })

        Scroll() {
          Column({ space: 24 }) {
            Text("输入你部署的 Agents Anywhere 控制面地址，客户端会自动探测连接路径。")
              .fontSize(16)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .width("100%")

            UnderlinedTextField({
              label: "服务器地址",
              placeholder: "https://aa.example.com",
              value: $serverUrlInput,
              isUrl: true,
              isDark: this.isDark(),
              onSubmitAction: () => {
                this.probeCustomServer();
              },
            })

            AppGlassButton({
              title: "继续",
              iconSymbol: "arrow.right",
              prominent: true,
              loading: this.manualLoading,
              disabledBtn: this.serverUrlInput.trim().length === 0,
              isDark: this.isDark(),
              onPress: () => {
                this.probeCustomServer();
              },
            })

            if (this.manualError.length > 0) {
              Text(this.manualError)
                .fontSize(13)
                .fontColor(AppTheme.danger(this.isDark()))
                .width("100%")
            }
          }
          .width("100%")
          .padding({ left: 22, right: 22, top: 12, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
      } else if (this.manualStep === "credentials") {
        SheetHeader({
          title: this.isRegisterMode ? "注册账号" : "账号登录",
          largeTitle: true,
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.manualError = "";
            this.manualStep = "server";
          },
          onClose: () => {
            this.sheetOpen = false;
            this.resetManualSheet();
          },
        })

        Scroll() {
          Column({ space: 20 }) {
            if (this.probedServer !== null) {
              Text(this.probedServer.baseUrl)
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .width("100%")
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }

            if (this.probedServer !== null && this.probedServer.allowRegister) {
              Row({ space: 8 }) {
                Button("登录", { type: ButtonType.Capsule })
                  .height(34)
                  .layoutWeight(1)
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .backgroundColor(
                    !this.isRegisterMode
                      ? AppTheme.primaryControlBackground(this.isDark())
                      : AppTheme.cardFill(this.isDark()),
                  )
                  .fontColor(
                    !this.isRegisterMode
                      ? AppTheme.primaryControlForeground(this.isDark())
                      : AppTheme.primaryText(this.isDark()),
                  )
                  .onClick(() => {
                    this.isRegisterMode = false;
                    this.manualError = "";
                  })

                Button("注册", { type: ButtonType.Capsule })
                  .height(34)
                  .layoutWeight(1)
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .backgroundColor(
                    this.isRegisterMode
                      ? AppTheme.primaryControlBackground(this.isDark())
                      : AppTheme.cardFill(this.isDark()),
                  )
                  .fontColor(
                    this.isRegisterMode
                      ? AppTheme.primaryControlForeground(this.isDark())
                      : AppTheme.primaryText(this.isDark()),
                  )
                  .onClick(() => {
                    this.isRegisterMode = true;
                    this.manualError = "";
                  })
              }
              .width("100%")
            }

            UnderlinedTextField({
              label: "邮箱",
              placeholder: "name@example.com",
              value: $emailInput,
              isEmail: true,
              isDark: this.isDark(),
            })

            if (this.isRegisterMode) {
              UnderlinedTextField({
                label: "显示名称",
                placeholder: "你的称呼",
                value: $displayNameInput,
                isDark: this.isDark(),
              })
            }

            UnderlinedTextField({
              label: "密码",
              placeholder: this.isRegisterMode ? "至少 8 位字符" : "输入密码",
              value: $passwordInput,
              isPassword: true,
              isDark: this.isDark(),
              onSubmitAction: () => {
                this.submitLocalCredentials();
              },
            })

            if (this.isRegisterMode && this.probedServer !== null && this.probedServer.needsBootstrap) {
              UnderlinedTextField({
                label: "初始化口令（Setup Token）",
                placeholder: "首次部署服务器生成的初始化口令",
                value: $setupTokenInput,
                isDark: this.isDark(),
              })
            }

            Column({ space: 12 }) {
              AppGlassButton({
                title: this.isRegisterMode ? "创建账号并登录" : "登录",
                iconSymbol: "arrow.right",
                prominent: true,
                loading: this.manualLoading,
                disabledBtn: this.emailInput.trim().length === 0 || this.passwordInput.length === 0,
                isDark: this.isDark(),
                onPress: () => {
                  this.submitLocalCredentials();
                },
              })

              if (this.probedServer !== null) {
                AppGlassButton({
                  title: "在浏览器中授权登录",
                  iconSymbol: "globe",
                  prominent: false,
                  disabledBtn: this.manualLoading,
                  isDark: this.isDark(),
                  onPress: () => {
                    if (this.probedServer !== null) {
                      this.beginDeviceFlow(this.probedServer.baseUrl);
                    }
                  },
                })
              }
            }
            .width("100%")
            .padding({ top: 6 })

            if (this.manualError.length > 0) {
              Text(this.manualError)
                .fontSize(13)
                .fontColor(AppTheme.danger(this.isDark()))
                .width("100%")
            }
          }
          .width("100%")
          .padding({ left: 22, right: 22, top: 8, bottom: 36 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
      } else if (this.manualStep === "deviceFlow") {
        Stack() {
          Column() {
            SheetHeader({
              title: "在浏览器中确认",
              largeTitle: true,
              showBack: true,
              isDark: this.isDark(),
              onBack: () => {
                this.pollCancelled = true;
                this.browserOpen = false;
                this.manualError = "";
                this.manualStep = "chooser";
              },
              onClose: () => {
                this.sheetOpen = false;
                this.resetManualSheet();
              },
            })

            Scroll() {
              Column({ space: 22 }) {
                Text("核对下方确认码并在浏览器中批准登录，完成后将自动返回。")
                  .fontSize(16)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
                  .width("100%")

                if (this.deviceFlowStarted !== null) {
                  Column({ space: 8 }) {
                    Text("确认码")
                      .fontSize(14)
                      .fontWeight(600)
                      .fontColor(AppTheme.secondaryText(this.isDark()))
                    Text(this.deviceFlowStarted.userCode)
                      .fontSize(30)
                      .fontWeight(FontWeight.Bold)
                      .fontColor(AppTheme.primaryText(this.isDark()))
                      .letterSpacing(2)
                      .copyOption(CopyOptions.LocalDevice)
                  }
                  .width("100%")
                  .alignItems(HorizontalAlign.Start)
                  .padding(20)
                  .borderRadius(24)
                  .backgroundColor(AppTheme.cardFill(this.isDark()))
                  .border({ width: 0.8, color: AppTheme.border(this.isDark()) })

                  AppGlassButton({
                    title: "打开浏览器继续登录",
                    iconSymbol: "globe",
                    prominent: true,
                    disabledBtn: this.browserUrl.length === 0,
                    isDark: this.isDark(),
                    onPress: () => {
                      this.showInAppBrowser();
                    },
                  })
                }

                if (this.manualError.length === 0) {
                  Row({ space: 10 }) {
                    LoadingProgress()
                      .width(16)
                      .height(16)
                      .color(AppTheme.secondaryText(this.isDark()))
                    Text("正在等待浏览器完成授权…")
                      .fontSize(13)
                      .fontColor(AppTheme.secondaryText(this.isDark()))
                  }
                  .width("100%")
                  .alignItems(VerticalAlign.Center)
                } else {
                  Text(this.manualError)
                    .fontSize(13)
                    .fontColor(AppTheme.danger(this.isDark()))
                    .width("100%")
                }
              }
              .width("100%")
              .padding({ left: 22, right: 22, top: 12, bottom: 36 })
            }
            .align(Alignment.TopStart)
            .layoutWeight(1)
          }
          .width("100%")
          .height("100%")

          // Preloaded in-app browser layer: stays mounted (invisible) under the confirm page
          // so the auth page is already loading when the user taps the button.
          Column() {
            this.buildInAppBrowserSheet()
          }
          .width("100%")
          .height("100%")
          .visibility(this.browserOpen ? Visibility.Visible : Visibility.Hidden)
        }
        .width("100%")
        .layoutWeight(1)
      } else {
        // Success (AuthResultView 1:1)
        Column({ space: 26 }) {
          Blank()
          Column({ space: 14 }) {
            AppSymbol({
              name: "checkmark.circle",
              iconSize: 56,
              iconColor: AppTheme.STATUS_POSITIVE,
            })
            Text("登录成功")
              .fontSize(32)
              .fontWeight(FontWeight.Bold)
              .fontColor(AppTheme.primaryText(this.isDark()))
            Text(
              AppStore.getInstance().user !== null
                ? "已登录为 " + AppStore.getInstance().user!.label + "，准备好进入工作台。"
                : "账号已授权完成，准备好进入工作台。",
            )
              .fontSize(15)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .textAlign(TextAlign.Center)
          }
          .alignItems(HorizontalAlign.Center)

          Column() {
            AppGlassButton({
              title: "进入工作台",
              iconSymbol: "arrow.right",
              prominent: true,
              isDark: this.isDark(),
              onPress: () => {
                this.sheetOpen = false;
                this.resetManualSheet();
                AppStore.getInstance().activateSignedInSession();
              },
            })
          }
          .width("100%")
          .constraintSize({ maxWidth: 340 })

          Blank()
        }
        .width("100%")
        .height("100%")
        .padding({ left: 28, right: 28, top: 24, bottom: 32 })
        .alignItems(HorizontalAlign.Center)
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildQrSheet() {
    Column() {
      SheetHeader({
        title: "扫码登录",
        largeTitle: true,
        isDark: this.isDark(),
        onClose: () => {
          this.sheetOpen = false;
        },
      })

      Scroll() {
        Column({ space: 18 }) {
          Text("在已登录的网页或桌面端打开「手机扫码登录」，扫描屏幕上的二维码。")
            .fontSize(15)
            .lineHeight(21)
            .fontColor(AppTheme.secondaryText(this.isDark()))
            .width("100%")

          // Camera viewfinder card matching iOS `QRCodeLoginView.swift` (32vp continuous corner + bottom capsule guidance)
          Stack({ alignContent: Alignment.Bottom }) {
            Column({ space: 14 }) {
              AppSymbol({
                name: "qrcode.viewfinder",
                iconSize: 54,
                iconColor: "#D1D1D6",
              })
              Text("轻点调用系统扫码相机")
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor("#AEAEB2")
            }
            .width("100%")
            .height(250)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .backgroundColor("#141416")
            .borderRadius(28)
            .border({ width: 0.8, color: this.isDark() ? "#2C2C2E" : "#1F000000" })
            .onClick(() => {
              this.launchHarmonyScanKit("qr");
            })

            Text("将取景框对准网页上的二维码")
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor("#FFFFFF")
              .padding({ left: 14, right: 14, top: 8, bottom: 8 })
              .borderRadius(18)
              .backgroundColor("#88000000")
              .margin({ bottom: 16 })
          }
          .width("100%")

          AppGlassButton({
            title: "打开相机扫描二维码",
            iconSymbol: "camera",
            prominent: true,
            isDark: this.isDark(),
            onPress: () => {
              this.launchHarmonyScanKit("qr");
            },
          })

          // Paste fallback (for simulator / clipboard workflow)
          Column({ space: 10 }) {
            Text("或粘贴一次性登录载荷")
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .width("100%")

            TextArea({ text: this.qrPayloadInput, placeholder: '{"server_url":"https://...","code":"..."}' })
              .fontSize(13)
              .fontColor(AppTheme.primaryText(this.isDark()))
              .placeholderColor(AppTheme.tertiaryText(this.isDark()))
              .backgroundColor(AppTheme.cardFill(this.isDark()))
              .borderRadius(16)
              .padding(12)
              .height(84)
              .width("100%")
              .onChange((val: string) => {
                this.qrPayloadInput = val;
                this.qrError = "";
              })

            Row({ space: 10 }) {
              Column() {
                AppGlassButton({
                  title: "从剪贴板粘贴",
                  iconSymbol: "list.clipboard",
                  prominent: false,
                  compact: true,
                  isDark: this.isDark(),
                  onPress: () => {
                    this.pasteFromClipboardToQr();
                  },
                })
              }
              .layoutWeight(1)

              Column() {
                AppGlassButton({
                  title: "验证并登录",
                  iconSymbol: "arrow.right",
                  prominent: true,
                  compact: true,
                  loading: this.qrLoading,
                  disabledBtn: this.qrPayloadInput.trim().length === 0,
                  isDark: this.isDark(),
                  onPress: () => {
                    this.submitQrPayload();
                  },
                })
              }
              .layoutWeight(1)
            }
            .width("100%")
          }
          .width("100%")

          if (this.qrError.length > 0) {
            Text(this.qrError)
              .fontSize(13)
              .lineHeight(19)
              .fontColor(AppTheme.danger(this.isDark()))
              .width("100%")
          }
        }
        .width("100%")
        .padding({ left: 22, right: 22, top: 8, bottom: 36 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildLanSheet() {
    Column() {
      if (this.lanStep === "root") {
        SheetHeader({
          title: "在局域网内使用",
          largeTitle: true,
          isDark: this.isDark(),
          onClose: () => {
            this.sheetOpen = false;
            this.lanStep = "root";
          },
        })

        Scroll() {
          Column({ space: 16 }) {
            // Nearby mDNS discovery section matching `LanConnectSheet.swift`
            GroupedSection({ header: "附近的设备", isDark: this.isDark() }) {
              Column({ space: 10 }) {
                Row({ space: 10 }) {
                  AppSymbol({
                    name: "wifi",
                    iconSize: 20,
                    iconColor: AppTheme.secondaryText(this.isDark()),
                  })
                  Text("暂未发现附近的设备")
                    .fontSize(15)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(AppTheme.primaryText(this.isDark()))
                }
                .width("100%")

                Text("离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。在电脑端打开「设备设置 › 本地直连」并开启「允许局域网连接」后会自动出现，也可点下方扫码或手动添加。")
                  .fontSize(13)
                  .lineHeight(19)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
                  .width("100%")
              }
              .width("100%")
              .padding(16)
            }

            if (this.lanInfoMessage.length > 0) {
              Text(this.lanInfoMessage)
                .fontSize(13)
                .lineHeight(19)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding({ left: 8, right: 8 })
                .width("100%")
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 20 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)

        // Anchored bottom 2-button dock matching iOS `LanConnectSheet.swift`
        Column({ space: 10 }) {
          AppGlassButton({
            title: "扫码添加设备",
            iconSymbol: "qrcode.viewfinder",
            prominent: true,
            isDark: this.isDark(),
            onPress: () => {
              this.launchHarmonyScanKit("lan");
            },
          })

          AppGlassButton({
            title: "手动添加",
            iconSymbol: "plus",
            prominent: false,
            isDark: this.isDark(),
            onPress: () => {
              this.lanInfoMessage = "";
              this.lanStep = "manual";
            },
          })
        }
        .width("100%")
        .padding({ left: 22, right: 22, top: 8, bottom: Math.max(24, this.bottomInsetVp) })
      } else {
        SheetHeader({
          title: "手动添加",
          largeTitle: true,
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.lanStep = "root";
          },
          onClose: () => {
            this.sheetOpen = false;
            this.lanStep = "root";
          },
        })

        Scroll() {
          Column({ space: 18 }) {
            Text("输入同一网络下（如同一 Wi-Fi 或 Tailscale 内网）电脑的地址与端口；首次连接需在电脑上核对 8 位安全码。")
              .fontSize(15)
              .lineHeight(21)
              .fontColor(AppTheme.secondaryText(this.isDark()))
              .width("100%")

            GroupedSection({ isDark: this.isDark() }) {
              Column({ space: 14 }) {
                UnderlinedTextField({
                  label: "地址",
                  placeholder: "192.168.1.20 或 100.64.0.8",
                  value: $lanAddressInput,
                  isUrl: true,
                  isDark: this.isDark(),
                })
                UnderlinedTextField({
                  label: "端口",
                  placeholder: "17420",
                  value: $lanPortInput,
                  isDark: this.isDark(),
                })
              }
              .width("100%")
              .padding(16)
            }

            AppGlassButton({
              title: "连接并核对安全码",
              iconSymbol: "checkmark.shield",
              prominent: true,
              disabledBtn: this.lanAddressInput.trim().length === 0,
              isDark: this.isDark(),
              onPress: () => {
                this.lanInfoMessage =
                  "局域网 Noise_IKpsk2 直连配对正在接入下一步里程碑；目前可通过「手动登录」连接自托管或云端服务器使用完整端到端加密隧道。";
              },
            })

            if (this.lanInfoMessage.length > 0) {
              Text(this.lanInfoMessage)
                .fontSize(13)
                .lineHeight(19)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding(14)
                .borderRadius(16)
                .backgroundColor(AppTheme.groupedCard(this.isDark()))
                .width("100%")
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 36 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildPrivacySection(title: string, body: string) {
    GroupedSection({ header: title, isDark: this.isDark() }) {
      Text(body)
        .fontSize(14)
        .lineHeight(21)
        .fontColor(AppTheme.primaryText(this.isDark()))
        .width("100%")
        .padding(16)
    }
  }

  @Builder
  private buildPrivacySheet() {
    Column() {
      SheetHeader({
        title: "隐私政策",
        largeTitle: false,
        isDark: this.isDark(),
        onClose: () => {
          this.sheetOpen = false;
        },
      })

      Scroll() {
        Column({ space: 14 }) {
          this.buildPrivacySection(
            "Agents Anywhere",
            "本政策说明 Agents Anywhere 的 HarmonyOS 客户端如何处理信息。你连接的服务器、设备和模型服务可能由不同主体运营，并有各自的隐私政策。\n\n更新日期：2026 年 12 月 18 日",
          )
          this.buildPrivacySection(
            "发送到服务器的信息",
            "登录与使用服务时，客户端会与你选择的服务器交换账户资料、登录授权信息、设备和项目数据、消息及附件。你选择同步的模型供应商配置也会保存在该服务器上（可选使用口令加密保护）。服务器还会接收到 IP 地址等连接信息。",
          )
          this.buildPrivacySection(
            "Agent 与外部服务",
            "任务会发送给你选中的设备和 Agent（已配对的加密设备全程采用端到端加密连接）。Agent 可能根据配置，将消息、附件及工作目录中的相关内容发送给模型供应商或自定义网关，这些服务按各自的政策处理信息。",
          )
          this.buildPrivacySection(
            "本设备保存的信息",
            "登录令牌、本机加密身份密钥与已配对设备信任记录仅保存在本设备的受保护存储中，不暴露给内嵌网页。客户端也会在本设备保存偏好设置及已加载的设备与会话缓存，用于恢复工作区。",
          )
          this.buildPrivacySection(
            "保存与删除",
            "退出登录会移除 App 在本设备保存的登录凭据，但不会删除你的账号或已保存在服务器、连接设备或模型服务中的内容；如需删除服务端数据，请联系相应运营者。",
          )
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 6, bottom: 40 })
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
  private buildInAppBrowserSheet() {
    Column() {
      Row({ space: 10 }) {
        Button({ type: ButtonType.Circle }) {
          AppSymbol({
            name: "xmark",
            iconSize: 17,
            iconColor: AppTheme.primaryText(this.isDark()),
          })
        }
        .width(40)
        .height(40)
        .backgroundColor(AppTheme.cardFill(this.isDark()))
        .onClick(() => {
          this.browserOpen = false;
        })

        Row({ space: 5 }) {
          if (this.browserUrl.startsWith("https://")) {
            AppSymbol({
              name: "lock",
              iconSize: 12,
              iconColor: AppTheme.secondaryText(this.isDark()),
            })
          }
          Text(this.browserHostLabel())
            .fontSize(15)
            .lineHeight(20)
            .fontWeight(500)
            .fontColor(AppTheme.primaryText(this.isDark()))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)

        Row({ space: 8 }) {
          Button({ type: ButtonType.Circle }) {
            AppSymbol({
              name: "arrow.clockwise",
              iconSize: 17,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
          }
          .width(40)
          .height(40)
          .backgroundColor(AppTheme.cardFill(this.isDark()))
          .onClick(() => {
            this.reloadBrowserPage();
          })

          Button({ type: ButtonType.Circle }) {
            AppSymbol({
              name: "arrow.up.right",
              iconSize: 17,
              iconColor: AppTheme.primaryText(this.isDark()),
            })
          }
          .width(40)
          .height(40)
          .backgroundColor(AppTheme.cardFill(this.isDark()))
          .onClick(() => {
            if (this.browserUrl.length > 0) {
              AppStore.getInstance().openExternalUrl(this.browserUrl);
            }
          })
        }
      }
      .width("100%")
      .padding({ left: 16, right: 16, top: 6, bottom: 10 })
      .alignItems(VerticalAlign.Center)

      Stack({ alignContent: Alignment.Center }) {
        if (this.browserUrl.length > 0) {
          Web({ src: this.browserUrl, controller: this.browserController, renderMode: RenderMode.ASYNC_RENDER })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(false)
            .geolocationAccess(false)
            .mixedMode(MixedMode.None)
            .darkMode(WebDarkMode.Off)
            .forceDarkAccess(false)
            .width("100%")
            .height("100%")
            .onPageBegin(() => {
              this.browserLoading = true;
              this.browserProgress = 0;
            })
            .onProgressChange((event) => {
              if (event !== undefined) {
                this.browserProgress = event.newProgress;
                this.browserLoading = event.newProgress < 100;
              }
            })
            .onPageEnd(() => {
              this.browserLoading = false;
            })
        }

        if (this.browserLoading) {
          Progress({ value: this.browserProgress, total: 100, type: ProgressType.Linear })
            .width("100%")
            .height(2)
            .position({ x: 0, y: 0 })
            .color(AppTheme.primaryText(this.isDark()))
            .backgroundColor(Color.Transparent)
        }
      }
      .width("100%")
      .layoutWeight(1)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildActiveSheet() {
    if (this.activeSheet === "manual") {
      this.buildManualLoginSheet()
    } else if (this.activeSheet === "qr") {
      this.buildQrSheet()
    } else if (this.activeSheet === "lan") {
      this.buildLanSheet()
    } else if (this.activeSheet === "privacy") {
      this.buildPrivacySheet()
    }
  }

  // MARK: - Main Welcome View (1:1 iOS SignInView)

  build() {
    Column() {
      // Main centered lockup + 3 action pills
      Column({ space: 28 }) {
        Blank()

        // Brand lockup
        Column({ space: 16 }) {
          AAWordmark({ wordSize: 42, isDark: this.isDark() })
          Text("将这台设备连接到你的工作区。")
            .fontSize(16)
            .fontColor(AppTheme.secondaryText(this.isDark()))
            .textAlign(TextAlign.Center)
        }
        .alignItems(HorizontalAlign.Center)

        // 3 capsule buttons (maxWidth 340, spacing 12 — identical to iOS)
        Column({ space: 12 }) {
          AppGlassButton({
            title: "扫码登录",
            iconSymbol: "qrcode.viewfinder",
            prominent: true,
            isDark: this.isDark(),
            onPress: () => {
              this.qrError = "";
              this.activeSheet = "qr";
              this.sheetOpen = true;
            },
          })

          AppGlassButton({
            title: "手动登录",
            iconSymbol: "link",
            prominent: false,
            isDark: this.isDark(),
            onPress: () => {
              this.resetManualSheet();
              this.activeSheet = "manual";
              this.sheetOpen = true;
            },
          })

          AppGlassButton({
            title: "在局域网使用",
            iconSymbol: "wifi",
            prominent: false,
            isDark: this.isDark(),
            onPress: () => {
              this.lanInfoMessage = "";
              this.activeSheet = "lan";
              this.sheetOpen = true;
            },
          })
        }
        .width("100%")
        .constraintSize({ maxWidth: 340 })

        Blank()
      }
      .width("100%")
      .layoutWeight(1)
      .padding({ left: 28, right: 28, top: this.topInsetVp + 16, bottom: 16 })
      .alignItems(HorizontalAlign.Center)

      // Bottom safe-area links ("帮助中心 ↗ · 隐私政策")
      Row({ space: 14 }) {
        Row({ space: 4 }) {
          Text("帮助中心")
            .fontSize(13)
            .fontColor(AppTheme.secondaryText(this.isDark()))
          AppSymbol({
            name: "arrow.up.right",
            iconSize: 12,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .height(44)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          AppStore.getInstance().openExternalUrl(HELP_CENTER_URL);
        })

        Text("·")
          .fontSize(13)
          .fontColor(AppTheme.tertiaryText(this.isDark()))

        Text("隐私政策")
          .fontSize(13)
          .fontColor(AppTheme.secondaryText(this.isDark()))
          .height(44)
          .onClick(() => {
            this.activeSheet = "privacy";
            this.sheetOpen = true;
          })
      }
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .padding({ left: 24, right: 24, bottom: Math.max(16, this.bottomInsetVp) })
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
    .bindSheet($$this.sheetOpen, this.buildActiveSheet(), {
      detents: [SheetSize.LARGE],
      dragBar: true,
      showClose: false,
      radius: {
        topLeft: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
        topRight: AppMetrics.SHEET_PHONE_CORNER_RADIUS,
      },
      maskColor: this.isDark() ? "#B0000000" : "#44000000",
      blurStyle: BlurStyle.NONE,
      backgroundColor:
        this.activeSheet === "privacy" || this.activeSheet === "lan"
          ? AppTheme.groupedCanvas(this.isDark())
          : AppTheme.appBackground(this.isDark()),
      onDisappear: () => {
        this.pollCancelled = true;
        this.browserOpen = false;
        this.sheetOpen = false;
      },
    })
  }
}
