// AppModel composition root: service ownership, observed state, preferences, and dependency wiring.
// Domain logic lives in sibling `AppModel+<Domain>.swift` files:
// - `AppModelTypes.swift`: value types, preferences enums, navigation destinations
// - `AppModel+Auth.swift`: bootstrap, sign-in/register/OAuth/QR login, sign-out, network & foreground recovery, deep links
// - `AppModel+TrustAndSharing.swift`: E2EE trust, anti-downgrade, revocation, device sharing & collaborator colors
// - `AppModel+DevicesAndSessions.swift`: device CRUD/metadata, agent capabilities/usage, sidebar queries, direct session refresh
// - `AppModel+Watchers.swift`: real-time control-plane & per-device watch streams and transition effects
// - `AppModel+WorkspaceMutations.swift`: optimistic project/session mutations & versioned snapshots
// - `AppModel+LAN.swift`: LAN-only workbench, direct LAN discovery/probing & 1-hop relay
// - `AppModel+Notifications.swift`: push registration, dedup, preferences sync & Live Activity
// - `AppModel+Updates.swift`: periodic update checks & release destination routing
// - `AppModel+Telemetry.swift`: anonymous telemetry hooks

import AAClientCore
import Foundation
import MeshCall
import Network
import Observation
import SwiftUI
import UserNotifications

private nonisolated final class WeakAppModelBox: @unchecked Sendable {
    @MainActor weak var value: AppModel?
    @MainActor init(_ value: AppModel) { self.value = value }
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
    var devicesWatchTask: Task<Void, Never>?
    var sessionsTask: Task<Void, Never>?
    var deviceSessionWatchTasks: [String: Task<Void, Never>] = [:]
    var deviceWatchTasks: [String: Task<Void, Never>] = [:]
    var sessionCacheSaveTasks: [String: Task<Void, Never>] = [:]
    var lanProbeTasks: [String: Task<Void, Never>] = [:]
    var updateScheduleTask: Task<Void, Never>?
    var hasStartedUpdateChecks = false
    var isAppInForeground = true
    var backgroundedAt: Date?
    var lastSidebarProjectsRefreshAt: Date = .distantPast
    let pathMonitor = NWPathMonitor()
    let pathMonitorQueue = DispatchQueue(label: "dev.agentsanywhere.v3.network-monitor")
    var lastNetworkSignature: String?
    var reconnectDebounceTask: Task<Void, Never>?
    @ObservationIgnored var interruptTracker = SessionInterruptTracker()
    @ObservationIgnored var sessionNotificationTracker = SessionInteractionNotificationTracker()
    @ObservationIgnored let notificationDedup: SharedNotificationEventDedup
    @ObservationIgnored var lastPublishedBadgeCount: Int?
    @ObservationIgnored var isHydratingPushPreferences = false
    @ObservationIgnored var hasRecordedPushTelemetryThisSession = false
    var telemetryEnabled: Bool = UserDefaultsTelemetryPreferencesStore().isEnabled()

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
    @ObservationIgnored var authSessionEpoch: UInt64 = 0
    var connectivityEpoch: Int = 0
    var currentUser: UserView?
    var serverURLText: String = UserDefaults.standard.string(forKey: "aa.v3.serverURL") ?? ""
    var serverWebOrigin: String? = UserDefaults.standard.string(forKey: "aa.v3.webOrigin")

    /// Pending initial tab requested for `.device(deviceID:)` via `aa://devices/<id>?tab=<tab>`.
    @ObservationIgnored var pendingDeviceTab: (deviceID: String, tab: String)?

    var appearance: AppAppearance = AppAppearance(
        rawValue: UserDefaults.standard.string(forKey: AppAppearance.storageKey) ?? "system"
    ) ?? .system {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: AppAppearance.storageKey)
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
    @ObservationIgnored var cachedVisibleSessionsKey: (UInt64, UInt64, UInt64)?
    @ObservationIgnored var cachedVisibleSessions: [MergedSessionItem] = []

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
    let subscriptionUsageStore = SubscriptionUsageStore()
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
    /// Collaborator-local color overrides for shared devices (never mutates remote owner settings).
    static let localSharedDeviceColorsKey = "aa.v3.localSharedDeviceColors"
    var localSharedDeviceColors: [String: String] =
        UserDefaults.standard.dictionary(forKey: "aa.v3.localSharedDeviceColors") as? [String: String] ?? [:]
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
    @ObservationIgnored var debugPinnedUpdatePreview = false
    #endif
    @ObservationIgnored var revokingDeviceIDs: Set<String> = []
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
            schedulePreferenceSyncToServer()
        }
    }

    var notifySound: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifySound") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifySound, forKey: "aa.v3.notifySound")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifySound: notifySound))
        }
    }

    var notifyOnApproval: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnApproval") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnApproval, forKey: "aa.v3.notifyOnApproval")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnApproval: notifyOnApproval))
        }
    }

    var notifyOnQuestion: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnQuestion") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnQuestion, forKey: "aa.v3.notifyOnQuestion")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnQuestion: notifyOnQuestion))
        }
    }

    var notifyQuestionSound: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyQuestionSound") as? Bool ?? false {
        didSet {
            UserDefaults.standard.set(notifyQuestionSound, forKey: "aa.v3.notifyQuestionSound")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer()
        }
    }

    var notifyOnComplete: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnComplete") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnComplete, forKey: "aa.v3.notifyOnComplete")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnComplete: notifyOnComplete))
        }
    }

    var notifyOnError: Bool = UserDefaults.standard.object(forKey: "aa.v3.notifyOnError") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(notifyOnError, forKey: "aa.v3.notifyOnError")
            broadcastChromePrefs()
            schedulePreferenceSyncToServer(accountPatch: PutPushPreferencesRequest(notifyOnError: notifyOnError))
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
            schedulePreferenceSyncToServer()
        }
    }

    var liveActivityPushToStartEnabled: Bool = UserDefaults.standard.object(forKey: "aa.v3.liveActivityPushToStartEnabled") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(liveActivityPushToStartEnabled, forKey: "aa.v3.liveActivityPushToStartEnabled")
            schedulePreferenceSyncToServer()
        }
    }

    var liveActivityExpandOnProgress: Bool = UserDefaults.standard.object(forKey: "aa.v3.liveActivityExpandOnProgress") as? Bool ?? false {
        didSet {
            UserDefaults.standard.set(liveActivityExpandOnProgress, forKey: "aa.v3.liveActivityExpandOnProgress")
            schedulePreferenceSyncToServer()
        }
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
        let notificationDedup = SharedNotificationEventDedup()
        let liveActivity = LiveActivityCoordinator(auth: auth, eventDedup: notificationDedup)
        let telemetry = Self.makeTelemetryReporter(auth: auth)
        let currentVersion = Self.currentAppVersion
        let updatePrefs = UserDefaultsAppUpdatePreferencesStore()
        let updateChecker = AppUpdateChecker(
            currentVersion: currentVersion,
            preferences: updatePrefs,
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
        let weakBox = WeakAppModelBox(self)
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
}
