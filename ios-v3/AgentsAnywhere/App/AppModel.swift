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
    let pipMonitor: PictureInPictureCoordinator
    let updateChecker: AppUpdateChecker
    @ObservationIgnored weak var observedConversation: ConversationModel?

    var cache: LocalCache?
    var merger = SessionMerger()
    private var devicesWatchTask: Task<Void, Never>?
    private var sessionsTask: Task<Void, Never>?
    private var deviceSessionWatchTasks: [String: Task<Void, Never>] = [:]
    private var deviceWatchTasks: [String: Task<Void, Never>] = [:]
    private var sessionCacheSaveTasks: [String: Task<Void, Never>] = [:]
    var lanProbeTasks: [String: Task<Void, Never>] = [:]
    private var updateScheduleTask: Task<Void, Never>?
    private var hasStartedUpdateChecks = false
    var isAppInForeground = true
    private var backgroundedAt: Date?
    private var lastSidebarProjectsRefreshAt: Date = .distantPast
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "dev.agentsanywhere.v3.network-monitor")
    private var lastNetworkSignature: String?
    private var reconnectDebounceTask: Task<Void, Never>?
    @ObservationIgnored private var interruptTracker = SessionInterruptTracker()
    @ObservationIgnored private var observedSessionStates: [String: String] = [:]
    @ObservationIgnored private var lastPublishedBadgeCount: Int?

    static let lanWorkbenchActiveKey = "aa.v3.lanWorkbenchActive"
    var hasResolvedAuth = false
    var isSignedIn = false
    var isLanWorkbenchActive: Bool = UserDefaults.standard.bool(forKey: "aa.v3.lanWorkbenchActive") {
        didSet {
            UserDefaults.standard.set(isLanWorkbenchActive, forKey: Self.lanWorkbenchActiveKey)
        }
    }
    var hasActiveWorkspace: Bool { isSignedIn || isLanWorkbenchActive }
    var isLanOnlyMode: Bool { !isSignedIn && isLanWorkbenchActive }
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
    var currentUser: UserView?
    var serverURLText: String = UserDefaults.standard.string(forKey: "aa.v3.serverURL") ?? ""
    var serverWebOrigin: String? = UserDefaults.standard.string(forKey: "aa.v3.webOrigin")

    /// Resolved Web Help Center URL (`/help`) for the connected backend (falls back to official cloud when signed out).
    var helpCenterURL: URL {
        HelpURLResolver.resolveHelpURL(webOrigin: serverWebOrigin, serverURL: serverURLText)
    }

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
    var appearance: AppAppearance = AppAppearance(
        rawValue: UserDefaults.standard.string(forKey: AppAppearance.storageKey) ?? "system"
    ) ?? .system {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: AppAppearance.storageKey)
            syncPictureInPicture()
        }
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
            if pipMonitorEnabled {
                syncPictureInPicture()
            }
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
        }
    }
    let subscriptionUsageStore = SubscriptionUsageStore()
    var showingSettings = false
    var showingAddDevice = false
    var showingUpdateSheet = false
    var updateState: AppUpdateState
    var installChannel: AppInstallChannel = .direct
    var pairingDeviceTarget: ListDevicesResponseDeviceRecord?
    var deviceSettingsTarget: DeviceSettingsRequest?
    /// Pending Device Share invite opened via Universal Link, custom URL scheme, or pasted link.
    /// Preserved across explicit account switch so re-authenticating immediately resumes acceptance.
    var pendingShareInvite: ShareInviteDeepLink?
    /// Collaborator-local color overrides for shared devices (never mutates remote owner settings).
    private static let localSharedDeviceColorsKey = "aa.v3.localSharedDeviceColors"
    var localSharedDeviceColors: [String: String] =
        UserDefaults.standard.dictionary(forKey: "aa.v3.localSharedDeviceColors") as? [String: String] ?? [:]
    @ObservationIgnored private var remoteSharedDeviceColors: [String: String?] = [:]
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
    var pushEnabledByUser: Bool = UserDefaults.standard.object(forKey: "aa.v3.pushEnabled") as? Bool ?? true {
        didSet {
            broadcastChromePrefs()
            syncUnreadBadgeCount()
        }
    }

    var chatFontSize: ChatFontSize = ChatFontSize(
        rawValue: UserDefaults.standard.string(forKey: ChatFontSize.storageKey) ?? "standard"
    ) ?? .standard {
        didSet {
            UserDefaults.standard.set(chatFontSize.rawValue, forKey: ChatFontSize.storageKey)
        }
    }

    var chatDetail: ChatStepDetail = ChatStepDetail(
        rawValue: UserDefaults.standard.string(forKey: ChatStepDetail.storageKey) ?? "normal"
    ) ?? .normal {
        didSet {
            UserDefaults.standard.set(chatDetail.rawValue, forKey: ChatStepDetail.storageKey)
            broadcastChromePrefs()
        }
    }

    /// Independent step detail level for Subagent tabs inside the workspace panel (defaults to `.verbose`,
    /// matching Web v3 PR #1102 `DEFAULT_SUBAGENT_DETAIL`).
    var subagentDetail: ChatStepDetail = ChatStepDetail(
        rawValue: UserDefaults.standard.string(forKey: ChatStepDetail.subagentStorageKey) ?? "verbose"
    ) ?? .verbose {
        didSet {
            UserDefaults.standard.set(subagentDetail.rawValue, forKey: ChatStepDetail.subagentStorageKey)
            broadcastChromePrefs()
        }
    }

    var sendWhileRunning: SendWhileRunningMode = SendWhileRunningMode(
        rawValue: UserDefaults.standard.string(forKey: SendWhileRunningMode.storageKey) ?? "queue"
    ) ?? .queue {
        didSet {
            UserDefaults.standard.set(sendWhileRunning.rawValue, forKey: SendWhileRunningMode.storageKey)
            broadcastChromePrefs()
        }
    }

    var newSessionComposerPlacement: NewSessionComposerPlacement = NewSessionComposerPlacement(
        rawValue: UserDefaults.standard.string(forKey: NewSessionComposerPlacement.storageKey) ?? NewSessionComposerPlacement.automatic.rawValue
    ) ?? .automatic {
        didSet {
            UserDefaults.standard.set(newSessionComposerPlacement.rawValue, forKey: NewSessionComposerPlacement.storageKey)
        }
    }

    var autoReorderSessionOnSend: Bool = UserDefaults.standard.object(forKey: "aa.v3.autoReorderSessionOnSend") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(autoReorderSessionOnSend, forKey: "aa.v3.autoReorderSessionOnSend")
            broadcastChromePrefs()
        }
    }

    var autoReorderProjectOnSend: Bool = UserDefaults.standard.object(forKey: "aa.v3.autoReorderProjectOnSend") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(autoReorderProjectOnSend, forKey: "aa.v3.autoReorderProjectOnSend")
            broadcastChromePrefs()
        }
    }

    var notifyOnlyWhenBackground: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnlyWhenBackground") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnlyWhenBackground, forKey: "aa.v3.notifyOnlyWhenBackground")
            broadcastChromePrefs()
        }
    }

    var notifySound: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifySound") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifySound, forKey: "aa.v3.notifySound")
            broadcastChromePrefs()
        }
    }

    var notifyOnApproval: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnApproval") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnApproval, forKey: "aa.v3.notifyOnApproval")
            broadcastChromePrefs()
        }
    }

    var notifyOnComplete: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnComplete") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnComplete, forKey: "aa.v3.notifyOnComplete")
            broadcastChromePrefs()
        }
    }

    var notifyOnError: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnError") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnError, forKey: "aa.v3.notifyOnError")
            broadcastChromePrefs()
        }
    }

    var notifySharedActivity: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifySharedActivity") as? Bool ?? false {
        didSet {
            UserDefaults.standard.set(notifySharedActivity, forKey: "aa.v3.notifySharedActivity")
            broadcastChromePrefs()
            syncUnreadBadgeCount()
            syncLiveActivity()
        }
    }
    var isSavingNotifySharedActivity = false

    var liveActivitiesEnabled: Bool = UserDefaults.standard.object(forKey: "aa.v3.liveActivitiesEnabled") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(liveActivitiesEnabled, forKey: "aa.v3.liveActivitiesEnabled")
            syncLiveActivity()
        }
    }

    var pipMonitorEnabled: Bool = UserDefaults.standard.object(forKey: "aa.v3.pipMonitorEnabled") as? Bool ?? false {
        didSet {
            UserDefaults.standard.set(pipMonitorEnabled, forKey: "aa.v3.pipMonitorEnabled")
            syncPictureInPicture()
        }
    }

    var pipAutoStartInBackground: Bool = UserDefaults.standard.object(forKey: "aa.v3.pipAutoStartInBackground") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(pipAutoStartInBackground, forKey: "aa.v3.pipAutoStartInBackground")
            syncPictureInPicture()
        }
    }

    /// True while either in foreground or explicitly kept alive by an active Picture-in-Picture monitor window.
    var isLiveExecutionAllowed: Bool {
        isAppInForeground || pipMonitor.isKeepAliveOrTransitioningInBackground
    }

    @ObservationIgnored var onChromePrefsChanged: (([String: JSONValue]) -> Void)?
    @ObservationIgnored var onPresentToast: ((_ message: String, _ tone: String, _ actionTitle: String?, _ onAction: (() -> Void)?) -> Void)?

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
            "notify_on_complete": .bool(notifyOnComplete),
            "notify_on_error": .bool(notifyOnError),
            "notify_shared_activity": .bool(notifySharedActivity),
        ]
    }

    private func broadcastChromePrefs() {
        onChromePrefsChanged?(chromePrefsPayload())
    }

    init(secrets: any SecretStore = KeychainStore()) {
        self.secrets = secrets
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let lanStore = LanDeviceStore(store: secrets)
        let lanPairing = LanPairingCoordinator(identity: identity, trust: trust, lanStore: lanStore)
        let auth = AuthSession(store: secrets, identity: identity)
        let control = ControlPlaneClient(auth: auth)
        let tunnels = DeviceTunnelPool(issuer: control, trust: trust, identity: identity)
        let pairing = SASPairingCoordinator(relay: control, identity: identity, trust: trust)
        let push = PushCoordinator(
            registrar: AuthSessionPushRegistrar(auth: auth),
            fallbackRoute: .disabled,
            deviceLabel: UIDevice.current.name
        )
        let liveActivity = LiveActivityCoordinator(auth: auth)
        let pipMonitor = PictureInPictureCoordinator()
        let currentVersion = Self.currentAppVersion
        let updatePrefs = UserDefaultsAppUpdatePreferencesStore()
        let updateChecker = AppUpdateChecker(currentVersion: currentVersion, preferences: updatePrefs)
        let initialAllowPrerelease = updatePrefs.loadAllowPrerelease() ?? UpdateVersion.isPrerelease(currentVersion)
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

        self.identity = identity
        self.trust = trust
        self.lanStore = lanStore
        self.lanPairing = lanPairing
        self.auth = auth
        self.control = control
        self.tunnels = tunnels
        self.pairing = pairing
        self.push = push
        self.liveActivity = liveActivity
        self.pipMonitor = pipMonitor
        self.updateChecker = updateChecker
        self.updateState = initialUpdateState
        let weakBox = WeakAppModelBox(self)
        pipMonitor.onRestoreTarget = { target in
            guard let model = weakBox.value else { return }
            if let target {
                model.destination = .conversation(deviceID: target.deviceID, sessionID: target.sessionID)
            }
        }
        pipMonitor.onKeepAliveStateChanged = { keepAlive in
            guard let model = weakBox.value else { return }
            if keepAlive {
                if model.hasActiveWorkspace {
                    model.syncDeviceSessionWatchers()
                }
            } else if !model.isAppInForeground {
                model.stopAllDeviceSessionWatchers()
            }
        }
        pipMonitor.onErrorToast = { message in
            weakBox.value?.showToast(message, tone: "info")
        }
        pipMonitor.configure(
            enabled: pipMonitorEnabled,
            autoStartInBackground: pipAutoStartInBackground,
            colorScheme: resolvedPiPColorScheme
        )
        Task { [tunnels] in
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
        updateScheduleTask?.cancel()
        updateScheduleTask = Task { @MainActor [weak self] in
            guard let self else { return }
            self.installChannel = await AppInstallChannel.detectCurrentApp()
            // Delay the initial silent check so cold launch stays focused on auth and first render.
            try? await Task.sleep(for: .seconds(AppUpdateChecker.defaultStartupDelaySeconds))
            guard !Task.isCancelled else { return }
            if self.isAppInForeground {
                await self.checkForAppUpdates(manual: false)
            }
            // Wall-clock-verified 4-hour periodic loop (re-arms if monotonic sleep wakes early).
            while !Task.isCancelled {
                let remaining = await self.updateChecker.secondsUntilNextPeriodicCheck()
                let sleepSeconds = max(remaining, 60)
                try? await Task.sleep(for: .seconds(sleepSeconds))
                guard !Task.isCancelled else { return }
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
        updateState = next
    }

    func setAllowPrereleaseUpdates(_ allow: Bool) async {
        let next = await updateChecker.setAllowPrerelease(allow)
        updateState = next
        if next.status == .idle {
            await checkForAppUpdates(manual: false)
        }
    }

    func ignoreLatestAppUpdate() async {
        guard let version = updateState.latestRelease?.version else { return }
        #if DEBUG
        debugPinnedUpdatePreview = false
        #endif
        let next = await updateChecker.ignoreVersion(version)
        updateState = next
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
        let sampleHTML = """
        <h2>Agents Anywhere v\(version)</h2>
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
            title: "Agents Anywhere \(tag)",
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
                self.reconnectDebounceTask?.cancel()
                self.reconnectDebounceTask = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    guard !Task.isCancelled, let self else { return }
                    await self.handleConnectivityRestored()
                }
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

    func bootstrap() async {
        defer { hasResolvedAuth = true }
        startAppUpdateChecksIfNeeded()
        #if DEBUG
        if await DebugLaunch.apply(to: self) {
            return
        }
        #endif
        let signedIn = await auth.isSignedIn
        self.currentUser = await auth.user
        if let url = await auth.serverURL {
            self.serverURLText = url.absoluteString
        }
        self.isSignedIn = signedIn
        if signedIn {
            self.isLanWorkbenchActive = false
            self.hasResolvedAuth = true
            await tunnels.setClientUserName(currentUser?.displayName)
            await startConnectedSession()
            #if DEBUG
            DebugLaunch.applyPostAuthOptions(to: self)
            #endif
        } else if isLanWorkbenchActive {
            await hydratePersistedLanDevices()
            if lanDirectDevices.isEmpty {
                self.isLanWorkbenchActive = false
                self.hasResolvedAuth = true
            } else {
                self.hasResolvedAuth = true
                await startLanOnlySession()
                #if DEBUG
                DebugLaunch.applyPostAuthOptions(to: self)
                #endif
            }
        } else {
            self.hasResolvedAuth = true
        }
    }

    func signInLocal(
        serverURL: String,
        email: String,
        password: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.signInLocal(serverURL: serverURL, email: email, password: password)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.registerLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken
        )
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeOAuth(
        serverURL: String,
        code: String,
        redirectURI: String,
        state: String,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    func completeTokenLogin(
        serverURL: String,
        response: AuthTokenResponse,
        webOrigin: String? = nil,
        activateImmediately: Bool = true
    ) async throws {
        let user = try await auth.completeTokenLogin(serverURL: serverURL, response: response)
        try await finalizeAuthenticatedLogin(
            serverURL: serverURL,
            webOrigin: webOrigin,
            user: user,
            activateImmediately: activateImmediately
        )
    }

    /// Transitions from the pre-sign-in `AuthResultView` ("登录成功") into the live signed-in workspace shell.
    func enterSignedInWorkspace() async {
        guard currentUser != nil else { return }
        if !isSignedIn {
            isSignedIn = true
            destination = .newSession()
            await startConnectedSession()
        }
    }

    private func finalizeAuthenticatedLogin(
        serverURL: String,
        webOrigin: String? = nil,
        user: UserView,
        activateImmediately: Bool
    ) async throws {
        UserDefaults.standard.set(serverURL, forKey: "aa.v3.serverURL")
        self.serverURLText = serverURL
        let trimmedWebOrigin = webOrigin?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedWebOrigin, !trimmedWebOrigin.isEmpty {
            UserDefaults.standard.set(trimmedWebOrigin, forKey: "aa.v3.webOrigin")
            self.serverWebOrigin = trimmedWebOrigin
        } else {
            UserDefaults.standard.removeObject(forKey: "aa.v3.webOrigin")
            self.serverWebOrigin = nil
        }
        self.currentUser = user
        await tunnels.setClientUserName(user.displayName)
        if activateImmediately {
            self.isSignedIn = true
            self.destination = .newSession()
            await startConnectedSession()
        }
    }

    // MARK: - Mobile QR Login Flow

    func requestMobileQRLogin(payload: MobileLoginPayload) async throws -> String {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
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
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
        return try await client.mobileLoginStatus(loginToken: payload.loginToken, requestSecret: requestSecret)
    }

    func exchangeMobileQRLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Bool = false
    ) async throws {
        let client = try ControlHTTPClient(serverURLString: payload.serverURL)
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

    func prependSession(_ session: AAPSession, deviceID: String, previewTitle: String? = nil) {
        let item = MergedSessionItem(aapSession: session, deviceID: deviceID)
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

    func signOut() async {
        devicesWatchTask?.cancel()
        devicesWatchTask = nil
        sessionsTask?.cancel()
        sessionsTask = nil
        stopAllDeviceSessionWatchers()
        for task in sessionCacheSaveTasks.values { task.cancel() }
        sessionCacheSaveTasks.removeAll()
        if let cid = try? await auth.clientID() {
            await push.unregister(clientID: cid)
        }
        liveActivity.endAll()
        pipMonitor.teardownForWorkspaceExit()
        await tunnels.setClientUserName(nil)
        await tunnels.closeAll()
        await control.close()
        await auth.signOut()
        self.isSignedIn = false
        self.isLanWorkbenchActive = false
        self.currentUser = nil
        self.serverWebOrigin = nil
        UserDefaults.standard.removeObject(forKey: "aa.v3.webOrigin")
        self.cloudDevices = []
        self.cloudRelayedPeersByHost = [:]
        self.lanDirectPresence = [:]
        self.lanDirectStatus = [:]
        self.lanRelayedPeersByHost = [:]
        self.lanRelayedPeers = [:]
        self.devices = []
        self.remoteSharedDeviceColors = [:]
        self.merger = SessionMerger()
        self.mergedSessions = []
        self.deviceProjects = [:]
        self.deviceSortModes = [:]
        self.deviceScratchRoots = [:]
        self.deviceInfos = [:]
        self.devicePairedClientsRevision = [:]
        self.deviceUsageSupportedAgents = [:]
        self.deviceAgents = [:]
        self.revokedRepairPrompt = nil
        self.normalModeFallbackPromptDeviceID = nil
        self.dismissedNormalFallbackDeviceIDs = []
        self.trustRevision &+= 1
        self.deviceAgentMetadataLoaded = []
        self.subscriptionUsageStore.clearAll()
        self.interruptTracker.removeAll()
        self.observedSessionStates.removeAll()
        self.lastPublishedBadgeCount = nil
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(0) }
        self.destination = .newSession()
        self.devicesLoaded = false
        self.devicesError = nil
    }

    func handleDidEnterBackground() {
        isAppInForeground = false
        backgroundedAt = Date()
        pipMonitor.handleAppForegroundChanged(false)
        if !isLiveExecutionAllowed {
            stopAllDeviceSessionWatchers()
        }
    }

    func handleForegroundWake() async {
        isAppInForeground = true
        pipMonitor.handleAppForegroundChanged(true)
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
        await recoverConnections(
            forceWatcherRestart: !pipMonitor.shouldKeepBackgroundWatchersAlive,
            awayDuration: awayDuration
        )
        if isSignedIn {
            await syncPushRegistration()
        }
        syncPictureInPicture()
    }

    private func handleConnectivityRestored() async {
        guard hasActiveWorkspace, isLiveExecutionAllowed else { return }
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
            if !controlAlive || devicesWatchTask == nil || devicesError != nil {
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

    func handleAPNsDeviceToken(_ tokenData: Data) async {
        await push.setAPNsDeviceToken(tokenData)
        await syncPushRegistration()
    }

    func handleJPushRegistrationID(_ registrationID: String) async {
        await push.setJPushRegistrationID(registrationID)
        await syncPushRegistration()
    }

    func setPushEnabled(_ enabled: Bool) async {
        pushEnabledByUser = enabled
        UserDefaults.standard.set(enabled, forKey: "aa.v3.pushEnabled")
        await syncPushRegistration()
    }

    func syncPushRegistration() async {
        guard isSignedIn, let cid = try? await auth.clientID() else { return }
        pushState = await push.syncRegistration(clientID: cid, enabledByUser: pushEnabledByUser)
    }

    /// Hydrates synced shared/collaborator notification preference (`GET /push/preferences`).
    /// Silently preserves the local preference when talking to older servers (404/405) or offline.
    func hydratePushPreferences() async {
        guard isSignedIn else { return }
        if let remote = try? await auth.fetchPushPreferences() {
            if notifySharedActivity != remote.notifySharedActivity {
                notifySharedActivity = remote.notifySharedActivity
            }
        }
    }

    /// Optimistically toggles shared/collaborator notifications and syncs `PUT /push/preferences`.
    /// Silently degrades to local-only persistence on older servers (404/405), and rolls back on real errors.
    func setNotifySharedActivity(_ enabled: Bool) async {
        let previous = notifySharedActivity
        notifySharedActivity = enabled
        guard isSignedIn else { return }
        isSavingNotifySharedActivity = true
        defer { isSavingNotifySharedActivity = false }
        do {
            if let remote = try await auth.updatePushPreferences(notifySharedActivity: enabled) {
                if notifySharedActivity != remote.notifySharedActivity {
                    notifySharedActivity = remote.notifySharedActivity
                }
            }
        } catch {
            notifySharedActivity = previous
            showToast("无法同步共享通知偏好，请检查网络后重试", tone: "error")
        }
    }

    func markSessionInterrupted(deviceID: String, sessionID: String) {
        interruptTracker.markInterrupted(deviceID: deviceID, sessionID: sessionID)
    }

    func clearSessionInterrupted(deviceID: String, sessionID: String) {
        interruptTracker.clear(deviceID: deviceID, sessionID: sessionID)
    }

    func syncUnreadBadgeCount() {
        let sharedDeviceIDs = Set(devices.filter(\.isShared).map(\.id))
        let count = SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: mergedSessions,
            sharedDeviceIDs: sharedDeviceIDs,
            currentUserID: currentUser?.id,
            notifyEnabled: isSignedIn && pushEnabledByUser,
            notifySharedActivity: notifySharedActivity
        )
        guard lastPublishedBadgeCount != count else { return }
        lastPublishedBadgeCount = count
        Task {
            try? await UNUserNotificationCenter.current().setBadgeCount(count)
        }
    }

    private func seedObservedSessionStates(_ sessions: [MergedSessionItem]) {
        for session in sessions {
            observedSessionStates[session.compositeKey] = session.state
        }
    }

    private func evaluateLiveSessionNotification(deviceID: String, session: MergedSessionItem) {
        let key = session.compositeKey
        let previousState = observedSessionStates[key]
        observedSessionStates[key] = session.state
        guard let kind = SessionNotificationPolicy.detectTransition(
            previousState: previousState,
            nextState: session.state
        ) else {
            return
        }

        let locallyInterrupted = (kind == .complete || kind == .error)
            ? interruptTracker.consumeIfRecent(deviceID: deviceID, sessionID: session.sessionID)
            : false
        if SessionNotificationPolicy.shouldSuppressManualInterrupt(
            kind: kind,
            locallyInterrupted: locallyInterrupted,
            lastInterruptedAt: session.lastInterruptedAt
        ) {
            return
        }

        let dev = devices.first(where: { $0.id == deviceID })
        let isSharedActivity = SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: dev?.isShared == true,
            lastActorRole: session.lastActorRole,
            lastActorUserID: session.lastActorUserID,
            currentUserID: currentUser?.id
        )
        let isViewingTarget: Bool
        if case .conversation(let activeDeviceID, let activeSessionID) = destination {
            isViewingTarget = activeDeviceID == deviceID && activeSessionID == session.sessionID
        } else {
            isViewingTarget = false
        }
        let prefs = SessionNotificationPreferences(
            enabled: pushEnabledByUser,
            onApproval: notifyOnApproval,
            onComplete: notifyOnComplete,
            onError: notifyOnError,
            notifySharedActivity: notifySharedActivity,
            onlyWhenBackground: notifyOnlyWhenBackground
        )
        guard SessionNotificationPolicy.shouldDeliver(
            kind: kind,
            prefs: prefs,
            isSharedActivity: isSharedActivity,
            isAppForeground: isAppInForeground,
            isViewingTarget: isViewingTarget
        ) else {
            return
        }

        let encrypted = dev?.modeHint == "encrypted"
        let deviceName = resolveDeviceDisplayName(deviceID: deviceID)
        let agentDisplay = SessionAgentIcon.displayName(for: session.agent)
        let resolvedColor = DevicePalette.resolve(deviceID: deviceID, customColorID: dev?.color).id
        let title: String
        switch kind {
        case .approval: title = "等待审批"
        case .complete: title = "回复已完成"
        case .error: title = "运行出错"
        }
        let sessionLabel = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = sessionLabel.isEmpty
            ? "\(agentDisplay) · \(deviceName)"
            : "\(sessionLabel) · \(deviceName)"
        let soundEnabled = notifySound
        Task {
            try? await LocalNotificationDispatcher.postSessionAlert(
                title: title,
                body: body,
                deviceID: deviceID,
                sessionID: encrypted ? nil : session.sessionID,
                eventType: kind.pushEventType,
                encryptedDevice: encrypted,
                agentID: encrypted ? nil : session.agent,
                deviceColor: resolvedColor,
                soundEnabled: soundEnabled,
                forceForegroundBanner: true
            )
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

    private func applyingLocalSharedColor(_ device: ListDevicesResponseDeviceRecord) -> ListDevicesResponseDeviceRecord {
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
        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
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
        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
        devices.removeAll { $0.id == deviceID }
        await cache?.saveDevices(devices)
        if case .device(let activeID) = destination, activeID == deviceID {
            destination = .newSession()
        } else if case .conversation(let activeID, _) = destination, activeID == deviceID {
            destination = .newSession()
        }
        syncLiveActivity()
    }

    func syncLiveActivity() {
        guard hasActiveWorkspace else { return }
        liveActivity.sync(
            enabled: liveActivitiesEnabled,
            devices: devices,
            mergedSessions: mergedSessions,
            currentDestination: destination,
            observedConversation: observedConversation,
            notifySharedActivity: notifySharedActivity,
            currentUserID: currentUser?.id
        )
        syncPictureInPicture()
    }

    var resolvedPiPColorScheme: PiPCardColorScheme {
        switch appearance {
        case .dark:
            return .dark
        case .light:
            return .light
        case .system:
            let style = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first(where: { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive })?
                .traitCollection.userInterfaceStyle
                ?? UITraitCollection.current.userInterfaceStyle
            return style == .light ? .light : .dark
        }
    }

    func syncPictureInPicture() {
        let scheme = resolvedPiPColorScheme
        guard hasActiveWorkspace else {
            pipMonitor.configure(enabled: false, autoStartInBackground: pipAutoStartInBackground, colorScheme: scheme)
            return
        }
        pipMonitor.configure(
            enabled: pipMonitorEnabled,
            autoStartInBackground: pipAutoStartInBackground,
            colorScheme: scheme
        )
        guard pipMonitorEnabled else { return }

        let descriptors = devices.map { dev in
            PiPDeviceDescriptor(
                id: dev.id,
                name: resolveDeviceDisplayName(deviceID: dev.id),
                colorID: dev.color,
                isOnline: dev.presence == "online",
                isEncrypted: dev.modeHint == "encrypted",
                isShared: dev.isShared
            )
        }
        let observedInput: PiPObservedConversationInput? = observedConversation.map { conv in
            let agentID = conv.session?.agent.id
            let agentLabel = agentID.map {
                SessionAgentIcon.displayName(for: $0, fallback: conv.session?.agent.title)
            } ?? "Agent"
            let status: String
            if conv.isWaitingInteraction {
                status = "waiting_approval"
            } else if conv.isStreaming {
                status = "running"
            } else {
                status = "idle"
            }
            return PiPObservedConversationInput(
                deviceID: conv.deviceID,
                sessionID: conv.sessionID,
                title: conv.session?.title ?? "",
                agentID: agentID,
                agentLabel: agentLabel,
                status: status,
                hasPendingApproval: conv.isWaitingInteraction,
                updatedAtEpoch: Date().timeIntervalSince1970
            )
        }
        let snapshot = PiPMonitorSnapshotBuilder.build(
            devices: descriptors,
            sessions: mergedSessions,
            observedConversation: observedInput,
            notifySharedActivity: notifySharedActivity,
            currentUserID: currentUser?.id,
            isLanOnlyMode: isLanOnlyMode,
            agentDisplayName: { SessionAgentIcon.displayName(for: $0) }
        )
        pipMonitor.updateSnapshot(snapshot, colorScheme: scheme)
    }

    func togglePictureInPicture() {
        syncPictureInPicture()
        pipMonitor.togglePictureInPicture()
    }

    func notifyTrustStateChanged() {
        merger.localE2EEDevices = trust.pinnedDeviceIDs()
        trustRevision &+= 1
    }

    func lockBadge(for device: ListDevicesResponseDeviceRecord) -> LockBadge {
        _ = trustRevision
        return trust.lockBadge(for: device.id, modeHint: device.modeHint)
    }

    func isDevicePaired(_ deviceID: String) -> Bool {
        _ = trustRevision
        _ = lanRevision
        if isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID) {
            return true
        }
        return trust.record(for: deviceID)?.requireE2EE == true
    }

    func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return true }
        #endif
        return device.modeHint == "normal" && isDevicePaired(device.id)
    }

    /// All devices currently advertising `normal` mode while this app still holds a pinned E2EE key.
    var normalModeDowngradeDevices: [ListDevicesResponseDeviceRecord] {
        _ = trustRevision
        return devices.filter {
            #if DEBUG
            if debugDowngradedDeviceID == $0.id { return true }
            #endif
            return $0.modeHint == "normal" && trust.record(for: $0.id)?.requireE2EE == true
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
        if isLanRelayedDevice(device.id) {
            guard let meta = lanRelayedPeers[device.id] else { return false }
            let hostAccessible = isRelayHostAccessible(meta: meta)
            return hostAccessible && device.presence == "online"
        }
        if isLanDirectDevice(device.id) {
            return device.presence == "online" && isDevicePaired(device.id)
        }
        return device.presence == "online" && !isDeviceDowngraded(device) && (device.modeHint != "encrypted" || isDevicePaired(device.id))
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

    func ensureProjectID(deviceID: String, cwd: String, name: String) async throws -> String {
        if let existing = deviceProjects[deviceID]?.first(where: { !$0.archived && SidebarTree.projectCwdOf($0.cwd) == SidebarTree.projectCwdOf(cwd) }) {
            return existing.id
        }
        let created = try await createProject(deviceID: deviceID, cwd: cwd, name: name)
        return created.id
    }

    func reorderProject(
        _ project: ResolvedSidebarProject,
        within list: [ResolvedSidebarProject],
        toIndex: Int
    ) async throws {
        let samePartition = list.filter { $0.deviceID == project.deviceID && $0.pinned == project.pinned }
        guard let fromIndex = samePartition.firstIndex(where: { $0.id == project.id }),
              toIndex >= 0, toIndex < samePartition.count, fromIndex != toIndex
        else { return }

        let targetID = try await ensureProjectID(deviceID: project.deviceID, cwd: project.cwd, name: project.name)
        var without = samePartition
        without.remove(at: fromIndex)
        let insertAt = min(toIndex, without.count)
        let prevProj = insertAt > 0 ? without[insertAt - 1] : nil
        let nextProj = insertAt < without.count ? without[insertAt] : nil
        let prevID: String? = if let prevProj {
            try await ensureProjectID(deviceID: prevProj.deviceID, cwd: prevProj.cwd, name: prevProj.name)
        } else { nil }
        let nextID: String? = if let nextProj {
            try await ensureProjectID(deviceID: nextProj.deviceID, cwd: nextProj.cwd, name: nextProj.name)
        } else { nil }

        let devID = project.deviceID
        let shouldSetManual = !project.pinned && deviceSortModes[devID] != .manual
        try await tunnels.withDeviceClient(for: devID) { client in
            _ = try await client.reorderProject(id: targetID, prevID: prevID, nextID: nextID)
            if shouldSetManual {
                _ = try? await client.updateSettings(sortMode: "manual")
            }
        }
        if shouldSetManual {
            deviceSortModes[devID] = .manual
        }
        await refreshDeviceProjects(deviceID: devID)
    }

    func reorderSession(
        _ session: MergedSessionItem,
        within list: [MergedSessionItem],
        toIndex: Int
    ) async throws {
        let samePartition = list.filter { $0.deviceID == session.deviceID && $0.pinned == session.pinned }
        guard let fromIndex = samePartition.firstIndex(where: { $0.id == session.id }),
              toIndex >= 0, toIndex < samePartition.count, fromIndex != toIndex
        else { return }

        var without = samePartition
        without.remove(at: fromIndex)
        let insertAt = min(toIndex, without.count)
        let prevID = insertAt > 0 ? without[insertAt - 1].id : nil
        let nextID = insertAt < without.count ? without[insertAt].id : nil

        let devID = session.deviceID
        let sessID = session.id
        let shouldSetManual = !session.pinned && deviceSortModes[devID] != .manual
        try await tunnels.withDeviceClient(for: devID) { client in
            _ = try await client.reorderSession(sessionID: sessID, prevID: prevID, nextID: nextID)
            if shouldSetManual {
                _ = try? await client.updateSettings(sortMode: "manual")
            }
        }
        if shouldSetManual {
            deviceSortModes[devID] = .manual
        }
        await refreshDeviceSessionsDirect(deviceID: devID)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        deviceSortModes[deviceID] = mode
        let rawMode = mode.rawValue
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateSettings(sortMode: rawMode)
            }
            await refreshDeviceProjects(deviceID: deviceID)
            if mode == .manual {
                await refreshDeviceSessionsDirect(deviceID: deviceID)
            }
        } catch {
            // Keep optimistic state if offline.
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
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
                syncLiveActivity()
            }
        } catch {
            refreshSessionLists()
        }
    }

    func toggleSessionPinned(_ item: MergedSessionItem) async {
        let next = !item.pinned
        if let idx = mergedSessions.firstIndex(where: { $0.compositeKey == item.compositeKey }) {
            mergedSessions[idx].pinned = next
        }
        do {
            let sessID = item.sessionID
            _ = try await tunnels.withDeviceClient(for: item.deviceID) { client in
                try await client.setSessionPinned(sessionID: sessID, pinned: next)
            }
            refreshSessionLists()
        } catch {
            if let idx = mergedSessions.firstIndex(where: { $0.compositeKey == item.compositeKey }) {
                mergedSessions[idx].pinned = item.pinned
            }
        }
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        if let idx = mergedSessions.firstIndex(where: { $0.deviceID == deviceID && $0.id == sessionID }),
           mergedSessions[idx].unread {
            mergedSessions[idx].unread = false
            do {
                let client = try await tunnels.deviceClient(for: deviceID)
                _ = try await client.markSessionRead(sessionID: sessionID, unread: false)
            } catch {
                // Non-fatal if device is temporarily offline.
            }
        }
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = mergedSessions.firstIndex(where: { $0.deviceID == deviceID && $0.id == sessionID }) {
            mergedSessions[idx].title = trimmed
        }
        _ = try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.renameSession(sessionID: sessionID, title: trimmed, alsoAgent: true)
        }
        refreshSessionLists()
    }

    func hideProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String
    ) async throws -> String {
        let pid: String
        if let projectID {
            pid = projectID
        } else {
            pid = try await ensureProjectID(deviceID: deviceID, cwd: cwd, name: name)
        }
        let previous = deviceProjects[deviceID]
        if var list = deviceProjects[deviceID], let idx = list.firstIndex(where: { $0.id == pid }) {
            list[idx].archived = true
            list[idx].pinned = false
            deviceProjects[deviceID] = list
        }
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateProject(id: pid, pinned: false, archived: true)
            }
            await refreshDeviceProjects(deviceID: deviceID)
            return pid
        } catch {
            if let previous { deviceProjects[deviceID] = previous }
            throw error
        }
    }

    func unhideProject(deviceID: String, projectID: String) async throws {
        let previous = deviceProjects[deviceID]
        if var list = deviceProjects[deviceID], let idx = list.firstIndex(where: { $0.id == projectID }) {
            list[idx].archived = false
            deviceProjects[deviceID] = list
        }
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateProject(id: projectID, archived: false)
            }
            await refreshDeviceProjects(deviceID: deviceID)
        } catch {
            if let previous { deviceProjects[deviceID] = previous }
            throw error
        }
    }

    /// Unified conversation Hide / Restore matching `web-v3` (`setDeviceSessionHidden`):
    /// - Hiding unpins (if pinned) and marks `archived = true` (leaving local history intact).
    /// - Restoring marks `archived = false` and automatically restores a hidden parent project if present.
    @discardableResult
    func setSessionHidden(
        deviceID: String,
        sessionID: String,
        hidden: Bool,
        unpin: Bool? = nil
    ) async throws -> ProjectsListResponseProjectRecord? {
        let existing = mergedSessions.first(where: { $0.deviceID == deviceID && $0.id == sessionID })
        let shouldUnpin = hidden && (unpin ?? existing?.pinned ?? false)
        let prevArchived = existing?.archived ?? false
        let prevPinned = existing?.pinned ?? false

        merger.patchSessionMeta(
            deviceID: deviceID,
            sessionID: sessionID,
            archived: hidden,
            pinned: hidden ? false : nil
        )
        mergedSessions = merger.mergedSessions(sortMode: sortMode)

        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                if shouldUnpin {
                    _ = try? await client.setSessionPinned(sessionID: sessionID, pinned: false)
                }
                return try await client.setSessionArchived(sessionID: sessionID, archived: hidden, alsoAgent: false)
            }

            var restoredParent: ProjectsListResponseProjectRecord?
            if !hidden, let existing {
                let records = (deviceProjects[deviceID] ?? []).map(SidebarProjectInput.init(record:))
                if let hiddenParent = SidebarTree.findHiddenParentProject(
                    deviceID: deviceID,
                    session: existing,
                    records: records,
                    deviceScratchRoot: deviceScratchRoots[deviceID]
                ) {
                    let parentBefore = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id })
                    try await unhideProject(deviceID: deviceID, projectID: hiddenParent.id)
                    restoredParent = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id }) ?? parentBefore
                }
            }

            if hidden, destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
                destination = .newSession(deviceID: deviceID)
            }
            await refreshDeviceSessionsDirect(deviceID: deviceID)
            return restoredParent
        } catch {
            merger.patchSessionMeta(
                deviceID: deviceID,
                sessionID: sessionID,
                archived: prevArchived,
                pinned: prevPinned
            )
            mergedSessions = merger.mergedSessions(sortMode: sortMode)
            throw error
        }
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        let sessions = try await tunnels.aapSessions(for: deviceID)
        try await sessions.delete(sessionID: sessionID)
        mergedSessions.removeAll { $0.deviceID == deviceID && $0.id == sessionID }
        if destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
            destination = .newSession(deviceID: deviceID)
        }
        refreshSessionLists()
    }

    func createProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord {
        let created = try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.ensureProject(cwd: cwd, name: name)
        }
        await refreshDeviceProjects(deviceID: deviceID)
        return created
    }

    func updateProject(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil
    ) async throws {
        _ = try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.updateProject(id: projectID, name: name, pinned: pinned, archived: archived)
        }
        await refreshDeviceProjects(deviceID: deviceID)
    }

    func deleteProject(deviceID: String, projectID: String) async throws {
        _ = try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.deleteProject(id: projectID)
        }
        await refreshDeviceProjects(deviceID: deviceID)
    }

    func markAllSessionsRead(deviceID: String? = nil) async {
        let unreadItems = visibleMergedSessions.filter { item in
            item.unread && (deviceID == nil || item.deviceID == deviceID)
        }
        for item in unreadItems {
            await markSessionRead(deviceID: item.deviceID, sessionID: item.sessionID)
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
        if case .device(let currentID) = destination, currentID == deviceID {
            destination = .newSession()
        }
        await cache?.saveDevices(cloudDevices)
        syncLiveActivity()
    }

    func clearCachedDeviceState(deviceID: String) {
        deviceProjects.removeValue(forKey: deviceID)
        deviceSortModes.removeValue(forKey: deviceID)
        deviceScratchRoots.removeValue(forKey: deviceID)
        deviceInfos.removeValue(forKey: deviceID)
        devicePairedClientsRevision.removeValue(forKey: deviceID)
        deviceUsageSupportedAgents.removeValue(forKey: deviceID)
        deviceAgents.removeValue(forKey: deviceID)
        deviceAgentMetadataLoaded.remove(deviceID)
        subscriptionUsageStore.invalidateDevice(deviceID)
        merger.removeDevice(deviceID)
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
        }
    }

    func refreshDeviceProjects(deviceID: String) async {
        do {
            let resp = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.listProjects(includeArchived: true)
            }
            if deviceProjects[deviceID] != resp.projects {
                deviceProjects[deviceID] = resp.projects
            }
        } catch {
            // Keep existing project list on transient offline state.
        }
    }

    func refreshDeviceMetadata(deviceID: String) async {
        do {
            let (info, projResp, agentsResp) = try await tunnels.withTunnel(for: deviceID) { pooled in
                let deviceClient = DeviceClient(pooled.rpc, instance: deviceID)
                let agentsClient = AgentsClient(pooled.rpc, instance: deviceID)
                async let infoTask = deviceClient.info()
                async let projectsTask = deviceClient.listProjects(includeArchived: true)
                async let agentsTask = agentsClient.list()
                return (try? await infoTask, try await projectsTask, try? await agentsTask)
            }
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
            if deviceProjects[deviceID] != projResp.projects {
                deviceProjects[deviceID] = projResp.projects
            }
            if let agentsResp {
                updateAgentUsageCapabilities(deviceID: deviceID, agents: agentsResp.agents)
            }
        } catch {
            // Keep existing metadata on transient offline state.
        }
    }

    private func applyDeviceInfoUpdate(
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

    // MARK: - Live Streams & Offline Hydration

    private func startConnectedSession() async {
        await tunnels.setClientUserName(currentUser?.displayName)
        Task { [weak self] in
            guard let self else { return }
            if let fresh = try? await self.auth.refreshCurrentUser(force: false) {
                self.currentUser = fresh
                await self.tunnels.setClientUserName(fresh.displayName)
            }
        }
        if let uid = currentUser?.id {
            let localCache = LocalCache.forAccount(uid)
            self.cache = localCache
            let cacheDirectory = await localCache.directory
            self.subscriptionUsageStore.attachPersistence(
                FileSubscriptionUsagePersistence(directory: cacheDirectory)
            )
            Task(priority: .utility) {
                await localCache.clearConversationSnapshots()
            }
            let cachedDevices = await localCache.devices().map { applyingLocalSharedColor($0) }
            if !cachedDevices.isEmpty {
                self.cloudDevices = cachedDevices.filter { !isLanDevice($0.id) }
                self.rebuildUnifiedDevicesList()
                let slices = await localCache.allSessionSlices(deviceIDs: self.devices.map(\.id))
                self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
                let hydrated = merger.mergedSessions(sortMode: sortMode)
                self.seedObservedSessionStates(hydrated)
                self.mergedSessions = hydrated
            }
        }

        await syncPushRegistration()
        Task { [weak self] in
            await self?.hydratePushPreferences()
        }
        startWatchingDevices()
    }

    private func startWatchingDevices() {
        devicesWatchTask?.cancel()
        devicesWatchTask = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.isSignedIn else { return }
                do {
                    let stream = try await self.control.watchDevices()
                    for try await event in stream {
                        if Task.isCancelled { return }
                        backoffSeconds = 1.0
                        await self.applyDeviceWatchEvent(event)
                    }
                    // Stream ended cleanly (e.g. server restart / proxy idle close): reconnect with backoff.
                    if Task.isCancelled { return }
                    await self.control.close()
                } catch {
                    if Task.isCancelled { return }
                    if !self.devicesLoaded {
                        self.devicesError = error.localizedDescription
                    }
                    await self.control.close()
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(15.0, backoffSeconds * 2.0)
            }
        }
    }

    private func applyDeviceWatchEvent(_ event: WatchDevicesEvent) async {
        if devicesError != nil { devicesError = nil }
        switch event.type {
        case "snapshot":
            if let rawList = event.devices {
                let list = rawList.map { applyingLocalSharedColor($0) }
                let prevMap = Dictionary(uniqueKeysWithValues: cloudDevices.map { ($0.id, $0) })
                let validCloudIDs = Set(list.map(\.id))

                for (oldID, oldDev) in prevMap where !validCloudIDs.contains(oldID) {
                    stopDeviceSessionWatcher(deviceID: oldID)
                    clearCachedDeviceState(deviceID: oldID)
                    cloudRelayedPeersByHost.removeValue(forKey: oldID)
                    await tunnels.invalidate(deviceID: oldID)
                    await cache?.deleteSessionSlice(deviceID: oldID)
                    if oldDev.isShared {
                        try? trust.remove(deviceID: oldID)
                        localSharedDeviceColors.removeValue(forKey: oldID)
                        remoteSharedDeviceColors.removeValue(forKey: oldID)
                        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
                        notifyTrustStateChanged()
                    }
                    if case .device(let activeID) = destination, activeID == oldID {
                        destination = .newSession()
                    } else if case .conversation(let activeID, _) = destination, activeID == oldID {
                        destination = .newSession()
                    }
                }

                if cloudDevices != list { cloudDevices = list }
                await reconcileRelayedPeersAndSyncTunnels()
                rebuildUnifiedDevicesList()
                let allValidIDs = Set(devices.map(\.id))
                if !devicesLoaded { devicesLoaded = true }
                merger.retainDevices(allValidIDs)
                trust.syncDeviceNameHints(from: list)
                await tunnels.updateModeHints(list)
                await cache?.saveDevices(cloudDevices)
                await cache?.pruneSessionSlices(keeping: allValidIDs)

                if !prevMap.isEmpty {
                    for dev in list {
                        await applyDeviceTransitionEffects(
                            previous: prevMap[dev.id],
                            next: dev,
                            skipNormalRefresh: true
                        )
                    }
                }

                refreshSessionLists()
                syncDeviceSessionWatchers()
                for device in list where isDeviceAccessible(device) {
                    Task { await self.refreshDeviceMetadata(deviceID: device.id) }
                }
                Task { await self.refreshCloudRelayedPeers() }
                syncLiveActivity()
                connectivityEpoch &+= 1
            }
        case "upsert":
            if let rawUpdated = event.device {
                let updated = applyingLocalSharedColor(rawUpdated)
                let previous = cloudDevices.first(where: { $0.id == updated.id })
                let deviceRecordChanged: Bool
                if let idx = cloudDevices.firstIndex(where: { $0.id == updated.id }) {
                    deviceRecordChanged = (cloudDevices[idx] != updated)
                    if deviceRecordChanged { cloudDevices[idx] = updated }
                } else {
                    deviceRecordChanged = true
                    cloudDevices.append(updated)
                }
                await reconcileRelayedPeersAndSyncTunnels()
                rebuildUnifiedDevicesList()
                trust.updateDeviceNameHint(deviceID: updated.id, name: updated.name)
                let modeChanged = previous?.modeHint != updated.modeHint
                let pubHintChanged = previous?.e2ePublicKeyHint != updated.e2ePublicKeyHint
                if modeChanged || pubHintChanged {
                    await tunnels.updateModeHint(
                        deviceID: updated.id,
                        modeHint: updated.modeHint,
                        e2ePublicKeyHint: updated.e2ePublicKeyHint
                    )
                }
                if updated.modeHint == "encrypted" {
                    dismissedNormalFallbackDeviceIDs.remove(updated.id)
                    if normalModeFallbackPromptDeviceID == updated.id {
                        normalModeFallbackPromptDeviceID = nil
                    }
                }
                if deviceRecordChanged {
                    await cache?.saveDevices(cloudDevices)
                }

                await applyDeviceTransitionEffects(
                    previous: previous,
                    next: updated,
                    skipNormalRefresh: false
                )

                let becameOnline = (previous?.presence != "online" && updated.presence == "online")
                let needsMetadataRefresh = (previous == nil || becameOnline || modeChanged || deviceProjects[updated.id] == nil)
                if needsMetadataRefresh && isDeviceAccessible(updated) {
                    Task { await self.refreshDeviceMetadata(deviceID: updated.id) }
                    if !updated.isShared {
                        Task { await self.refreshCloudRelayedPeers(hostDeviceID: updated.id) }
                    }
                }
                syncDeviceSessionWatchers()
                if becameOnline {
                    connectivityEpoch &+= 1
                }
            }
        case "remove":
            if let removedID = event.deviceID {
                let removedWasShared = cloudDevices.first(where: { $0.id == removedID })?.isShared == true
                stopDeviceSessionWatcher(deviceID: removedID)
                cloudDevices.removeAll { $0.id == removedID }
                cloudRelayedPeersByHost.removeValue(forKey: removedID)
                await reconcileRelayedPeersAndSyncTunnels()
                rebuildUnifiedDevicesList()
                clearCachedDeviceState(deviceID: removedID)
                await tunnels.invalidate(deviceID: removedID)
                await cache?.deleteSessionSlice(deviceID: removedID)
                if removedWasShared {
                    try? trust.remove(deviceID: removedID)
                    localSharedDeviceColors.removeValue(forKey: removedID)
                    remoteSharedDeviceColors.removeValue(forKey: removedID)
                    UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
                    notifyTrustStateChanged()
                }
                if case .device(let activeID) = destination, activeID == removedID {
                    destination = .newSession()
                } else if case .conversation(let activeID, _) = destination, activeID == removedID {
                    destination = .newSession()
                }
                await cache?.saveDevices(cloudDevices)
                syncLiveActivity()
            }
        default:
            break
        }
    }

    /// Mirrors `applyDeviceTransitionEffects` in `web-v3/lib/state/workbench-provider.tsx`.
    private func applyDeviceTransitionEffects(
        previous: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Bool
    ) async {
        let hasTrust = isDevicePaired(next.id)
        let transition = DeviceSync.classifyDeviceUpsertTransition(
            previous: previous,
            next: next,
            hasTrust: hasTrust,
            // Paired encrypted devices on iOS stay auto-activated in foreground so reconnect is seamless.
            isActivatedEncrypted: hasTrust
        )

        if transition.wentOffline {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            if let hosted = cloudRelayedPeersByHost[next.id] {
                for peer in hosted {
                    stopDeviceSessionWatcher(deviceID: peer.peerDeviceID)
                    await tunnels.invalidate(deviceID: peer.peerDeviceID)
                }
            }
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: next.id, status: "offline"))
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
            }
            syncLiveActivity()
        }

        if transition.switchedToEncryptedUnpaired {
            // Strict E2EE zero-plaintext-residual invariant: drop all plaintext sessions, projects & offline cache.
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            clearCachedDeviceState(deviceID: next.id)
            await cache?.deleteSessionSlice(deviceID: next.id)
            if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                await reconcileRelayedPeersAndSyncTunnels()
                rebuildUnifiedDevicesList()
            }
            syncLiveActivity()
        }

        if transition.switchedToNormal {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            if hasTrust {
                // Keep `trust` record intact so anti-downgrade protection & user confirmation modal trigger immediately,
                // while clearing any stale encrypted sessions/projects from memory and disk.
                clearCachedDeviceState(deviceID: next.id)
                await cache?.deleteSessionSlice(deviceID: next.id)
                if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                    await reconcileRelayedPeersAndSyncTunnels()
                    rebuildUnifiedDevicesList()
                }
                syncLiveActivity()
            }
        }

        if transition.shouldAutoReconnectEncrypted {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            Task {
                await self.refreshEncryptedDeviceSessions(deviceID: next.id)
                await self.refreshDeviceMetadata(deviceID: next.id)
                if !next.isShared {
                    await self.refreshCloudRelayedPeers(hostDeviceID: next.id)
                }
            }
        }

        if transition.shouldRefreshNormalOnline && !skipNormalRefresh {
            Task {
                await self.refreshDeviceSessionsDirect(deviceID: next.id)
                await self.refreshDeviceMetadata(deviceID: next.id)
                if !next.isShared {
                    await self.refreshCloudRelayedPeers(hostDeviceID: next.id)
                }
            }
        }

        if transition.appearanceChanged {
            if var info = deviceInfos[next.id] {
                info.deviceName = next.name
                info.deviceColor = next.color
                info.settings.deviceName = next.name
                info.settings.deviceColor = next.color
                deviceInfos[next.id] = info
            }
            syncLiveActivity()
        }
    }

    func refreshSessionLists() {
        sessionsTask?.cancel()
        sessionsTask = Task { [weak self] in
            guard let self else { return }
            merger.localE2EEDevices = trust.pinnedDeviceIDs()
            if isSignedIn {
                do {
                    let stream = try await control.listSessions()
                    for try await result in stream {
                        // Preserve richer live `watch_sessions` slices (with `sort_key` and real-time status)
                        // once a device's direct session stream is already active.
                        if result.status == "ok",
                           deviceSessionWatchTasks[result.deviceID] != nil,
                           merger.hasLiveTunnelSlice(for: result.deviceID)
                        {
                            continue
                        }
                        let slice = result.value.map { payload in
                            DeviceSessionSlice(
                                projects: payload.projects ?? [],
                                sessions: (payload.sessions ?? []).map { MergedSessionItem(summary: $0) }
                            )
                        }
                        merger.apply(
                            SessionMergeEvent(
                                source: .controlPlane,
                                deviceID: result.deviceID,
                                status: result.status,
                                value: slice,
                                errorCode: result.error?.code,
                                errorMessage: result.error?.message
                            )
                        )
                        if result.status == "ok", let slice {
                            seedObservedSessionStates(slice.sessions)
                            await cache?.saveSessionSlice(slice, deviceID: result.deviceID)
                        }
                        let nextMerged = merger.mergedSessions(sortMode: sortMode)
                        if mergedSessions != nextMerged {
                            mergedSessions = nextMerged
                            syncLiveActivity()
                        }
                    }
                } catch {
                    // Keep cached slices intact on transient control-plane failures.
                }
            }

            for device in devices where isDeviceAccessible(device) && (device.modeHint == "encrypted" || isLanDevice(device.id)) {
                await refreshEncryptedDeviceSessions(deviceID: device.id)
            }
        }
    }

    // MARK: - Live Per-Device `watch_sessions` Subscriptions (1:1 with Web / Desktop v3)

    /// Reconciles live per-device `aap.v1.Sessions/watch_sessions` and `aa.v3.Device/watch` streams
    /// against the current set of online accessible devices. Streams stay active while the workspace
    /// is active (signed-in cloud or LAN-only mode) and either in the foreground or kept alive by an
    /// actively displayed Picture-in-Picture monitor window.
    func syncDeviceSessionWatchers(forceRestart: Bool = false) {
        guard hasActiveWorkspace, isLiveExecutionAllowed else {
            stopAllDeviceSessionWatchers()
            return
        }
        let targetIDs = Set(devices.filter { isDeviceAccessible($0) }.map(\.id))

        if forceRestart {
            stopAllDeviceSessionWatchers()
        } else {
            let activeIDs = Set(deviceSessionWatchTasks.keys).union(deviceWatchTasks.keys)
            for existingID in activeIDs where !targetIDs.contains(existingID) {
                stopDeviceSessionWatcher(deviceID: existingID)
            }
        }

        for deviceID in targetIDs {
            if deviceSessionWatchTasks[deviceID] == nil {
                startDeviceSessionWatcher(deviceID: deviceID)
            }
            if deviceWatchTasks[deviceID] == nil {
                startDeviceWatcher(deviceID: deviceID)
            }
        }
    }

    func stopDeviceSessionWatcher(deviceID: String) {
        deviceSessionWatchTasks.removeValue(forKey: deviceID)?.cancel()
        deviceWatchTasks.removeValue(forKey: deviceID)?.cancel()
    }

    private func stopAllDeviceSessionWatchers() {
        for task in deviceSessionWatchTasks.values {
            task.cancel()
        }
        deviceSessionWatchTasks.removeAll()
        for task in deviceWatchTasks.values {
            task.cancel()
        }
        deviceWatchTasks.removeAll()
    }

    private func startDeviceWatcher(deviceID: String) {
        deviceWatchTasks[deviceID]?.cancel()
        deviceWatchTasks[deviceID] = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.hasActiveWorkspace, self.isLiveExecutionAllowed else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    self.deviceWatchTasks.removeValue(forKey: deviceID)
                    return
                }

                let streamStartedAt = Date()
                var activeTunnel: DeviceTunnelPool.PooledTunnel?
                do {
                    let (pooled, stream) = try await self.tunnels.openDeviceWatchStream(for: deviceID)
                    activeTunnel = pooled
                    for try await event in stream {
                        if Task.isCancelled { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applyDeviceStreamEvent(deviceID: deviceID, event: event)
                    }
                } catch {
                    if Task.isCancelled { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    if Self.isTerminalSessionWatchError(classified) {
                        // Older Connector without `aa.v3.Device/watch` (`method_not_found`) or revoked/unpaired/downgraded E2EE:
                        // stop cleanly without retry storms.
                        self.deviceWatchTasks.removeValue(forKey: deviceID)
                        return
                    }
                    if let failedTunnelID = activeTunnel?.id,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }

                if Task.isCancelled { return }
                if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                    backoffSeconds = 1.0
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(30.0, backoffSeconds * 2.0)
            }
        }
    }

    private func applyDeviceStreamEvent(deviceID: String, event: DeviceWatchEvent) {
        switch event.type {
        case "snapshot":
            if let projects = event.projects, deviceProjects[deviceID] != projects {
                deviceProjects[deviceID] = projects
            }
            if let info = event.info {
                applyDeviceInfoUpdate(deviceID: deviceID, info: info, propagateAppearanceToDeviceList: true)
            }
        case "projects_updated":
            if let projects = event.projects, deviceProjects[deviceID] != projects {
                deviceProjects[deviceID] = projects
            }
        case "settings_updated":
            if let info = event.info {
                let prevSortMode = deviceSortModes[deviceID]
                let prevMode = devices.first(where: { $0.id == deviceID })?.modeHint
                applyDeviceInfoUpdate(
                    deviceID: deviceID,
                    info: info,
                    propagateAppearanceToDeviceList: true,
                    fromSettingsUpdated: true
                )
                if let reportedMode = info.mode,
                   (reportedMode == "normal" || reportedMode == "encrypted"),
                   let idx = devices.firstIndex(where: { $0.id == deviceID }),
                   prevMode != reportedMode {
                    let previous = devices[idx]
                    var updated = previous
                    updated.modeHint = reportedMode
                    devices[idx] = updated
                    Task {
                        await self.tunnels.updateModeHint(
                            deviceID: deviceID,
                            modeHint: reportedMode,
                            e2ePublicKeyHint: updated.e2ePublicKeyHint
                        )
                        await self.applyDeviceTransitionEffects(
                            previous: previous,
                            next: updated,
                            skipNormalRefresh: false
                        )
                        self.syncDeviceSessionWatchers()
                    }
                }
                if prevSortMode != .manual && deviceSortModes[deviceID] == .manual {
                    Task { await self.refreshDeviceSessionsDirect(deviceID: deviceID) }
                }
            }
        case "paired_clients_updated":
            devicePairedClientsRevision[deviceID, default: 0] &+= 1
        default:
            break
        }
    }

    private func startDeviceSessionWatcher(deviceID: String) {
        deviceSessionWatchTasks[deviceID]?.cancel()
        deviceSessionWatchTasks[deviceID] = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.hasActiveWorkspace, self.isLiveExecutionAllowed else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    self.deviceSessionWatchTasks.removeValue(forKey: deviceID)
                    return
                }

                let streamStartedAt = Date()
                var activeTunnel: DeviceTunnelPool.PooledTunnel?
                do {
                    let (pooled, stream) = try await self.tunnels.openSessionsWatchStream(
                        for: deviceID,
                        summaryOnly: true
                    )
                    activeTunnel = pooled
                    for try await event in stream {
                        if Task.isCancelled { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applySessionWatchEvent(deviceID: deviceID, event: event)
                    }
                } catch {
                    if Task.isCancelled { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    if Self.isTerminalSessionWatchError(classified) {
                        self.deviceSessionWatchTasks.removeValue(forKey: deviceID)
                        return
                    }
                    if let failedTunnelID = activeTunnel?.id,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }

                if Task.isCancelled { return }
                if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                    backoffSeconds = 1.0
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(30.0, backoffSeconds * 2.0)
            }
        }
    }

    private static func isTerminalSessionWatchError(_ error: Error) -> Bool {
        if let mc = error as? MeshCallError, mc.code == .methodNotFound {
            return true
        }
        if let pairing = error as? PairingError {
            return pairing.code.isTerminalWatchError
        }
        return false
    }

    private func applySessionWatchEvent(deviceID: String, event: AAPSessionsWatchEvent) {
        let changed = merger.applyWatchEvent(deviceID: deviceID, event: event)
        if changed {
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
                syncLiveActivity()
            }
            scheduleSessionSliceCacheSave(deviceID: deviceID)
        }
        switch event.type {
        case "snapshot":
            if let slice = merger.slices[deviceID] {
                seedObservedSessionStates(slice.sessions)
            }
        case "session_upsert":
            if let session = event.session {
                let mergedItem = MergedSessionItem(aapSession: session, deviceID: deviceID)
                evaluateLiveSessionNotification(deviceID: deviceID, session: mergedItem)
                refreshDeviceProjectsIfUnknownCwd(
                    deviceID: deviceID,
                    cwd: session.cwd ?? "",
                    agent: session.agent.id
                )
            }
        case "session_delete":
            if let sessionID = event.sessionID {
                observedSessionStates.removeValue(forKey: "\(deviceID):\(sessionID)")
            }
        default:
            break
        }
    }

    private func scheduleSessionSliceCacheSave(deviceID: String) {
        sessionCacheSaveTasks[deviceID]?.cancel()
        sessionCacheSaveTasks[deviceID] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled, let self, let slice = self.merger.slices[deviceID] else { return }
            await self.cache?.saveSessionSlice(slice, deviceID: deviceID)
        }
    }

    private func refreshDeviceProjectsIfUnknownCwd(deviceID: String, cwd: String, agent: String) {
        guard !cwd.isEmpty else { return }
        let knownProjects = deviceProjects[deviceID] ?? []
        let inputs = knownProjects.map(SidebarProjectInput.init(record:))
        guard let resolvedCwd = SidebarTree.resolveProjectCwd(
            cwd,
            agent: agent,
            deviceScratchRoot: deviceScratchRoots[deviceID],
            explicitManualCwds: SidebarTree.explicitProjectCwdSet(inputs)
        ) else { return }
        let alreadyKnown = knownProjects.contains {
            SidebarTree.projectCwdOf($0.cwd) == resolvedCwd
        }
        if !alreadyKnown {
            Task { await self.refreshDeviceProjects(deviceID: deviceID) }
        }
    }

    func refreshEncryptedDeviceSessions(deviceID: String) async {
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
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
                syncLiveActivity()
            }
        } catch {
            // Preserve offline cached slice if handshake/network fails.
        }
    }
}
