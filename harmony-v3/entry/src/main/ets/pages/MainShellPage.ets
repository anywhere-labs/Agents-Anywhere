import { BridgeInsets, ListDevicesResponseDeviceRecord, NativeBarAction } from "@aa/core";
import { JsonObject, JsonValue } from "meshcall";
import { ChatComposer, FloatingTopBar } from "../components/ConversationChrome";
import { SidebarView } from "../components/SidebarView";
import { AppStore, MainDestination, MergedSessionItem } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { EmbeddedWebController, EmbeddedWebHost } from "../web/EmbeddedWebHost";
import { NewSessionView } from "./NewSessionView";
import { AddDeviceGuideSheet, SasPairingSheet } from "./SasPairingSheet";
import { AccountSettingsSheet, DeviceSettingsSheet } from "./SettingsSheet";

function agentDisplayName(agentId: string): string {
  const lower: string = agentId.toLowerCase();
  if (lower.includes("claude")) {
    return "Claude Code";
  }
  if (lower.includes("codex")) {
    return "Codex";
  }
  if (lower.includes("antigravity")) {
    return "Antigravity";
  }
  if (lower.includes("dsh") || lower.includes("deepseek")) {
    return "DeepSeek Harness";
  }
  if (lower.includes("gemini")) {
    return "Gemini CLI";
  }
  return agentId.length > 0 ? agentId : "Agent";
}

/**
 * Page 2 + 3 Main Shell — 1:1 port of `ios-v3/Shell/ShellViewController.swift`
 * and `android-v3/ui-kit/AdaptiveSplitShell.kt`:
 * - **Wide / unfolded foldable** (`windowWidthVp >= 720`): 2-column split layout (`312vp` sidebar in
 *   iOS `#F3F3F5`/`#202020` grey, ZERO vertical divider against pure `#FFFFFF`/`#000000` content).
 * - **Compact phone**: Sidebar sits underneath in pure monochrome `#FFFFFF`/`#000000` (hidden when closed so
 *   accessibility & tap focus never leak); detail content slides right as a `44vp` continuous rounded card
 *   with **real-time finger-tracking `PanGesture`**, velocity-aware fling settlement, and hairline card rim.
 */
@Component
export struct MainShellPage {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_keyboard_vp") keyboardVp: number = 0;
  @StorageLink("aa_window_width_vp") windowWidthVp: number = 390;
  @StorageLink("aa_system_dark") systemDark: boolean = false;

  private readonly webBridge: EmbeddedWebController = new EmbeddedWebController();

  @State private drawerOpen: boolean = false;
  @State private drawerProgress: number = 0;
  @State private isDraggingDrawer: boolean = false;
  private dragStartProgress: number = 0;

  @State private webTitle: string = "";
  @State private webSubtitle: string = "";
  @State private webActions: Array<NativeBarAction> = [];
  @State private atBottom: boolean = true;

  @State private chatDraft: string = "";
  @State private chatSending: boolean = false;

  @State private activeSheet: string = "none";
  @State private sheetOpen: boolean = false;
  @State private pairingDevice: ListDevicesResponseDeviceRecord | null = null;
  @State private deviceSettingsTarget: ListDevicesResponseDeviceRecord | null = null;

  private readonly defaultChatActions: Array<NativeBarAction> = [
    new NativeBarAction("panel", "工作区面板", "panel.bottom", false, false),
    new NativeBarAction("more", "更多操作", "ellipsis", false, false),
  ];

  aboutToAppear(): void {
    this.webBridge.onChromeTitle = (title: string, subtitle: string) => {
      this.webTitle = title;
      this.webSubtitle = subtitle;
    };
    this.webBridge.onChromeActions = (actions: Array<NativeBarAction>) => {
      this.webActions = actions;
    };
    this.webBridge.onScrollAtBottom = (bottom: boolean) => {
      this.atBottom = bottom;
    };
    this.webBridge.onWebReady = () => {
      const store: AppStore = AppStore.getInstance();
      this.webBridge.sendTheme(
        store.isDarkEffective(),
        store.locale,
        new BridgeInsets(this.topInsetVp + 56, this.bottomInsetVp + 82, 0, 0),
      );
      this.webBridge.sendRoute(store.destination);
    };
  }

  aboutToDisappear(): void {
    this.webBridge.dispose();
  }

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private isWideLayout(): boolean {
    return this.windowWidthVp >= 720;
  }

  private drawerRevealWidth(): number {
    return Math.min(324, Math.round(this.windowWidthVp * AppMetrics.SIDEBAR_REVEAL_FRACTION));
  }

  private setDrawerOpen(open: boolean): void {
    this.isDraggingDrawer = false;
    this.drawerOpen = open;
    this.drawerProgress = open ? 1.0 : 0.0;
  }

  private currentDestination(): MainDestination {
    const _r: number = this.storeRev;
    return AppStore.getInstance().destination;
  }

  private activeChatSession(): MergedSessionItem | null {
    const dest: MainDestination = this.currentDestination();
    if (dest.kind !== "chat") {
      return null;
    }
    return AppStore.getInstance().sessionByKey(dest.deviceId, dest.sessionId);
  }

  private resolvedHeaderTitle(): string {
    const dest: MainDestination = this.currentDestination();
    if (dest.kind === "drive") {
      return "云盘";
    }
    if (dest.kind === "device") {
      const dev = AppStore.getInstance().deviceById(dest.deviceId);
      return dev !== null ? dev.name : "设备";
    }
    if (this.webTitle.length > 0) {
      return this.webTitle;
    }
    const sess: MergedSessionItem | null = this.activeChatSession();
    if (sess !== null && sess.title.length > 0) {
      return sess.title;
    }
    return "对话";
  }

  private resolvedHeaderSubtitle(): string {
    const dest: MainDestination = this.currentDestination();
    if (dest.kind === "chat") {
      if (this.webSubtitle.length > 0) {
        return this.webSubtitle;
      }
      const sess: MergedSessionItem | null = this.activeChatSession();
      const dev = AppStore.getInstance().deviceById(dest.deviceId);
      const parts: Array<string> = [];
      if (sess !== null && sess.agent.length > 0) {
        parts.push(agentDisplayName(sess.agent));
      }
      if (dev !== null && dev.name.length > 0) {
        parts.push(dev.name);
      }
      return parts.join(" · ");
    }
    return "";
  }

  private resolvedHeaderActions(): Array<NativeBarAction> {
    if (this.webActions.length > 0) {
      return this.webActions;
    }
    if (this.currentDestination().kind === "chat") {
      return this.defaultChatActions;
    }
    return [];
  }

  private navigateTo(dest: MainDestination): void {
    AppStore.getInstance().selectDestination(dest);
    this.setDrawerOpen(false);
    this.webTitle = "";
    this.webSubtitle = "";
    this.webActions = [];
    this.atBottom = true;
    this.webBridge.sendRoute(dest);
  }

  private async sendChatMessage(): Promise<void> {
    const dest: MainDestination = this.currentDestination();
    const store: AppStore = AppStore.getInstance();
    if (dest.kind !== "chat") {
      return;
    }
    const text: string = this.chatDraft.trim();
    if (text.length === 0) {
      return;
    }
    if (store.isPreviewMode()) {
      this.chatDraft = "";
      store.showToast("本地预览模式：消息已模拟发出");
      return;
    }
    if (store.tunnels === null) {
      return;
    }
    this.chatSending = true;
    try {
      const partObj: JsonObject = new Map<string, JsonValue>();
      partObj.set("type", JsonValue.fromString("text"));
      partObj.set("text", JsonValue.fromString(text));
      const req: JsonObject = new Map<string, JsonValue>();
      req.set("session_id", JsonValue.fromString(dest.sessionId));
      req.set("content", JsonValue.fromArray([JsonValue.fromObject(partObj)]));
      await store.tunnels.rawUnary(dest.deviceId, "aap.v1.Sessions", "send", JsonValue.fromObject(req));
      this.chatDraft = "";
    } catch (err) {
      store.showToast("发送失败：" + (err instanceof Error ? err.message : String(err)));
    } finally {
      this.chatSending = false;
    }
  }

  @Builder
  private buildActiveSheet() {
    if (this.activeSheet === "settings") {
      AccountSettingsSheet({
        onDismiss: () => {
          this.sheetOpen = false;
          this.webBridge.sendTheme(AppStore.getInstance().isDarkEffective(), AppStore.getInstance().locale);
        },
      })
    } else if (this.activeSheet === "addDevice") {
      AddDeviceGuideSheet({
        isDark: this.isDark(),
        onSelectPairing: (device: ListDevicesResponseDeviceRecord) => {
          this.pairingDevice = device;
          this.activeSheet = "pairing";
        },
        onDismiss: () => {
          this.sheetOpen = false;
        },
      })
    } else if (this.activeSheet === "pairing" && this.pairingDevice !== null) {
      SasPairingSheet({
        device: this.pairingDevice,
        isDark: this.isDark(),
        onDismiss: () => {
          this.sheetOpen = false;
        },
      })
    } else if (this.activeSheet === "deviceSettings" && this.deviceSettingsTarget !== null) {
      DeviceSettingsSheet({
        device: this.deviceSettingsTarget,
        isDark: this.isDark(),
        onStartPairing: (device: ListDevicesResponseDeviceRecord) => {
          this.pairingDevice = device;
          this.activeSheet = "pairing";
        },
        onDismiss: () => {
          this.sheetOpen = false;
        },
      })
    }
  }

  @Builder
  private buildDetailContent() {
    Stack({ alignContent: Alignment.Top }) {
      EmbeddedWebHost({
        bridge: this.webBridge,
        isDark: this.isDark(),
        topInsetVp: this.topInsetVp + 56,
        bottomInsetVp: this.currentDestination().kind === "chat" ? this.bottomInsetVp + 82 : this.bottomInsetVp + 16,
        destinationKey: this.currentDestination().key(),
      })
        .visibility(this.currentDestination().kind === "newSession" ? Visibility.Hidden : Visibility.Visible)

      if (this.currentDestination().kind === "newSession") {
        NewSessionView()
      }

      FloatingTopBar({
        title: this.resolvedHeaderTitle(),
        subtitle: this.resolvedHeaderSubtitle(),
        showWordmark: this.currentDestination().kind === "newSession",
        showIdentityMark: this.currentDestination().kind === "chat",
        agentId: this.activeChatSession()?.agent ?? "",
        deviceId: this.currentDestination().deviceId,
        deviceColor: AppStore.getInstance().deviceById(this.currentDestination().deviceId)?.color ?? "",
        showMenuButton: !this.isWideLayout(),
        actions: this.resolvedHeaderActions(),
        topInsetVp: this.topInsetVp,
        isDark: this.isDark(),
        onToggleSidebar: () => {
          this.setDrawerOpen(!this.drawerOpen);
        },
        onTriggerAction: (actionId: string) => {
          if (this.webActions.length > 0) {
            this.webBridge.triggerAction(actionId);
          } else if (actionId === "panel") {
            AppStore.getInstance().showToast("文件、终端与待办面板需连接在线设备");
          } else {
            AppStore.getInstance().showToast("会话菜单操作");
          }
        },
      })

      if (this.currentDestination().kind === "chat") {
        Column() {
          Blank()
          ChatComposer({
            draftText: $chatDraft,
            placeholder: "询问 " + agentDisplayName(this.activeChatSession()?.agent ?? "claude-code") + "…",
            agentLabel: agentDisplayName(this.activeChatSession()?.agent ?? "claude-code"),
            sending: this.chatSending,
            streaming: false,
            showScrollToBottom: !this.atBottom,
            showContextRing: true,
            contextUsedK: 68,
            contextLimitK: 200,
            bottomInsetVp: this.bottomInsetVp,
            keyboardVp: this.keyboardVp,
            isDark: this.isDark(),
            onSend: () => {
              this.sendChatMessage();
            },
            onStop: () => {
              AppStore.getInstance().showToast("已请求停止当前轮次");
            },
            onScrollToBottom: () => {
              this.webBridge.scrollToBottom();
            },
            onCompactContext: () => {
              AppStore.getInstance().showToast("已发起上下文压缩");
            },
            onAttachmentAction: (kind: string) => {
              if (kind === "photos") {
                AppStore.getInstance().showToast("系统图库选择器就绪");
              } else if (kind === "files") {
                AppStore.getInstance().showToast("本地文件选择器就绪");
              } else if (kind === "camera") {
                AppStore.getInstance().showToast("系统相机拍照需真机环境");
              } else {
                AppStore.getInstance().showToast("设备文件浏览需连接在线设备");
              }
            },
          })
        }
        .width("100%")
        .height("100%")
        .hitTestBehavior(HitTestMode.Transparent)
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
  }

  @Builder
  private buildSidebar(isWide: boolean) {
    SidebarView({
      isSplitWide: isWide,
      onSelectDestination: (dest: MainDestination) => {
        this.navigateTo(dest);
      },
      onOpenSettings: () => {
        this.setDrawerOpen(false);
        this.activeSheet = "settings";
        this.sheetOpen = true;
      },
      onOpenAddDevice: () => {
        this.setDrawerOpen(false);
        this.activeSheet = "addDevice";
        this.sheetOpen = true;
      },
      onOpenDeviceSettings: (dev: ListDevicesResponseDeviceRecord) => {
        this.setDrawerOpen(false);
        this.deviceSettingsTarget = dev;
        this.activeSheet = "deviceSettings";
        this.sheetOpen = true;
      },
      onOpenPairing: (dev: ListDevicesResponseDeviceRecord) => {
        this.setDrawerOpen(false);
        this.pairingDevice = dev;
        this.activeSheet = "pairing";
        this.sheetOpen = true;
      },
    })
  }

  build() {
    Stack({ alignContent: Alignment.Start }) {
      if (this.isWideLayout()) {
        Row() {
          Column() {
            this.buildSidebar(true)
          }
          .width(312)
          .height("100%")

          Column() {
            this.buildDetailContent()
          }
          .layoutWeight(1)
          .height("100%")
        }
        .width("100%")
        .height("100%")
      } else {
        // Underlying Sidebar: hidden when closed so hit-test / accessibility tree never leaks underneath
        Column() {
          this.buildSidebar(false)
        }
        .width(this.drawerRevealWidth())
        .height("100%")
        .visibility(this.drawerProgress > 0.005 ? Visibility.Visible : Visibility.Hidden)
        .hitTestBehavior(this.drawerProgress > 0.05 ? HitTestMode.Default : HitTestMode.None)
        .opacity(0.15 + 0.85 * this.drawerProgress)
        .scale({
          x: 0.96 + 0.04 * this.drawerProgress,
          y: 0.96 + 0.04 * this.drawerProgress,
        })
        .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })

        // Slide-over 44vp rounded detail card with continuous finger-tracking PanGesture
        Stack() {
          this.buildDetailContent()

          if (this.drawerProgress > 0.01) {
            Column()
              .width("100%")
              .height("100%")
              .backgroundColor(this.isDark() ? "#42000000" : "#18000000")
              .opacity(this.drawerProgress)
              .onClick(() => {
                this.setDrawerOpen(false);
              })
          }
        }
        .width("100%")
        .height("100%")
        .borderRadius(AppMetrics.SIDEBAR_CARD_CORNER_RADIUS * this.drawerProgress)
        .clip(true)
        .border({
          width: this.drawerProgress > 0.02 ? 0.8 : 0,
          color: this.drawerProgress > 0.02 ? AppTheme.drawerCardStroke(this.isDark()) : Color.Transparent,
        })
        .shadow(
          this.drawerProgress > 0.02
            ? {
                radius: 28 * this.drawerProgress,
                color: this.isDark() ? "#88000000" : "#26000000",
                offsetX: -6 * this.drawerProgress,
                offsetY: 0,
              }
            : { radius: 0, color: Color.Transparent, offsetX: 0, offsetY: 0 },
        )
        .translate({ x: this.drawerRevealWidth() * this.drawerProgress })
        .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })
        .gesture(
          PanGesture({ direction: PanDirection.Horizontal, distance: 12 })
            .onActionStart(() => {
              this.isDraggingDrawer = true;
              this.dragStartProgress = this.drawerProgress;
            })
            .onActionUpdate((event: GestureEvent) => {
              const reveal: number = Math.max(1, this.drawerRevealWidth());
              const next: number = Math.max(0, Math.min(1, this.dragStartProgress + event.offsetX / reveal));
              this.drawerProgress = next;
            })
            .onActionEnd((event: GestureEvent) => {
              const reveal: number = Math.max(1, this.drawerRevealWidth());
              const velocityX: number = event.velocityX;
              let targetOpen: boolean;
              if (velocityX > 360) {
                targetOpen = true;
              } else if (velocityX < -360) {
                targetOpen = false;
              } else {
                const projected: number = this.drawerProgress + (velocityX * 0.18) / reveal;
                targetOpen = projected >= (this.drawerOpen ? 0.62 : 0.38);
              }
              this.setDrawerOpen(targetOpen);
            })
            .onActionCancel(() => {
              this.setDrawerOpen(this.drawerProgress >= 0.5);
            }),
        )
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.sidebarBackground(this.isDark(), this.isWideLayout()))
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
        this.activeSheet === "settings" || this.activeSheet === "deviceSettings"
          ? AppTheme.groupedCanvas(this.isDark())
          : AppTheme.appBackground(this.isDark()),
      onDisappear: () => {
        this.sheetOpen = false;
      },
    })
  }
}
