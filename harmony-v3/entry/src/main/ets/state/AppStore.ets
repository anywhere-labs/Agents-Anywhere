import { common } from "@kit.AbilityKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import {
  AAP_AGENTS_SERVICE,
  AAP_METHOD_CREATE,
  AAP_METHOD_INSPECT_CONTEXT,
  AAP_SESSIONS_SERVICE,
  AgentsClient,
  AgentsListResponseAgentInfo,
  AuthSession,
  AuthTokenResponse,
  buildAapCreateSessionRequest,
  buildAapInspectContextRequest,
  ControlHttpClient,
  ControlPlaneClient,
  createAapClientId,
  DeviceRecord,
  DeviceTunnelPool,
  extractCreatedSessionId,
  ListDevicesResponseDeviceRecord,
  ListSessionsOnceResponseDeviceSessionResult,
  PinnedDeviceRecord,
  ResolvedControlServer,
  SecretStore,
  SessionSummary,
  TrustStore,
  UserView,
  WatchDevicesEvent,
} from "@aa/core";
import { CallOptions, JsonValue, Mesh, ServerStream } from "meshcall";
import { LocalNotificationCenter } from "../push/LocalNotifications";
import { SessionAlertMonitor } from "../push/SessionAlertMonitor";
import { isRunningOnEmulator, STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";

const LOG_DOMAIN: number = 0xAA02;
const LOG_TAG: string = "AAStore";

export const CLOUD_CONTROL_URL: string = "https://v3.agents-anywhere.com/api/control";
export const HELP_CENTER_URL: string = "https://agents-anywhere.com/docs";

export type AppearanceMode = "system" | "light" | "dark";
export type DestinationKind = "newSession" | "drive" | "device" | "chat" | "providers";

export class MainDestination {
  public readonly kind: DestinationKind;
  public readonly deviceId: string;
  public readonly sessionId: string;
  public readonly drivePath: string;
  public readonly presetCwd: string;

  public constructor(
    kind: DestinationKind,
    deviceId: string = "",
    sessionId: string = "",
    drivePath: string = "/",
    presetCwd: string = "",
  ) {
    this.kind = kind;
    this.deviceId = deviceId;
    this.sessionId = sessionId;
    this.drivePath = drivePath;
    this.presetCwd = presetCwd;
  }

  public static newSession(deviceId: string = "", presetCwd: string = ""): MainDestination {
    return new MainDestination("newSession", deviceId, "", "/", presetCwd);
  }

  public static drive(path: string = "/"): MainDestination {
    return new MainDestination("drive", "", "", path, "");
  }

  public static device(deviceId: string): MainDestination {
    return new MainDestination("device", deviceId, "", "/", "");
  }

  public static chat(deviceId: string, sessionId: string): MainDestination {
    return new MainDestination("chat", deviceId, sessionId, "/", "");
  }

  public static providers(tab: string = "providers"): MainDestination {
    return new MainDestination("providers", "", "", tab, "");
  }

  public key(): string {
    return this.kind + "|" + this.deviceId + "|" + this.sessionId + "|" + this.drivePath;
  }
}

export class MergedSessionItem {
  public readonly deviceId: string;
  public readonly sessionId: string;
  public readonly title: string;
  public readonly agent: string;
  public readonly cwd: string;
  public readonly state: string;
  public readonly pinned: boolean;
  public readonly unread: boolean;
  public readonly updatedAt: string;

  public constructor(
    deviceId: string,
    sessionId: string,
    title: string,
    agent: string,
    cwd: string,
    state: string,
    pinned: boolean,
    unread: boolean,
    updatedAt: string,
  ) {
    this.deviceId = deviceId;
    this.sessionId = sessionId;
    this.title = title;
    this.agent = agent;
    this.cwd = cwd;
    this.state = state;
    this.pinned = pinned;
    this.unread = unread;
    this.updatedAt = updatedAt;
  }

  public key(): string {
    return this.deviceId + ":" + this.sessionId;
  }
}

export class ChatSelectionChoice {
  public readonly value: string;
  public readonly label: string;
  public readonly shortLabel: string;
  public readonly description: string;
  public readonly warning: boolean;
  public readonly group: string;

  public constructor(
    value: string,
    label: string,
    shortLabel: string,
    description: string,
    warning: boolean,
    group: string = "",
  ) {
    this.value = value;
    this.label = label;
    this.shortLabel = shortLabel;
    this.description = description;
    this.warning = warning;
    this.group = group;
  }
}

export class ChatSelectionGroup {
  public readonly id: string;
  public readonly label: string;
  public readonly role: string;
  public readonly kind: string;
  public readonly current: string;
  public readonly choices: Array<ChatSelectionChoice>;
  public readonly disabled: boolean;

  public constructor(
    id: string,
    label: string,
    role: string,
    kind: string,
    current: string,
    choices: Array<ChatSelectionChoice>,
    disabled: boolean,
  ) {
    this.id = id;
    this.label = label;
    this.role = role;
    this.kind = kind;
    this.current = current;
    this.choices = choices;
    this.disabled = disabled;
  }

  public currentChoice(): ChatSelectionChoice | null {
    for (let i = 0; i < this.choices.length; i++) {
      if (this.choices[i].value === this.current) {
        return this.choices[i];
      }
    }
    return this.choices.length > 0 ? this.choices[0] : null;
  }

  public currentIndex(): number {
    for (let i = 0; i < this.choices.length; i++) {
      if (this.choices[i].value === this.current) {
        return i;
      }
    }
    return 0;
  }
}

const PREF_APPEARANCE: string = "aa_pref_appearance";
const PREF_LOCALE: string = "aa_pref_locale";
const PREF_CUSTOM_LIQUID_GLASS: string = "aa_pref_custom_liquid_glass";
const PREF_NOTIFICATIONS: string = "aa_pref_notifications";

export class AppStore {
  private static instance: AppStore | null = null;

  public static getInstance(): AppStore {
    if (AppStore.instance === null) {
      AppStore.instance = new AppStore();
    }
    return AppStore.instance;
  }

  public abilityContext: common.UIAbilityContext | null = null;
  public secrets: SecretStore | null = null;
  public auth: AuthSession | null = null;
  public trust: TrustStore | null = null;
  public control: ControlPlaneClient | null = null;
  public tunnels: DeviceTunnelPool | null = null;

  public hydrated: boolean = false;
  public isSignedIn: boolean = false;
  public user: UserView | null = null;
  public serverUrl: string = "";

  public appearance: AppearanceMode = "system";
  public locale: string = "zh-CN";
  public customLiquidGlass: boolean = true;
  public notificationsEnabled: boolean = false;

  public devices: Array<ListDevicesResponseDeviceRecord> = [];
  public devicesLoaded: boolean = false;
  public devicesError: string = "";
  private deviceNameOverrides: Map<string, string> = new Map<string, string>();
  private deviceNameFetching: Set<string> = new Set<string>();
  public sessions: Array<MergedSessionItem> = [];
  public sessionsLoading: boolean = false;

  public destination: MainDestination = MainDestination.newSession();
  public sidebarOpen: boolean = false;

  // Sheet triggers
  public showingSettings: boolean = false;
  public showingAddDevice: boolean = false;
  public showingLanConnect: boolean = false;
  public pairingTarget: ListDevicesResponseDeviceRecord | null = null;
  public deviceSettingsTarget: ListDevicesResponseDeviceRecord | null = null;

  // Composer / conversation defaults (synced with ModelAndThinkingSheet & General settings)
  public selectedModelId: string = "claude-opus-4-6";
  public selectedEffortIndex: number = 2; // 0:低 1:中 2:高 3:极高
  public selectedPermissionMode: string = "default"; // default | acceptEdits | plan | bypassPermissions

  // Per-conversation selections parsed from the live AAP snapshot (`session.selections`), so the
  // composer sheet always reflects the running agent instead of a hard-coded Claude/GPT list.
  private chatSelectionsByKey: Map<string, Array<ChatSelectionGroup>> = new Map<string, Array<ChatSelectionGroup>>();

  // Toast message
  public toastText: string = "";

  private watchRunning: boolean = false;
  private watchStream: ServerStream<WatchDevicesEvent> | null = null;
  private readonly agentListCache: Map<string, Array<AgentsListResponseAgentInfo>> =
    new Map<string, Array<AgentsListResponseAgentInfo>>();
  private activeWatchLoopToken: number = 0;
  private accountEpoch: number = 0;
  private devicesMutationSeq: number = 0;
  private devicesRefreshSeq: number = 0;
  private latestAppliedDevicesRefreshSeq: number = 0;
  private sessionsRefreshSeq: number = 0;
  private activeSessionsRefreshSeq: number = 0;
  private rev: number = 0;
  private previewMode: boolean = false;
  private previewThemeOverride: string = "";

  public init(context: common.UIAbilityContext, debugPreview: boolean = false, debugTheme: string = ""): void {
    this.abilityContext = context;
    this.previewMode = debugPreview;
    this.previewThemeOverride = debugTheme;
    this.hydrate();
  }

  public async hydrate(): Promise<void> {
    const ctx: common.UIAbilityContext | null = this.abilityContext;
    if (ctx === null) {
      return;
    }
    try {
      if (this.secrets === null) {
        const opened: SecretStore = await SecretStore.open(ctx);
        this.secrets = opened;
        this.auth = new AuthSession(opened);
        this.trust = new TrustStore(opened);
        this.control = new ControlPlaneClient(this.auth);
        this.tunnels = new DeviceTunnelPool(this.control, this.auth, this.trust);
      }
      const savedAppearance: string | undefined = this.secrets.getString(PREF_APPEARANCE);
      if (savedAppearance === "light" || savedAppearance === "dark" || savedAppearance === "system") {
        this.appearance = savedAppearance;
      }
      if (
        this.previewMode &&
        (this.previewThemeOverride === "light" ||
          this.previewThemeOverride === "dark" ||
          this.previewThemeOverride === "system")
      ) {
        this.appearance = this.previewThemeOverride as AppearanceMode;
      }
      const savedLocale: string | undefined = this.secrets.getString(PREF_LOCALE);
      if (savedLocale !== undefined && savedLocale.length > 0) {
        this.locale = savedLocale;
      }
      const savedLiquidGlass: string | undefined = this.secrets.getString(PREF_CUSTOM_LIQUID_GLASS);
      if (savedLiquidGlass === "0") {
        this.customLiquidGlass = false;
      } else if (savedLiquidGlass === "1") {
        this.customLiquidGlass = true;
      }
      this.notificationsEnabled = this.secrets.getString(PREF_NOTIFICATIONS) === "1";
      if (isRunningOnEmulator()) {
        this.customLiquidGlass = false;
      }
      AppStorage.setOrCreate<boolean>(STORAGE_KEY_CUSTOM_LIQUID_GLASS, this.customLiquidGlass);
      LiquidGlassBackdropHub.getInstance().setGlobalEnabled(this.customLiquidGlass);
      if (this.previewMode) {
        this.seedDebugPreview();
      } else if (this.auth !== null) {
        this.isSignedIn = this.auth.isSignedIn;
        this.user = this.auth.user;
        this.serverUrl = this.auth.serverUrl;
      }
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, "hydrate error: %{public}s", String(err));
    }
    this.hydrated = true;
    this.bump();
    this.onThemeChanged();

    if (this.isSignedIn && !this.previewMode) {
      this.startWorkspaceSync();
    }
  }

  private seedDebugPreview(): void {
    this.isSignedIn = true;
    this.serverUrl = CLOUD_CONTROL_URL;
    this.user = new UserView("u-preview", "t4wefan@agents-anywhere.com", "T4wefan", "owner", true);
    this.devices = [
      new ListDevicesResponseDeviceRecord(
        "dev-macbook",
        "MacBook Pro M4",
        "emerald",
        "darwin",
        "3.2.0",
        "normal",
        "online",
        "2026-12-01T00:00:00Z",
        "2026-12-18T13:00:00Z",
      ),
      new ListDevicesResponseDeviceRecord(
        "dev-linux",
        "Ubuntu GPU Server",
        "violet",
        "linux",
        "3.2.0",
        "encrypted",
        "online",
        "2026-12-05T00:00:00Z",
        "2026-12-18T13:00:00Z",
      ),
      new ListDevicesResponseDeviceRecord(
        "dev-studio",
        "Mac Studio",
        "blue",
        "darwin",
        "3.1.8",
        "normal",
        "offline",
        "2026-11-20T00:00:00Z",
        "2026-12-17T08:00:00Z",
      ),
    ];
    const nowMs: number = Date.now();
    const isoAgo = (minutesAgo: number): string => new Date(nowMs - minutesAgo * 60 * 1000).toISOString();
    this.devicesLoaded = true;
    this.sessions = [
      // Pinned conversation (`置顶`, unread = true -> 8vp foreground monochrome dot, showAge = false)
      new MergedSessionItem(
        "dev-macbook",
        "sess-1",
        "HarmonyOS ArkTS SDK 与 Noise_IK 隧道联调",
        "claude-code",
        "~/code/github/Agents-Anywhere",
        "idle",
        true,
        true,
        isoAgo(15),
      ),
      // Project 1: Agents-Anywhere (2 nested indented sessions)
      new MergedSessionItem(
        "dev-macbook",
        "sess-2",
        "排查 ArkWeb 软键盘跟滚边界",
        "codex",
        "~/code/github/Agents-Anywhere",
        "idle",
        false,
        false,
        isoAgo(125),
      ),
      new MergedSessionItem(
        "dev-macbook",
        "sess-3",
        "对齐侧边栏项目树与液态玻璃光学效果",
        "claude-code",
        "~/code/github/Agents-Anywhere",
        "idle",
        false,
        false,
        isoAgo(240),
      ),
      // Project 2: meshcall (1 nested indented session)
      new MergedSessionItem(
        "dev-macbook",
        "sess-4",
        "重构 ControlPlaneClient 自动续期逻辑",
        "antigravity",
        "~/code/github/meshcall",
        "idle",
        false,
        false,
        isoAgo(26 * 60),
      ),
      // Recent temporary unassigned sessions (`最近`, cwd === "", grouped by calendar day: 今天 / 昨天)
      new MergedSessionItem(
        "dev-macbook",
        "sess-5",
        "核查本地 PostgreSQL 测试库端口配置",
        "claude-code",
        "",
        "idle",
        false,
        true,
        isoAgo(42),
      ),
      new MergedSessionItem(
        "dev-macbook",
        "sess-6",
        "对比 iOS 26 与 Android 液态玻璃边缘参数",
        "dsh",
        "",
        "idle",
        false,
        false,
        isoAgo(29 * 60),
      ),
    ];
  }

  public toggleSessionPinned(deviceId: string, sessionId: string): void {
    const next: Array<MergedSessionItem> = [];
    for (let i = 0; i < this.sessions.length; i++) {
      const s: MergedSessionItem = this.sessions[i];
      if (s.deviceId === deviceId && s.sessionId === sessionId) {
        next.push(
          new MergedSessionItem(
            s.deviceId,
            s.sessionId,
            s.title,
            s.agent,
            s.cwd,
            s.state,
            !s.pinned,
            s.unread,
            s.updatedAt,
          ),
        );
      } else {
        next.push(s);
      }
    }
    this.sessions = next;
    this.bump();
  }

  public markAllSessionsRead(): void {
    const next: Array<MergedSessionItem> = [];
    for (let i = 0; i < this.sessions.length; i++) {
      const s: MergedSessionItem = this.sessions[i];
      next.push(
        new MergedSessionItem(
          s.deviceId,
          s.sessionId,
          s.title,
          s.agent,
          s.cwd,
          s.state,
          s.pinned,
          false,
          s.updatedAt,
        ),
      );
    }
    this.sessions = next;
    this.bump();
  }

  public hideSessionLocal(deviceId: string, sessionId: string): void {
    const next: Array<MergedSessionItem> = [];
    for (let i = 0; i < this.sessions.length; i++) {
      const s: MergedSessionItem = this.sessions[i];
      if (!(s.deviceId === deviceId && s.sessionId === sessionId)) {
        next.push(s);
      }
    }
    this.sessions = next;
    this.bump();
  }

  public isPreviewMode(): boolean {
    return this.previewMode;
  }

  public sessionByKey(deviceId: string, sessionId: string): MergedSessionItem | null {
    for (let i = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].deviceId === deviceId && this.sessions[i].sessionId === sessionId) {
        return this.sessions[i];
      }
    }
    return null;
  }

  private chatSelectionsKey(deviceId: string, sessionId: string): string {
    return deviceId + ":" + sessionId;
  }

  /** Latest AAP `session.selections` for the conversation (empty until the first watch snapshot). */
  public chatSelectionsFor(deviceId: string, sessionId: string): Array<ChatSelectionGroup> {
    return this.chatSelectionsByKey.get(this.chatSelectionsKey(deviceId, sessionId)) ??
      new Array<ChatSelectionGroup>();
  }

  public setChatSelections(
    deviceId: string,
    sessionId: string,
    groups: Array<ChatSelectionGroup>,
  ): void {
    const key: string = this.chatSelectionsKey(deviceId, sessionId);
    const prev: Array<ChatSelectionGroup> | undefined = this.chatSelectionsByKey.get(key);
    if (prev !== undefined && AppStore.sameChatSelections(prev, groups)) {
      return;
    }
    this.chatSelectionsByKey.set(key, groups);
    this.bump();
  }

  private static sameChatSelections(
    a: Array<ChatSelectionGroup>,
    b: Array<ChatSelectionGroup>,
  ): boolean {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      const ga: ChatSelectionGroup = a[i];
      const gb: ChatSelectionGroup = b[i];
      if (ga.id !== gb.id || ga.current !== gb.current || ga.label !== gb.label) {
        return false;
      }
      if (ga.choices.length !== gb.choices.length) {
        return false;
      }
      for (let j = 0; j < ga.choices.length; j++) {
        if (ga.choices[j].value !== gb.choices[j].value || ga.choices[j].label !== gb.choices[j].label) {
          return false;
        }
      }
    }
    return true;
  }

  public bump(): void {
    this.rev += 1;
    AppStorage.setOrCreate<number>("aa_store_rev", this.rev);
  }

  public backHandler: (() => boolean) | null = null;

  public handleBack(): boolean {
    if (this.backHandler !== null) {
      return this.backHandler();
    }
    return false;
  }

  public isDarkEffective(): boolean {
    if (this.appearance === "dark") {
      return true;
    }
    if (this.appearance === "light") {
      return false;
    }
    const sys: boolean | undefined = AppStorage.get<boolean>("aa_system_dark");
    return sys === true;
  }

  public onThemeChanged: () => void = () => {};

  public async setAppearance(mode: AppearanceMode): Promise<void> {
    this.appearance = mode;
    if (this.secrets !== null) {
      await this.secrets.setString(PREF_APPEARANCE, mode);
    }
    this.bump();
    this.onThemeChanged();
  }

  public async setCustomLiquidGlass(enabled: boolean): Promise<void> {
    if (this.customLiquidGlass === enabled) {
      return;
    }
    this.customLiquidGlass = enabled;
    LiquidGlassBackdropHub.getInstance().setGlobalEnabled(enabled);
    AppStorage.setOrCreate<boolean>(STORAGE_KEY_CUSTOM_LIQUID_GLASS, enabled);
    if (this.secrets !== null) {
      await this.secrets.setString(PREF_CUSTOM_LIQUID_GLASS, enabled ? "1" : "0");
    }
    this.bump();
  }

  public async setLocale(nextLocale: string): Promise<void> {
    this.locale = nextLocale;
    if (this.secrets !== null) {
      await this.secrets.setString(PREF_LOCALE, nextLocale);
    }
    this.bump();
  }

  public async setNotificationsEnabled(enabled: boolean): Promise<void> {
    if (this.notificationsEnabled === enabled) {
      return;
    }
    let granted: boolean = true;
    if (enabled && this.abilityContext !== null) {
      LocalNotificationCenter.getInstance().configure(this.abilityContext);
      granted = await LocalNotificationCenter.getInstance().ensurePermission(this.abilityContext);
    }
    if (enabled && !granted) {
      this.notificationsEnabled = false;
      if (this.secrets !== null) {
        await this.secrets.setString(PREF_NOTIFICATIONS, "0");
      }
      SessionAlertMonitor.getInstance().stop();
      this.showToast("未开启通知权限，请在系统设置中允许通知。");
      this.bump();
      return;
    }
    this.notificationsEnabled = enabled;
    if (this.secrets !== null) {
      await this.secrets.setString(PREF_NOTIFICATIONS, enabled ? "1" : "0");
    }
    if (enabled) {
      SessionAlertMonitor.getInstance().start(this);
    } else {
      SessionAlertMonitor.getInstance().stop();
    }
    this.bump();
  }

  public showToast(msg: string): void {
    this.toastText = msg;
    this.bump();
    setTimeout(() => {
      if (this.toastText === msg) {
        this.toastText = "";
        this.bump();
      }
    }, 2600);
  }

  // MARK: - Auth Flows

  public async completeAuthTokens(
    serverUrl: string,
    tokens: AuthTokenResponse,
    activateImmediately: boolean = true,
  ): Promise<void> {
    if (this.auth === null) {
      return;
    }
    await this.auth.applyAuthTokens(serverUrl, tokens);
    this.user = this.auth.user;
    this.serverUrl = this.auth.serverUrl;
    if (activateImmediately) {
      this.activateSignedInSession();
    } else {
      this.bump();
    }
  }

  public activateSignedInSession(): void {
    if (this.auth === null) {
      return;
    }
    this.accountEpoch += 1;
    this.devicesMutationSeq += 1;
    this.devicesRefreshSeq += 1;
    this.latestAppliedDevicesRefreshSeq = this.devicesRefreshSeq;
    this.invalidateInFlightSessionsRefresh();
    this.stopWorkspaceSync();
    this.isSignedIn = this.auth.isSignedIn;
    this.user = this.auth.user;
    this.serverUrl = this.auth.serverUrl;
    this.destination = MainDestination.newSession();
    this.bump();
    if (this.isSignedIn) {
      this.startWorkspaceSync();
    }
  }

  public async signOut(): Promise<void> {
    this.accountEpoch += 1;
    this.devicesMutationSeq += 1;
    this.devicesRefreshSeq += 1;
    this.latestAppliedDevicesRefreshSeq = this.devicesRefreshSeq;
    this.invalidateInFlightSessionsRefresh();
    this.stopWorkspaceSync();
    if (this.tunnels !== null) {
      this.tunnels.closeAll();
    }
    if (this.control !== null) {
      this.control.close();
    }
    if (this.auth !== null) {
      await this.auth.signOut();
    }
    this.isSignedIn = false;
    this.user = null;
    this.devices = [];
    this.agentListCache.clear();
    this.devicesLoaded = false;
    this.devicesError = "";
    this.sessions = [];
    this.sessionsLoading = false;
    this.showingSettings = false;
    this.showingAddDevice = false;
    this.pairingTarget = null;
    this.deviceSettingsTarget = null;
    this.sidebarOpen = false;
    this.destination = MainDestination.newSession();
    this.bump();
  }

  // MARK: - Devices & Sessions Sync

  public startWorkspaceSync(): void {
    this.refreshDevicesAndSessions();
    if (!this.watchRunning) {
      this.runWatchDevicesLoop();
    }
    SessionAlertMonitor.getInstance().start(this);
  }

  public stopWorkspaceSync(): void {
    this.activeWatchLoopToken += 1;
    this.watchRunning = false;
    SessionAlertMonitor.getInstance().stop();
    if (this.watchStream !== null) {
      this.watchStream.cancel();
      this.watchStream = null;
    }
  }

  private invalidateInFlightSessionsRefresh(): boolean {
    const hadInFlight: boolean = this.activeSessionsRefreshSeq !== 0;
    this.sessionsRefreshSeq += 1;
    this.activeSessionsRefreshSeq = 0;
    this.sessionsLoading = false;
    return hadInFlight;
  }

  private activeDeviceIdSet(): Set<string> {
    const ids: Set<string> = new Set<string>();
    for (let i = 0; i < this.devices.length; i++) {
      ids.add(this.devices[i].id);
    }
    return ids;
  }

  private pruneRemovedDeviceState(): void {
    const activeIds: Set<string> = this.activeDeviceIdSet();
    if (this.sessions.length > 0) {
      const kept: Array<MergedSessionItem> = [];
      for (let i = 0; i < this.sessions.length; i++) {
        const item: MergedSessionItem = this.sessions[i];
        if (activeIds.has(item.deviceId)) {
          kept.push(item);
        }
      }
      this.sessions = kept;
    }
    if (this.destination.deviceId.length > 0 && !activeIds.has(this.destination.deviceId)) {
      this.destination = MainDestination.newSession();
    }
    if (this.pairingTarget !== null && !activeIds.has(this.pairingTarget.id)) {
      this.pairingTarget = null;
    }
    if (this.deviceSettingsTarget !== null && !activeIds.has(this.deviceSettingsTarget.id)) {
      this.deviceSettingsTarget = null;
    }
  }

  public async refreshDevicesAndSessions(): Promise<void> {
    if (this.control === null || !this.isSignedIn) {
      return;
    }
    const reqEpoch: number = this.accountEpoch;
    const baseMutationSeq: number = this.devicesMutationSeq;
    const reqSeq: number = ++this.devicesRefreshSeq;
    try {
      const list: Array<ListDevicesResponseDeviceRecord> = await this.control.listDevices();
      if (
        !this.isSignedIn ||
        reqEpoch !== this.accountEpoch ||
        baseMutationSeq !== this.devicesMutationSeq ||
        reqSeq < this.latestAppliedDevicesRefreshSeq
      ) {
        return;
      }
      this.latestAppliedDevicesRefreshSeq = reqSeq;
      this.devices = list;
      this.enrichDeviceNames(list);
      this.pruneRemovedDeviceState();
      this.pruneRemovedDeviceState();
      this.devicesLoaded = true;
      this.devicesError = "";
      this.bump();
      SessionAlertMonitor.getInstance().sync();
      await this.refreshSessions();
    } catch (err) {
      if (
        !this.isSignedIn ||
        reqEpoch !== this.accountEpoch ||
        baseMutationSeq !== this.devicesMutationSeq ||
        reqSeq < this.latestAppliedDevicesRefreshSeq
      ) {
        return;
      }
      const msg: string = err instanceof Error ? err.message : String(err);
      hilog.warn(LOG_DOMAIN, LOG_TAG, "listDevices failed: %{public}s", msg);
      this.devicesLoaded = true;
      this.devicesError = msg;
      this.bump();
    }
  }

  private async runWatchDevicesLoop(): Promise<void> {
    if (this.watchRunning) {
      return;
    }
    const loopToken: number = ++this.activeWatchLoopToken;
    const loopEpoch: number = this.accountEpoch;
    this.watchRunning = true;
    let backoffMs: number = 1500;
    try {
      while (
        this.watchRunning &&
        this.isSignedIn &&
        this.control !== null &&
        loopToken === this.activeWatchLoopToken &&
        loopEpoch === this.accountEpoch
      ) {
        let localStream: ServerStream<WatchDevicesEvent> | null = null;
        try {
          const stream: ServerStream<WatchDevicesEvent> = await this.control.watchDevices();
          localStream = stream;
          if (
            !this.watchRunning ||
            !this.isSignedIn ||
            loopToken !== this.activeWatchLoopToken ||
            loopEpoch !== this.accountEpoch
          ) {
            stream.cancel();
            break;
          }
          this.watchStream = stream;
          backoffMs = 1500;
          while (
            this.watchRunning &&
            loopToken === this.activeWatchLoopToken &&
            loopEpoch === this.accountEpoch
          ) {
            const ev: WatchDevicesEvent | null = await stream.next();
            if (ev === null) {
              break;
            }
            if (!this.isSignedIn || loopToken !== this.activeWatchLoopToken || loopEpoch !== this.accountEpoch) {
              break;
            }
            this.applyWatchEvent(ev, loopEpoch);
          }
        } catch (err) {
          if (loopToken === this.activeWatchLoopToken && loopEpoch === this.accountEpoch) {
            hilog.warn(LOG_DOMAIN, LOG_TAG, "watchDevices stream ended: %{public}s", String(err));
          }
        } finally {
          if (loopToken === this.activeWatchLoopToken && this.watchStream === localStream) {
            this.watchStream = null;
          }
        }
        if (
          !this.watchRunning ||
          !this.isSignedIn ||
          loopToken !== this.activeWatchLoopToken ||
          loopEpoch !== this.accountEpoch
        ) {
          break;
        }
        await this.sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 15000);
      }
    } finally {
      if (loopToken === this.activeWatchLoopToken) {
        this.watchStream = null;
        this.watchRunning = false;
      }
    }
  }

  private applyWatchEvent(ev: WatchDevicesEvent, expectedEpoch: number = this.accountEpoch): void {
    if (!this.isSignedIn || expectedEpoch !== this.accountEpoch) {
      return;
    }
    if (ev.typeValue === "snapshot" && ev.devices !== undefined) {
      this.devicesMutationSeq += 1;
      this.devices = ev.devices;
      this.pruneRemovedDeviceState();
      this.devicesLoaded = true;
      this.devicesError = "";
      this.bump();
      SessionAlertMonitor.getInstance().sync();
      this.refreshSessions();
      return;
    }
    if (ev.typeValue === "upsert" && ev.device !== undefined) {
      this.devicesMutationSeq += 1;
      const updated: ListDevicesResponseDeviceRecord = ev.device;
      const next: Array<ListDevicesResponseDeviceRecord> = [];
      let found: boolean = false;
      for (let i = 0; i < this.devices.length; i++) {
        if (this.devices[i].id === updated.id) {
          next.push(updated);
          found = true;
        } else {
          next.push(this.devices[i]);
        }
      }
      if (!found) {
        next.push(updated);
      }
      this.devices = next;
      this.devicesLoaded = true;
      this.enrichDeviceNames([updated]);
      this.bump();
      SessionAlertMonitor.getInstance().sync();
      return;
    }
    if (ev.typeValue === "delete" && ev.deviceId !== undefined) {
      this.devicesMutationSeq += 1;
      const hadInFlightSessionsRefresh: boolean = this.invalidateInFlightSessionsRefresh();
      const removedId: string = ev.deviceId;
      const next: Array<ListDevicesResponseDeviceRecord> = [];
      for (let i = 0; i < this.devices.length; i++) {
        if (this.devices[i].id !== removedId) {
          next.push(this.devices[i]);
        }
      }
      this.devices = next;
      if (this.tunnels !== null) {
        this.tunnels.invalidate(removedId);
      }
      this.pruneRemovedDeviceState();
      this.bump();
      SessionAlertMonitor.getInstance().sync();
      if (hadInFlightSessionsRefresh) {
        this.refreshSessions();
      }
    }
  }

  public async refreshSessions(): Promise<void> {
    if (this.control === null || !this.isSignedIn) {
      return;
    }
    const reqEpoch: number = this.accountEpoch;
    const reqSeq: number = ++this.sessionsRefreshSeq;
    this.pruneRemovedDeviceState();
    const onlineNormalIds: Array<string> = [];
    for (let i = 0; i < this.devices.length; i++) {
      const d: ListDevicesResponseDeviceRecord = this.devices[i];
      if (d.presence === "online" && d.modeHint !== "encrypted") {
        onlineNormalIds.push(d.id);
      }
    }
    if (onlineNormalIds.length === 0) {
      this.activeSessionsRefreshSeq = 0;
      this.sessionsLoading = false;
      this.bump();
      return;
    }
    this.activeSessionsRefreshSeq = reqSeq;
    this.sessionsLoading = true;
    this.bump();
    try {
      const results: Array<ListSessionsOnceResponseDeviceSessionResult> = await this.control.listSessionsOnce(
        onlineNormalIds,
        25,
      );
      if (!this.isSignedIn || reqEpoch !== this.accountEpoch || reqSeq !== this.sessionsRefreshSeq) {
        return;
      }
      const activeIds: Set<string> = this.activeDeviceIdSet();
      const refreshedIds: Set<string> = new Set<string>();
      const merged: Array<MergedSessionItem> = [];
      for (let i = 0; i < results.length; i++) {
        const res: ListSessionsOnceResponseDeviceSessionResult = results[i];
        // Ignore late session snapshots for devices removed while this request was in flight.
        if (!activeIds.has(res.deviceId)) {
          continue;
        }
        if (res.status === "ok" && res.value !== undefined) {
          refreshedIds.add(res.deviceId);
          const list: Array<SessionSummary> = res.value.sessions ?? [];
          for (let j = 0; j < list.length; j++) {
            const s: SessionSummary = list[j];
            if (s.archived === true || s.hidden === true) {
              continue;
            }
            merged.push(
              new MergedSessionItem(
                res.deviceId,
                s.id,
                s.title.length > 0 ? s.title : "新对话",
                s.agent,
                s.cwd,
                s.state,
                s.pinned === true,
                s.unread === true,
                s.updatedAt,
              ),
            );
          }
        }
      }
      // Preserve cached sessions for still-active devices that were offline or not refreshed in this batch.
      for (let i = 0; i < this.sessions.length; i++) {
        const existing: MergedSessionItem = this.sessions[i];
        if (activeIds.has(existing.deviceId) && !refreshedIds.has(existing.deviceId)) {
          merged.push(existing);
        }
      }
      merged.sort((a: MergedSessionItem, b: MergedSessionItem): number => {
        if (a.pinned !== b.pinned) {
          return a.pinned ? -1 : 1;
        }
        return b.updatedAt.localeCompare(a.updatedAt);
      });
      this.sessions = merged;
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "listSessionsOnce failed: %{public}s", String(err));
    } finally {
      if (reqEpoch === this.accountEpoch && this.activeSessionsRefreshSeq === reqSeq) {
        this.activeSessionsRefreshSeq = 0;
        this.sessionsLoading = false;
        this.bump();
      }
    }
  }

  public isDevicePaired(deviceId: string): boolean {
    return this.trust !== null && this.trust.isPaired(deviceId);
  }

  public isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): boolean {
    return device.modeHint !== "encrypted" && this.isDevicePaired(device.id);
  }

  public trustedDevices(): Array<PinnedDeviceRecord> {
    if (this.trust === null) {
      return [];
    }
    return this.trust.list();
  }

  public deviceById(deviceId: string): ListDevicesResponseDeviceRecord | null {
    for (let i = 0; i < this.devices.length; i++) {
      if (this.devices[i].id === deviceId) {
        return this.devices[i];
      }
    }
    return null;
  }

  private isValidDeviceName(name: string, deviceId: string): boolean {
    const trimmed: string = name.trim();
    if (trimmed.length === 0) {
      return false;
    }
    return trimmed !== deviceId;
  }

  public deviceDisplayName(device: ListDevicesResponseDeviceRecord): string {
    if (this.isValidDeviceName(device.name, device.id)) {
      return device.name.trim();
    }
    const override: string | undefined = this.deviceNameOverrides.get(device.id);
    if (override !== undefined && override.trim().length > 0) {
      return override.trim();
    }
    return "未命名设备";
  }

  private enrichDeviceNames(list: Array<ListDevicesResponseDeviceRecord>): void {
    for (let i = 0; i < list.length; i++) {
      const d: ListDevicesResponseDeviceRecord = list[i];
      if (this.isValidDeviceName(d.name, d.id)) {
        continue;
      }
      if (this.deviceNameOverrides.has(d.id) || this.deviceNameFetching.has(d.id)) {
        continue;
      }
      void this.fetchDeviceName(d.id);
    }
  }

  private async fetchDeviceName(deviceId: string): Promise<void> {
    if (this.tunnels === null) {
      return;
    }
    this.deviceNameFetching.add(deviceId);
    try {
      const res: JsonValue = await this.tunnels.rawUnary(deviceId, "aa.v3.Device", "info", JsonValue.emptyObject());
      const name: string = res.asObject()?.get("device_name")?.asString()?.trim() ?? "";
      if (name.length > 0 && name !== deviceId) {
        this.deviceNameOverrides.set(deviceId, name);
        this.bump();
      }
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "device info name fetch failed: %{public}s", String(err));
    } finally {
      this.deviceNameFetching.delete(deviceId);
    }
  }

  public selectDestination(dest: MainDestination): void {
    this.destination = dest;
    this.sidebarOpen = false;
    this.bump();
  }

  public async renameDevice(deviceId: string, name: string): Promise<DeviceRecord> {
    if (this.control === null) {
      throw new Error("控制面未初始化");
    }
    const updated: DeviceRecord = await this.control.renameDevice(deviceId, name);
    await this.refreshDevicesAndSessions();
    return updated;
  }

  public async setDeviceColor(deviceId: string, color: string | null): Promise<DeviceRecord> {
    if (this.control === null) {
      throw new Error("控制面未初始化");
    }
    const updated: DeviceRecord = await this.control.setDeviceColor(deviceId, color);
    await this.refreshDevicesAndSessions();
    return updated;
  }

  public async deleteDevice(deviceId: string): Promise<void> {
    if (this.control === null) {
      throw new Error("控制面未初始化");
    }
    const reqEpoch: number = this.accountEpoch;
    await this.control.deleteDevice(deviceId);
    if (!this.isSignedIn || reqEpoch !== this.accountEpoch) {
      return;
    }
    this.devicesMutationSeq += 1;
    this.invalidateInFlightSessionsRefresh();
    const nextDevices: Array<ListDevicesResponseDeviceRecord> = [];
    for (let i = 0; i < this.devices.length; i++) {
      if (this.devices[i].id !== deviceId) {
        nextDevices.push(this.devices[i]);
      }
    }
    this.devices = nextDevices;
    if (this.tunnels !== null) {
      this.tunnels.invalidate(deviceId);
    }
    if (this.trust !== null) {
      await this.trust.unpin(deviceId);
    }
    if (this.tunnels !== null) {
      this.tunnels.invalidate(deviceId);
    }
    if (!this.isSignedIn || reqEpoch !== this.accountEpoch) {
      return;
    }
    this.pruneRemovedDeviceState();
    this.bump();
    await this.refreshDevicesAndSessions();
  }

  public async unpairDevice(deviceId: string): Promise<void> {
    if (this.tunnels !== null) {
      this.tunnels.invalidate(deviceId);
    }
    if (this.trust !== null) {
      await this.trust.unpin(deviceId);
    }
    if (this.tunnels !== null) {
      this.tunnels.invalidate(deviceId);
    }
    this.bump();
  }

  public previewAgentsIfEnabled(): Array<AgentsListResponseAgentInfo> | null {
    if (!this.previewMode) {
      return null;
    }
    return [
      new AgentsListResponseAgentInfo("claude", "Claude Code", "builtin", "aap", true, "running", false, false, null, 1, null, null, 3, true, "claude", null, "1.0.32", null, null, [], undefined, false, false, [], [], null, true, true, true),
      new AgentsListResponseAgentInfo("codex", "Codex", "builtin", "aap", true, "running", false, false, null, 1, null, null, 2, true, "codex", null, "0.24.0", null, null, [], undefined, false, false, [], [], null, true, false, false),
      new AgentsListResponseAgentInfo("antigravity", "Antigravity", "builtin", "aap", true, "running", false, false, null, 1, null, null, 1, true, "agy", null, "2.0.0", null, null, [], undefined, false, false, [], [], null, true, false, false),
      new AgentsListResponseAgentInfo("dsh", "DeepSeek Harness", "builtin", "aap", true, "running", false, false, null, 1, null, null, 1, true, "dsh", null, "1.2.0", null, null, [], undefined, false, false, [], [], null, true, false, false),
    ];
  }

  public async listAgentsForDevice(deviceId: string): Promise<Array<AgentsListResponseAgentInfo>> {
    if (this.tunnels === null) {
      throw new Error("隧道池未初始化");
    }
    const mesh: Mesh = await this.tunnels.acquire(deviceId);
    const client: AgentsClient = new AgentsClient(mesh, deviceId);
    const resp = await client.list();
    const usable: Array<AgentsListResponseAgentInfo> = AppStore.filterUsableAgents(resp.agents);
    this.agentListCache.set(deviceId, usable);
    return usable;
  }

  /** Last successfully fetched usable agent list for a device, for instant re-selection. */
  public cachedAgentList(deviceId: string): Array<AgentsListResponseAgentInfo> | null {
    const cached: Array<AgentsListResponseAgentInfo> | undefined = this.agentListCache.get(deviceId);
    return cached === undefined ? null : cached;
  }

  /** Enabled + installed agents, falling back to the full list when none qualify. */
  public static filterUsableAgents(
    list: Array<AgentsListResponseAgentInfo>,
  ): Array<AgentsListResponseAgentInfo> {
    const enabled: Array<AgentsListResponseAgentInfo> = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].enabled && list[i].installed) {
        enabled.push(list[i]);
      }
    }
    return enabled.length > 0 ? enabled : list;
  }

  /**
   * Parses an AAP `selections` array (`[{id,label,role,kind,value,options,disabled}]`) into composer
   * groups. Shared by the live watch path and the new-session `inspect_context` prefill so a
   * DeepSeek conversation lists DeepSeek models instead of a hard-coded Claude/GPT set.
   */
  public static parseSelectionGroups(raw: JsonValue | undefined): Array<ChatSelectionGroup> {
    const groups: Array<ChatSelectionGroup> = [];
    if (raw === undefined) {
      return groups;
    }
    const selections: Array<JsonValue> | undefined = raw.asArray();
    if (selections === undefined) {
      return groups;
    }
    for (let i = 0; i < selections.length; i++) {
      const sel: Map<string, JsonValue> | undefined = selections[i].asObject();
      if (sel === undefined) {
        continue;
      }
      const id: string = sel.get("id")?.asString() ?? "";
      if (id.length === 0) {
        continue;
      }
      const choices: Array<ChatSelectionChoice> = [];
      const rawOptions: Array<JsonValue> | undefined = sel.get("options")?.asArray();
      if (rawOptions !== undefined) {
        for (let j = 0; j < rawOptions.length; j++) {
          const opt: Map<string, JsonValue> | undefined = rawOptions[j].asObject();
          if (opt === undefined) {
            continue;
          }
          const value: string = AppStore.selectionValueToString(opt.get("value"));
          if (value.length === 0) {
            continue;
          }
          const label: string = opt.get("label")?.asString() ?? value;
          const shortLabel: string = opt.get("short_label")?.asString() ?? label;
          const description: string = opt.get("description")?.asString() ?? "";
          const tone: string = opt.get("tone")?.asString() ?? "";
          const group: string = opt.get("group")?.asString() ?? "";
          choices.push(new ChatSelectionChoice(
            value,
            label,
            shortLabel,
            description,
            tone === "warn" || tone === "warning" || tone === "danger",
            group,
          ));
        }
      }
      if (choices.length === 0) {
        continue;
      }
      groups.push(new ChatSelectionGroup(
        id,
        sel.get("label")?.asString() ?? id,
        sel.get("role")?.asString() ?? "",
        sel.get("kind")?.asString() ?? "select",
        AppStore.selectionValueToString(sel.get("value")),
        choices,
        sel.get("disabled")?.asBool() === true,
      ));
    }
    return groups;
  }

  private static selectionValueToString(value: JsonValue | undefined): string {
    if (value === undefined) {
      return "";
    }
    const asText: string | undefined = value.asString();
    if (asText !== undefined) {
      return asText;
    }
    const asBool: boolean | undefined = value.asBool();
    if (asBool !== undefined) {
      return asBool ? "true" : "false";
    }
    const asNum: number | undefined = value.asNumber();
    if (asNum !== undefined) {
      return asNum.toString();
    }
    return "";
  }

  /** Rewrites one group's `current` value, returning a new array for state reactivity. */
  public static withSelectionValue(
    groups: Array<ChatSelectionGroup>,
    groupId: string,
    value: string,
  ): Array<ChatSelectionGroup> {
    const out: Array<ChatSelectionGroup> = [];
    for (let i = 0; i < groups.length; i++) {
      const g: ChatSelectionGroup = groups[i];
      if (g.id === groupId) {
        out.push(new ChatSelectionGroup(g.id, g.label, g.role, g.kind, value, g.choices, g.disabled));
      } else {
        out.push(g);
      }
    }
    return out;
  }

  /**
   * Fetches the selected agent's live conversation options (`aap.v1.Agents/inspect_context`) for a
   * not-yet-created session. Mirrors iOS `NewSessionView.inspectContext`, including dependent-option
   * refresh when `draftSelections` is supplied.
   */
  public async inspectContextSelections(
    deviceId: string,
    agentId: string,
    cwd: string,
    draftSelections?: Map<string, string>,
  ): Promise<Array<ChatSelectionGroup>> {
    if (this.tunnels === null) {
      return new Array<ChatSelectionGroup>();
    }
    const req: JsonValue = buildAapInspectContextRequest(agentId, cwd, draftSelections);
    const res: JsonValue = await this.tunnels.rawUnary(
      deviceId,
      AAP_AGENTS_SERVICE,
      AAP_METHOD_INSPECT_CONTEXT,
      req,
      CallOptions.DEFAULT.withIdempotent(true),
    );
    const obj: Map<string, JsonValue> | undefined = res.asObject();
    if (obj === undefined) {
      return new Array<ChatSelectionGroup>();
    }
    return AppStore.parseSelectionGroups(obj.get("selections"));
  }

  public async createSessionAndSend(
    deviceId: string,
    agentId: string,
    cwd: string,
    promptText: string,
    clientRequestId?: string,
    initialClientMsgId?: string,
    selections?: Map<string, string>,
  ): Promise<string> {
    if (this.tunnels === null) {
      throw new Error("隧道池未初始化");
    }
    const stableRequestId: string =
      clientRequestId !== undefined && clientRequestId.trim().length > 0
        ? clientRequestId.trim()
        : createAapClientId("req");
    const createReq: JsonValue = buildAapCreateSessionRequest(
      agentId,
      cwd,
      promptText,
      stableRequestId,
      initialClientMsgId,
      selections,
    );
    const created: JsonValue = await this.tunnels.rawUnary(
      deviceId,
      AAP_SESSIONS_SERVICE,
      AAP_METHOD_CREATE,
      createReq,
      CallOptions.DEFAULT.withIdempotent(true).withIdempotencyKey(stableRequestId),
    );
    const sessionId: string = extractCreatedSessionId(created);
    if (sessionId.length === 0) {
      throw new Error("创建会话未返回 session.id");
    }

    this.selectDestination(MainDestination.chat(deviceId, sessionId));
    this.refreshSessions();
    return sessionId;
  }

  public openExternalUrl(url: string): void {
    const ctx: common.UIAbilityContext | null = this.abilityContext;
    if (ctx === null) {
      return;
    }
    try {
      ctx.openLink(url, { appLinkingOnly: false }).catch((err: Error) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "openLink failed: %{public}s", err.message);
      });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "openLink exception: %{public}s", String(err));
    }
  }

  public shutdown(): void {
    this.stopWorkspaceSync();
    if (this.tunnels !== null) {
      this.tunnels.closeAll();
    }
    if (this.control !== null) {
      this.control.close();
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }
}

export function probeControlServer(rawInput: string): Promise<ServerProbeResult> {
  return probeControlServerImpl(rawInput);
}

export class ServerProbeResult {
  public readonly baseUrl: string;
  public readonly authMode: string;
  public readonly oidcEnabled: boolean;
  public readonly needsBootstrap: boolean;
  public readonly allowRegister: boolean;

  public constructor(
    baseUrl: string,
    authMode: string,
    oidcEnabled: boolean,
    needsBootstrap: boolean,
    allowRegister: boolean,
  ) {
    this.baseUrl = baseUrl;
    this.authMode = authMode;
    this.oidcEnabled = oidcEnabled;
    this.needsBootstrap = needsBootstrap;
    this.allowRegister = allowRegister;
  }
}

async function probeControlServerImpl(rawInput: string): Promise<ServerProbeResult> {
  const resolved: ResolvedControlServer = await ControlHttpClient.resolveControlServer(rawInput, true);
  return new ServerProbeResult(
    resolved.serverUrl,
    resolved.config.authMode,
    resolved.config.oauthEnabled,
    resolved.config.needsBootstrap,
    resolved.config.registrationOpen,
  );
}
