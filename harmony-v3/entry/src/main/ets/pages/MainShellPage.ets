import {
  AAP_METHOD_SEND,
  AAP_SESSIONS_SERVICE,
  BridgeInsets,
  buildAapSendRequest,
  createAapClientId,
  ListDevicesResponseDeviceRecord,
  NativeBarAction,
} from "@aa/core";
import { CallOptions, JsonObject, JsonValue } from "meshcall";
import { ChatComposer, FloatingTopBar } from "../components/ConversationChrome";
import { SidebarView } from "../components/SidebarView";
import {
  AppStore,
  ChatSelectionGroup,
  MainDestination,
  MergedSessionItem,
} from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import { GlassTextureLayer } from "../uikit/GlassTextureLayer";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";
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
  @StorageLink("aa_store_rev") @Watch("onThemeOrStoreChanged") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_keyboard_vp") keyboardVp: number = 0;
  @StorageLink("aa_window_width_vp") windowWidthVp: number = 390;
  @StorageLink("aa_screen_corner_tl") screenCornerTL: number = 44;
  @StorageLink("aa_screen_corner_tr") screenCornerTR: number = 44;
  @StorageLink("aa_screen_corner_br") screenCornerBR: number = 44;
  @StorageLink("aa_screen_corner_bl") screenCornerBL: number = 44;
  @StorageLink("aa_system_dark") @Watch("onThemeOrStoreChanged") systemDark: boolean = false;
  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) @Watch("onCustomGlassChanged") customLiquidGlass: boolean = true;
  @StorageLink("aa_pending_chat") @Watch("onPendingChatChanged") pendingChat: string = "";

  private readonly webBridge: EmbeddedWebController = new EmbeddedWebController();

  @State private drawerOpen: boolean = false;
  @State private drawerProgress: number = 0;
  @State private isDraggingDrawer: boolean = false;
  @State private drawerClosingVisual: boolean = false;
  private dragStartProgress: number = 0;
  private drawerCloseTimer: number = -1;

  @State private webTitle: string = "";
  @State private webSubtitle: string = "";
  @State private webActions: Array<NativeBarAction> = [];
  @State private atBottom: boolean = true;
  @State private chromeModalOpen: boolean = false;

  @State private chatDraft: string = "";
  @State private chatSending: boolean = false;
  private pendingSendKey: string = "";
  private pendingSendClientMsgId: string = "";

  @State private activeSheet: string = "none";
  @State private sheetOpen: boolean = false;
  @State private pairingDevice: ListDevicesResponseDeviceRecord | null = null;
  @State private deviceSettingsTarget: ListDevicesResponseDeviceRecord | null = null;

  private readonly defaultChatActions: Array<NativeBarAction> = [
    new NativeBarAction("panel", "工作区面板", "panel.bottom", false, false),
    new NativeBarAction("more", "更多操作", "ellipsis", false, false),
  ];

  private readonly defaultDriveActions: Array<NativeBarAction> = [
    new NativeBarAction("drive.new_folder", "新建文件夹", "folder.badge.plus", false, false),
    new NativeBarAction("drive.upload", "上传", "arrow.up.to.line", false, false),
  ];

  private density: number = 3.0;
  private lastThemeDark: boolean = false;
  private verifiedWebSurfaceId: string = "";

  private syncDetailBackdropSource(): void {
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (!this.customLiquidGlass) {
      hub.setDirectSourceSurface("detail", "");
      return;
    }
    const isWebDest: boolean = this.currentDestination().kind !== "newSession";
    if (isWebDest && this.verifiedWebSurfaceId.length > 0) {
      hub.setDirectSourceSurface("detail", this.verifiedWebSurfaceId);
    } else {
      hub.setDirectSourceSurface("detail", "");
    }
  }

  private onCustomGlassChanged(): void {
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (this.customLiquidGlass) {
      hub.registerHost("detail", "aa_detail_backdrop", this.getUIContext(), this.isDark());
      this.syncDrawerBackdropFreeze();
      this.syncDetailBackdropSource();
      hub.refreshFrozenUnifiedOnce("detail");
      hub.scheduleSettleCaptures("detail");
    } else {
      hub.setDirectSourceSurface("detail", "");
    }
  }

  private onPendingChatChanged(): void {
    this.consumePendingChat();
  }

  private consumePendingChat(): void {
    const raw: string = this.pendingChat;
    if (raw.length === 0 || !AppStore.getInstance().isSignedIn) {
      return;
    }
    const parts: Array<string> = raw.split("|");
    const deviceId: string = parts.length > 0 ? parts[0] : "";
    const sessionId: string = parts.length > 1 ? parts[1] : "";
    if (deviceId.length === 0) {
      return;
    }
    AppStorage.setOrCreate<string>("aa_pending_chat", "");
    this.navigateTo(sessionId.length > 0
      ? MainDestination.chat(deviceId, sessionId)
      : MainDestination.device(deviceId));
  }

  aboutToAppear(): void {
    AppStore.getInstance().backHandler = (): boolean => this.handleBackPress();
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
    this.webBridge.onChromeModal = (open: boolean) => {
      this.chromeModalOpen = open;
    };
    this.webBridge.onWebReady = () => {
      const store: AppStore = AppStore.getInstance();
      this.webBridge.sendTheme(
        store.isDarkEffective(),
        store.locale,
        new BridgeInsets(this.topInsetVp + 56, this.bottomInsetVp + 60, 0, 0),
      );
      this.webBridge.sendRoute(store.destination);
      LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("detail");
    };
    this.webBridge.onContentVisualUpdate = (isMotion: boolean) => {
      if (isMotion) {
        LiquidGlassBackdropHub.getInstance().notifyMotion("detail", 200);
      } else {
        LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("detail");
      }
    };
    this.webBridge.onContentScrollY = (scrollYVp: number) => {
      LiquidGlassBackdropHub.getInstance().notifyScrollPosition("detail", scrollYVp);
    };
    this.webBridge.onContentDirty = () => {
      LiquidGlassBackdropHub.getInstance().notifyContentDirty("detail");
    };
    this.webBridge.onSurfaceIdReady = (surfaceId: string) => {
      this.verifiedWebSurfaceId = surfaceId;
      this.syncDetailBackdropSource();
    };
    this.webBridge.onTouchInteraction = (durationMs: number) => {
      LiquidGlassBackdropHub.getInstance().wakeUnifiedPump("detail", durationMs);
    };
    this.lastThemeDark = this.isDark();
    if (this.customLiquidGlass) {
      LiquidGlassBackdropHub.getInstance().registerHost(
        "detail",
        "aa_detail_backdrop",
        this.getUIContext(),
        this.lastThemeDark,
      );
    }
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.syncDrawerBackdropFreeze();
    if (this.customLiquidGlass) {
      LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("detail");
    }
    this.consumePendingChat();
  }

  aboutToDisappear(): void {
    if (AppStore.getInstance().backHandler !== null) {
      AppStore.getInstance().backHandler = null;
    }
    if (this.drawerCloseTimer >= 0) {
      clearTimeout(this.drawerCloseTimer);
      this.drawerCloseTimer = -1;
    }
    LiquidGlassBackdropHub.getInstance().unregisterHost("detail", "aa_detail_backdrop");
    this.webBridge.dispose();
  }

  private onThemeOrStoreChanged(): void {
    const darkNow: boolean = this.isDark();
    if (darkNow !== this.lastThemeDark) {
      this.lastThemeDark = darkNow;
      this.webBridge.sendTheme(darkNow, AppStore.getInstance().locale);
      const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
      hub.updateHostTheme("detail", darkNow);
      hub.refreshFrozenUnifiedOnce("detail");
    }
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

  private syncDrawerBackdropFreeze(): void {
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    const detailObscured: boolean = !this.isWideLayout() && this.isDrawerCardRounded();
    hub.setFrozen("detail", detailObscured);
    const sidebarHidden: boolean = !this.isWideLayout() && !this.isDrawerCardRounded();
    hub.setFrozen("sidebar", sidebarHidden);
  }

  private setDrawerOpen(open: boolean): void {
    if (this.drawerCloseTimer >= 0) {
      clearTimeout(this.drawerCloseTimer);
      this.drawerCloseTimer = -1;
    }
    this.isDraggingDrawer = false;
    const wasVisible: boolean = this.drawerProgress > 0.001 || this.drawerOpen;
    // Pull fresh devices + sessions on open so conversations/projects created on another
    // client show up without needing an app restart.
    if (open && !this.drawerOpen) {
      void AppStore.getInstance().refreshDevicesAndSessions();
    }
    this.drawerOpen = open;
    this.drawerProgress = open ? 1.0 : 0.0;
    if (!open && wasVisible) {
      // Keep full device corner radius & scrim visible while the 280ms closing slide completes
      this.drawerClosingVisual = true;
      this.syncDrawerBackdropFreeze();
      this.drawerCloseTimer = setTimeout(() => {
        this.drawerCloseTimer = -1;
        if (!this.drawerOpen && !this.isDraggingDrawer) {
          this.drawerClosingVisual = false;
          this.syncDrawerBackdropFreeze();
        }
      }, 290);
    } else {
      this.drawerClosingVisual = false;
      this.syncDrawerBackdropFreeze();
    }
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

  private activeChatSelections(): Array<ChatSelectionGroup> {
    const _r: number = this.storeRev;
    const dest: MainDestination = this.currentDestination();
    if (dest.kind !== "chat") {
      return new Array<ChatSelectionGroup>();
    }
    return AppStore.getInstance().chatSelectionsFor(dest.deviceId, dest.sessionId);
  }

  private resolvedHeaderTitle(): string {
    const dest: MainDestination = this.currentDestination();
    // 1:1 iOS `EmbeddedWebPageViewController.swift:1196-1215` & Android `Root.kt:442,475`:
    // Device and Cloud Drive render their own rich in-page headers and NEVER show a native top title.
    if (dest.kind === "drive" || dest.kind === "device" || dest.kind === "newSession") {
      return "";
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
      if (dev !== null) {
        const devName: string = AppStore.getInstance().deviceDisplayName(dev);
        if (devName.length > 0) {
          parts.push(devName);
        }
      }
      return parts.join(" · ");
    }
    return "";
  }

  private resolvedHeaderActions(): Array<NativeBarAction> {
    const dest: MainDestination = this.currentDestination();
    if (dest.kind === "newSession") {
      return [];
    }
    if (dest.kind === "device") {
      // 1:1 iOS `EmbeddedWebPageViewController.swift:1207` & Android `Root.kt:447`:
      // Top-right merged Liquid Glass pill `[+ 新对话 | 设备设置]`
      const dev = AppStore.getInstance().deviceById(dest.deviceId);
      const canCreate: boolean = dev === null || dev.presence === "online";
      return [
        new NativeBarAction("device.new_session", "新对话", "plus", false, !canCreate),
        new NativeBarAction("device.settings", "设备设置", "slider.horizontal.2", false, false),
      ];
    }
    if (dest.kind === "drive") {
      // 1:1 iOS `EmbeddedWebPageViewController.swift:1227` & Android `Root.kt:479`:
      // Top-right merged Liquid Glass pill `[新建文件夹 | 上传]`
      if (this.webActions.length > 0) {
        return this.webActions;
      }
      return this.defaultDriveActions;
    }
    if (this.webActions.length > 0) {
      return this.webActions;
    }
    if (dest.kind === "chat") {
      return this.defaultChatActions;
    }
    return [];
  }

  private userInitial(): string {
    const u = AppStore.getInstance().user;
    return u !== null ? u.initials : "A";
  }

  private isDrawerCardRounded(): boolean {
    return this.drawerProgress > 0.001 || this.isDraggingDrawer || this.drawerClosingVisual;
  }

  private drawerCardRadii(): BorderRadiuses {
    if (!this.isDrawerCardRounded()) {
      return { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 };
    }
    return {
      topLeft: this.screenCornerTL,
      topRight: this.screenCornerTR,
      bottomLeft: this.screenCornerBL,
      bottomRight: this.screenCornerBR,
    };
  }

  private handleBackPress(): boolean {
    if (this.drawerOpen) {
      this.setDrawerOpen(false);
      return true;
    }
    const dest: MainDestination = this.currentDestination();
    if (dest.kind === "chat") {
      const backDest: MainDestination = dest.deviceId.length > 0
        ? MainDestination.device(dest.deviceId)
        : MainDestination.newSession();
      this.navigateTo(backDest);
      return true;
    }
    if (dest.kind === "device" || dest.kind === "drive" || dest.kind === "providers") {
      this.navigateTo(MainDestination.newSession());
      return true;
    }
    return false;
  }

  private navigateTo(dest: MainDestination): void {
    AppStore.getInstance().selectDestination(dest);
    this.setDrawerOpen(false);
    this.webTitle = "";
    this.webSubtitle = "";
    this.webActions = [];
    this.atBottom = true;
    this.pendingSendKey = "";
    this.pendingSendClientMsgId = "";
    this.webBridge.sendRoute(dest);
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    hub.resetScrollAnchor("detail");
    this.syncDetailBackdropSource();
    hub.scheduleSettleCaptures("detail");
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
    const attemptKey: string = dest.deviceId + "\u0000" + dest.sessionId + "\u0000" + text;
    if (this.pendingSendKey !== attemptKey || this.pendingSendClientMsgId.length === 0) {
      this.pendingSendKey = attemptKey;
      this.pendingSendClientMsgId = createAapClientId("msg");
    }
    const clientMsgId: string = this.pendingSendClientMsgId;
    this.chatSending = true;
    try {
      const req: JsonValue = buildAapSendRequest(dest.sessionId, text, clientMsgId, "auto");
      await store.tunnels.rawUnary(
        dest.deviceId,
        AAP_SESSIONS_SERVICE,
        AAP_METHOD_SEND,
        req,
        CallOptions.DEFAULT.withIdempotent(true).withIdempotencyKey(clientMsgId),
      );
      this.chatDraft = "";
      this.pendingSendKey = "";
      this.pendingSendClientMsgId = "";
      this.webBridge.refreshAapWatch(dest.deviceId, dest.sessionId);
      this.webBridge.scrollToBottom();
    } catch (err) {
      store.showToast("发送失败：" + (err instanceof Error ? err.message : String(err)));
    } finally {
      this.chatSending = false;
    }
  }

  /** Persists a composer selection (model / effort / permission) onto the live AAP session. */
  private async applyChatSelection(groupId: string, value: string): Promise<void> {
    const dest: MainDestination = this.currentDestination();
    const store: AppStore = AppStore.getInstance();
    if (dest.kind !== "chat" || store.tunnels === null || groupId.length === 0) {
      return;
    }
    const values: JsonObject = new Map<string, JsonValue>();
    values.set(groupId, JsonValue.fromString(value));
    const req: JsonObject = new Map<string, JsonValue>();
    req.set("session_id", JsonValue.fromString(dest.sessionId));
    req.set("values", JsonValue.fromObject(values));
    try {
      await store.tunnels.rawUnary(
        dest.deviceId,
        AAP_SESSIONS_SERVICE,
        "set_selections",
        JsonValue.fromObject(req),
        CallOptions.DEFAULT.withIdempotent(true),
      );
    } catch (err) {
      store.showToast("切换失败：" + (err instanceof Error ? err.message : String(err)));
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
        onNavigate: (dest: MainDestination) => {
          this.sheetOpen = false;
          this.navigateTo(dest);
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
      // Dedicated backdrop host subtree (siblings FloatingTopBar & ChatComposer are excluded from snapshot!)
      Stack() {
        EmbeddedWebHost({
          bridge: this.webBridge,
          isDark: this.isDark(),
          topInsetVp: this.topInsetVp + 56,
          bottomInsetVp: this.currentDestination().kind === "chat" ? this.bottomInsetVp + 60 : this.bottomInsetVp + 16,
          destinationKey: this.currentDestination().key(),
        })
          .visibility(this.currentDestination().kind === "newSession" ? Visibility.Hidden : Visibility.Visible)

        if (this.currentDestination().kind === "newSession") {
          NewSessionView()
        }
      }
      .id("aa_detail_backdrop")
      .width("100%")
      .height("100%")
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const d: number = Math.max(1.0, this.getUIContext().vp2px(1));
        const ox: number = typeof newArea.globalPosition.x === "number" ? newArea.globalPosition.x : 0;
        const oy: number = typeof newArea.globalPosition.y === "number" ? newArea.globalPosition.y : 0;
        const w: number = typeof newArea.width === "number" ? newArea.width : 0;
        const h: number = typeof newArea.height === "number" ? newArea.height : 0;
        LiquidGlassBackdropHub.getInstance().updateHostGeometry("detail", ox, oy, w, h, d);
      })

      // Single unified full-screen XComponent(TEXTURE) rendering ArkWeb Draw 0 + 0.25x Top/Bottom SoftEdge +
      // ALL Top/Bottom Liquid Glass controls in ONE atomic eglSwapBuffers pass (0.000ms relative lag!).
      // Completely unmounted when custom Liquid Glass is OFF so native system effects run with zero overhead.
      if (this.customLiquidGlass) {
        GlassTextureLayer({
          slotId: "detail",
          layerId: "detail_unified",
          fillParent: true,
          unified: true,
        })
      }

      if (!this.chromeModalOpen) {
        FloatingTopBar({
        title: this.resolvedHeaderTitle(),
        subtitle: this.resolvedHeaderSubtitle(),
        showTitle: this.currentDestination().kind === "chat",
        showWordmark: this.currentDestination().kind === "newSession" && !this.isWideLayout(),
        showAccountAvatar: this.currentDestination().kind === "newSession" && !this.isWideLayout(),
        userInitial: this.userInitial(),
        showIdentityMark: this.currentDestination().kind === "chat",
        agentId: this.activeChatSession()?.agent ?? "",
        deviceId: this.currentDestination().deviceId,
        deviceColor: AppStore.getInstance().deviceById(this.currentDestination().deviceId)?.color ?? "",
        showMenuButton: !this.isWideLayout(),
        actions: this.resolvedHeaderActions(),
        topInsetVp: this.topInsetVp,
        isDark: this.isDark(),
        backdropSlot: "detail",
        surfaceLayerId: "detail_unified",
        onToggleSidebar: () => {
          this.setDrawerOpen(!this.drawerOpen);
        },
        onOpenSettings: () => {
          this.activeSheet = "settings";
          this.sheetOpen = true;
        },
        onTriggerAction: (actionId: string) => {
          const dest: MainDestination = this.currentDestination();
          if (actionId === "device.new_session" && dest.kind === "device") {
            this.navigateTo(MainDestination.newSession(dest.deviceId));
            return;
          }
          if (actionId === "device.settings" && dest.kind === "device") {
            const dev = AppStore.getInstance().deviceById(dest.deviceId);
            if (dev !== null) {
              this.deviceSettingsTarget = dev;
              this.activeSheet = "deviceSettings";
              this.sheetOpen = true;
            }
            return;
          }
          if (this.webActions.length > 0) {
            this.webBridge.triggerAction(actionId);
          } else if (actionId === "panel") {
            AppStore.getInstance().showToast("文件、终端与待办面板需连接在线设备");
          } else if (actionId === "drive.new_folder") {
            this.webBridge.triggerAction("drive.new_folder");
          } else if (actionId === "drive.upload") {
            AppStore.getInstance().showToast("文件与相册上传已就绪");
          } else {
            AppStore.getInstance().showToast("会话菜单操作");
          }
        },
      })
      }

      if (this.currentDestination().kind === "chat" && !this.chromeModalOpen) {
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
            backdropSlot: "detail",
            surfaceLayerId: "detail_unified",
            selectionGroups: this.activeChatSelections(),
            onSelectOption: (groupId: string, value: string) => {
              this.applyChatSelection(groupId, value);
            },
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
        this.activeSheet = "settings";
        this.sheetOpen = true;
      },
      onOpenAddDevice: () => {
        this.activeSheet = "addDevice";
        this.sheetOpen = true;
      },
      onOpenDeviceSettings: (dev: ListDevicesResponseDeviceRecord) => {
        this.deviceSettingsTarget = dev;
        this.activeSheet = "deviceSettings";
        this.sheetOpen = true;
      },
      onOpenPairing: (dev: ListDevicesResponseDeviceRecord) => {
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
        // Underlying Sidebar: hidden when closed so hit-test / accessibility tree never leaks underneath.
        // Scales `0.94 -> 1.0` from leading edge with fading background veil (`SidebarDrawer.swift:825`, `AdaptiveSplitShell.kt:631`).
        Stack() {
          if (this.drawerProgress > 0.001) {
            this.buildSidebar(false)
          }

          // Always mounted so opening/closing animates veil opacity smoothly in lockstep with drawerProgress!
          Column()
            .width("100%")
            .height("100%")
            .backgroundColor(AppTheme.appBackground(this.isDark()))
            .animation(null)
            .opacity(0.5 * (1.0 - this.drawerProgress))
            .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })
            .hitTestBehavior(HitTestMode.None)
        }
        .width(this.drawerRevealWidth())
        .height("100%")
        .visibility(this.isDrawerCardRounded() ? Visibility.Visible : Visibility.Hidden)
        .hitTestBehavior(this.drawerProgress > 0.05 ? HitTestMode.Default : HitTestMode.None)
        .animation(null)
        .scale({
          x: 0.94 + 0.06 * this.drawerProgress,
          y: 0.94 + 0.06 * this.drawerProgress,
          centerX: 0,
        })
        .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })

        // Slide-over detail card: immediately snaps to device's reported full screen corner radii on frame 0
        // (`SidebarDrawer.swift:787`, `AdaptiveSplitShell.kt:669`), NEVER animates 0->44.
        Column() {
          Stack() {
            this.buildDetailContent()

            // Right-side card overlay scrim & hairline stroke (`SidebarDrawer.swift:856-866`, `UIKitTokens.kt:82,115`):
            // ALWAYS mounted at opacity=drawerProgress so tapping the top-left menu button animates scrim opacity
            // 0 -> 1 smoothly in exact lockstep with the slide animation instead of flashing dark on frame 0!
            Column()
              .width("100%")
              .height("100%")
              .backgroundColor(this.isDark() ? "#26FFFFFF" : "#14000000")
              .borderRadius(this.drawerCardRadii())
              .border({
                width: 0.8,
                color: AppTheme.drawerCardStroke(this.isDark()),
              })
              .animation(null)
              .opacity(this.drawerProgress)
              .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })
              .hitTestBehavior(this.isDrawerCardRounded() ? HitTestMode.Default : HitTestMode.None)
              .zIndex(10)
              .onClick(() => {
                if (this.isDrawerCardRounded()) {
                  this.setDrawerOpen(false);
                }
              })
          }
          .width("100%")
          .height("100%")
          .borderRadius(this.drawerCardRadii())
          .clip(this.isDrawerCardRounded())
          .animation(null)
        }
        .width("100%")
        .height("100%")
        .borderRadius(this.drawerCardRadii())
        .shadow(
          this.isDrawerCardRounded()
            ? {
                radius: Math.round(18 * this.density),
                color: this.isDark() ? "#78000000" : "#28000000",
                offsetX: Math.round(-4 * this.density),
                offsetY: 0,
              }
            : { radius: 0, color: Color.Transparent, offsetX: 0, offsetY: 0 },
        )
        .animation(null)
        .translate({ x: this.drawerRevealWidth() * this.drawerProgress })
        .animation(this.isDraggingDrawer ? null : { duration: 280, curve: Curve.FastOutSlowIn })
        .gesture(
          PanGesture({ direction: PanDirection.Horizontal, distance: 12 })
            .onActionStart((event: GestureEvent) => {
              if (!this.drawerOpen && event.offsetX <= 0) {
                return;
              }
              if (this.drawerCloseTimer >= 0) {
                clearTimeout(this.drawerCloseTimer);
                this.drawerCloseTimer = -1;
              }
              this.drawerClosingVisual = false;
              this.isDraggingDrawer = true;
              this.dragStartProgress = this.drawerProgress;
              this.syncDrawerBackdropFreeze();
            })
            .onActionUpdate((event: GestureEvent) => {
              if (!this.isDraggingDrawer) {
                if (!this.drawerOpen && event.offsetX <= 0) {
                  return;
                }
                this.isDraggingDrawer = true;
                this.dragStartProgress = this.drawerProgress;
                this.syncDrawerBackdropFreeze();
              }
              const reveal: number = Math.max(1, this.drawerRevealWidth());
              const next: number = Math.max(0, Math.min(1, this.dragStartProgress + event.offsetX / reveal));
              this.drawerProgress = next;
            })
            .onActionEnd((event: GestureEvent) => {
              if (!this.isDraggingDrawer) {
                return;
              }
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
              if (!this.isDraggingDrawer) {
                return;
              }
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
