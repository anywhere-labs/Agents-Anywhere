import AAClientCore
import Foundation
import MeshCall
import Network
import Observation
import SwiftUI
import UserNotifications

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

private nonisolated final class WeakAppModelBox: @unchecked Sendable {
    @MainActor weak var value: AppModel?
    @MainActor init(_ value: AppModel) { self.value = value }
}

struct RevokedRepairPrompt: Identifiable, Hashable {
    let id: String
    let deviceName: String
}

enum DeviceConnectionKind: Sendable, Hashable {
    case cloud
    case lanDirect(record: LanDirectDeviceRecord, status: LanDirectConnectionStatus, isOnline: Bool)
    case lanRelayed(meta: LanRelayedDeviceMeta, isHostOnline: Bool)

    var isLan: Bool {
        switch self {
        case .cloud: return false
        case .lanDirect, .lanRelayed: return true
        }
    }

    var isRelayed: Bool {
        if case .lanRelayed = self { return true }
        return false
    }

    var isCloudRelayed: Bool {
        if case .lanRelayed(let meta, _) = self { return meta.viaCloud }
        return false
    }
}

@MainActor
@Observable
final class AppModel {
    let secrets: any SecretStore
    let identity: ClientIdentityStore
    let trust: TrustStore
    let lanStore: LanDeviceStore
    let lanPairing: LanPairingCoordinator
    let auth: AuthSession
    let control: ControlPlaneClient
    let tunnels: DeviceTunnelPool
    let pairing: SASPairingCoordinator
    let push: PushCoordinator
    let liveActivity: LiveActivityCoordinator
    let updateChecker: AppUpdateChecker
    let telemetry: TelemetryReporter
    @ObservationIgnored weak var observedConversation: ConversationModel?

    var cache: LocalCache?
    var merger = SessionMerger()
    var projectsStore = DeviceProjectsStore()
    @ObservationIgnored let appScope: Scope
    @ObservationIgnored let localConfigService: any LocalConfigDomain
    @ObservationIgnored let draftStore: ComposerDraftStore
    @ObservationIgnored let accountSessionService: AccountSessionService
    @ObservationIgnored let deviceTopologyService: DeviceTopologyService
    @ObservationIgnored let deviceTrustService: any DeviceTrustDomain
    @ObservationIgnored let workspaceSyncService: any WorkspaceSyncDomain
    @ObservationIgnored let conversationSyncService: any ConversationSyncDomain
    var accountScope: Scope { accountSessionService.currentAccountScope ?? appScope }
    /// Cordis lexical lookup resolving the immutable `accountConfig` on `accountScope` (falls back to root).
    var currentAccountConfig: any LocalConfigDomain { accountScope.get(DomainKeys.localConfig) ?? localConfigService }
    @ObservationIgnored var accountLifecycleObserverDisposer: AccountLifecycleDisposerBox?
    @ObservationIgnored var lastHandledLifecycleEpoch: Int64 = 0
    @ObservationIgnored var accountScopeObserverEntries: [AccountScopeObserverEntry] = []
    @ObservationIgnored var isDebugLifecyclePreview = false
    @ObservationIgnored let lanPeerScopes = ScopedKeyedRegistry<String>()
    @ObservationIgnored private let updateScheduleSlot = ScopedTaskSlot()
    @ObservationIgnored private let reconnectDebounceSlot = ScopedTaskSlot()
    private var hasStartedUpdateChecks = false
    var isAppInForeground = true
    private var backgroundedAt: Date?
    private var lastSidebarProjectsRefreshAt: Date = .distantPast
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "dev.agentsanywhere.v3.network-monitor")
    private var lastNetworkSignature: String?
    @ObservationIgnored var interruptTracker: SessionInterruptTracker
    @ObservationIgnored var sessionNotificationTracker = SessionInteractionNotificationTracker()
    @ObservationIgnored let notificationDedup: SharedNotificationEventDedup
    @ObservationIgnored let httpService: any HttpService
    @ObservationIgnored let clockService: any ClockService
    @ObservationIgnored var lastPublishedBadgeCount: Int?
    @ObservationIgnored var isHydratingPushPreferences = false
    @ObservationIgnored var hasRecordedPushTelemetryThisSession = false
    var telemetryEnabled: Bool

    var hasResolvedAuth = false
    /// Authoritative account lifecycle snapshot mirrored solely from `accountSessionService`.
    var accountLifecycle: AccountLifecycleSnapshot
    var isSignedIn: Bool { accountLifecycle.isSignedIn }
    var isCloudPending: Bool { accountLifecycle.isCloudPending }
    var isLanWorkbenchActive: Bool { accountLifecycle.isLanMode }
    var hasActiveWorkspace: Bool { accountLifecycle.hasActiveWorkspace }
    var isLanOnlyMode: Bool { accountLifecycle.isLanMode }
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
    @ObservationIgnored var authSessionEpoch: UInt64 = 0
    var connectivityEpoch: Int = 0
    var currentUser: UserView?
    var serverURLText: String
    var serverWebOrigin: String?

    /// Resolved Web Help Center URL (`/help`) for the connected backend (falls back to official cloud when signed out).
    var helpCenterURL: URL {
        HelpURLResolver.resolveHelpURL(webOrigin: serverWebOrigin, serverURL: serverURLText)
    }

    /// Resolves a Help Center URL with an optional validated kebab-case slug (e.g. `orches`, `agents/codex`).
    func helpCenterURL(slug: String?) -> URL {
        guard let slug = Self.validatedHelpSlug(slug) else {
            return helpCenterURL
        }
        return HelpURLResolver.resolveHelpURL(webOrigin: serverWebOrigin, serverURL: serverURLText, path: "/help/\(slug)")
    }

    static func validatedHelpSlug(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        for part in parts {
            guard !part.isEmpty, part.count <= 64,
                  let first = part.first, (first.isASCII && (first.isLowercase || first.isNumber)),
                  part.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") })
            else { return nil }
        }
        return parts.map(String.init).joined(separator: "/")
    }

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
            mergedSessions = merger.mergedSessions(sortMode: sortMode)
        }
    }

    @ObservationIgnored private(set) var devicesRevision: UInt64 = 0
    @ObservationIgnored private(set) var sessionsRevision: UInt64 = 0
    @ObservationIgnored private(set) var projectsRevision: UInt64 = 0
    @ObservationIgnored private(set) var scratchRootsRevision: UInt64 = 0
    @ObservationIgnored private(set) var deviceInfosRevision: UInt64 = 0
    @ObservationIgnored private(set) var deviceAgentsRevision: UInt64 = 0
    @ObservationIgnored private var cachedVisibleSessionsKey: (UInt64, UInt64, UInt64)?
    @ObservationIgnored private var cachedVisibleSessions: [MergedSessionItem] = []

    var devices: [ListDevicesResponseDeviceRecord] = [] {
        didSet {
            devicesRevision &+= 1
            syncUnreadBadgeCount()
        }
    }
    var devicesLoaded = false
    var devicesError: String?
    var mergedSessions: [MergedSessionItem] = [] {
        didSet {
            sessionsRevision &+= 1
            syncUnreadBadgeCount()
        }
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
    var localSharedDeviceColors: [String: String] = [:]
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
    var debugDowngradedDeviceID: String?
    #endif
    @ObservationIgnored private var revokingDeviceIDs: Set<String> = []
    var pushState = PushSyncState()
    var pushEnabledByUser: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsPushEnabled, pushEnabledByUser)
            syncUnreadBadgeCount()
        }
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
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsOnlyWhenBackground, notifyOnlyWhenBackground)
            schedulePreferenceSyncToServer()
        }
    }

    var notifySound: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsSound, notifySound)
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifySound: notifySound))
        }
    }

    var notifyOnApproval: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsOnApproval, notifyOnApproval)
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnApproval: notifyOnApproval))
        }
    }

    var notifyOnQuestion: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsOnQuestion, notifyOnQuestion)
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnQuestion: notifyOnQuestion))
        }
    }

    var notifyQuestionSound: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsQuestionSound, notifyQuestionSound)
            schedulePreferenceSyncToServer()
        }
    }

    var notifyOnComplete: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsOnComplete, notifyOnComplete)
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnComplete: notifyOnComplete))
        }
    }

    var notifyOnError: Bool {
        didSet {
            localConfigService.set(ClientConfigKeys.notificationsOnError, notifyOnError)
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnError: notifyOnError))
        }
    }

    var notifySharedActivity: Bool {
        didSet {
            if !isHydratingPushPreferences {
                currentAccountConfig.set(ClientConfigKeys.notificationsSharedActivity, notifySharedActivity)
            }
            syncUnreadBadgeCount()
            syncLiveActivity()
        }
    }
    var isSavingNotifySharedActivity = false

    var liveActivitiesEnabled: Bool {
        didSet {
            localConfigService.set(IOSConfigKeys.liveActivitiesEnabled, liveActivitiesEnabled)
            schedulePreferenceSyncToServer()
        }
    }

    var liveActivityPushToStartEnabled: Bool {
        didSet {
            localConfigService.set(IOSConfigKeys.liveActivityPushToStartEnabled, liveActivityPushToStartEnabled)
            schedulePreferenceSyncToServer()
        }
    }

    var liveActivityExpandOnProgress: Bool {
        didSet {
            localConfigService.set(IOSConfigKeys.liveActivityExpandOnProgress, liveActivityExpandOnProgress)
            schedulePreferenceSyncToServer()
        }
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
        kvStorage: (any KvStorageService)? = nil
    ) {
        self.secrets = secrets
        let appScope = Scope.root("app")
        let clock = SystemClockService()
        let httpService = URLSessionHttpService()
        let lanHttpService = URLSessionHttpService.directLan()
        let activeKvStorage = kvStorage ?? UserDefaultsKvStorage()
        _ = try? mountPeripheralServices(
            appScope,
            http: httpService,
            secretStore: LegacySecretStoreAdapter(store: secrets),
            clock: clock,
            kvStorage: activeKvStorage
        )
        let localConfigService = LocalConfigService(
            storage: activeKvStorage,
            appScope: appScope,
            migrations: IOSConfigMigrations.all()
        )
        localConfigService.hydrateSync()
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let lanStore = LanDeviceStore(store: secrets)
        let lanPairing = LanPairingCoordinator(httpService: lanHttpService, clock: clock, identity: identity, trust: trust, lanStore: lanStore)
        let auth = (try? AuthSession.fromScope(appScope, identity: identity, fallbackStore: secrets))
            ?? AuthSession(ownerScope: appScope, store: secrets, identity: identity, httpService: httpService, clock: clock, secretStoreService: LegacySecretStoreAdapter(store: secrets))
        let accountSessionService = AccountSessionService(appScope: appScope, auth: auth, clock: clock)
        let control = ControlPlaneClient(ownerScope: appScope, auth: auth, clock: clock) { [accountSessionService] forceRefresh in
            try await accountSessionService.validAccessToken(forceRefresh: forceRefresh)
        }
        let tunnels = DeviceTunnelPool(ownerScope: appScope, issuer: control, trust: trust, identity: identity, lanHttpService: lanHttpService, clock: clock)
        let deviceTopologyService = DeviceTopologyService(appScope: appScope, accountSession: accountSessionService) { tunnels.deviceRPC(for: $0) }
        let deviceTrustService = DeviceTrustService(trustStore: trust)
        let workspaceSyncService = WorkspaceSyncService(appScope: appScope, accountSession: accountSessionService, deviceTopology: deviceTopologyService, clock: clock)
        let conversationSyncService = ConversationSyncService(appScope: appScope, accountSession: accountSessionService, clock: clock)
        _ = try? mountCoreDomainServices(appScope, accountSession: accountSessionService, deviceTopology: deviceTopologyService, deviceTrust: deviceTrustService, workspaceSync: workspaceSyncService, conversationSync: conversationSyncService, localConfig: localConfigService)
        let pairing = SASPairingCoordinator(relay: control, identity: identity, trust: trust, clock: clock)
        let push = PushCoordinator(
            registrar: AuthSessionPushRegistrar(auth: auth),
            fallbackRoute: .disabled,
            deviceLabel: UIDevice.current.name
        )
        let notificationDedup = SharedNotificationEventDedup(clock: clock)
        let liveActivity = LiveActivityCoordinator(auth: auth, appScope: appScope, eventDedup: notificationDedup)
        let telemetry = Self.makeTelemetryReporter(ownerScope: appScope, auth: auth, config: localConfigService, clock: clock)
        let currentVersion = Self.currentAppVersion
        let updatePrefs = LocalConfigAppUpdatePreferencesStore(config: localConfigService)
        let updateChecker = AppUpdateChecker(
            ownerScope: appScope,
            currentVersion: currentVersion,
            preferences: updatePrefs,
            httpService: httpService,
            clock: clock, alphaOnly: AppChannelConfig.current.isAlpha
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

        self.httpService = httpService
        self.clockService = clock
        self.interruptTracker = SessionInterruptTracker(clock: clock)
        self.subscriptionUsageStore = SubscriptionUsageStore(ownerScope: appScope, clock: clock)
        self.identity = identity
        self.trust = trust
        self.lanStore = lanStore
        self.lanPairing = lanPairing
        self.auth = auth
        self.control = control
        self.tunnels = tunnels
        self.pairing = pairing
        self.push = push
        self.notificationDedup = notificationDedup
        self.liveActivity = liveActivity
        self.updateChecker = updateChecker
        self.telemetry = telemetry
        self.updateState = initialUpdateState
        self.appScope = appScope
        self.localConfigService = localConfigService
        self.draftStore = ComposerDraftStore(config: localConfigService)
        self.accountSessionService = accountSessionService
        self.accountLifecycle = accountSessionService.snapshot
        self.deviceTopologyService = deviceTopologyService
        self.deviceTrustService = deviceTrustService
        self.workspaceSyncService = workspaceSyncService
        self.conversationSyncService = conversationSyncService
        self.telemetryEnabled = localConfigService.get(ClientConfigKeys.telemetryEnabled)
        self.serverURLText = localConfigService.get(ClientConfigKeys.connectionServerURL)
        self.serverWebOrigin = localConfigService.get(ClientConfigKeys.connectionWebOrigin)
        self.appearance = AppAppearance(rawValue: localConfigService.get(ClientConfigKeys.uiAppearance)) ?? .system
        self.pushEnabledByUser = localConfigService.get(ClientConfigKeys.notificationsPushEnabled)
        self.chatFontSize = ChatFontSize(rawValue: localConfigService.get(ClientConfigKeys.uiChatFontSize)) ?? .standard
        self.chatDetail = ChatStepDetail(rawValue: localConfigService.get(ClientConfigKeys.chatDetail)) ?? .normal
        self.subagentDetail = ChatStepDetail(rawValue: localConfigService.get(ClientConfigKeys.chatSubagentDetail)) ?? .verbose
        self.sendWhileRunning = SendWhileRunningMode(rawValue: localConfigService.get(ClientConfigKeys.chatSendWhileRunning)) ?? .queue
        self.newSessionComposerPlacement = NewSessionComposerPlacement(canonicalValue: localConfigService.get(ClientConfigKeys.composerPlacement))
        self.autoReorderSessionOnSend = localConfigService.get(ClientConfigKeys.chatAutoReorderSessionOnSend)
        self.autoReorderProjectOnSend = localConfigService.get(ClientConfigKeys.chatAutoReorderProjectOnSend)
        self.notifyOnlyWhenBackground = localConfigService.get(ClientConfigKeys.notificationsOnlyWhenBackground)
        self.notifySound = localConfigService.get(ClientConfigKeys.notificationsSound)
        self.notifyOnApproval = localConfigService.get(ClientConfigKeys.notificationsOnApproval)
        self.notifyOnQuestion = localConfigService.get(ClientConfigKeys.notificationsOnQuestion)
        self.notifyQuestionSound = localConfigService.get(ClientConfigKeys.notificationsQuestionSound)
        self.notifyOnComplete = localConfigService.get(ClientConfigKeys.notificationsOnComplete)
        self.notifyOnError = localConfigService.get(ClientConfigKeys.notificationsOnError)
        self.notifySharedActivity = false
        self.liveActivitiesEnabled = localConfigService.get(IOSConfigKeys.liveActivitiesEnabled)
        self.liveActivityPushToStartEnabled = localConfigService.get(IOSConfigKeys.liveActivityPushToStartEnabled)
        self.liveActivityExpandOnProgress = localConfigService.get(IOSConfigKeys.liveActivityExpandOnProgress)
        installAccountLifecycleObserver()
        let weakBox = WeakAppModelBox(self)
        localConfigService.watchGroup(IOSConfigKeys.chromePrefWatchKeys, scope: appScope) { _ in
            if Thread.isMainThread {
                MainActor.assumeIsolated { weakBox.value?.broadcastChromePrefs() }
            } else {
                Task { @MainActor in weakBox.value?.broadcastChromePrefs() }
            }
        }
        liveActivity.onActivityStarted = {
            Task { @MainActor in
                weakBox.value?.recordTelemetryFeature(.liveActivity)
            }
        }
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
        startNetworkMonitor()
    }

    deinit {
        appScope.disposeAsync()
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

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.map { "\($0.type)" }.sorted().joined(separator: ",")
            let signature = "\(path.status == .satisfied ? "up" : "down"):\(interfaces)"
            Task { @MainActor [weak self] in
                guard let self else { return }
                let previous = self.lastNetworkSignature
                self.lastNetworkSignature = signature
                guard self.hasActiveWorkspace, path.status == .satisfied, let previous, previous != signature else {
                    return
                }
                self.reconnectDebounceSlot.replace(under: self.appScope, name: "network-reconnect-debounce") { @MainActor [weak self] slotScope in
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    guard !Task.isCancelled, !slotScope.isDisposed, let self else { return }
                    await self.handleConnectivityRestored()
                }
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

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
        mergedSessions = merger.mergedSessions(sortMode: sortMode)
        syncDeviceSessionWatchers()
    }

    private static let isoFormatter = ISO8601DateFormatter()

    func prependSession(
        _ session: AAPSession,
        deviceID: String,
        previewTitle: String? = nil,
        forkedFromSessionID: String? = nil
    ) {
        let item = MergedSessionItem(aapSession: session, deviceID: deviceID)
        seedForkedOrCreatedSession(item, inheritedFrom: forkedFromSessionID)
        merger.prependSession(item, previewTitle: previewTitle)
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
            syncLiveActivity()
        }
        scheduleSessionSliceCacheSave(deviceID: deviceID)
        refreshDeviceProjectsIfUnknownCwd(deviceID: deviceID, cwd: item.cwd, agent: item.agent)
    }

    func bumpSessionToFrontOnSend(deviceID: String, sessionID: String) {
        guard autoReorderSessionOnSend else { return }
        let nowISO = Self.isoFormatter.string(from: Date())
        merger.touchSession(deviceID: deviceID, sessionID: sessionID, updatedAt: nowISO)
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
        }
    }

    // Sign-out lives in `AppModel+AccountLifecycle.swift`.

    func handleDidEnterBackground() {
        isAppInForeground = false
        backgroundedAt = Date()
        // Pause live watch loops only; preserve queued/in-flight per-device `cacheSave` writes.
        workspaceSyncService.pauseAllWatchLoopsForBackground()
        handleTelemetryDidEnterBackground()
    }

    func handleForegroundWake() async {
        isAppInForeground = true
        handleTelemetryForegroundWake()
        let awayDuration = backgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        backgroundedAt = nil
        Task { [weak self] in
            guard let self else { return }
            if await self.updateChecker.isPeriodicCheckDue() {
                await self.checkForAppUpdates(manual: false)
            }
        }
        guard hasActiveWorkspace else { return }
        observedConversation?.prepareForForegroundResume(awayDuration: awayDuration)
        await recoverConnections(forceWatcherRestart: true, awayDuration: awayDuration)
        if isSignedIn {
            await syncPushRegistration(ensureSystemPermission: true)
        } else if isLanOnlyMode, pushEnabledByUser {
            onEnsureLocalNotificationPermission?()
        }
    }

    private func handleConnectivityRestored() async {
        guard hasActiveWorkspace, isAppInForeground else { return }
        await recoverConnections(forceWatcherRestart: true, awayDuration: 0)
    }

    private func recoverConnections(forceWatcherRestart: Bool = false, awayDuration: TimeInterval = 0) async {
        async let prunedDevicesTask = tunnels.checkAllConnections(timeout: .seconds(4))
        var controlAlive = true
        if isSignedIn {
            controlAlive = await control.checkConnection(timeout: .seconds(4))
        }
        let prunedDevices = await prunedDevicesTask

        if isSignedIn {
            if !controlAlive || !workspaceSyncService.isControlWatchActive || devicesError != nil {
                startWatchingDevices()
            }
            if !controlAlive || !prunedDevices.isEmpty {
                refreshSessionLists()
            }
            Task { await self.refreshCloudRelayedPeers() }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: forceWatcherRestart || !prunedDevices.isEmpty)
        refreshAllAccessibleDeviceProjects(force: forceWatcherRestart)
        if let conv = observedConversation {
            conv.handleConnectivityRecovery(
                deviceTunnelPruned: prunedDevices.contains(conv.deviceID),
                awayDuration: awayDuration
            )
        }
        connectivityEpoch &+= 1
    }

    /// Lightweight refresh triggered when the user opens the sidebar drawer on compact layouts.
    func refreshSidebarMetadataIfStale() {
        guard hasActiveWorkspace, isAppInForeground else { return }
        syncDeviceSessionWatchers()
        refreshAllAccessibleDeviceProjects(force: false)
    }

    private func refreshAllAccessibleDeviceProjects(force: Bool) {
        let now = Date()
        guard force || now.timeIntervalSince(lastSidebarProjectsRefreshAt) >= 15 else { return }
        lastSidebarProjectsRefreshAt = now
        for device in devices where isDeviceAccessible(device) {
            Task { await self.refreshDeviceProjects(deviceID: device.id) }
        }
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
        if let idx = devices.firstIndex(where: { $0.id == deviceID && $0.isShared }) {
            var updated = devices[idx]
            updated.color = localSharedDeviceColors[deviceID] ?? (remoteSharedDeviceColors[deviceID] ?? nil)
            if devices[idx] != updated {
                devices[idx] = updated
                let snapshot = devices
                Task { await self.cache?.saveDevices(snapshot) }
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
        currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
        localConfigService.scoped(prefix: "\(IOSConfigKeys.scopedPickerUsagePrefix)\(deviceID)", scope: appScope).clearScoped()
        devices.removeAll { $0.id == deviceID }
        await cache?.saveDevices(devices)
        if case .device(let activeID) = destination, activeID == deviceID {
            destination = .newSession()
        } else if case .conversation(let activeID, _) = destination, activeID == deviceID {
            destination = .newSession()
        }
        syncLiveActivity()
    }

    func notifyTrustStateChanged() {
        merger.localE2EEDevices = trust.pinnedDeviceIDs()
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
        if deviceAgents[deviceID] != agents {
            deviceAgents[deviceID] = agents
        }
        let supported = Set(agents.filter(\.usageSupported).map(\.agentID))
        if deviceUsageSupportedAgents[deviceID] != supported {
            deviceUsageSupportedAgents[deviceID] = supported
        }
        deviceAgentMetadataLoaded.insert(deviceID)
    }

    func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) {
        var set = deviceUsageSupportedAgents[deviceID] ?? []
        if supported {
            set.insert(agentID)
        } else {
            set.remove(agentID)
        }
        if deviceUsageSupportedAgents[deviceID] != set {
            deviceUsageSupportedAgents[deviceID] = set
        }
        deviceAgentMetadataLoaded.insert(deviceID)
    }

    func ensureAgentUsageCapabilities(deviceID: String) async {
        guard !deviceAgentMetadataLoaded.contains(deviceID),
              let dev = devices.first(where: { $0.id == deviceID }),
              isDeviceAccessible(dev)
        else { return }
        do {
            let resp = try await tunnels.withAgentsClient(for: deviceID) { client in
                try await client.list()
            }
            updateAgentUsageCapabilities(deviceID: deviceID, agents: resp.agents)
        } catch {
            // Leave unknown on transient errors; sheet stays clean without spurious usage section.
        }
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
        if cloudRelayedPeersByHost.removeValue(forKey: deviceID) != nil {
            await reconcileRelayedPeersAndSyncTunnels()
            rebuildUnifiedDevicesList()
        }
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
        do {
            let (sessions, _) = try await tunnels.withAAPSessions(for: deviceID) { sessionsClient in
                try await sessionsClient.getSessions(summaryOnly: true)
            }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            seedObservedSessionStates(items)
            await cache?.saveSessionSlice(slice, deviceID: deviceID)
            publishMergedSessionsFromMerger(syncLiveActivity: true)
        } catch {
            refreshSessionLists()
        }
    }

    func renameDevice(deviceID: String, name: String) async throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].name = trimmed
        }
        if let idx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
            cloudDevices[idx].name = trimmed
        }
        if var info = deviceInfos[deviceID] {
            info.deviceName = trimmed
            info.settings.deviceName = trimmed
            deviceInfos[deviceID] = info
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(deviceID: deviceID, name: trimmed) {
                replaceLanDirectRecordInMemory(updated)
            }
        }
        trust.updateDeviceNameHint(deviceID: deviceID, name: trimmed)
        syncLiveActivity()
        if !isLanDevice(deviceID) && isSignedIn {
            _ = try await control.renameDevice(deviceID: deviceID, name: trimmed)
        }
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            if let client = try? await tunnels.deviceClient(for: deviceID) {
                _ = try? await client.updateSettings(deviceName: trimmed)
            }
        }
        await cache?.saveDevices(devices)
    }

    func setDeviceColor(deviceID: String, color: String?) async throws {
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].color = color
        }
        if let idx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
            cloudDevices[idx].color = color
        }
        if var info = deviceInfos[deviceID] {
            info.deviceColor = color
            info.settings.deviceColor = color
            deviceInfos[deviceID] = info
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(deviceID: deviceID, color: color, updateColor: true) {
                replaceLanDirectRecordInMemory(updated)
            }
        }
        syncLiveActivity()
        if !isLanDevice(deviceID) && isSignedIn {
            _ = try await control.setDeviceColor(deviceID: deviceID, color: color)
        }
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            // Send explicit `"device_color": null` when clearing color (generated Encodable omits nil).
            _ = try? await tunnels.invokeWhitelistedUnary(
                deviceID: deviceID,
                service: "aa.v3.Device",
                method: "update_settings",
                payload: .object(["device_color": color.map(JSONValue.string) ?? .null])
            )
        }
        await cache?.saveDevices(devices)
    }

    func deleteDevice(deviceID: String) async throws {
        if isLanDirectDevice(deviceID) {
            await removeLanDirectDevice(deviceID: deviceID)
            return
        }
        try await control.deleteDevice(deviceID: deviceID)
        stopDeviceSessionWatcher(deviceID: deviceID)
        cloudDevices.removeAll { $0.id == deviceID }
        cloudRelayedPeersByHost.removeValue(forKey: deviceID)
        await reconcileRelayedPeersAndSyncTunnels()
        rebuildUnifiedDevicesList()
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
        projectsStore.clearDevice(deviceID)
        deviceProjects.removeValue(forKey: deviceID)
        deviceSortModes.removeValue(forKey: deviceID)
        deviceScratchRoots.removeValue(forKey: deviceID)
        deviceInfos.removeValue(forKey: deviceID)
        devicePairedClientsRevision.removeValue(forKey: deviceID)
        deviceUsageSupportedAgents.removeValue(forKey: deviceID)
        deviceAgents.removeValue(forKey: deviceID)
        deviceAgentMetadataLoaded.remove(deviceID)
        subscriptionUsageStore.invalidateDevice(deviceID)
        sessionNotificationTracker.removeDevice(deviceID)
        merger.removeDevice(deviceID)
        publishMergedSessionsFromMerger()
    }

    func refreshDeviceMetadata(deviceID: String) async {
        let boundAccount = accountScope
        let refreshToken = projectsStore.beginRefresh(deviceID: deviceID)
        do {
            let (info, projResp, agentsResp) = try await tunnels.withTunnel(for: deviceID) { pooled in
                let deviceClient = DeviceClient(pooled.rpc, instance: deviceID)
                let agentsClient = AgentsClient(pooled.rpc, instance: deviceID)
                async let infoTask = deviceClient.info()
                async let projectsTask = deviceClient.listProjects(includeArchived: true)
                async let agentsTask = agentsClient.list()
                return (try? await infoTask, try await projectsTask, try? await agentsTask)
            }
            guard !boundAccount.isDisposed, projectsStore.isCurrentDeviceLifecycle(refreshToken) else { return }
            if let info {
                let watchInfo = DeviceWatchEventDeviceInfo(
                    deviceID: info.deviceID,
                    deviceName: info.deviceName,
                    deviceColor: info.deviceColor,
                    platform: info.platform,
                    arch: info.arch,
                    hostname: info.hostname,
                    osRelease: info.osRelease,
                    nodeVersion: info.nodeVersion,
                    uptimeSeconds: info.uptimeSeconds,
                    maxRpcFileBytes: info.maxRpcFileBytes,
                    connectorVersion: info.connectorVersion,
                    mode: info.mode,
                    allowMcp: info.allowMcp,
                    allowLocalMcp: info.allowLocalMcp,
                    allowCloudMcp: info.allowCloudMcp,
                    scratchRoot: info.scratchRoot,
                    settings: info.settings,
                    lanEndpoints: info.lanEndpoints,
                    lanRelayEnabled: info.lanRelayEnabled
                )
                applyDeviceInfoUpdate(deviceID: deviceID, info: watchInfo, propagateAppearanceToDeviceList: true)
                if deviceSortModes[deviceID] == .manual {
                    Task { await self.refreshDeviceSessionsDirect(deviceID: deviceID) }
                }
            }
            if projectsStore.applyRefreshSnapshot(refreshToken, projects: projResp.projects) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            if let agentsResp {
                updateAgentUsageCapabilities(deviceID: deviceID, agents: agentsResp.agents)
            }
        } catch {
            // Keep existing metadata on transient offline state.
        }
    }

    func applyDeviceInfoUpdate(
        deviceID: String,
        info: DeviceWatchEventDeviceInfo,
        propagateAppearanceToDeviceList: Bool,
        fromSettingsUpdated: Bool = false
    ) {
        let prevRelayEnabled = deviceInfos[deviceID]?.lanRelayEnabled
        if deviceInfos[deviceID] != info {
            deviceInfos[deviceID] = info
        }
        if deviceScratchRoots[deviceID] != info.scratchRoot {
            deviceScratchRoots[deviceID] = info.scratchRoot
        }
        let parsedMode: SessionSortMode = (info.settings.sortMode == "manual") ? .manual : .recent
        if deviceSortModes[deviceID] != parsedMode {
            deviceSortModes[deviceID] = parsedMode
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(
                deviceID: deviceID,
                name: info.settings.deviceName ?? info.deviceName,
                color: info.deviceColor ?? info.settings.deviceColor,
                updateColor: true,
                endpoints: info.lanEndpoints
            ) {
                replaceLanDirectRecordInMemory(updated)
                Task { await self.tunnels.registerLanDirectDevice(updated) }
            }
            if fromSettingsUpdated || prevRelayEnabled != info.lanRelayEnabled {
                Task { await self.refreshLanJumpPeers(hostDeviceID: deviceID) }
            }
        } else if isSignedIn,
                  fromSettingsUpdated,
                  !isLanDevice(deviceID),
                  let host = cloudDevices.first(where: { $0.id == deviceID }),
                  !host.isShared {
            Task { await self.refreshCloudRelayedPeers(hostDeviceID: deviceID) }
        }
        guard propagateAppearanceToDeviceList else { return }
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            var updated = devices[idx]
            let explicitName = info.settings.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = (explicitName?.isEmpty == false ? explicitName : nil)
                ?? (!info.deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? info.deviceName : nil)
            if let resolvedName {
                updated.name = resolvedName
            }
            // Overwrite color unconditionally for owned devices (including `nil` when cleared),
            // while preserving any collaborator-local color override on shared devices.
            let remoteColor = info.deviceColor ?? info.settings.deviceColor
            if updated.isShared {
                remoteSharedDeviceColors[deviceID] = remoteColor
                updated.color = localSharedDeviceColors[deviceID] ?? remoteColor
            } else {
                updated.color = remoteColor
            }
            if devices[idx] != updated {
                devices[idx] = updated
                if let cloudIdx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
                    cloudDevices[cloudIdx] = updated
                }
                trust.updateDeviceNameHint(deviceID: deviceID, name: updated.name)
                if isSignedIn {
                    let snapshot = cloudDevices
                    Task { await self.cache?.saveDevices(snapshot) }
                }
                syncLiveActivity()
            }
        }
    }

    func refreshDevicesOnce() async {
        devicesError = nil
        if isSignedIn {
            startWatchingDevices()
            refreshSessionLists()
            Task { await self.refreshCloudRelayedPeers() }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: true)
        refreshAllAccessibleDeviceProjects(force: true)
    }
}
