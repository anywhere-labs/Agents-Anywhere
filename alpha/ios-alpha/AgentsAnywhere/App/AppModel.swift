import AAClientCore
import Foundation
import MeshCall
import Observation
import SwiftUI

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}
extension ProjectsListResponseProjectRecord: @retroactive Identifiable {}

extension MergedSessionItem {
    var sessionID: String { id }
    var compositeKey: String { "\(deviceID):\(id)" }
}

enum AppAppearance: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }
    static let storageKey = "aa.v3.appearance"

    var title: String {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .dark: "深色"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

enum ChatFontSize: String, CaseIterable, Identifiable {
    case small
    case standard
    case large
    case extraLarge
    case huge

    var id: String { rawValue }
    static let storageKey = "aa.v3.chatFontSize"

    var title: String {
        switch self {
        case .small: "偏小"
        case .standard: "标准"
        case .large: "偏大"
        case .extraLarge: "较大"
        case .huge: "特大"
        }
    }

    var scaleMultiplier: Double {
        switch self {
        case .small: 0.88
        case .standard: 1.0
        case .large: 1.12
        case .extraLarge: 1.24
        case .huge: 1.38
        }
    }

    var percentageLabel: String {
        "\(Int((scaleMultiplier * 100).rounded()))%"
    }

    var stepIndex: Int {
        Self.allCases.firstIndex(of: self) ?? 1
    }

    static func from(stepIndex: Int) -> ChatFontSize {
        let clamped = max(0, min(allCases.count - 1, stepIndex))
        return allCases[clamped]
    }
}

enum ChatStepDetail: String, CaseIterable, Identifiable {
    case minimal
    case compact
    case normal
    case verbose

    var id: String { rawValue }
    static let storageKey = "aa.v3.chatDetail"
    static let subagentStorageKey = "aa.v3.subagentDetail"

    var title: String {
        switch self {
        case .minimal: "精简"
        case .compact: "紧凑"
        case .normal: "标准"
        case .verbose: "详细"
        }
    }
}

enum SendWhileRunningMode: String, CaseIterable, Identifiable {
    case queue
    case steer

    var id: String { rawValue }
    static let storageKey = "aa.v3.sendWhileRunning"

    var title: String {
        switch self {
        case .queue: "排队发送"
        case .steer: "立即插话"
        }
    }
}

enum NewSessionComposerPlacement: String, CaseIterable, Identifiable {
    case automatic
    case centered
    case bottom

    var id: String { rawValue }
    static let storageKey = "aa.v3.newSessionComposerPlacement"

    init(canonicalValue: String) {
        switch canonicalValue.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "center", "centered": self = .centered
        case "bottom": self = .bottom
        default: self = .automatic
        }
    }

    var canonicalValue: String {
        switch self {
        case .automatic: "auto"
        case .centered: "center"
        case .bottom: "bottom"
        }
    }

    var title: String {
        switch self {
        case .automatic: "自动"
        case .centered: "跟随内容居中"
        case .bottom: "固定在底部"
        }
    }

    var detail: String {
        switch self {
        case .automatic: "手机、折叠屏与 iPad 窄窗口固定在底部，iPad 宽屏居中"
        case .centered: "与网页版一致，输入框紧随胶囊选择器居中展开"
        case .bottom: "胶囊选择器居中，输入框停靠在屏幕底部拇指区"
        }
    }

    @MainActor
    func resolved(for horizontalSizeClass: UserInterfaceSizeClass?) -> NewSessionComposerPlacement {
        switch self {
        case .centered:
            return .centered
        case .bottom:
            return .bottom
        case .automatic:
            if UIDevice.current.userInterfaceIdiom == .pad, horizontalSizeClass != .compact {
                return .centered
            }
            return .bottom
        }
    }
}

enum MainDestination: Hashable {
    case newSession(deviceID: String? = nil, agentID: String? = nil, cwd: String? = nil)
    case conversation(deviceID: String, sessionID: String)
    case device(deviceID: String)
    case drive(path: String)
    case orches
}

struct SidebarProjectGroup: Identifiable, Hashable {
    let id: String
    let projectID: String?
    let deviceID: String
    let name: String
    let cwd: String
    let pinned: Bool
}

nonisolated final class WeakAppModelBox: @unchecked Sendable {
    @MainActor weak var value: AppModel?
    @MainActor init(_ value: AppModel) { self.value = value }
}

struct RevokedRepairPrompt: Identifiable, Hashable {
    let id: String
    let deviceName: String
}

typealias DeviceConnectionKind = LanDeviceConnectionKind

@MainActor
@Observable
final class AppModel {
    /// Authoritative Core runtime kernel owning `appScope`, 8 peripheral drivers, and 7 Core domains.
    @ObservationIgnored let kernel: AppKernel
    let liveActivity: LiveActivityCoordinator
    let updateChecker: AppUpdateChecker
    let telemetry: TelemetryReporter
    @ObservationIgnored weak var observedConversation: ConversationModel?

    // ── Thin delegations to `kernel` (single Core SSOT) ──
    var push: PushCoordinator { kernel.pushCoordinator }
    var secrets: any SecretStore { kernel.legacySecrets }
    var identity: ClientIdentityStore { kernel.identity }
    var trust: TrustStore { kernel.trustStore }
    var lanStore: LanDeviceStore { kernel.lanStore }
    var lanPairing: LanPairingCoordinator { kernel.lanPairing }
    var auth: AuthSession { kernel.auth }
    var control: ControlPlaneClient { kernel.control }
    var tunnels: DeviceTunnelPool { kernel.tunnels }
    var pairing: SASPairingCoordinator { kernel.sasPairing }
    var appScope: Scope { kernel.appScope }
    var localConfigService: any LocalConfigDomain { kernel.localConfig }
    var draftStore: ComposerDraftStore { kernel.draftStore }
    var accountSessionService: AccountSessionService { kernel.accountSession }
    var deviceTopologyService: DeviceTopologyService { kernel.deviceTopology }
    var lanTopologyEngine: LanTopologyEngine { kernel.lanTopology }
    var deviceTrustService: any DeviceTrustDomain { kernel.deviceTrust }
    var workspaceSyncService: any WorkspaceSyncDomain { kernel.workspaceSync }
    var workspaceSyncEngine: WorkspaceSyncEngine { kernel.workspaceSyncEngine }
    var conversationSyncService: any ConversationSyncDomain { kernel.conversationSync }
    var accountScope: Scope { kernel.accountScope }
    var currentAccountConfig: any LocalConfigDomain { kernel.currentAccountConfig }
    var appRuntime: any AppRuntimeService { kernel.peripherals.appRuntime }
    var lanDiscovery: any LanDiscoveryService { kernel.peripherals.lanDiscovery }
    var cacheStorage: any CacheStorageService { kernel.peripherals.cacheStorage }
    var notificationService: any NotificationService { kernel.peripherals.notification }
    var notificationDedup: SharedNotificationEventDedup { kernel.eventDedup }
    var httpService: any HttpService { kernel.peripherals.http }
    var clockService: any ClockService { kernel.peripherals.clock }

    var cache: LocalCache?
    @ObservationIgnored var accountScopeObserverEntries: [AccountScopeObserverEntry] = []
    @ObservationIgnored var isDebugLifecyclePreview = false {
        didSet {
            kernel.workspaceSyncEngine.setSuspended(isDebugLifecyclePreview)
            kernel.lanTopology.setSuspended(isDebugLifecyclePreview)
            kernel.accountLifecycle.setSuspended(isDebugLifecyclePreview)
            kernel.notificationEngine.setSuspended(isDebugLifecyclePreview)
        }
    }
    @ObservationIgnored private let updateScheduleSlot = ScopedTaskSlot()
    private var hasStartedUpdateChecks = false
    var isAppInForeground = true {
        didSet { kernel.notificationEngine.setForegroundOverride(isAppInForeground) }
    }
    var backgroundedAt: Date?
    var telemetryEnabled: Bool

    /// Authoritative account lifecycle snapshot mirrored solely from `AppKernel.accountLifecycle`.
    var accountLifecycleSnapshot: AccountLifecycleEngineSnapshot
    var hasResolvedAuth: Bool { accountLifecycleSnapshot.hasResolvedAuth }
    var accountLifecycle: AccountLifecycleSnapshot { accountLifecycleSnapshot.lifecycle }
    var isSignedIn: Bool { accountLifecycleSnapshot.isSignedIn }
    var isCloudPending: Bool { accountLifecycleSnapshot.isCloudPending }
    var isLanWorkbenchActive: Bool { accountLifecycleSnapshot.isLanMode }
    var hasActiveWorkspace: Bool { accountLifecycleSnapshot.hasActiveWorkspace }
    var isLanOnlyMode: Bool { accountLifecycleSnapshot.isLanMode }
    var authSessionEpoch: UInt64 { accountLifecycleSnapshot.authSessionEpoch }
    var currentUser: UserView? {
        get { accountLifecycleSnapshot.currentUser }
        set { kernel.accountLifecycle.updateCurrentUser(newValue) }
    }
    var serverURLText: String { accountLifecycleSnapshot.serverURL }
    var serverWebOrigin: String? { accountLifecycleSnapshot.serverWebOrigin }
    var showingLanConnectSheet = false
    var pendingLanPairingURI: String?

    var cloudDevices: [ListDevicesResponseDeviceRecord] = []
    var cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:]
    var lanDirectDevices: [LanDirectDeviceRecord] = []
    var lanDirectStatus: [String: LanDirectConnectionStatus] = [:]
    var lanDirectPresence: [String: String] = [:]
    var lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] = [:]
    var lanRelayedPeers: [String: LanRelayedDeviceMeta] = [:]
    var lanRevision: UInt64 = 0
    var connectivityEpoch: Int = 0

    /// Resolved Web Help Center URL (`/help`) for the connected backend (falls back to official cloud when signed out).
    var helpCenterURL: URL { kernel.accountLifecycle.resolveHelpCenterURL() }

    /// Resolves a Help Center URL with an optional validated kebab-case slug (e.g. `orches`, `agents/codex`).
    func helpCenterURL(slug: String?) -> URL { kernel.accountLifecycle.resolveHelpCenterURL(slug: slug) }

    static func validatedHelpSlug(_ raw: String?) -> String? { AccountLifecycleEngine.validatedHelpSlug(raw) }

    static func validatedDeviceTab(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "overview", "conversations", "terminals", "files", "previews", "logs":
            return key
        case "sessions":
            return "conversations"
        default:
            return nil
        }
    }

    /// Pending initial tab requested for `.device(deviceID:)` via `aa://devices/<id>?tab=<tab>`.
    @ObservationIgnored var pendingDeviceTab: (deviceID: String, tab: String)?

    /// Resolves `currentUser.avatarURL` (supporting both absolute OIDC avatar URLs and server-relative paths).
    var currentUserAvatarURL: URL? {
        guard let raw = currentUser?.avatarURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        if let direct = URL(string: raw), direct.scheme != nil {
            return direct
        }
        if let base = URL(string: serverURLText.trimmingCharacters(in: .whitespacesAndNewlines)) {
            return URL(string: raw, relativeTo: base)?.absoluteURL
        }
        return nil
    }
    var appearance: AppAppearance {
        didSet { localConfigService.set(ClientConfigKeys.uiAppearance, appearance.rawValue) }
    }
    var sortMode: SessionSortMode = .recent {
        didSet {
            kernel.workspaceSyncEngine.setGlobalSortMode(sortMode)
        }
    }

    @ObservationIgnored var workspaceSyncRevision: UInt64 = 0

    @ObservationIgnored private(set) var devicesRevision: UInt64 = 0
    @ObservationIgnored private(set) var sessionsRevision: UInt64 = 0
    @ObservationIgnored private(set) var projectsRevision: UInt64 = 0
    @ObservationIgnored private(set) var scratchRootsRevision: UInt64 = 0
    @ObservationIgnored private(set) var deviceInfosRevision: UInt64 = 0
    @ObservationIgnored private(set) var deviceAgentsRevision: UInt64 = 0
    @ObservationIgnored private var cachedVisibleSessionsKey: (UInt64, UInt64, UInt64)?
    @ObservationIgnored private var cachedVisibleSessions: [MergedSessionItem] = []

    var devices: [ListDevicesResponseDeviceRecord] = [] {
        didSet { devicesRevision &+= 1 }
    }
    var devicesLoaded = false
    var devicesError: String?
    var mergedSessions: [MergedSessionItem] = [] {
        didSet { sessionsRevision &+= 1 }
    }
    var deviceProjects: [String: [ProjectsListResponseProjectRecord]] = [:] {
        didSet { projectsRevision &+= 1 }
    }
    var deviceSortModes: [String: SessionSortMode] = [:]
    var deviceScratchRoots: [String: String] = [:] {
        didSet { scratchRootsRevision &+= 1 }
    }
    var deviceInfos: [String: DeviceWatchEventDeviceInfo] = [:] {
        didSet { deviceInfosRevision &+= 1 }
    }
    var devicePairedClientsRevision: [String: Int] = [:]
    var deviceUsageSupportedAgents: [String: Set<String>] = [:]
    var deviceAgents: [String: [AgentsListResponseAgentInfo]] = [:] {
        didSet { deviceAgentsRevision &+= 1 }
    }
    var deviceAgentMetadataLoaded: Set<String> = []

    var destination: MainDestination = .newSession() {
        didSet {
            if case .conversation(let devID, let sessID) = destination {
                kernel.notificationEngine.setViewingConversation(deviceID: devID, sessionID: sessID)
            } else {
                kernel.notificationEngine.setViewingConversation(deviceID: nil, sessionID: nil)
            }
            liveActivity.handleEnteredDestination(destination)
            syncLiveActivity()
            if destination != oldValue {
                recordTelemetryDestination(destination)
            }
        }
    }
    let subscriptionUsageStore: SubscriptionUsageStore
    var showingSettings = false
    /// Optional target section when opening Settings via an `aa://settings/<section>` navigation link.
    var pendingSettingsSection: String? = nil
    var showingAddDevice = false
    var showingUpdateSheet = false
    var updateState: AppUpdateState
    var installChannel: AppInstallChannel = .direct
    var pairingDeviceTarget: ListDevicesResponseDeviceRecord?
    var deviceSettingsTarget: DeviceSettingsRequest?
    /// Pending Device Share invite opened via Universal Link, custom URL scheme, or pasted link.
    /// Preserved across explicit account switch so re-authenticating immediately resumes acceptance.
    var pendingShareInvite: ShareInviteDeepLink?
    /// Collaborator-local color overrides for shared devices (account-scoped, never mutates remote owner settings).
    var localSharedDeviceColors: [String: String] = [:] {
        didSet {
            kernel.workspaceSyncEngine.setLocalSharedDeviceColors(localSharedDeviceColors)
        }
    }
    @ObservationIgnored var remoteSharedDeviceColors: [String: String?] = [:]
    /// Incremented whenever the local E2EE `TrustStore` changes so all `@Observable` SwiftUI views
    /// reading `isDevicePaired` / `isDeviceDowngraded` / `normalModeDowngradeDevices` refresh immediately.
    var trustRevision: UInt64 = 0
    /// Populated when a remote encrypted device revokes this client's pairing so the user gets
    /// clear feedback and a direct re-pair CTA.
    var revokedRepairPrompt: RevokedRepairPrompt?
    /// Explicit user-requested normal-mode downgrade confirmation target (from an in-place recovery button).
    var normalModeFallbackPromptDeviceID: String?
    /// Devices the user chose "保持拦截" for during the current session (suppresses repeat auto-modals
    /// while keeping in-place recovery buttons visible everywhere).
    var dismissedNormalFallbackDeviceIDs: Set<String> = []
    var isConfirmingNormalFallback = false
    #if DEBUG
    var debugDowngradedDeviceID: String? {
        didSet {
            kernel.workspaceSyncEngine.setDeniedAccessibilityDeviceIDs(
                debugDowngradedDeviceID.map { [$0] } ?? []
            )
        }
    }
    #endif
    @ObservationIgnored private var revokingDeviceIDs: Set<String> = []
    /// Authoritative notification policy snapshot mirrored solely from `AppKernel.notificationEngine`.
    var notificationPolicySnapshot: NotificationPolicySnapshot
    var pushState: PushSyncState { notificationPolicySnapshot.pushState }
    var isSavingNotifySharedActivity: Bool { notificationPolicySnapshot.prefsSaving }
    var pushEnabledByUser: Bool {
        get { notificationPolicySnapshot.pushEnabled }
        set { kernel.notificationEngine.updatePushEnabledLocal(newValue) }
    }

    var chatFontSize: ChatFontSize {
        didSet { localConfigService.set(ClientConfigKeys.uiChatFontSize, chatFontSize.rawValue) }
    }

    var chatDetail: ChatStepDetail {
        didSet { localConfigService.set(ClientConfigKeys.chatDetail, chatDetail.rawValue) }
    }

    /// Independent step detail level for Subagent tabs inside the workspace panel (defaults to `.verbose`).
    var subagentDetail: ChatStepDetail {
        didSet { localConfigService.set(ClientConfigKeys.chatSubagentDetail, subagentDetail.rawValue) }
    }

    var sendWhileRunning: SendWhileRunningMode {
        didSet { localConfigService.set(ClientConfigKeys.chatSendWhileRunning, sendWhileRunning.rawValue) }
    }

    var newSessionComposerPlacement: NewSessionComposerPlacement {
        didSet { localConfigService.set(ClientConfigKeys.composerPlacement, newSessionComposerPlacement.canonicalValue) }
    }

    var autoReorderSessionOnSend: Bool {
        didSet { localConfigService.set(ClientConfigKeys.chatAutoReorderSessionOnSend, autoReorderSessionOnSend) }
    }

    var autoReorderProjectOnSend: Bool {
        didSet { localConfigService.set(ClientConfigKeys.chatAutoReorderProjectOnSend, autoReorderProjectOnSend) }
    }

    var notifyOnlyWhenBackground: Bool {
        get { notificationPolicySnapshot.onlyWhenBackground }
        set { kernel.notificationEngine.updateOnlyWhenBackground(newValue) }
    }
    var notifySound: Bool {
        get { notificationPolicySnapshot.notifySound }
        set { kernel.notificationEngine.updateNotifySound(newValue) }
    }
    var notifyOnApproval: Bool {
        get { notificationPolicySnapshot.notifyOnApproval }
        set { kernel.notificationEngine.updateNotifyOnApproval(newValue) }
    }
    var notifyOnQuestion: Bool {
        get { notificationPolicySnapshot.notifyOnQuestion }
        set { kernel.notificationEngine.updateNotifyOnQuestion(newValue) }
    }
    var notifyQuestionSound: Bool {
        get { notificationPolicySnapshot.notifyQuestionSound }
        set { kernel.notificationEngine.updateNotifyQuestionSound(newValue) }
    }
    var notifyOnComplete: Bool {
        get { notificationPolicySnapshot.notifyOnComplete }
        set { kernel.notificationEngine.updateNotifyOnComplete(newValue) }
    }
    var notifyOnError: Bool {
        get { notificationPolicySnapshot.notifyOnError }
        set { kernel.notificationEngine.updateNotifyOnError(newValue) }
    }
    var notifySharedActivity: Bool { notificationPolicySnapshot.notifySharedActivity }
    var liveActivitiesEnabled: Bool {
        get { notificationPolicySnapshot.liveActivitiesEnabled }
        set { kernel.notificationEngine.updateLiveActivitiesEnabled(newValue) }
    }
    var liveActivityPushToStartEnabled: Bool {
        get { notificationPolicySnapshot.liveActivityPushToStartEnabled }
        set { kernel.notificationEngine.updateLiveActivityPushToStartEnabled(newValue) }
    }
    var liveActivityExpandOnProgress: Bool {
        get { notificationPolicySnapshot.liveActivityExpandOnProgress }
        set { kernel.notificationEngine.updateLiveActivityExpandOnProgress(newValue) }
    }

    var panelSheetPrefersLargeDetent: Bool { localConfigService.get(IOSConfigKeys.panelSheetDetent) == "large" }
    func setPanelSheetDetent(isLarge: Bool) { localConfigService.set(IOSConfigKeys.panelSheetDetent, isLarge ? "large" : "medium") }
    func loadNewSessionLastStartJSON() -> String? { localConfigService.get(IOSConfigKeys.newSessionLastStart) }
    func saveNewSessionLastStartJSON(_ json: String) { localConfigService.set(IOSConfigKeys.newSessionLastStart, json) }

    func isPickerUsageExpanded(deviceID: String, agentID: String) -> Bool {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return false }
        let view = localConfigService.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: appScope)
        return view.get(IOSConfigKeys.pickerUsageExpandedForAgent(deviceID: deviceID, agentID: agentID))
    }

    func setPickerUsageExpanded(deviceID: String, agentID: String, expanded: Bool) {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return }
        let view = localConfigService.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: appScope)
        let key = IOSConfigKeys.pickerUsageExpandedForAgent(deviceID: deviceID, agentID: agentID)
        if expanded { view.set(key, true) } else { view.remove(key) }
    }

    @ObservationIgnored var onChromePrefsChanged: (([String: JSONValue]) -> Void)?
    @ObservationIgnored var onPresentToast: ((_ message: String, _ tone: String, _ actionTitle: String?, _ onAction: (() -> Void)?) -> Void)?
    @ObservationIgnored var onEnsurePushPermissionIfSupported: ((IosPushRoute) -> Void)?
    @ObservationIgnored var onEnsureLocalNotificationPermission: (() -> Void)?

    func showToast(
        _ message: String,
        tone: String = "default",
        actionTitle: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        onPresentToast?(message, tone, actionTitle, onAction)
    }

    func chromePrefsPayload() -> [String: JSONValue] {
        [
            "detail": .string(chatDetail.rawValue),
            "subagent_detail": .string(subagentDetail.rawValue),
            "send_while_running": .string(sendWhileRunning.rawValue),
            "auto_reorder_session_on_send": .bool(autoReorderSessionOnSend),
            "auto_reorder_project_on_send": .bool(autoReorderProjectOnSend),
            "notifications_enabled": .bool(pushEnabledByUser),
            "notify_only_when_background": .bool(notifyOnlyWhenBackground),
            "notify_sound": .bool(notifySound),
            "notify_on_approval": .bool(notifyOnApproval),
            "notify_on_question": .bool(notifyOnQuestion),
            "notify_question_sound": .bool(notifyQuestionSound),
            "notify_on_complete": .bool(notifyOnComplete),
            "notify_on_error": .bool(notifyOnError),
            "notify_shared_activity": .bool(notifySharedActivity),
        ]
    }

    private func broadcastChromePrefs() {
        onChromePrefsChanged?(chromePrefsPayload())
    }

    init(
        secrets: any SecretStore = KeychainStore(),
        kvStorage: (any KvStorageService)? = nil,
        appRuntime: (any AppRuntimeService)? = nil,
        lanDiscovery: (any LanDiscoveryService)? = nil,
        cacheStorage: (any CacheStorageService)? = nil,
        notificationService: (any NotificationService)? = nil
    ) {
        let initialLifecycle: AppLifecycleState = switch UIApplication.shared.applicationState {
        case .active: .foreground
        case .background: .background
        default: .unknown
        }
        let activeCacheStorage: any CacheStorageService = cacheStorage ?? FileCacheStorageService()
        #if DEBUG
        let apnsEnv = "sandbox"
        #else
        let apnsEnv = "production"
        #endif
        let drivers = AppKernelDrivers(
            http: URLSessionHttpService(),
            lanHttp: URLSessionHttpService.directLan(),
            secretStore: LegacySecretStoreAdapter(store: secrets),
            legacySecrets: secrets,
            clock: SystemClockService(),
            kvStorage: kvStorage ?? UserDefaultsKvStorage(),
            appRuntime: appRuntime,
            appRuntimeFactory: { rootScope in
                let driver = IOSAppRuntimeService(initialLifecycle: initialLifecycle)
                driver.attach(to: rootScope)
                return driver
            },
            lanDiscovery: lanDiscovery ?? IOSLanDiscoveryService(),
            cacheStorage: activeCacheStorage,
            configMigrations: IOSConfigMigrations.all(),
            pushFallbackRoute: .disabled,
            pushDeviceLabel: UIDevice.current.name,
            apnsBuildEnvironment: apnsEnv,
            liveActivitiesEnabledKey: IOSConfigKeys.liveActivitiesEnabled,
            liveActivityPushToStartKey: IOSConfigKeys.liveActivityPushToStartEnabled,
            liveActivityExpandOnProgressKey: IOSConfigKeys.liveActivityExpandOnProgress
        )
        nonisolated(unsafe) var createdLiveActivity: LiveActivityCoordinator?
        let kernel = try! AppKernel(drivers: drivers) { rootScope, authSession, dedup in
            MainActor.assumeIsolated {
                let coordinator = LiveActivityCoordinator(auth: authSession, appScope: rootScope, eventDedup: dedup)
                createdLiveActivity = coordinator
                if let injected = notificationService {
                    return injected
                }
                let driver = IOSNotificationService(eventDedup: dedup, liveActivityCoordinator: coordinator)
                _ = rootScope.effect { driver.close() }
                return driver
            }
        }
        let liveActivity = createdLiveActivity!
        let subscriptionUsageStore = kernel.makeSubscriptionUsageStore()
        let localConfigService = kernel.localConfig
        let telemetry = Self.makeTelemetryReporter(
            ownerScope: kernel.appScope,
            auth: kernel.auth,
            config: localConfigService,
            clock: kernel.peripherals.clock
        )
        let currentVersion = Self.currentAppVersion
        let updatePrefs = LocalConfigAppUpdatePreferencesStore(config: localConfigService)
        let updateChecker = AppUpdateChecker(
            ownerScope: kernel.appScope,
            currentVersion: currentVersion,
            preferences: updatePrefs,
            httpService: kernel.peripherals.http,
            clock: kernel.peripherals.clock,
            alphaOnly: AppChannelConfig.current.isAlpha
        )
        let initialAllowPrerelease = AppChannelConfig.current.isAlpha
            ? true
            : (updatePrefs.loadAllowPrerelease() ?? UpdateVersion.isPrerelease(currentVersion))
        let initialUpdateState = AppUpdateState(
            currentVersion: currentVersion,
            status: .idle,
            latestRelease: nil,
            allowPrerelease: initialAllowPrerelease,
            ignoredVersions: updatePrefs.loadIgnoredVersions(),
            isIgnored: false,
            lastCheckedAt: updatePrefs.loadLastCheckedAt(),
            errorMessage: nil
        )

        self.kernel = kernel
        self.liveActivity = liveActivity
        self.subscriptionUsageStore = subscriptionUsageStore
        self.updateChecker = updateChecker
        self.telemetry = telemetry
        self.updateState = initialUpdateState
        self.isAppInForeground = kernel.peripherals.appRuntime.snapshot.isForeground
        self.accountLifecycleSnapshot = kernel.accountLifecycle.snapshot
        self.notificationPolicySnapshot = kernel.notificationEngine.snapshot
        self.telemetryEnabled = localConfigService.get(ClientConfigKeys.telemetryEnabled)
        self.appearance = AppAppearance(rawValue: localConfigService.get(ClientConfigKeys.uiAppearance)) ?? .system
        self.chatFontSize = ChatFontSize(rawValue: localConfigService.get(ClientConfigKeys.uiChatFontSize)) ?? .standard
        self.chatDetail = ChatStepDetail(rawValue: localConfigService.get(ClientConfigKeys.chatDetail)) ?? .normal
        self.subagentDetail = ChatStepDetail(rawValue: localConfigService.get(ClientConfigKeys.chatSubagentDetail)) ?? .verbose
        self.sendWhileRunning = SendWhileRunningMode(rawValue: localConfigService.get(ClientConfigKeys.chatSendWhileRunning)) ?? .queue
        self.newSessionComposerPlacement = NewSessionComposerPlacement(canonicalValue: localConfigService.get(ClientConfigKeys.composerPlacement))
        self.autoReorderSessionOnSend = localConfigService.get(ClientConfigKeys.chatAutoReorderSessionOnSend)
        self.autoReorderProjectOnSend = localConfigService.get(ClientConfigKeys.chatAutoReorderProjectOnSend)
        installAccountLifecycleObserver()
        installNotificationPolicyObserver()
        installLanTopologyObserver()
        installWorkspaceSyncObserver()
        let weakBox = WeakAppModelBox(self)
        let activeNotificationService = kernel.peripherals.notification
        let rootScope = kernel.appScope
        if let liveActivityBinder = activeNotificationService as? any LiveActivitySyncBinding {
            liveActivityBinder.bindLiveActivitySyncHandler {
                weakBox.value?.performLiveActivityCoordinatorSync(explicitInteractionAlerts: $0.explicitInteractionAlerts)
            }
        }
        localConfigService.watchGroup(IOSConfigKeys.chromePrefWatchKeys, scope: rootScope) { _ in
            if Thread.isMainThread {
                MainActor.assumeIsolated { weakBox.value?.broadcastChromePrefs() }
            } else {
                _ = try? rootScope.launchMainActor { weakBox.value?.broadcastChromePrefs() }
            }
        }
        liveActivity.onActivityStarted = {
            Task { @MainActor in
                weakBox.value?.recordTelemetryFeature(.liveActivity)
            }
        }
        let tunnels = kernel.tunnels
        Task { [tunnels, telemetry] in
            await tunnels.setConnectionResultHandler { connection, outcome, latencyMs, errorCode in
                Task {
                    await telemetry.recordConnectionResult(
                        connection: connection,
                        outcome: outcome,
                        latencyMs: latencyMs,
                        errorCode: errorCode
                    )
                }
            }
            await tunnels.setClientRevokedHandler { deviceID in
                Task { @MainActor in
                    await weakBox.value?.handleRemoteClientRevoked(deviceID: deviceID)
                }
            }
            await tunnels.setLanEndpointConnectedHandler { deviceID, winning, endpoints, hello, latencyMs in
                Task { @MainActor in
                    weakBox.value?.handleLanEndpointConnected(
                        deviceID: deviceID,
                        winningEndpoint: winning,
                        discoveredEndpoints: endpoints,
                        hello: hello,
                        latencyMs: latencyMs
                    )
                }
            }
            await tunnels.setLanConnectionFailedHandler { deviceID, errorMessage in
                Task { @MainActor in
                    weakBox.value?.handleLanConnectionFailed(deviceID: deviceID, message: errorMessage)
                }
            }
        }
        attachAppRuntimeObservers()
    }

    deinit {
        kernel.disposeAsync()
    }

    static var currentAppVersion: String {
        if let display = Bundle.main.object(forInfoDictionaryKey: "AADisplayVersion") as? String {
            let trimmed = display.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            let trimmed = short.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return "3.0.0"
    }

    static var configuredAppStoreURL: URL? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "AAAppStoreURL") as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return URL(string: trimmed)
    }

    var updateSidebarAccessibilityLabel: String {
        if let version = updateState.latestRelease?.version {
            return "发现新版本 v\(version)，点击查看更新详情"
        }
        return "发现新版本，点击查看更新详情"
    }

    func startAppUpdateChecksIfNeeded() {
        guard !hasStartedUpdateChecks else { return }
        hasStartedUpdateChecks = true
        updateScheduleSlot.replace(under: appScope, name: "app-update-schedule") { @MainActor [weak self] slotScope in
            guard let self, !slotScope.isDisposed else { return }
            self.installChannel = await AppInstallChannel.detectCurrentApp()
            // Delay the initial silent check so cold launch stays focused on auth and first render.
            try? await Task.sleep(for: .seconds(AppUpdateChecker.defaultStartupDelaySeconds))
            guard !Task.isCancelled, !slotScope.isDisposed else { return }
            if self.isAppInForeground {
                await self.checkForAppUpdates(manual: false)
            }
            // Wall-clock-verified 4-hour periodic loop (re-arms if monotonic sleep wakes early).
            while !Task.isCancelled && !slotScope.isDisposed {
                let remaining = await self.updateChecker.secondsUntilNextPeriodicCheck()
                let sleepSeconds = max(remaining, 60)
                try? await Task.sleep(for: .seconds(sleepSeconds))
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
                guard await self.updateChecker.isPeriodicCheckDue() else { continue }
                if self.isAppInForeground {
                    await self.checkForAppUpdates(manual: false)
                }
            }
        }
    }

    func checkForAppUpdates(manual: Bool) async {
        if manual || updateState.status != .available {
            updateState = AppUpdateState(
                currentVersion: updateState.currentVersion,
                status: .checking,
                latestRelease: updateState.latestRelease,
                allowPrerelease: updateState.allowPrerelease,
                ignoredVersions: updateState.ignoredVersions,
                isIgnored: updateState.isIgnored,
                lastCheckedAt: updateState.lastCheckedAt,
                errorMessage: nil
            )
        }
        let next = await updateChecker.check(manual: manual)
        #if DEBUG
        if debugPinnedUpdatePreview {
            return
        }
        #endif
        let live = await updateChecker.currentState()
        updateState = live == next ? next : live
    }

    func setAllowPrereleaseUpdates(_ allow: Bool) async {
        let next = await updateChecker.setAllowPrerelease(allow)
        updateState = await updateChecker.currentState()
        if next.status == .idle {
            await checkForAppUpdates(manual: false)
        }
    }

    func ignoreLatestAppUpdate() async {
        guard let version = updateState.latestRelease?.version else { return }
        #if DEBUG
        debugPinnedUpdatePreview = false
        #endif
        _ = await updateChecker.ignoreVersion(version)
        updateState = await updateChecker.currentState()
        showingUpdateSheet = false
    }

    func openAppUpdateDestination(for release: GitHubReleaseEntry) {
        let plan = AppUpdateOpenPlan.resolve(
            for: release,
            channel: installChannel,
            appStoreURL: Self.configuredAppStoreURL
        )
        UIApplication.shared.open(plan.primaryURL, options: [:]) { success in
            if !success, let fallback = plan.fallbackURL {
                DispatchQueue.main.async {
                    UIApplication.shared.open(fallback, options: [:], completionHandler: nil)
                }
            }
        }
    }

    #if DEBUG
    @ObservationIgnored private var debugPinnedUpdatePreview = false

    func applyDebugUpdatePreview(version: String, openSheet: Bool = false) {
        debugPinnedUpdatePreview = true
        let appDisplayName = AppChannelConfig.current.displayName
        let sampleHTML = """
        <h2>\(appDisplayName) v\(version)</h2>
        <h3>主要更新</h3>
        <ul>
          <li><strong>应用内更新提醒</strong>：自动检测 GitHub Releases 新版本，侧边栏底部账号右侧安静提示并支持查看完整更新说明。</li>
          <li><strong>端到端加密与共享体验</strong>：修复多端同步边界情况，优化 <code>WorkBuddy</code> 图标与消息顺序。</li>
          <li><strong>性能优化</strong>：降低后台轮询开销，进一步减少长时间对话时的发热。</li>
        </ul>
        <h3>CLI &amp; Connector</h3>
        <div class="highlight"><pre>npm install -g anywhere-cli@beta</pre></div>
        """
        let cleaned = ReleaseNotesHTMLCleaner.clean(sampleHTML)
        let tag = version.hasPrefix("v") ? version : "v\(version)"
        let release = GitHubReleaseEntry(
            tag: tag,
            version: version.hasPrefix("v") ? String(version.dropFirst()) : version,
            title: "\(appDisplayName) \(tag)",
            htmlURL: URL(string: "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/\(tag)")!,
            releaseDate: "2026-12-15T08:00:00Z",
            releaseNotes: cleaned.markdown,
            releaseNoteBlocks: cleaned.blocks
        )
        updateState = AppUpdateState(
            currentVersion: Self.currentAppVersion,
            status: .available,
            latestRelease: release,
            allowPrerelease: updateState.allowPrerelease,
            ignoredVersions: updateState.ignoredVersions,
            isIgnored: false,
            lastCheckedAt: Date(),
            errorMessage: nil
        )
        if openSheet {
            showingUpdateSheet = true
        }
    }
    #endif

    // AppRuntime observers & lifecycle transitions live in `AppModel+Runtime.swift`.

    // Authentication & cold-start restore live in `AppModel+AccountLifecycle.swift`.

    // MARK: - Mobile QR Login Flow

    func requestMobileQRLogin(payload: MobileLoginPayload) async throws -> String {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        let cid = try await auth.clientID()
        let resp = try await client.requestMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            deviceName: UIDevice.current.name,
            clientID: cid,
            platform: "ios"
        )
        return resp.requestSecret
    }

    func pollMobileQRLoginStatus(
        payload: MobileLoginPayload,
        requestSecret: String
    ) async throws -> MobileLoginStatusResponse {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        return try await client.mobileLoginStatus(loginToken: payload.loginToken, requestSecret: requestSecret)
    }

    func exchangeMobileQRLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Bool = false
    ) async throws {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        let tokens = try await client.exchangeMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            requestSecret: requestSecret
        )
        try await completeTokenLogin(
            serverURL: client.baseURL.absoluteString,
            response: tokens,
            webOrigin: payload.webOrigin,
            activateImmediately: activateImmediately
        )
    }

    func resetLocalEncryptionVault() async {
        stopAllDeviceSessionWatchers()
        try? trust.clearAll()
        _ = try? identity.regenerateKeyPair()
        await tunnels.closeAll()
        normalModeFallbackPromptDeviceID = nil
        dismissedNormalFallbackDeviceIDs = []
        revokedRepairPrompt = nil
        notifyTrustStateChanged()
        syncDeviceSessionWatchers()
    }

    func prependSession(
        _ session: AAPSession,
        deviceID: String,
        previewTitle: String? = nil,
        forkedFromSessionID: String? = nil
    ) {
        let item = kernel.workspaceSyncEngine.prependSession(session, deviceID: deviceID, previewTitle: previewTitle)
        seedForkedOrCreatedSession(item, inheritedFrom: forkedFromSessionID)
    }

    func bumpSessionToFrontOnSend(deviceID: String, sessionID: String) {
        guard autoReorderSessionOnSend else { return }
        kernel.workspaceSyncEngine.bumpSessionToFrontOnSend(deviceID: deviceID, sessionID: sessionID)
    }

    // Sign-out lives in `AppModel+AccountLifecycle.swift`; foreground/background & connectivity live in `AppModel+Runtime.swift`.

    /// Lightweight refresh triggered when the user opens the sidebar drawer on compact layouts.
    func refreshSidebarMetadataIfStale() {
        guard hasActiveWorkspace, isAppInForeground else { return }
        syncDeviceSessionWatchers()
        refreshAllAccessibleDeviceProjects(force: false)
    }

    func refreshAllAccessibleDeviceProjects(force: Bool) {
        kernel.workspaceSyncEngine.refreshAllDeviceProjects(force: force)
    }

    func handlePushDestination(_ dest: PushNotificationDestination) {
        if let sessionID = dest.sessionID, !dest.encryptedDevice {
            destination = .conversation(deviceID: dest.deviceID, sessionID: sessionID)
        } else {
            destination = .device(deviceID: dest.deviceID)
        }
    }

    func handleDeepLinkURL(_ url: URL) {
        if LanCrypto.parsePairingURI(url.absoluteString) != nil {
            if isSignedIn {
                showToast("当前已登录云端账号。若要在局域网内使用，请先退出当前账号。", tone: "info")
                return
            }
            if isLanOnlyMode {
                let name = primaryLanHost?.name ?? "当前设备"
                showToast("当前已连接到「\(name)」。若要连接其他设备，请先在设置中断开连接。", tone: "info")
                return
            }
            pendingLanPairingURI = url.absoluteString
            showingLanConnectSheet = true
            return
        }
        if let invite = ShareInviteDeepLink.parse(url) {
            pendingShareInvite = invite
            return
        }
        guard let target = LiveActivityDeepLink.parse(url) else { return }
        switch target {
        case .session(let deviceID, let sessionID):
            destination = .conversation(deviceID: deviceID, sessionID: sessionID)
        case .device(let deviceID):
            destination = .device(deviceID: deviceID)
        }
    }

    func switchAccountForShareInvite() async {
        let preserved = pendingShareInvite
        await signOut()
        pendingShareInvite = preserved
    }

    func isSharedDevice(_ deviceID: String?) -> Bool {
        guard let deviceID, !deviceID.isEmpty else { return false }
        return devices.first(where: { $0.id == deviceID })?.isShared == true
    }

    func localSharedDeviceColor(for deviceID: String) -> String? {
        localSharedDeviceColors[deviceID]
    }

    func applyingLocalSharedColor(_ device: ListDevicesResponseDeviceRecord) -> ListDevicesResponseDeviceRecord {
        guard device.isShared else { return device }
        remoteSharedDeviceColors[device.id] = device.color
        guard let local = localSharedDeviceColors[device.id], !local.isEmpty else {
            return device
        }
        var copy = device
        copy.color = local
        return copy
    }

    /// Updates collaborator-local display color for a shared device without mutating remote owner settings.
    func setLocalSharedDeviceColor(_ colorID: String?, for deviceID: String) {
        let trimmed = colorID?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty {
            localSharedDeviceColors[deviceID] = trimmed
        } else {
            localSharedDeviceColors.removeValue(forKey: deviceID)
        }
        currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
        if let dev = devices.first(where: { $0.id == deviceID && $0.isShared }) {
            let nextColor = localSharedDeviceColors[deviceID]
                ?? kernel.workspaceSyncEngine.remoteSharedDeviceColor(for: deviceID)
                ?? (remoteSharedDeviceColors[deviceID] ?? nil)
            if dev.color != nextColor {
                let snap = kernel.lanTopology.patchCloudDeviceAppearance(
                    deviceID: deviceID,
                    updateColor: true,
                    color: nextColor
                )
                Task { await self.cache?.saveDevices(snap.unifiedDevices) }
                syncLiveActivity()
            }
        }
    }

    /// Leaves a shared device as a collaborator, clearing local E2EE trust, caches, and local color preference.
    func leaveSharedDevice(deviceID: String) async throws {
        _ = try await auth.leaveSharedDevice(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        localSharedDeviceColors.removeValue(forKey: deviceID)
        remoteSharedDeviceColors.removeValue(forKey: deviceID)
        kernel.workspaceSyncEngine.removeSharedDeviceColorState(for: deviceID)
        currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
        localConfigService.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: appScope).clearScoped()
        let res = await kernel.lanTopology.removeCloudDevice(deviceID)
        await cache?.saveDevices(res.snapshot.unifiedDevices)
        if case .device(let activeID) = destination, activeID == deviceID {
            destination = .newSession()
        } else if case .conversation(let activeID, _) = destination, activeID == deviceID {
            destination = .newSession()
        }
        syncLiveActivity()
    }

    func notifyTrustStateChanged() {
        kernel.workspaceSyncEngine.syncPinnedE2EEDevices(trust.pinnedDeviceIDs())
        trustRevision &+= 1
        syncDeviceTopologyDomain()
    }

    func lockBadge(for device: ListDevicesResponseDeviceRecord) -> LockBadge {
        _ = trustRevision
        return trust.lockBadge(for: device.id, modeHint: device.modeHint)
    }

    private func trustConnectionKind(for deviceID: String) -> (kind: DeviceTrustConnectionKind, relayHostAccessible: Bool) {
        if isLanDirectDevice(deviceID) {
            return (.lanDirect, true)
        }
        if let meta = lanRelayedPeers[deviceID] {
            return (.lanRelayed, isRelayHostAccessible(meta: meta))
        }
        return (.cloud, true)
    }

    func isDevicePaired(_ deviceID: String) -> Bool {
        _ = trustRevision
        _ = lanRevision
        let conn = trustConnectionKind(for: deviceID)
        return deviceTrustService.isPaired(deviceID, connectionKind: conn.kind)
    }

    func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        _ = trustRevision
        _ = lanRevision
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return true }
        #endif
        let conn = trustConnectionKind(for: device.id)
        return deviceTrustService.isDowngraded(device, connectionKind: conn.kind)
    }

    /// All devices currently advertising `normal` mode while this app still holds a pinned E2EE key.
    var normalModeDowngradeDevices: [ListDevicesResponseDeviceRecord] {
        _ = trustRevision
        _ = lanRevision
        return devices.filter {
            #if DEBUG
            if debugDowngradedDeviceID == $0.id { return true }
            #endif
            let conn = trustConnectionKind(for: $0.id)
            return deviceTrustService.isNormalDowngraded($0, connectionKind: conn.kind)
        }
    }

    /// Active target for the conservative anti-downgrade confirmation alert:
    /// prefers an explicit manual click, otherwise auto-prompts the first non-dismissed downgraded device.
    var activeNormalModeFallbackDevice: ListDevicesResponseDeviceRecord? {
        let candidates = normalModeDowngradeDevices
        if let manualID = normalModeFallbackPromptDeviceID,
           let matched = candidates.first(where: { $0.id == manualID }) {
            return matched
        }
        return candidates.first(where: { !dismissedNormalFallbackDeviceIDs.contains($0.id) })
    }

    func requestNormalModeFallbackPrompt(deviceID: String) {
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
        normalModeFallbackPromptDeviceID = deviceID
    }

    func dismissNormalModeFallbackPrompt(deviceID: String) {
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.insert(deviceID)
    }

    func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        _ = trustRevision
        _ = lanRevision
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return false }
        #endif
        let conn = trustConnectionKind(for: device.id)
        return deviceTrustService.isAccessible(
            device,
            connectionKind: conn.kind,
            lanRelayHostAccessible: conn.relayHostAccessible
        )
    }

    func resolveTrustedDeviceLabel(for record: DeviceTrustRecord) -> String {
        DeviceSync.resolveTrustedDeviceLabel(trust: record, devices: devices)
    }

    func resolveDeviceDisplayName(deviceID: String) -> String {
        let dev = devices.first(where: { $0.id == deviceID })
        let info = deviceInfos[deviceID]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName: info?.settings.deviceName,
            deviceName: dev?.name,
            statusName: info?.deviceName,
            hostname: info?.hostname,
            deviceID: deviceID
        )
    }

    /// Returns `true` when `agentID` on `deviceID` explicitly supports `subscription_usage`,
    /// `false` when known unsupported, or `nil` if agent metadata hasn't been fetched yet.
    func subscriptionUsageSupported(deviceID: String, agentID: String) -> Bool? {
        guard deviceAgentMetadataLoaded.contains(deviceID) else { return nil }
        return deviceUsageSupportedAgents[deviceID]?.contains(agentID) ?? false
    }

    func updateAgentUsageCapabilities(deviceID: String, agents: [AgentsListResponseAgentInfo]) {
        kernel.workspaceSyncEngine.updateAgentUsageCapabilities(deviceID: deviceID, agents: agents)
    }

    func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) {
        kernel.workspaceSyncEngine.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported)
    }

    func ensureAgentUsageCapabilities(deviceID: String) async {
        await kernel.workspaceSyncEngine.ensureAgentUsageCapabilities(deviceID: deviceID)
    }

    /// Unified teardown for unpairing, remote revocation, and confirmed standard-mode fallback.
    /// Mirrors `removeLocalDeviceTrust` in `web-v3/lib/state/workbench-provider.tsx`:
    /// closes the tunnel & all background streams, clears local E2EE pin, purges cached sessions/projects,
    /// and notifies all SwiftUI observers immediately.
    func removeLocalDeviceTrust(_ deviceID: String) async {
        stopDeviceSessionWatcher(deviceID: deviceID)
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        clearCachedDeviceState(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        let removedRes = await kernel.lanTopology.removeCloudRelayedPeers(forHost: deviceID)
        cleanupRemovedLanDevices(removedRes.removedDeviceIDs)
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
        notifyTrustStateChanged()
        syncLiveActivity()
    }

    func removeDevicePairing(_ deviceID: String) async {
        await removeLocalDeviceTrust(deviceID)
    }

    /// Invoked by `DeviceTunnelPool` when a remote encrypted device explicitly revokes this client's pairing
    /// (`client_revoked`, `client_not_paired`, or matching-pubkey Noise_IK refusal).
    /// Strictly refuses to clear pins for devices currently advertising `normal` mode (anti-downgrade guard).
    func handleRemoteClientRevoked(deviceID: String) async {
        guard !revokingDeviceIDs.contains(deviceID) else { return }
        guard isDevicePaired(deviceID) else { return }
        let dev = devices.first(where: { $0.id == deviceID })
        if let dev, dev.modeHint == "normal" {
            return
        }
        revokingDeviceIDs.insert(deviceID)
        defer { revokingDeviceIDs.remove(deviceID) }

        let displayName = dev?.name ?? resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        revokedRepairPrompt = RevokedRepairPrompt(id: deviceID, deviceName: displayName)
        showToast("「\(displayName)」已移除本端访问权限，请重新配对后再连接。", tone: "warning")
    }

    /// User explicitly confirmed "以标准保护重新连接" after an encrypted device switched back to standard protection.
    /// Clears the old E2EE pin & encrypted caches, then immediately reconnects in standard mode and refreshes data.
    func confirmNormalModeFallback(deviceID: String) async {
        guard !isConfirmingNormalFallback else { return }
        isConfirmingNormalFallback = true
        defer { isConfirmingNormalFallback = false }

        let displayName = resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        await tunnels.updateModeHint(deviceID: deviceID, modeHint: "normal", e2ePublicKeyHint: nil)

        syncDeviceSessionWatchers(forceRestart: true)
        refreshSessionLists()
        if let dev = devices.first(where: { $0.id == deviceID }), dev.presence == "online" {
            Task {
                await self.refreshDeviceSessionsDirect(deviceID: deviceID)
                await self.refreshDeviceMetadata(deviceID: deviceID)
                await self.refreshCloudRelayedPeers(hostDeviceID: deviceID)
            }
        }
        connectivityEpoch &+= 1
        showToast("已更新「\(displayName)」的信任状态，并以标准保护重新连接。", tone: "success")
    }

    func loadSubscriptionUsage(deviceID: String, agentID: String, force: Bool = false) {
        guard !deviceID.isEmpty,
              !agentID.isEmpty,
              let dev = devices.first(where: { $0.id == deviceID }),
              dev.presence == "online",
              isDeviceAccessible(dev)
        else { return }
        let tunnelPool = tunnels
        let task = subscriptionUsageStore.load(deviceID: deviceID, agentID: agentID, force: force) { devID, agID, refresh in
            try await tunnelPool.withAgentsClient(for: devID) { client in
                try await client.subscriptionUsage(
                    agentID: agID,
                    refresh: refresh ? true : nil,
                    options: CallOptions(timeout: SubscriptionUsageLogic.rpcTimeout)
                )
            }
        }
        Task { @MainActor [weak self] in
            await task.value
            guard let self else { return }
            if let supported = self.subscriptionUsageStore.entry(deviceID: deviceID, agentID: agentID).supported {
                self.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported)
            }
        }
    }

    func clearCache() async {
        subscriptionUsageStore.clearAll()
        await cache?.clear()
    }

    // MARK: - Project & Session Mutations (Optimistic + Real Device / AAP RPCs)

    var visibleMergedSessions: [MergedSessionItem] {
        // Touch observed properties so SwiftUI views reading `visibleMergedSessions` stay reactive.
        let sessions = mergedSessions
        let projects = deviceProjects
        let scratch = deviceScratchRoots
        let key = (sessionsRevision, projectsRevision, scratchRootsRevision)
        if let cachedKey = cachedVisibleSessionsKey, cachedKey == key {
            return cachedVisibleSessions
        }
        let mappedProjects = projects.mapValues { records in
            records.map(SidebarProjectInput.init(record:))
        }
        let filtered = SidebarTree.filterVisibleSessions(
            sessions,
            projectsByDevice: mappedProjects,
            scratchRootByDevice: scratch
        )
        cachedVisibleSessionsKey = key
        cachedVisibleSessions = filtered
        return filtered
    }

    func visibleSessions(forDeviceIDs deviceIDs: [String]) -> [MergedSessionItem] {
        let idSet = Set(deviceIDs)
        var mappedProjects: [String: [SidebarProjectInput]] = [:]
        mappedProjects.reserveCapacity(idSet.count)
        for id in idSet {
            if let records = deviceProjects[id], !records.isEmpty {
                mappedProjects[id] = records.map(SidebarProjectInput.init(record:))
            }
        }
        return SidebarTree.filterVisibleSessions(
            mergedSessions.filter { idSet.contains($0.deviceID) },
            projectsByDevice: mappedProjects,
            scratchRootByDevice: deviceScratchRoots
        )
    }

    func hiddenItems(for deviceID: String) -> (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        let records = (deviceProjects[deviceID] ?? []).map(SidebarProjectInput.init(record:))
        return SidebarTree.collectHiddenItemsForDevice(
            deviceID: deviceID,
            sessions: mergedSessions,
            records: records,
            deviceScratchRoot: deviceScratchRoots[deviceID]
        )
    }

    func sidebarSections(
        deviceIDs: [String],
        filterDeviceID: String = "all",
        filterAgentID: String = "all",
        globalSortOverride: SessionSortMode? = nil
    ) -> (pinned: [ResolvedSidebarProject], regular: [ResolvedSidebarProject], recentTemporary: [MergedSessionItem]) {
        let idSet = Set(deviceIDs)
        var mappedProjects: [String: [SidebarProjectInput]] = [:]
        mappedProjects.reserveCapacity(idSet.count)
        for id in idSet {
            if let records = deviceProjects[id], !records.isEmpty {
                mappedProjects[id] = records.map(SidebarProjectInput.init(record:))
            }
        }
        return SidebarTree.buildProjects(
            deviceIDs: deviceIDs,
            sessions: mergedSessions.filter { idSet.contains($0.deviceID) },
            projectsByDevice: mappedProjects,
            sortModeByDevice: deviceSortModes,
            scratchRootByDevice: deviceScratchRoots,
            globalSortOverride: globalSortOverride,
            filterDeviceID: filterDeviceID,
            filterAgentID: filterAgentID,
            homeLabel: "主目录"
        )
    }

    var sidebarProjectGroups: [SidebarProjectGroup] {
        let sections = sidebarSections(deviceIDs: devices.map(\.id))
        return (sections.pinned + sections.regular).map { proj in
            SidebarProjectGroup(
                id: proj.id,
                projectID: proj.projectID,
                deviceID: proj.deviceID,
                name: proj.name,
                cwd: proj.cwd,
                pinned: proj.pinned
            )
        }
    }

    func refreshDeviceSessionsDirect(deviceID: String) async {
        await kernel.workspaceSyncEngine.refreshDeviceSessionsDirect(deviceID: deviceID)
    }

    func renameDevice(deviceID: String, name: String) async throws {
        try await kernel.workspaceSyncEngine.updateDeviceAppearance(deviceID: deviceID, name: name)
    }

    func setDeviceColor(deviceID: String, color: String?) async throws {
        try await kernel.workspaceSyncEngine.updateDeviceAppearance(deviceID: deviceID, updateColor: true, color: color)
    }

    func deleteDevice(deviceID: String) async throws {
        if isLanDirectDevice(deviceID) {
            await removeLanDirectDevice(deviceID: deviceID)
            return
        }
        try await control.deleteDevice(deviceID: deviceID)
        stopDeviceSessionWatcher(deviceID: deviceID)
        let res = await kernel.lanTopology.removeCloudDevice(deviceID)
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        clearCachedDeviceState(deviceID: deviceID)
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        switch destination {
        case .device(let currentID) where currentID == deviceID,
             .conversation(let currentID, _) where currentID == deviceID,
             .newSession(let currentID?, _, _) where currentID == deviceID:
            destination = .newSession()
        default:
            break
        }
        await cache?.saveDevices(cloudDevices)
        syncLiveActivity()
    }

    func clearCachedDeviceState(deviceID: String) {
        subscriptionUsageStore.invalidateDevice(deviceID)
        kernel.notificationEngine.removeDeviceNotificationState(deviceID: deviceID)
        kernel.workspaceSyncEngine.clearDeviceState(deviceID: deviceID)
    }

    func refreshDeviceMetadata(deviceID: String) async {
        await kernel.workspaceSyncEngine.refreshDeviceMetadata(deviceID: deviceID)
    }

    func refreshDevicesOnce() async {
        await kernel.workspaceSyncEngine.refreshNow()
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
    }
}
