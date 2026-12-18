import { BridgeInsets, ListDevicesResponseDeviceRecord, NativeBarAction } from "@aa/core";
import { JsonObject, JsonValue } from "meshcall";
import { FloatingChatComposer, FloatingTopBar } from "../components/ConversationChrome";
import { SidebarView } from "../components/SidebarView";
import { AppStore, MainDestination } from "../state/AppStore";
import { AppTheme } from "../theme/AppTheme";
import { EmbeddedWebController, EmbeddedWebHost } from "../web/EmbeddedWebHost";
import { NewSessionView } from "./NewSessionView";
import { AddDeviceGuideSheet, SasPairingSheet } from "./SasPairingSheet";
import { AccountSettingsSheet, DeviceSettingsSheet } from "./SettingsSheet";

/**
 * Page 2 + 3 Main Shell — 1:1 port of `ios-v3/AgentsAnywhere/Shell/ShellViewController.swift`:
 * - Responsive split-pane on foldable/tablet (`windowWidthVp >= 720`), smooth overlay drawer on phone
 * - Single persistent `EmbeddedWebHost` (`ArkWeb` + `HarmonyAA` `aa.native/3` bridge) beneath floating Liquid Glass chrome
 * - Native `NewSessionView` when on `.newSession` route
 * - Native `FloatingChatComposer` synced with active `.chat` route
 * - Modal sheets for `AccountSettingsSheet`, `DeviceSettingsSheet`, `SasPairingSheet`, `AddDeviceGuideSheet`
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
      this.webBridge.sendTheme(store.isDarkEffective(), store.locale);
      this.webBridge.sendInsets(new BridgeInsets(this.topInsetVp + 56, this.bottomInsetVp + 82, 0, 0));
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

  private currentDestination(): MainDestination {
    const _r: number = this.storeRev;
    return AppStore.getInstance().destination;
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
    return "对话";
  }

  private resolvedHeaderSubtitle(): string {
    const dest: MainDestination = this.currentDestination();
    if (dest.kind === "chat") {
      if (this.webSubtitle.length > 0) {
        return this.webSubtitle;
      }
      const dev = AppStore.getInstance().deviceById(dest.deviceId);
      return dev !== null ? dev.name : "";
    }
    return "";
  }

  private navigateTo(dest: MainDestination): void {
    AppStore.getInstance().selectDestination(dest);
    this.drawerOpen = false;
    this.webTitle = "";
    this.webSubtitle = "";
    this.webActions = [];
    this.atBottom = true;
    this.webBridge.sendRoute(dest);
  }

  private async sendChatMessage(): Promise<void> {
    const dest: MainDestination = this.currentDestination();
    const store: AppStore = AppStore.getInstance();
    if (dest.kind !== "chat" || store.tunnels === null) {
      return;
    }
    const text: string = this.chatDraft.trim();
    if (text.length === 0) {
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

  // MARK: - Modal Sheet Builders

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

  // MARK: - Detail Content Stack

  @Builder
  private buildDetailContent() {
    Stack({ alignContent: Alignment.Top }) {
      // Persistent ArkWeb layer (kept mounted & warm, hidden behind NewSessionView when on newSession)
      EmbeddedWebHost({
        bridge: this.webBridge,
        isDark: this.isDark(),
        topInsetVp: this.topInsetVp + 56,
        bottomInsetVp: this.currentDestination().kind === "chat" ? this.bottomInsetVp + 82 : this.bottomInsetVp + 16,
        destinationKey: this.currentDestination().key(),
      })
        .visibility(this.currentDestination().kind === "newSession" ? Visibility.Hidden : Visibility.Visible)

      // Native NewSessionView when destination is newSession
      if (this.currentDestination().kind === "newSession") {
        NewSessionView()
      }

      // Floating Liquid Glass top bar
      FloatingTopBar({
        title: this.resolvedHeaderTitle(),
        subtitle: this.resolvedHeaderSubtitle(),
        showWordmark: this.currentDestination().kind === "newSession",
        showMenuButton: !this.isWideLayout(),
        actions: this.webActions,
        topInsetVp: this.topInsetVp,
        isDark: this.isDark(),
        onToggleSidebar: () => {
          this.drawerOpen = !this.drawerOpen;
        },
        onTriggerAction: (actionId: string) => {
          this.webBridge.triggerAction(actionId);
        },
      })

      // Bottom Floating Liquid Glass Composer on `.chat` route
      if (this.currentDestination().kind === "chat") {
        Column() {
          Blank()
          FloatingChatComposer({
            draftText: $chatDraft,
            placeholder: "发送消息…",
            sending: this.chatSending,
            showScrollToBottom: !this.atBottom,
            bottomInsetVp: this.bottomInsetVp,
            keyboardVp: this.keyboardVp,
            isDark: this.isDark(),
            onSend: () => {
              this.sendChatMessage();
            },
            onScrollToBottom: () => {
              this.webBridge.scrollToBottom();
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
  private buildSidebar() {
    SidebarView({
      onSelectDestination: (dest: MainDestination) => {
        this.navigateTo(dest);
      },
      onOpenSettings: () => {
        this.drawerOpen = false;
        this.activeSheet = "settings";
        this.sheetOpen = true;
      },
      onOpenAddDevice: () => {
        this.drawerOpen = false;
        this.activeSheet = "addDevice";
        this.sheetOpen = true;
      },
      onOpenDeviceSettings: (dev: ListDevicesResponseDeviceRecord) => {
        this.drawerOpen = false;
        this.deviceSettingsTarget = dev;
        this.activeSheet = "deviceSettings";
        this.sheetOpen = true;
      },
      onOpenPairing: (dev: ListDevicesResponseDeviceRecord) => {
        this.drawerOpen = false;
        this.pairingDevice = dev;
        this.activeSheet = "pairing";
        this.sheetOpen = true;
      },
    })
  }

  build() {
    Stack({ alignContent: Alignment.Start }) {
      if (this.isWideLayout()) {
        // Tablet / Unfolded Foldable Split View
        Row() {
          Column() {
            this.buildSidebar()
          }
          .width(292)
          .height("100%")

          Divider()
            .vertical(true)
            .strokeWidth(0.5)
            .color(AppTheme.border(this.isDark()))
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
        // Phone Portrait / Compact Overlay Drawer
        this.buildDetailContent()

        if (this.drawerOpen) {
          Column()
            .width("100%")
            .height("100%")
            .backgroundColor(AppTheme.scrim(this.isDark()))
            .transition(TransitionEffect.OPACITY.animation({ duration: 220, curve: Curve.EaseOut }))
            .onClick(() => {
              this.drawerOpen = false;
            })

          Column() {
            this.buildSidebar()
          }
          .width("82%")
          .constraintSize({ maxWidth: 320 })
          .height("100%")
          .shadow({ radius: 24, color: "#44000000", offsetX: 6, offsetY: 0 })
          .transition(
            TransitionEffect.translate({ x: -320 }).animation({ duration: 240, curve: Curve.FastOutSlowIn }),
          )
        }
      }
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.appBackground(this.isDark()))
    .bindSheet($$this.sheetOpen, this.buildActiveSheet(), {
      detents: [SheetSize.LARGE],
      dragBar: true,
      showClose: false,
      backgroundColor: AppTheme.appBackground(this.isDark()),
      onDisappear: () => {
        this.sheetOpen = false;
      },
    })
  }
}
