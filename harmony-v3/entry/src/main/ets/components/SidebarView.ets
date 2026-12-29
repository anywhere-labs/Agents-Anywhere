import { pasteboard } from "@kit.BasicServicesKit";
import { ListDevicesResponseDeviceRecord } from "@aa/core";
import { AAWordmark } from "./AAWordmark";
import { AppGlassButton } from "./AppGlassButton";
import { AppSymbol } from "./AppSymbol";
import { DeviceStatusIcon, SessionAgentBadge } from "./DeviceStatusIcon";
import { SoftEdgeOverlay } from "./SoftEdgeOverlay";
import { AppStore, MainDestination, MergedSessionItem } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";
import { LiquidGlassCircleFrame } from "../uikit/LiquidGlassSurface";

class SidebarProjectGroup {
  public readonly id: string;
  public readonly deviceId: string;
  public readonly cwd: string;
  public readonly name: string;
  public readonly sessions: Array<MergedSessionItem>;

  public constructor(
    id: string,
    deviceId: string,
    cwd: string,
    name: string,
    sessions: Array<MergedSessionItem>,
  ) {
    this.id = id;
    this.deviceId = deviceId;
    this.cwd = cwd;
    this.name = name;
    this.sessions = sessions;
  }
}

class SidebarDayBucket {
  public readonly label: string;
  public readonly items: Array<MergedSessionItem>;

  public constructor(label: string, items: Array<MergedSessionItem>) {
    this.label = label;
    this.items = items;
  }
}

function copyTextToPasteboard(text: string, toastLabel: string): void {
  try {
    const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
    pasteboard.getSystemPasteboard().setData(data).then(() => {
      AppStore.getInstance().showToast(toastLabel);
    }).catch(() => {});
  } catch (_e) {
    // Ignore
  }
}

function projectBasename(cwd: string): string {
  const parts: Array<string> = cwd.split("\\").join("/").split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].length > 0) {
      return parts[i];
    }
  }
  return cwd;
}

function agentFilterLabel(agentId: string): string {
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
  return agentId;
}

/**
 * Page 2 (Sidebar) — Strict 1:1 port of `ios-v3/AgentsAnywhere/Shell/SidebarView.swift`:
 * - Floating `AAWordmark(24)` header over cosine-eased `SoftEdgeOverlay` (`.scrollEdgeEffectStyle(.soft)`)
 * - 2-pane horizontal slide (`Home Pane` <-> `Encrypted Device Pane`)
 * - Top `+ 新对话` outlined capsule (`42vp`) + `云盘` capsule row (`40vp`)
 * - `工作设备`: clean rows (`40vp`), NO trailing `...` on normal devices (actions in long-press contextMenu),
 *   trailing `chevron.right` ONLY on isolated (encrypted / downgraded / shared) devices
 * - `置顶`: pinned sessions (`showAge = false`, `8vp` monochrome foreground unread dot)
 * - `项目`: inline `...` device/agent filter menu + `+` create project + collapsible project folders
 *   (`folder.fill`/`folder`, trailing `square.and.pencil` quick new chat) with **indented (`22vp`) single-line child sessions**
 * - `最近`: ONLY temporary unassigned sessions (`cwd === ""`), grouped under `今天 / 昨天 / 过去 7 天 / 更早`
 *   calendar day headers + optional `checkmark.done` mark-all-read icon
 * - Encrypted Device Drill Pane: muted `← 返回工作台` row, tappable device header with trailing `...` menu,
 *   clean footnote + `40vp` hairline-outlined `核对安全码并连接` capsule (zero grey card wrapper)
 * - Signature bottom floating Liquid Glass bar: natural-width prominent `[✏ 新对话]` + circular Liquid Glass `[Avatar]`
 */
@Component
export struct SidebarView {
  @StorageLink("aa_store_rev") @Watch("onStoreRevChanged") storeRev: number = 0;
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_system_dark") systemDark: boolean = false;
  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) @Watch("onCustomGlassChanged") customLiquidGlass: boolean = true;
  @Prop isSplitWide: boolean = false;

  @State private devicesExpanded: boolean = true;
  @State private pinnedExpanded: boolean = true;
  @State private projectsExpanded: boolean = true;
  @State private recentExpanded: boolean = true;
  @State private collapsedProjectIds: Array<string> = [];
  @State private filterDeviceId: string = "all";
  @State private filterAgentId: string = "all";
  @State private drillDeviceId: string = "";
  @State private homeScrollYVp: number = 0;
  @State private drillScrollYVp: number = 0;

  private readonly homeScroller: Scroller = new Scroller();
  private readonly drillScroller: Scroller = new Scroller();

  onSelectDestination: (dest: MainDestination) => void = () => {};
  onOpenSettings: () => void = () => {};
  onOpenAddDevice: () => void = () => {};
  onOpenDeviceSettings: (device: ListDevicesResponseDeviceRecord) => void = () => {};
  onOpenPairing: (device: ListDevicesResponseDeviceRecord) => void = () => {};

  aboutToAppear(): void {
    if (this.customLiquidGlass) {
      LiquidGlassBackdropHub.getInstance().registerHost(
        "sidebar",
        "aa_sidebar_backdrop",
        this.getUIContext(),
        this.isDark(),
      );
      LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("sidebar");
    }
  }

  aboutToDisappear(): void {
    LiquidGlassBackdropHub.getInstance().unregisterHost("sidebar", "aa_sidebar_backdrop");
  }

  private onStoreRevChanged(): void {
    const store: AppStore = AppStore.getInstance();
    if (this.drillDeviceId.length > 0 && store.deviceById(this.drillDeviceId) === null) {
      this.drillDeviceId = "";
    }
    if (this.filterDeviceId !== "all" && store.deviceById(this.filterDeviceId) === null) {
      this.filterDeviceId = "all";
    }
  }

  private onCustomGlassChanged(): void {
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    if (this.customLiquidGlass) {
      hub.registerHost("sidebar", "aa_sidebar_backdrop", this.getUIContext(), this.isDark());
      hub.scheduleSettleCaptures("sidebar");
    } else {
      hub.unregisterHost("sidebar", "aa_sidebar_backdrop");
    }
  }

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  /** Exact `SidebarEdgePolicy` (`android-v3/SoftEdge.kt:155-174`): ramps 0 -> 1 over first 12vp scroll. */
  private sidebarEdgeAlpha(): number {
    const y: number = this.isDrilledIn() ? this.drillScrollYVp : this.homeScrollYVp;
    if (y <= 0.5) {
      return 0.0;
    }
    return Math.max(0.0, Math.min(1.0, y / 12.0));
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

  private hasActiveFilter(): boolean {
    return this.filterDeviceId !== "all" || this.filterAgentId !== "all";
  }

  private isProjectCollapsed(projectId: string): boolean {
    return this.collapsedProjectIds.includes(projectId);
  }

  private toggleProjectCollapsed(projectId: string): void {
    const next: Array<string> = [];
    let removed: boolean = false;
    for (let i = 0; i < this.collapsedProjectIds.length; i++) {
      if (this.collapsedProjectIds[i] === projectId) {
        removed = true;
      } else {
        next.push(this.collapsedProjectIds[i]);
      }
    }
    if (!removed) {
      next.push(projectId);
    }
    this.collapsedProjectIds = next;
  }

  private homeVisibleSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    const store: AppStore = AppStore.getInstance();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      const s: MergedSessionItem = store.sessions[i];
      const dev = store.deviceById(s.deviceId);
      if (dev !== null && !this.isIsolatedDevice(dev)) {
        out.push(s);
      }
    }
    return out;
  }

  private matchesFilter(s: MergedSessionItem): boolean {
    if (this.filterDeviceId !== "all" && s.deviceId !== this.filterDeviceId) {
      return false;
    }
    if (this.filterAgentId !== "all" && s.agent !== this.filterAgentId) {
      return false;
    }
    return true;
  }

  private homePinnedSessions(): Array<MergedSessionItem> {
    const visible: Array<MergedSessionItem> = this.homeVisibleSessions();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < visible.length; i++) {
      if (visible[i].pinned && this.matchesFilter(visible[i])) {
        out.push(visible[i]);
      }
    }
    return out;
  }

  private buildProjectsFromSessions(sessions: Array<MergedSessionItem>): Array<SidebarProjectGroup> {
    const order: Array<string> = [];
    const byKey: Map<string, Array<MergedSessionItem>> = new Map<string, Array<MergedSessionItem>>();
    const metaDev: Map<string, string> = new Map<string, string>();
    const metaCwd: Map<string, string> = new Map<string, string>();

    for (let i = 0; i < sessions.length; i++) {
      const s: MergedSessionItem = sessions[i];
      if (s.pinned || s.cwd.length === 0) {
        continue;
      }
      const key: string = s.deviceId + "::" + s.cwd;
      const existing: Array<MergedSessionItem> | undefined = byKey.get(key);
      if (existing === undefined) {
        order.push(key);
        byKey.set(key, [s]);
        metaDev.set(key, s.deviceId);
        metaCwd.set(key, s.cwd);
      } else {
        existing.push(s);
      }
    }

    const out: Array<SidebarProjectGroup> = [];
    for (let i = 0; i < order.length; i++) {
      const key: string = order[i];
      const cwd: string = metaCwd.get(key) ?? "";
      const devId: string = metaDev.get(key) ?? "";
      const list: Array<MergedSessionItem> = byKey.get(key) ?? [];
      out.push(new SidebarProjectGroup(key, devId, cwd, projectBasename(cwd), list));
    }
    return out;
  }

  private homeProjects(): Array<SidebarProjectGroup> {
    const visible: Array<MergedSessionItem> = this.homeVisibleSessions();
    const filtered: Array<MergedSessionItem> = [];
    for (let i = 0; i < visible.length; i++) {
      if (this.matchesFilter(visible[i])) {
        filtered.push(visible[i]);
      }
    }
    return this.buildProjectsFromSessions(filtered);
  }

  /**
   * Temporary / unassigned conversations (`cwd === ""`, `!pinned`), strictly non-overlapping with `项目`,
   * matching `ios-v3/SidebarView.swift:273` (`recentTemporary`).
   */
  private homeRecentUnassigned(): Array<MergedSessionItem> {
    const visible: Array<MergedSessionItem> = this.homeVisibleSessions();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < visible.length; i++) {
      const s: MergedSessionItem = visible[i];
      if (!s.pinned && s.cwd.length === 0 && this.matchesFilter(s)) {
        out.push(s);
      }
    }
    return out;
  }

  private hasUnreadInList(list: Array<MergedSessionItem>): boolean {
    for (let i = 0; i < list.length; i++) {
      if (list[i].unread) {
        return true;
      }
    }
    return false;
  }

  private availableHomeDevices(): Array<ListDevicesResponseDeviceRecord> {
    const _r: number = this.storeRev;
    const all: Array<ListDevicesResponseDeviceRecord> = AppStore.getInstance().devices;
    const out: Array<ListDevicesResponseDeviceRecord> = [];
    for (let i = 0; i < all.length; i++) {
      if (!this.isIsolatedDevice(all[i])) {
        out.push(all[i]);
      }
    }
    return out;
  }

  private availableHomeAgents(): Array<string> {
    const visible: Array<MergedSessionItem> = this.homeVisibleSessions();
    const seen: Set<string> = new Set<string>();
    const out: Array<string> = [];
    for (let i = 0; i < visible.length; i++) {
      const ag: string = visible[i].agent;
      if (ag.length > 0 && !seen.has(ag)) {
        seen.add(ag);
        out.push(ag);
      }
    }
    return out;
  }

  private bucketSessionsByDay(sessions: Array<MergedSessionItem>): Array<SidebarDayBucket> {
    const now: Date = new Date();
    const startOfToday: number = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfYesterday: number = startOfToday - 24 * 60 * 60 * 1000;
    const startOfLast7Days: number = startOfToday - 7 * 24 * 60 * 60 * 1000;

    const today: Array<MergedSessionItem> = [];
    const yesterday: Array<MergedSessionItem> = [];
    const last7: Array<MergedSessionItem> = [];
    const earlier: Array<MergedSessionItem> = [];

    for (let i = 0; i < sessions.length; i++) {
      const s: MergedSessionItem = sessions[i];
      const ts: number = Date.parse(s.updatedAt);
      if (Number.isNaN(ts) || ts >= startOfToday) {
        today.push(s);
      } else if (ts >= startOfYesterday) {
        yesterday.push(s);
      } else if (ts >= startOfLast7Days) {
        last7.push(s);
      } else {
        earlier.push(s);
      }
    }

    const out: Array<SidebarDayBucket> = [];
    if (today.length > 0) {
      out.push(new SidebarDayBucket("今天", today));
    }
    if (yesterday.length > 0) {
      out.push(new SidebarDayBucket("昨天", yesterday));
    }
    if (last7.length > 0) {
      out.push(new SidebarDayBucket("过去 7 天", last7));
    }
    if (earlier.length > 0) {
      out.push(new SidebarDayBucket("更早", earlier));
    }
    return out;
  }

  private drillDevice(): ListDevicesResponseDeviceRecord | null {
    const _r: number = this.storeRev;
    if (this.drillDeviceId.length === 0) {
      return null;
    }
    return AppStore.getInstance().deviceById(this.drillDeviceId);
  }

  private isDrilledIn(): boolean {
    return this.drillDevice() !== null;
  }

  private drillAllSessions(): Array<MergedSessionItem> {
    const _r: number = this.storeRev;
    if (this.drillDevice() === null) {
      return [];
    }
    const store: AppStore = AppStore.getInstance();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < store.sessions.length; i++) {
      if (store.sessions[i].deviceId === this.drillDeviceId) {
        out.push(store.sessions[i]);
      }
    }
    return out;
  }

  private drillProjects(): Array<SidebarProjectGroup> {
    return this.buildProjectsFromSessions(this.drillAllSessions());
  }

  private drillRecentUnassigned(): Array<MergedSessionItem> {
    const all: Array<MergedSessionItem> = this.drillAllSessions();
    const out: Array<MergedSessionItem> = [];
    for (let i = 0; i < all.length; i++) {
      if (!all[i].pinned && all[i].cwd.length === 0) {
        out.push(all[i]);
      }
    }
    return out;
  }

  private isSessionSelected(item: MergedSessionItem): boolean {
    const dest: MainDestination = AppStore.getInstance().destination;
    return dest.kind === "chat" && dest.deviceId === item.deviceId && dest.sessionId === item.sessionId;
  }

  private isSessionActiveState(item: MergedSessionItem): boolean {
    if (
      item.state === "running" ||
      item.state === "waiting" ||
      item.state === "waiting_interaction" ||
      item.state === "error" ||
      item.state === "disconnected"
    ) {
      return true;
    }
    return item.unread;
  }

  private projectContainsActiveSession(proj: SidebarProjectGroup): boolean {
    for (let i = 0; i < proj.sessions.length; i++) {
      if (this.isSessionSelected(proj.sessions[i])) {
        return true;
      }
    }
    return false;
  }

  /**
   * Exact 1:1 port of `SidebarTimeFormatter.shortAgo` (`SidebarView.swift:1954`):
   * concise `"刚刚"` / `"15 分钟"` / `"2 小时"` / `"1 天"` / `"2 周"` / `"12月18日"` (NO `"前"` suffix).
   */
  private formatShortAgo(iso: string): string {
    const ts: number = Date.parse(iso);
    if (Number.isNaN(ts)) {
      return "";
    }
    const seconds: number = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (seconds < 60) {
      return "刚刚";
    }
    const minutes: number = Math.round(seconds / 60);
    if (minutes < 60) {
      return minutes.toString() + " 分钟";
    }
    const hours: number = Math.round(minutes / 60);
    if (hours < 24) {
      return hours.toString() + " 小时";
    }
    const days: number = Math.round(hours / 24);
    if (days < 7) {
      return days.toString() + " 天";
    }
    const weeks: number = Math.round(days / 7);
    if (days < 35) {
      return weeks.toString() + " 周";
    }
    const d: Date = new Date(ts);
    return (d.getMonth() + 1).toString() + "月" + d.getDate().toString() + "日";
  }

  private encryptedSubtitle(dev: ListDevicesResponseDeviceRecord): string {
    if (AppStore.getInstance().isDeviceDowngraded(dev)) {
      return "保护级别已变更 · 需要确认";
    }
    if (dev.presence !== "online") {
      return "端到端加密 · 离线";
    }
    return AppStore.getInstance().isDevicePaired(dev.id)
      ? "端到端加密 · 已连接"
      : "端到端加密 · 等待配对";
  }

  // MARK: - Menus

  @Builder
  private buildDeviceMenu(device: ListDevicesResponseDeviceRecord) {
    Menu() {
      if (device.modeHint === "encrypted" && !AppStore.getInstance().isDevicePaired(device.id) && device.presence === "online") {
        MenuItem({ content: "核对安全码并连接" })
          .onClick(() => {
            this.onOpenPairing(device);
          })
      }
      MenuItem({ content: "打开设备页" })
        .onClick(() => {
          this.onSelectDestination(MainDestination.device(device.id));
        })
      if (device.presence === "online" && (device.modeHint !== "encrypted" || AppStore.getInstance().isDevicePaired(device.id))) {
        MenuItem({ content: "在此设备新建对话" })
          .onClick(() => {
            this.onSelectDestination(MainDestination.newSession(device.id));
          })
      }
      MenuItem({ content: "设备设置" })
        .onClick(() => {
          this.onOpenDeviceSettings(device);
        })
      MenuItem({ content: "复制设备 ID" })
        .onClick(() => {
          copyTextToPasteboard(device.id, "已复制设备 ID");
        })
      if (device.modeHint === "encrypted" && AppStore.getInstance().isDevicePaired(device.id)) {
        MenuItem({ content: "取消配对" })
          .onClick(() => {
            AppStore.getInstance().unpairDevice(device.id);
          })
      }
    }
  }

  @Builder
  private buildProjectFilterMenu() {
    Menu() {
      if (this.hasActiveFilter()) {
        MenuItem({ content: "清除全部筛选" })
          .onClick(() => {
            this.filterDeviceId = "all";
            this.filterAgentId = "all";
          })
      }
      MenuItem({ content: this.filterDeviceId === "all" ? "✓ 全部设备" : "全部设备" })
        .onClick(() => {
          this.filterDeviceId = "all";
        })
      ForEach(
        this.availableHomeDevices(),
        (dev: ListDevicesResponseDeviceRecord) => {
          MenuItem({ content: (this.filterDeviceId === dev.id ? "✓ " : "") + AppStore.getInstance().deviceDisplayName(dev) })
            .onClick(() => {
              this.filterDeviceId = dev.id;
            })
        },
        (dev: ListDevicesResponseDeviceRecord) => dev.id,
      )
      MenuItem({ content: this.filterAgentId === "all" ? "✓ 全部 Agent" : "全部 Agent" })
        .onClick(() => {
          this.filterAgentId = "all";
        })
      ForEach(
        this.availableHomeAgents(),
        (ag: string) => {
          MenuItem({ content: (this.filterAgentId === ag ? "✓ " : "") + agentFilterLabel(ag) })
            .onClick(() => {
              this.filterAgentId = ag;
            })
        },
        (ag: string) => ag,
      )
    }
  }

  @Builder
  private buildProjectContextMenu(proj: SidebarProjectGroup) {
    Menu() {
      MenuItem({ content: "在此项目新建对话" })
        .onClick(() => {
          this.onSelectDestination(MainDestination.newSession(proj.deviceId, proj.cwd));
        })
      MenuItem({ content: "复制路径" })
        .onClick(() => {
          copyTextToPasteboard(proj.cwd, "已复制项目路径");
        })
    }
  }

  @Builder
  private buildSessionMenu(item: MergedSessionItem) {
    Menu() {
      MenuItem({ content: "打开对话" })
        .onClick(() => {
          this.onSelectDestination(MainDestination.chat(item.deviceId, item.sessionId));
        })
      MenuItem({ content: item.pinned ? "取消置顶" : "置顶" })
        .onClick(() => {
          AppStore.getInstance().toggleSessionPinned(item.deviceId, item.sessionId);
        })
      MenuItem({ content: "复制对话 ID" })
        .onClick(() => {
          copyTextToPasteboard(item.sessionId, "已复制对话 ID");
        })
      MenuItem({ content: "隐藏对话" })
        .onClick(() => {
          AppStore.getInstance().hideSessionLocal(item.deviceId, item.sessionId);
        })
    }
  }

  // MARK: - Reusable Section & Row Builders

  @Builder
  private buildCollapsibleHeader(
    title: string,
    expanded: boolean,
    onToggle: () => void,
    leadingFilter: boolean,
    trailingAction: string, // "none" | "addDevice" | "addProject" | "markAllRead"
  ) {
    Row({ space: 2 }) {
      Text(title)
        .fontSize(14)
        .fontWeight(600)
        .fontColor(AppTheme.secondaryText(this.isDark()))
        .onClick(() => onToggle())

      if (leadingFilter) {
        Stack({ alignContent: Alignment.TopEnd }) {
          Column() {
            AppSymbol({
              name: "ellipsis",
              iconSize: 15,
              iconColor: this.hasActiveFilter()
                ? AppTheme.primaryText(this.isDark())
                : AppTheme.secondaryText(this.isDark()),
            })
          }
          .width(28)
          .height(28)
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)

          if (this.hasActiveFilter()) {
            Row()
              .width(5)
              .height(5)
              .borderRadius(2.5)
              .backgroundColor(AppTheme.primaryText(this.isDark()))
              .margin({ top: 4, right: 2 })
          }
        }
        .width(28)
        .height(28)
        .bindMenu(this.buildProjectFilterMenu())
      }

      Blank()

      if (trailingAction === "addDevice") {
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
      } else if (trailingAction === "addProject") {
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
        .onClick(() => {
          const targetDev: string = this.filterDeviceId !== "all" ? this.filterDeviceId : this.drillDeviceId;
          this.onSelectDestination(MainDestination.newSession(targetDev));
        })
      } else if (trailingAction === "markAllRead") {
        Column() {
          AppSymbol({
            name: "checkmark.done",
            iconSize: 15,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .width(28)
        .height(28)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .onClick(() => {
          AppStore.getInstance().markAllSessionsRead();
        })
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

  /**
   * 1:1 `SidebarSessionCapsuleRow` (`SidebarView.swift:1790`):
   * - Strictly single-line (`minHeight: 40vp`, NO `cwd` subtitle underneath!)
   * - `8vp` monochrome foreground dot for unread (NOT green), amber dot for waiting, spinner for running
   * - Concise relative age (`"2 小时"`, `"1 天"`) when `showAge && !isSelected`
   * - Trailing `...` menu button when selected (`isSelected`)
   */
  @Builder
  private buildSessionRow(item: MergedSessionItem, showAge: boolean, indented: boolean, showsDeviceDot: boolean) {
    Row({ space: 0 }) {
      Row({ space: 10 }) {
        SessionAgentBadge({
          agentId: item.agent,
          deviceId: item.deviceId,
          deviceColor: AppStore.getInstance().deviceById(item.deviceId)?.color ?? "",
          showDeviceDot: showsDeviceDot,
          isDark: this.isDark(),
        })

        Text(item.title.length > 0 ? item.title : "未命名对话")
          .fontSize(16)
          .fontWeight(
            this.isSessionSelected(item) || item.unread ? FontWeight.Medium : FontWeight.Regular,
          )
          .fontColor(AppTheme.primaryText(this.isDark()))
          .maxLines(2)
          .wordBreak(WordBreak.BREAK_ALL)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        if (this.isSessionActiveState(item)) {
          if (item.state === "running") {
            LoadingProgress()
              .width(14)
              .height(14)
              .color(AppTheme.secondaryText(this.isDark()))
          } else if (item.state === "waiting" || item.state === "waiting_interaction") {
            Row()
              .width(8)
              .height(8)
              .borderRadius(4)
              .backgroundColor(AppTheme.STATUS_WARNING)
          } else if (item.state === "error" || item.state === "disconnected") {
            AppSymbol({
              name: "exclamationmark.circle",
              iconSize: 14,
              iconColor: AppTheme.danger(this.isDark()),
            })
          } else if (item.unread) {
            // Exact iOS/Web `SessionIndicator`: 8vp monochrome foreground dot
            Row()
              .width(8)
              .height(8)
              .borderRadius(4)
              .backgroundColor(AppTheme.primaryText(this.isDark()))
          }
        } else if (!this.isSessionSelected(item) && showAge) {
          Text(this.formatShortAgo(item.updatedAt))
            .fontSize(13)
            .fontColor(AppTheme.secondaryText(this.isDark()))
            .maxLines(1)
        }
      }
      .layoutWeight(1)
      .constraintSize({ minHeight: 40 })
      .padding({
        left: indented ? 22 : 12,
        right: this.isSessionSelected(item) ? 4 : 12,
      })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.onSelectDestination(MainDestination.chat(item.deviceId, item.sessionId));
      })

      if (this.isSessionSelected(item)) {
        Column() {
          AppSymbol({
            name: "ellipsis",
            iconSize: 16,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .width(32)
        .height(38)
        .margin({ right: 6 })
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .bindMenu(this.buildSessionMenu(item))
      }
    }
    .width("100%")
    .constraintSize({ minHeight: 40 })
    .borderRadius(20)
    .backgroundColor(this.isSessionSelected(item) ? this.selectionFill() : Color.Transparent)
    .alignItems(VerticalAlign.Center)
    .bindContextMenu(this.buildSessionMenu(item), ResponseType.LongPress)
  }

  /**
   * 1:1 `projectBlock` (`SidebarView.swift:816`):
   * - Expandable folder header (`folder.fill` expanded / `folder` collapsed) + trailing `square.and.pencil` quick new chat
   * - Indented (`22vp`) single-line child conversations nested directly inside when expanded
   */
  @Builder
  private buildProjectBlock(proj: SidebarProjectGroup, showsDeviceDot: boolean) {
    Column({ space: 2 }) {
      Row({ space: 4 }) {
        Row({ space: 10 }) {
          AppSymbol({
            name: this.isProjectCollapsed(proj.id) ? "folder" : "folder.fill",
            iconSize: 17,
            iconColor: this.projectContainsActiveSession(proj)
              ? AppTheme.primaryText(this.isDark())
              : AppTheme.secondaryText(this.isDark()),
          })

          Text(proj.name)
            .fontSize(16)
            .fontColor(
              this.projectContainsActiveSession(proj)
                ? AppTheme.primaryText(this.isDark())
                : AppTheme.secondaryText(this.isDark()),
            )
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
        }
        .layoutWeight(1)
        .height(38)
        .padding({ left: 12, right: 4 })
        .borderRadius(19)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.toggleProjectCollapsed(proj.id);
        })

        Column() {
          AppSymbol({
            name: "square.and.pencil",
            iconSize: 15,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
        }
        .width(32)
        .height(32)
        .borderRadius(16)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .onClick(() => {
          this.onSelectDestination(MainDestination.newSession(proj.deviceId, proj.cwd));
        })
      }
      .width("100%")
      .alignItems(VerticalAlign.Center)
      .bindContextMenu(this.buildProjectContextMenu(proj), ResponseType.LongPress)

      if (!this.isProjectCollapsed(proj.id)) {
        Column({ space: 2 }) {
          ForEach(
            proj.sessions,
            (item: MergedSessionItem) => {
              this.buildSessionRow(item, true, true, showsDeviceDot)
            },
            (item: MergedSessionItem) => item.key() + "|" + item.updatedAt + "|" + String(item.unread),
          )
        }
        .width("100%")
      }
    }
    .width("100%")
  }

  @Builder
  private buildDayBucketedRecent(sessions: Array<MergedSessionItem>, showsDeviceDot: boolean) {
    Column({ space: 2 }) {
      ForEach(
        this.bucketSessionsByDay(sessions),
        (bucket: SidebarDayBucket) => {
          Column({ space: 2 }) {
            Text(bucket.label)
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor(AppTheme.tertiaryText(this.isDark()))
              .width("100%")
              .padding({ left: 12, right: 12, top: 6, bottom: 2 })

            ForEach(
              bucket.items,
              (item: MergedSessionItem) => {
                this.buildSessionRow(item, true, false, showsDeviceDot)
              },
              (item: MergedSessionItem) => item.key() + "|" + item.updatedAt + "|" + String(item.unread),
            )
          }
          .width("100%")
        },
        (bucket: SidebarDayBucket) => bucket.label + "|" + bucket.items.length.toString(),
      )
    }
    .width("100%")
  }

  @Builder
  private buildNewConversationCapsule(deviceId: string) {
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
      AppStore.getInstance().destination.kind === "newSession" &&
        AppStore.getInstance().destination.deviceId === deviceId
        ? this.selectionFill()
        : Color.Transparent,
    )
    .border({ width: 1, color: AppTheme.border(this.isDark()) })
    .onClick(() => {
      this.onSelectDestination(MainDestination.newSession(deviceId));
    })
  }

  // MARK: - Pane 1: Home Workbench Pane

  @Builder
  private buildHomePane() {
    Scroll(this.homeScroller) {
      Column({ space: 2 }) {
        // 1. Top Primary Group (`+ 新对话` outlined capsule + `云盘`)
        this.buildNewConversationCapsule("")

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
        .margin({ top: 2 })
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

        // 2. `工作设备` Section (NO trailing `...` on normal devices; only isolated devices show `>`)
        this.buildCollapsibleHeader(
          "工作设备",
          this.devicesExpanded,
          () => {
            this.devicesExpanded = !this.devicesExpanded;
          },
          false,
          "addDevice",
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

                  Text(AppStore.getInstance().deviceDisplayName(device))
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

                  if (AppStore.getInstance().isDeviceDowngraded(device)) {
                    AppSymbol({
                      name: "exclamationmark.circle",
                      iconSize: 15,
                      iconColor: AppTheme.danger(this.isDark()),
                    })
                  }
                  if (this.isIsolatedDevice(device)) {
                    AppSymbol({
                      name: "chevron.right",
                      iconSize: 15,
                      iconColor: AppTheme.secondaryText(this.isDark()),
                    })
                  }
                }
                .width("100%")
                .height(40)
                .padding({ left: 12, right: 12 })
                .borderRadius(20)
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
                    LiquidGlassBackdropHub.getInstance().resetScrollAnchor("sidebar");
                    LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("sidebar");
                  } else {
                    this.onSelectDestination(MainDestination.device(device.id));
                  }
                })
              },
              (device: ListDevicesResponseDeviceRecord) =>
                device.id + "|" + device.presence + "|" + AppStore.getInstance().deviceDisplayName(device) + "|" + (device.color ?? ""),
            )
          }
        }

        // 3. `置顶` Section (only when pinned items exist, showAge = false)
        if (this.homePinnedSessions().length > 0) {
          this.buildCollapsibleHeader(
            "置顶",
            this.pinnedExpanded,
            () => {
              this.pinnedExpanded = !this.pinnedExpanded;
            },
            false,
            "none",
          )
          if (this.pinnedExpanded) {
            ForEach(
              this.homePinnedSessions(),
              (item: MergedSessionItem) => {
                this.buildSessionRow(item, false, false, true)
              },
              (item: MergedSessionItem) => item.key() + "|" + item.updatedAt + "|" + String(item.unread),
            )
          }
        }

        // 4. `项目` Section (inline `...` filter + `+` create project + expandable folders with indented child sessions)
        this.buildCollapsibleHeader(
          "项目",
          this.projectsExpanded,
          () => {
            this.projectsExpanded = !this.projectsExpanded;
          },
          true,
          "addProject",
        )

        if (this.projectsExpanded) {
          if (
            this.homeProjects().length === 0 &&
            this.homeRecentUnassigned().length === 0 &&
            this.homePinnedSessions().length === 0
          ) {
            if (this.hasActiveFilter()) {
              Column({ space: 6 }) {
                Text("没有符合当前筛选条件的项目或对话")
                  .fontSize(13)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
                Text("清除筛选条件")
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.primaryText(this.isDark()))
                  .onClick(() => {
                    this.filterDeviceId = "all";
                    this.filterAgentId = "all";
                  })
              }
              .width("100%")
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .alignItems(HorizontalAlign.Start)
            } else {
              Text("暂无项目，点按上方「新对话」即可开始")
                .fontSize(13)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                .width("100%")
            }
          } else {
            ForEach(
              this.homeProjects(),
              (proj: SidebarProjectGroup) => {
                this.buildProjectBlock(proj, true)
              },
              (proj: SidebarProjectGroup) =>
                proj.id + "|" + proj.sessions.length.toString() + "|" + String(this.isProjectCollapsed(proj.id)),
            )
          }
        }

        // 5. `最近` Section (ONLY temporary unassigned sessions, day-bucketed + mark-all-read icon)
        if (this.homeRecentUnassigned().length > 0) {
          this.buildCollapsibleHeader(
            "最近",
            this.recentExpanded,
            () => {
              this.recentExpanded = !this.recentExpanded;
            },
            false,
            this.hasUnreadInList(this.homeRecentUnassigned()) ? "markAllRead" : "none",
          )

          if (this.recentExpanded) {
            this.buildDayBucketedRecent(this.homeRecentUnassigned(), true)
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
    .onDidScroll((_xOffset: number, _yOffset: number) => {
      let rawY: number = 0;
      try {
        rawY = this.homeScroller.currentOffset().yOffset;
        this.homeScrollYVp = Math.max(0, rawY);
      } catch (_e) {
        // ignore
      }
      LiquidGlassBackdropHub.getInstance().notifyScrollPosition("sidebar", rawY);
    })
  }

  // MARK: - Pane 2: Encrypted Device Drill-Down Pane (1:1 `SidebarView.swift:543`)

  @Builder
  private buildEncryptedDrillPane() {
    Scroll(this.drillScroller) {
      Column({ space: 4 }) {
        // Muted full-width `← 返回工作台` capsule row (NO grey pill, NO top-right gear!)
        Row({ space: 10 }) {
          AppSymbol({
            name: "arrow.left",
            iconSize: 17,
            iconColor: AppTheme.secondaryText(this.isDark()),
          })
          Text("返回工作台")
            .fontSize(16)
            .fontColor(AppTheme.secondaryText(this.isDark()))
          Blank()
        }
        .width("100%")
        .height(40)
        .padding({ left: 12, right: 12 })
        .borderRadius(20)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.drillDeviceId = "";
          LiquidGlassBackdropHub.getInstance().resetScrollAnchor("sidebar");
          LiquidGlassBackdropHub.getInstance().scheduleSettleCaptures("sidebar");
        })

        if (this.drillDevice() !== null) {
          // Tappable device header row + trailing `...` menu (`SidebarView.swift:569`)
          Row({ space: 10 }) {
            Row({ space: 10 }) {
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
              Column({ space: 2 }) {
                Text(AppStore.getInstance().deviceDisplayName(this.drillDevice()!))
                  .fontSize(16)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.primaryText(this.isDark()))
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(this.encryptedSubtitle(this.drillDevice()!))
                  .fontSize(13)
                  .fontColor(
                    AppStore.getInstance().isDeviceDowngraded(this.drillDevice()!)
                      ? AppTheme.STATUS_WARNING
                      : AppTheme.secondaryText(this.isDark()),
                  )
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .layoutWeight(1)
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              const d = this.drillDevice();
              if (d !== null) {
                this.onSelectDestination(MainDestination.device(d.id));
              }
            })

            Column() {
              AppSymbol({
                name: "ellipsis",
                iconSize: 15,
                iconColor: AppTheme.secondaryText(this.isDark()),
              })
            }
            .width(28)
            .height(28)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .bindMenu(this.buildDeviceMenu(this.drillDevice()!))
          }
          .width("100%")
          .padding({ left: 12, right: 12, top: 8, bottom: 8 })
          .borderRadius(24)
          .backgroundColor(
            AppStore.getInstance().destination.kind === "device" &&
              AppStore.getInstance().destination.deviceId === this.drillDevice()!.id
              ? this.selectionFill()
              : Color.Transparent,
          )
          .alignItems(VerticalAlign.Center)

          // Unpaired E2EE block: plain footnote + hairline-outlined 40vp capsule (`SidebarView.swift:683`)
          if (this.drillDevice()!.modeHint === "encrypted" && !AppStore.getInstance().isDevicePaired(this.drillDevice()!.id)) {
            Column({ space: 10 }) {
              Text("这台设备已开启端到端加密。核对两台屏幕上的 8 位安全码后，即可浏览项目与对话。")
                .fontSize(13)
                .lineHeight(19)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .width("100%")

              if (this.drillDevice()!.presence === "online") {
                Row({ space: 6 }) {
                  AppSymbol({
                    name: "checkmark.shield",
                    iconSize: 16,
                    iconColor: AppTheme.primaryText(this.isDark()),
                  })
                  Text("核对安全码并连接")
                    .fontSize(15)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(AppTheme.primaryText(this.isDark()))
                }
                .width("100%")
                .height(40)
                .borderRadius(20)
                .border({ width: 1, color: AppTheme.border(this.isDark()) })
                .justifyContent(FlexAlign.Center)
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  const d = this.drillDevice();
                  if (d !== null) {
                    this.onOpenPairing(d);
                  }
                })
              }
            }
            .width("100%")
            .padding({ left: 12, right: 12, top: 8 })
          } else {
            // Paired encrypted device: `+ 新对话` + `项目` + `最近` (`SidebarView.swift:712`)
            this.buildNewConversationCapsule(this.drillDevice()!.id)

            this.buildCollapsibleHeader(
              "项目",
              this.projectsExpanded,
              () => {
                this.projectsExpanded = !this.projectsExpanded;
              },
              false,
              this.drillDevice()!.presence === "online" ? "addProject" : "none",
            )

            if (this.projectsExpanded) {
              if (this.drillProjects().length === 0 && this.drillRecentUnassigned().length === 0) {
                Text(
                  this.drillDevice()!.presence === "online"
                    ? "这台设备上还没有项目或对话"
                    : "设备离线，上线后将同步加密对话列表",
                )
                  .fontSize(13)
                  .fontColor(AppTheme.secondaryText(this.isDark()))
                  .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                  .width("100%")
              } else {
                ForEach(
                  this.drillProjects(),
                  (proj: SidebarProjectGroup) => {
                    this.buildProjectBlock(proj, false)
                  },
                  (proj: SidebarProjectGroup) =>
                    proj.id + "|" + proj.sessions.length.toString() + "|" + String(this.isProjectCollapsed(proj.id)),
                )
              }
            }

            if (this.drillRecentUnassigned().length > 0) {
              this.buildCollapsibleHeader(
                "最近",
                this.recentExpanded,
                () => {
                  this.recentExpanded = !this.recentExpanded;
                },
                false,
                "none",
              )
              if (this.recentExpanded) {
                this.buildDayBucketedRecent(this.drillRecentUnassigned(), false)
              }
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
    .onDidScroll((_xOffset: number, _yOffset: number) => {
      let rawY: number = 0;
      try {
        rawY = this.drillScroller.currentOffset().yOffset;
        this.drillScrollYVp = Math.max(0, rawY);
      } catch (_e) {
        // ignore
      }
      LiquidGlassBackdropHub.getInstance().notifyScrollPosition("sidebar", rawY);
    })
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
        .translate({ x: this.isDrilledIn() ? -320 : 0 })
        .opacity(this.isDrilledIn() ? 0 : 1)
        .hitTestBehavior(this.isDrilledIn() ? HitTestMode.None : HitTestMode.Default)
        .animation({ duration: 260, curve: Curve.FastOutSlowIn })

        if (this.isDrilledIn()) {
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
      .id("aa_sidebar_backdrop")
      .width("100%")
      .height("100%")
      .clip(true)
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const d: number = Math.max(1.0, this.getUIContext().vp2px(1));
        const ox: number = typeof newArea.globalPosition.x === "number" ? newArea.globalPosition.x : 0;
        const oy: number = typeof newArea.globalPosition.y === "number" ? newArea.globalPosition.y : 0;
        const w: number = typeof newArea.width === "number" ? newArea.width : 0;
        const h: number = typeof newArea.height === "number" ? newArea.height : 0;
        LiquidGlassBackdropHub.getInstance().updateHostGeometry("sidebar", ox, oy, w, h, d);
      })

      // Top dual-scale `.soft` edge blur + floating `AAWordmark(24)` (`SidebarEdgePolicy`: 0 alpha at scrollY=0!)
      SoftEdgeOverlay({
        edge: "top",
        totalHeightVp: this.topInsetVp + 59,
        safeInsetVp: this.topInsetVp + 36,
        safePlateauRatio: 0.62,
        isDark: this.isDark(),
        surfaceHex: this.surfaceBg(),
        backdropSlot: "sidebar",
        visibilityAlpha: this.sidebarEdgeAlpha(),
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
                MainDestination.newSession(this.isDrilledIn() ? this.drillDeviceId : ""),
              );
            },
          })

          Blank()

          // Right: Circular `44vp` Liquid Glass `[Account Avatar]` button (exact iOS SidebarView:1318!)
          LiquidGlassCircleFrame({
            diameter: AppMetrics.TOOLBAR_BUTTON_DIAMETER,
            isDark: this.isDark(),
            backdropSlot: "sidebar",
            onPress: () => {
              this.onOpenSettings();
            },
          }) {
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
