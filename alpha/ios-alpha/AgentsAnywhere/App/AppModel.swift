// Thin Wave C-4a transition facade composing pure Core `AppKernel` + 4 independent `@Observable`
// UI Stores (`NavigationStore`, `WorkspaceStore`, `SettingsStore`, `ConversationStore`) + thin
// Apple platform bridges (`LiveActivityCoordinator`, `AppUpdateChecker`, `TelemetryReporter`).
//
// Preserves 100% source compatibility for all 22+ SwiftUI/UIKit views until Wave C-4b migrates
// views directly onto `AppKernel` + the 4 UI Stores and retires this facade.

import AAClientCore
import Foundation
import MeshCall
import Observation
import SwiftUI
import UIKit

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}
extension ProjectsListResponseProjectRecord: @retroactive Identifiable {}

extension MergedSessionItem {
    var sessionID: String { id }
    var compositeKey: String { "\(deviceID):\(id)" }
}

typealias DeviceConnectionKind = LanDeviceConnectionKind
typealias AppAppearance = AAClientCore.AppAppearance
typealias ChatFontSize = AAClientCore.ChatFontSize
typealias ChatStepDetail = AAClientCore.ChatStepDetail
typealias SendWhileRunningMode = AAClientCore.SendWhileRunningMode
typealias NewSessionComposerPlacement = AAClientCore.NewSessionComposerPlacement
typealias MainDestination = AAClientCore.MainDestination
typealias SidebarProjectGroup = AAClientCore.SidebarProjectGroup
typealias RevokedRepairPrompt = AAClientCore.RevokedRepairPrompt
typealias NavigationStore = AAClientCore.NavigationStore
typealias WorkspaceStore = AAClientCore.WorkspaceStore
typealias SettingsStore = AAClientCore.SettingsStore
typealias ConversationStore = AAClientCore.ConversationStore

@MainActor
@Observable
final class AppModel {
    /// Authoritative Core runtime kernel owning `appScope`, 8 peripheral drivers, and 7 Core domains.
    @ObservationIgnored let kernel: AppKernel
    /// 4 independent zero-business-logic `@Observable` UI Stores (symmetric with Android `stores/`).
    @ObservationIgnored let navigation: NavigationStore
    @ObservationIgnored let workspace: WorkspaceStore
    @ObservationIgnored let settings: SettingsStore
    @ObservationIgnored let conversation: ConversationStore
    /// Thin Apple platform coordinators.
    @ObservationIgnored let liveActivity: LiveActivityCoordinator
    @ObservationIgnored let updateChecker: AppUpdateChecker
    @ObservationIgnored let telemetry: TelemetryReporter

    // ── Core Kernel Delegations ──
    var push: PushCoordinator { kernel.pushCoordinator }
    var secrets: any SecretStore { kernel.legacySecrets }
    var identity: ClientIdentityStore { kernel.identity }
    var trust: TrustStore { kernel.trustStore }
    var lanPairing: LanPairingCoordinator { kernel.lanPairing }
    var auth: AuthSession { kernel.auth }
    var control: ControlPlaneClient { kernel.control }
    var tunnels: DeviceTunnelPool { kernel.tunnels }
    var pairing: SASPairingCoordinator { kernel.sasPairing }
    var appScope: Scope { kernel.appScope }
    var draftStore: ComposerDraftStore { kernel.draftStore }
    var workspaceSyncEngine: WorkspaceSyncEngine { kernel.workspaceSyncEngine }
    var conversationSyncService: any ConversationSyncDomain { kernel.conversationSync }
    var accountScope: Scope { kernel.accountScope }
    var lanDiscovery: any LanDiscoveryService { kernel.peripherals.lanDiscovery }
    var notificationService: any NotificationService { kernel.peripherals.notification }
    var notificationDedup: SharedNotificationEventDedup { kernel.eventDedup }
    var httpService: any HttpService { kernel.peripherals.http }
    var clockService: any ClockService { kernel.peripherals.clock }
    var subscriptionUsageStore: SubscriptionUsageStore { workspace.subscriptionUsageStore }

    // ── Pure Delegations to `WorkspaceStore` ──
    var cache: LocalCache? { get { workspace.cache } set { workspace.cache = newValue } }
    var hasResolvedAuth: Bool { workspace.hasResolvedAuth }
    var isSignedIn: Bool { workspace.isSignedIn }
    var hasActiveWorkspace: Bool { workspace.hasActiveWorkspace }
    var isLanOnlyMode: Bool { workspace.isLanOnlyMode }
    var currentUser: UserView? { get { workspace.currentUser } set { workspace.currentUser = newValue } }
    var serverURLText: String { workspace.serverURLText }
    var helpCenterURL: URL { workspace.helpCenterURL }
    var currentUserAvatarURL: URL? { workspace.currentUserAvatarURL }
    var cloudDevices: [ListDevicesResponseDeviceRecord] { get { workspace.cloudDevices } set { workspace.cloudDevices = newValue } }
    var cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] { get { workspace.cloudRelayedPeersByHost } set { workspace.cloudRelayedPeersByHost = newValue } }
    var lanDirectDevices: [LanDirectDeviceRecord] { get { workspace.lanDirectDevices } set { workspace.lanDirectDevices = newValue } }
    var lanDirectStatus: [String: LanDirectConnectionStatus] { get { workspace.lanDirectStatus } set { workspace.lanDirectStatus = newValue } }
    var lanDirectPresence: [String: String] { get { workspace.lanDirectPresence } set { workspace.lanDirectPresence = newValue } }
    var lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]] { get { workspace.lanRelayedPeersByHost } set { workspace.lanRelayedPeersByHost = newValue } }
    var lanRelayedPeers: [String: LanRelayedDeviceMeta] { get { workspace.lanRelayedPeers } set { workspace.lanRelayedPeers = newValue } }
    var lanRevision: UInt64 { workspace.lanRevision }
    var connectivityEpoch: Int { get { workspace.connectivityEpoch } set { workspace.connectivityEpoch = newValue } }
    var primaryLanHost: LanDirectDeviceRecord? { workspace.primaryLanHost }
    var devicesRevision: UInt64 { workspace.devicesRevision }
    var sessionsRevision: UInt64 { workspace.sessionsRevision }
    var projectsRevision: UInt64 { workspace.projectsRevision }
    var scratchRootsRevision: UInt64 { workspace.scratchRootsRevision }
    var deviceInfosRevision: UInt64 { workspace.deviceInfosRevision }
    var deviceAgentsRevision: UInt64 { workspace.deviceAgentsRevision }
    var devices: [ListDevicesResponseDeviceRecord] { get { workspace.devices } set { workspace.devices = newValue } }
    var devicesLoaded: Bool { get { workspace.devicesLoaded } set { workspace.devicesLoaded = newValue } }
    var devicesError: String? { get { workspace.devicesError } set { workspace.devicesError = newValue } }
    var mergedSessions: [MergedSessionItem] { get { workspace.mergedSessions } set { workspace.mergedSessions = newValue } }
    var deviceProjects: [String: [ProjectsListResponseProjectRecord]] { get { workspace.deviceProjects } set { workspace.deviceProjects = newValue } }
    var deviceSortModes: [String: SessionSortMode] { get { workspace.deviceSortModes } set { workspace.deviceSortModes = newValue } }
    var deviceInfos: [String: DeviceWatchEventDeviceInfo] { get { workspace.deviceInfos } set { workspace.deviceInfos = newValue } }
    var deviceAgents: [String: [AgentsListResponseAgentInfo]] { get { workspace.deviceAgents } set { workspace.deviceAgents = newValue } }
    var deviceAgentMetadataLoaded: Set<String> { get { workspace.deviceAgentMetadataLoaded } set { workspace.deviceAgentMetadataLoaded = newValue } }
    var visibleMergedSessions: [MergedSessionItem] { workspace.visibleMergedSessions }
    var trustRevision: UInt64 { get { workspace.trustRevision } set { workspace.trustRevision = newValue } }
    #if DEBUG
    var debugDowngradedDeviceID: String? { get { workspace.debugDowngradedDeviceID } set { workspace.debugDowngradedDeviceID = newValue } }
    #endif

    // ── Pure Delegations to `NavigationStore` ──
    var destination: MainDestination { get { navigation.destination } set { navigation.destination = newValue } }
    var showingSettings: Bool { get { navigation.showingSettings } set { navigation.showingSettings = newValue } }
    var pendingSettingsSection: String? { get { navigation.pendingSettingsSection } set { navigation.pendingSettingsSection = newValue } }
    var showingAddDevice: Bool { get { navigation.showingAddDevice } set { navigation.showingAddDevice = newValue } }
    var showingUpdateSheet: Bool { get { navigation.showingUpdateSheet } set { navigation.showingUpdateSheet = newValue } }
    var showingLanConnectSheet: Bool { get { navigation.showingLanConnectSheet } set { navigation.showingLanConnectSheet = newValue } }
    var pendingLanPairingURI: String? { get { navigation.pendingLanPairingURI } set { navigation.pendingLanPairingURI = newValue } }
    var pairingDeviceTarget: ListDevicesResponseDeviceRecord? { get { navigation.pairingDeviceTarget } set { navigation.pairingDeviceTarget = newValue } }
    var deviceSettingsTarget: DeviceSettingsRequest? { get { navigation.deviceSettingsTarget } set { navigation.deviceSettingsTarget = newValue } }
    var pendingShareInvite: ShareInviteDeepLink? { get { navigation.pendingShareInvite } set { navigation.pendingShareInvite = newValue } }
    var revokedRepairPrompt: RevokedRepairPrompt? { get { navigation.revokedRepairPrompt } set { navigation.revokedRepairPrompt = newValue } }
    var isConfirmingNormalFallback: Bool { get { navigation.isConfirmingNormalFallback } set { navigation.isConfirmingNormalFallback = newValue } }
    var pendingDeviceTab: (deviceID: String, tab: String)? { get { navigation.pendingDeviceTab } set { navigation.pendingDeviceTab = newValue } }
    var onPresentToast: ((_ message: String, _ tone: String, _ actionTitle: String?, _ onAction: (() -> Void)?) -> Void)? {
        get { navigation.onPresentToast } set { navigation.onPresentToast = newValue }
    }
    var activeNormalModeFallbackDevice: ListDevicesResponseDeviceRecord? {
        let candidates = workspace.normalModeDowngradeDevices
        if let manualID = navigation.normalModeFallbackPromptDeviceID,
           let matched = candidates.first(where: { $0.id == manualID }) { return matched }
        return candidates.first(where: { !navigation.dismissedNormalFallbackDeviceIDs.contains($0.id) })
    }

    // ── Pure Delegations to `SettingsStore` ──
    var appearance: AppAppearance { get { settings.appearance } set { settings.appearance = newValue } }
    var chatFontSize: ChatFontSize { get { settings.chatFontSize } set { settings.chatFontSize = newValue } }
    var chatDetail: ChatStepDetail { get { settings.chatDetail } set { settings.chatDetail = newValue } }
    var subagentDetail: ChatStepDetail { get { settings.subagentDetail } set { settings.subagentDetail = newValue } }
    var sendWhileRunning: SendWhileRunningMode { get { settings.sendWhileRunning } set { settings.sendWhileRunning = newValue } }
    var newSessionComposerPlacement: NewSessionComposerPlacement { get { settings.newSessionComposerPlacement } set { settings.newSessionComposerPlacement = newValue } }
    var autoReorderSessionOnSend: Bool { get { settings.autoReorderSessionOnSend } set { settings.autoReorderSessionOnSend = newValue } }
    var autoReorderProjectOnSend: Bool { get { settings.autoReorderProjectOnSend } set { settings.autoReorderProjectOnSend = newValue } }
    var telemetryEnabled: Bool { get { settings.telemetryEnabled } set { settings.telemetryEnabled = newValue } }
    var updateState: AppUpdateState { get { settings.updateState } set { settings.updateState = newValue } }
    var installChannel: AppInstallChannel { get { settings.installChannel } set { settings.installChannel = newValue } }
    var updateSidebarAccessibilityLabel: String { settings.updateSidebarAccessibilityLabel }
    var pushState: PushSyncState { settings.pushState }
    var isSavingNotifySharedActivity: Bool { settings.isSavingNotifySharedActivity }
    var pushEnabledByUser: Bool { get { settings.pushEnabledByUser } set { settings.pushEnabledByUser = newValue } }
    var notifyOnlyWhenBackground: Bool { get { settings.notifyOnlyWhenBackground } set { settings.notifyOnlyWhenBackground = newValue } }
    var notifySound: Bool { get { settings.notifySound } set { settings.notifySound = newValue } }
    var notifyOnApproval: Bool { get { settings.notifyOnApproval } set { settings.notifyOnApproval = newValue } }
    var notifyOnQuestion: Bool { get { settings.notifyOnQuestion } set { settings.notifyOnQuestion = newValue } }
    var notifyQuestionSound: Bool { get { settings.notifyQuestionSound } set { settings.notifyQuestionSound = newValue } }
    var notifyOnComplete: Bool { get { settings.notifyOnComplete } set { settings.notifyOnComplete = newValue } }
    var notifyOnError: Bool { get { settings.notifyOnError } set { settings.notifyOnError = newValue } }
    var notifySharedActivity: Bool { settings.notifySharedActivity }
    var liveActivitiesEnabled: Bool { get { settings.liveActivitiesEnabled } set { settings.liveActivitiesEnabled = newValue } }
    var liveActivityPushToStartEnabled: Bool { get { settings.liveActivityPushToStartEnabled } set { settings.liveActivityPushToStartEnabled = newValue } }
    var liveActivityExpandOnProgress: Bool { get { settings.liveActivityExpandOnProgress } set { settings.liveActivityExpandOnProgress = newValue } }
    var panelSheetPrefersLargeDetent: Bool { settings.panelSheetPrefersLargeDetent }
    var apnsBuildEnvironment: String { settings.apnsBuildEnvironment }
    var onChromePrefsChanged: (([String: JSONValue]) -> Void)? { get { settings.onChromePrefsChanged } set { settings.onChromePrefsChanged = newValue } }
    var onEnsurePushPermissionIfSupported: ((IosPushRoute) -> Void)? { get { settings.onEnsurePushPermissionIfSupported } set { settings.onEnsurePushPermissionIfSupported = newValue } }
    var onEnsureLocalNotificationPermission: (() -> Void)? { get { settings.onEnsureLocalNotificationPermission } set { settings.onEnsureLocalNotificationPermission = newValue } }

    // ── Pure Delegations to `ConversationStore` ──
    var observedConversation: ConversationModel? { get { conversation.observedConversation } set { conversation.observedConversation = newValue } }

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
                if let injected = notificationService { return injected }
                let driver = IOSNotificationService(eventDedup: dedup, liveActivityCoordinator: coordinator)
                _ = rootScope.effect { driver.close() }
                return driver
            }
        }
        let liveActivity = createdLiveActivity!
        let localConfig = kernel.localConfig
        let currentVersion = SettingsStore.currentAppVersion
        let updatePrefs = LocalConfigAppUpdatePreferencesStore(config: localConfig)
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
            currentVersion: currentVersion, status: .idle, latestRelease: nil,
            allowPrerelease: initialAllowPrerelease, ignoredVersions: updatePrefs.loadIgnoredVersions(),
            isIgnored: false, lastCheckedAt: updatePrefs.loadLastCheckedAt(), errorMessage: nil
        )
        let telemetry = SettingsStore.makeTelemetryReporter(
            ownerScope: kernel.appScope, auth: kernel.auth, config: localConfig, clock: kernel.peripherals.clock
        )

        self.kernel = kernel
        self.liveActivity = liveActivity
        self.updateChecker = updateChecker
        self.telemetry = telemetry
        self.navigation = NavigationStore(kernel: kernel)
        self.workspace = WorkspaceStore(kernel: kernel, pickerUsagePrefix: IOSConfigKeys.scopedPickerUsagePrefix)
        self.settings = SettingsStore(kernel: kernel, initialUpdateState: initialUpdateState)
        self.conversation = ConversationStore(kernel: kernel)

        wireStoreBindings()
    }

    deinit { kernel.disposeAsync() }

    private func wireStoreBindings() {
        let rootScope = kernel.appScope
        let nav = navigation
        let ws = workspace
        let st = settings
        let conv = conversation
        let la = liveActivity
        let tel = telemetry
        let updater = updateChecker

        nav.onDestinationChanged = { [weak conv, weak la, weak st, weak tel] prev, next in
            if case .conversation(let devID, let sessID) = next { conv?.syncViewingConversation(deviceID: devID, sessionID: sessID) }
            else { conv?.syncViewingConversation(deviceID: nil, sessionID: nil) }
            la?.handleEnteredDestination(next)
            conv?.syncLiveActivity()
            if next != prev, let tel { st?.recordTelemetryDestination(next, telemetry: tel) }
        }
        ws.onRequestLiveActivitySync = { [weak conv] in conv?.syncLiveActivity() }
        ws.onShowToast = { [weak nav] in nav?.showToast($0, tone: $1) }
        ws.onRevokedRepairPrompt = { [weak nav] in nav?.revokedRepairPrompt = $0 }
        ws.onClearNormalFallback = { [weak nav] in nav?.clearNormalFallback(for: $0) }
        ws.onResetNavigationForSignOut = { [weak nav] in nav?.resetForSignOut() }
        ws.onResetDestinationToNewSession = { [weak nav] in nav?.destination = .newSession() }
        ws.onClearDeviceDestination = { [weak nav] in nav?.clearDeviceDestinationIfMatching($0, includeNewSession: $1) }
        ws.onClearConversationDestination = { [weak nav] in nav?.clearConversationDestinationIfMatching(deviceID: $0, sessionID: $1) }
        ws.onBeforeSignOut = { [weak la] in await la?.handleSignOut() }
        ws.onUnauthorizedSignOut = { [weak rootScope, weak la] in
            _ = try? rootScope?.launchMainActor { [weak la] in await la?.handleSignOut() }
        }
        st.onShowToast = { [weak nav] in nav?.showToast($0, tone: $1) }

        st.bindLiveActivityNotificationHooks(liveActivity: la, telemetry: tel)
        ws.attach()
        st.attach(chromePrefKeys: IOSConfigKeys.chromePrefWatchKeys)

        if let binder = kernel.peripherals.notification as? any LiveActivitySyncBinding {
            binder.bindLiveActivitySyncHandler { [weak conv, weak ws, weak nav, weak st, weak la] req in
                guard let conv, let ws, let nav, let st, let la else { return }
                conv.performLiveActivityCoordinatorSync(
                    liveActivity: la, workspace: ws, navigation: nav, settings: st,
                    explicitInteractionAlerts: req.explicitInteractionAlerts
                )
            }
        }
        la.onActivityStarted = { [weak rootScope, weak st, weak tel] in
            _ = try? rootScope?.launchMainActor { [weak st, weak tel] in
                guard let tel else { return }
                st?.recordTelemetryFeature(.liveActivity, telemetry: tel)
            }
        }

        let tunnels = kernel.tunnels
        _ = try? rootScope.launch { [weak tunnels, weak rootScope, weak tel, weak ws] in
            guard let tunnels else { return }
            await tunnels.setConnectionResultHandler { [weak rootScope, weak tel] connection, outcome, latencyMs, errorCode in
                _ = try? rootScope?.launch { [weak tel] in
                    await tel?.recordConnectionResult(connection: connection, outcome: outcome, latencyMs: latencyMs, errorCode: errorCode)
                }
            }
            await tunnels.setClientRevokedHandler { [weak rootScope, weak ws] deviceID in
                _ = try? rootScope?.launchMainActor { [weak ws] in await ws?.handleRemoteClientRevoked(deviceID: deviceID) }
            }
            await tunnels.setLanEndpointConnectedHandler { [weak rootScope, weak ws] deviceID, winning, endpoints, hello, latencyMs in
                _ = try? rootScope?.launchMainActor { [weak ws] in
                    ws?.handleLanEndpointConnected(deviceID: deviceID, winningEndpoint: winning, discoveredEndpoints: endpoints, hello: hello, latencyMs: latencyMs)
                }
            }
            await tunnels.setLanConnectionFailedHandler { [weak rootScope, weak ws] deviceID, message in
                _ = try? rootScope?.launchMainActor { [weak ws] in ws?.handleLanConnectionFailed(deviceID: deviceID, message: message) }
            }
        }
        _ = rootScope.effect { [weak la] in
            await MainActor.run { la?.onActivityStarted = nil }
        }

        ws.attachAppRuntimeObservers(
            onForeground: { [weak la, weak nav, weak ws, weak conv, weak st, weak updater, weak tel] in
                guard let ws, let conv, let st, let updater else { return }
                if let nav { la?.setAppForeground(true, destination: nav.destination) }
                await ws.handleForegroundWake(conversation: conv, settings: st, updateChecker: updater) { [weak st, weak tel] in
                    if let tel { st?.handleTelemetryForegroundWake(telemetry: tel) }
                }
            },
            onBackground: { [weak la, weak nav, weak ws, weak conv, weak st, weak tel] in
                guard let ws, let conv else { return }
                if let nav { la?.setAppForeground(false, destination: nav.destination) }
                ws.handleDidEnterBackground(conversation: conv) { [weak st, weak tel] in
                    if let tel { st?.handleTelemetryDidEnterBackground(telemetry: tel) }
                }
            },
            onNetworkRecovered: { [weak ws, weak conv] in
                guard let ws, let conv else { return }
                await ws.handleConnectivityRestored(conversation: conv)
            }
        )
    }

    // ── Thin View & Delegate Compatibility Forwarders (retired in Wave C-4b) ──
    static var currentAppVersion: String { SettingsStore.currentAppVersion }
    static var configuredAppStoreURL: URL? { SettingsStore.configuredAppStoreURL }
    static func validatedDeviceTab(_ raw: String?) -> String? { NavigationStore.validatedDeviceTab(raw) }

    func bootstrap() async {
        settings.startTelemetryIfNeeded(telemetry: telemetry)
        settings.startAppUpdateChecksIfNeeded(updateChecker: updateChecker) { [weak self] in self?.conversation.isAppInForeground ?? true }
        #if DEBUG
        if await DebugLaunch.apply(to: self) { await kernel.accountLifecycle.bootstrap(skipRestore: true); return }
        #endif
        await kernel.accountLifecycle.bootstrap()
        #if DEBUG
        if workspace.hasActiveWorkspace { DebugLaunch.applyPostAuthOptions(to: self) }
        #endif
    }

    func reportScenePhase(_ phase: ScenePhase) { workspace.reportScenePhase(phase, liveActivity: liveActivity, destination: navigation.destination) }
    func recoverConnections(forceWatcherRestart: Bool = false, awayDuration: TimeInterval = 0) async { await workspace.recoverConnections(conversation: conversation, forceWatcherRestart: forceWatcherRestart, awayDuration: awayDuration) }
    func checkForAppUpdates(manual: Bool) async { await settings.checkForAppUpdates(manual: manual, updateChecker: updateChecker) }
    func setAllowPrereleaseUpdates(_ allow: Bool) async { await settings.setAllowPrereleaseUpdates(allow, updateChecker: updateChecker) }
    func ignoreLatestAppUpdate() async { await settings.ignoreLatestAppUpdate(updateChecker: updateChecker) { self.navigation.showingUpdateSheet = false } }
    func openAppUpdateDestination(for release: GitHubReleaseEntry) { settings.openAppUpdateDestination(for: release) }
    #if DEBUG
    func applyDebugUpdatePreview(version: String, openSheet: Bool = false) { settings.applyDebugUpdatePreview(version: version, openSheet: openSheet) { self.navigation.showingUpdateSheet = true } }
    func applyDebugLifecyclePreview(scopeLabel: String) { workspace.applyDebugLifecyclePreview(scopeLabel: scopeLabel) }
    func applyWorkspaceSyncSnapshot(_ snap: WorkspaceSyncSnapshot) { workspace.applyWorkspaceSyncSnapshot(snap) }
    #endif

    func helpCenterURL(slug: String?) -> URL { workspace.helpCenterURL(slug: slug) }
    func showToast(_ message: String, tone: String = "default", actionTitle: String? = nil, onAction: (() -> Void)? = nil) { navigation.showToast(message, tone: tone, actionTitle: actionTitle, onAction: onAction) }
    func chromePrefsPayload() -> [String: JSONValue] { settings.chromePrefsPayload() }
    func setPanelSheetDetent(isLarge: Bool) { settings.setPanelSheetDetent(isLarge: isLarge) }
    func loadNewSessionLastStartJSON() -> String? { settings.loadNewSessionLastStartJSON() }
    func saveNewSessionLastStartJSON(_ json: String) { settings.saveNewSessionLastStartJSON(json) }
    func isPickerUsageExpanded(deviceID: String, agentID: String) -> Bool { settings.isPickerUsageExpanded(deviceID: deviceID, agentID: agentID) }
    func setPickerUsageExpanded(deviceID: String, agentID: String, expanded: Bool) { settings.setPickerUsageExpanded(deviceID: deviceID, agentID: agentID, expanded: expanded) }
    func setAppTelemetryEnabled(_ enabled: Bool) { settings.setAppTelemetryEnabled(enabled, telemetry: telemetry) }
    func setDeviceTelemetryEnabled(deviceID: String, enabled: Bool) async throws -> DeviceSettings { try await workspace.setDeviceTelemetryEnabled(deviceID: deviceID, enabled: enabled) }
    func recordTelemetryFeature(_ feature: TelemetryFeature) { settings.recordTelemetryFeature(feature, telemetry: telemetry) }
    func recordTelemetryClientError(module: TelemetryClientErrorModule, errorCode: String?) { settings.recordTelemetryClientError(module: module, errorCode: errorCode, telemetry: telemetry) }
    func recordTelemetryPanelTab(_ tab: String) { settings.recordTelemetryPanelTab(tab, telemetry: telemetry) }

    func signInLocal(serverURL: String, email: String, password: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws { try await workspace.signInLocal(serverURL: serverURL, email: email, password: password, webOrigin: webOrigin, activateImmediately: activateImmediately) }
    func registerLocal(serverURL: String, email: String, password: String, displayName: String = "", setupToken: String? = nil, webOrigin: String? = nil, activateImmediately: Bool = true) async throws { try await workspace.registerLocal(serverURL: serverURL, email: email, password: password, displayName: displayName, setupToken: setupToken, webOrigin: webOrigin, activateImmediately: activateImmediately) }
    func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String, webOrigin: String? = nil, activateImmediately: Bool = true) async throws { try await workspace.completeOAuth(serverURL: serverURL, code: code, redirectURI: redirectURI, state: state, webOrigin: webOrigin, activateImmediately: activateImmediately) }
    func completeTokenLogin(serverURL: String, response: AuthTokenResponse, webOrigin: String? = nil, activateImmediately: Bool = true) async throws { try await workspace.completeTokenLogin(serverURL: serverURL, response: response, webOrigin: webOrigin, activateImmediately: activateImmediately) }
    func enterSignedInWorkspace() async { await workspace.enterSignedInWorkspace() }
    func signOut() async { await workspace.signOut() }
    func requestMobileQRLogin(payload: MobileLoginPayload) async throws -> String { try await workspace.requestMobileQRLogin(payload: payload) }
    func pollMobileQRLoginStatus(payload: MobileLoginPayload, requestSecret: String) async throws -> MobileLoginStatusResponse { try await workspace.pollMobileQRLoginStatus(payload: payload, requestSecret: requestSecret) }
    func exchangeMobileQRLogin(payload: MobileLoginPayload, requestSecret: String, activateImmediately: Bool = false) async throws { try await workspace.exchangeMobileQRLogin(payload: payload, requestSecret: requestSecret, activateImmediately: activateImmediately) }
    func resetLocalEncryptionVault() async { navigation.resetVaultPrompts(); await workspace.resetLocalEncryptionVault() }
    func prependSession(_ session: AAPSession, deviceID: String, previewTitle: String? = nil, forkedFromSessionID: String? = nil) { conversation.prependSession(session, deviceID: deviceID, previewTitle: previewTitle, forkedFromSessionID: forkedFromSessionID) }
    func bumpSessionToFrontOnSend(deviceID: String, sessionID: String) { conversation.bumpSessionToFrontOnSend(deviceID: deviceID, sessionID: sessionID, autoReorder: settings.autoReorderSessionOnSend) }
    func refreshSidebarMetadataIfStale() { guard workspace.hasActiveWorkspace, conversation.isAppInForeground else { return }; workspace.syncDeviceSessionWatchers(); workspace.refreshAllAccessibleDeviceProjects(force: false) }
    func handlePushDestination(_ dest: PushNotificationDestination) { navigation.handlePushDestination(dest) }
    func handleDeepLinkURL(_ url: URL) { navigation.handleDeepLinkURL(url, isSignedIn: workspace.isSignedIn, isLanOnlyMode: workspace.isLanOnlyMode, primaryLanHostName: workspace.primaryLanHost?.name) }
    func switchAccountForShareInvite() async { let preserved = navigation.pendingShareInvite; await signOut(); navigation.pendingShareInvite = preserved }

    func isSharedDevice(_ deviceID: String?) -> Bool { workspace.isSharedDevice(deviceID) }
    func localSharedDeviceColor(for deviceID: String) -> String? { workspace.localSharedDeviceColor(for: deviceID) }
    func setLocalSharedDeviceColor(_ colorID: String?, for deviceID: String) { workspace.setLocalSharedDeviceColor(colorID, for: deviceID) }
    func leaveSharedDevice(deviceID: String) async throws { try await workspace.leaveSharedDevice(deviceID: deviceID) }
    func notifyTrustStateChanged() { workspace.notifyTrustStateChanged() }
    func isDevicePaired(_ deviceID: String) -> Bool { workspace.isDevicePaired(deviceID) }
    func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool { workspace.isDeviceDowngraded(device) }
    func requestNormalModeFallbackPrompt(deviceID: String) { navigation.requestNormalModeFallbackPrompt(deviceID: deviceID) }
    func dismissNormalModeFallbackPrompt(deviceID: String) { navigation.dismissNormalModeFallbackPrompt(deviceID: deviceID) }
    func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool { workspace.isDeviceAccessible(device) }
    func resolveTrustedDeviceLabel(for record: DeviceTrustRecord) -> String { workspace.resolveTrustedDeviceLabel(for: record) }
    func resolveDeviceDisplayName(deviceID: String) -> String { workspace.resolveDeviceDisplayName(deviceID: deviceID) }
    func subscriptionUsageSupported(deviceID: String, agentID: String) -> Bool? { workspace.subscriptionUsageSupported(deviceID: deviceID, agentID: agentID) }
    func updateAgentUsageCapabilities(deviceID: String, agents: [AgentsListResponseAgentInfo]) { workspace.updateAgentUsageCapabilities(deviceID: deviceID, agents: agents) }
    func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) { workspace.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported) }
    func ensureAgentUsageCapabilities(deviceID: String) async { await workspace.ensureAgentUsageCapabilities(deviceID: deviceID) }
    func removeLocalDeviceTrust(_ deviceID: String) async { await workspace.removeLocalDeviceTrust(deviceID) }
    func removeDevicePairing(_ deviceID: String) async { await workspace.removeLocalDeviceTrust(deviceID) }
    func confirmNormalModeFallback(deviceID: String) async {
        guard !navigation.isConfirmingNormalFallback else { return }
        navigation.isConfirmingNormalFallback = true
        defer { navigation.isConfirmingNormalFallback = false }
        await workspace.confirmNormalModeFallback(deviceID: deviceID)
    }
    func loadSubscriptionUsage(deviceID: String, agentID: String, force: Bool = false) { workspace.loadSubscriptionUsage(deviceID: deviceID, agentID: agentID, force: force) }
    func clearCache() async { await workspace.clearCache() }
    func visibleSessions(forDeviceIDs deviceIDs: [String]) -> [MergedSessionItem] { workspace.visibleSessions(forDeviceIDs: deviceIDs) }
    func hiddenItems(for deviceID: String) -> (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) { workspace.hiddenItems(for: deviceID) }
    func sidebarSections(deviceIDs: [String], filterDeviceID: String = "all", filterAgentID: String = "all", globalSortOverride: SessionSortMode? = nil) -> (pinned: [ResolvedSidebarProject], regular: [ResolvedSidebarProject], recentTemporary: [MergedSessionItem]) { workspace.sidebarSections(deviceIDs: deviceIDs, filterDeviceID: filterDeviceID, filterAgentID: filterAgentID, globalSortOverride: globalSortOverride) }
    func refreshDeviceSessionsDirect(deviceID: String) async { await workspace.refreshDeviceSessionsDirect(deviceID: deviceID) }
    func renameDevice(deviceID: String, name: String) async throws { try await workspace.renameDevice(deviceID: deviceID, name: name) }
    func setDeviceColor(deviceID: String, color: String?) async throws { try await workspace.setDeviceColor(deviceID: deviceID, color: color) }
    func deleteDevice(deviceID: String) async throws { try await workspace.deleteDevice(deviceID: deviceID) }
    func refreshDeviceMetadata(deviceID: String) async { await workspace.refreshDeviceMetadata(deviceID: deviceID) }
    func refreshDevicesOnce() async { await workspace.refreshDevicesOnce() }

    func deviceConnectionKind(_ deviceID: String) -> DeviceConnectionKind { workspace.deviceConnectionKind(deviceID) }
    func isLanDirectDevice(_ deviceID: String) -> Bool { workspace.isLanDirectDevice(deviceID) }
    func isCloudRelayedLanDevice(_ deviceID: String) -> Bool { workspace.isCloudRelayedLanDevice(deviceID) }
    func isLanDevice(_ deviceID: String) -> Bool { workspace.isLanDevice(deviceID) }
    func devicesJsonForBridge() -> JSONValue? { workspace.devicesJsonForBridge() }
    func firstLevelKnownDeviceIDs() -> Set<String> { workspace.firstLevelKnownDeviceIDs() }
    func enterLanWorkbench() async { await workspace.enterLanWorkbench() }
    func disconnectLanPrimaryHost() async { await workspace.disconnectLanPrimaryHost() }
    func addOrUpdatePairedLanDevice(_ record: LanDirectDeviceRecord, winningEndpoint: LanEndpointSpec?, activateImmediately: Bool = false) async { await workspace.addOrUpdatePairedLanDevice(record, winningEndpoint: winningEndpoint, activateImmediately: activateImmediately) }
    func refreshLanDirectDevice(deviceID: String, boundScope: Scope? = nil) async { await workspace.refreshLanDirectDevice(deviceID: deviceID, boundScope: boundScope) }
    func refreshCloudRelayedPeers(hostDeviceID: String? = nil) async { await workspace.refreshCloudRelayedPeers(hostDeviceID: hostDeviceID) }
    func observeAccountScopeChanges(owner: AnyObject, _ handler: @escaping @MainActor (Scope) -> Void) { workspace.observeAccountScopeChanges(owner: owner, handler) }
    func removeAccountScopeObserver(owner: AnyObject) { workspace.removeAccountScopeObserver(owner: owner) }
    func refreshSessionLists() { workspace.refreshSessionLists() }
    func syncDeviceSessionWatchers(forceRestart: Bool = false) { workspace.syncDeviceSessionWatchers(forceRestart: forceRestart) }
    func refreshEncryptedDeviceSessions(deviceID: String) async { await workspace.refreshEncryptedDeviceSessions(deviceID: deviceID) }

    func captureProjectDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken { workspace.captureProjectDeviceLifecycle(deviceID: deviceID) }
    func reorderProject(_ project: ResolvedSidebarProject, within list: [ResolvedSidebarProject], toIndex: Int) async throws { try await workspace.reorderProject(project, within: list, toIndex: toIndex) }
    func reorderSession(_ session: MergedSessionItem, within list: [MergedSessionItem], toIndex: Int) async throws { try await workspace.reorderSession(session, within: list, toIndex: toIndex) }
    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async { await workspace.setDeviceSortMode(deviceID: deviceID, mode: mode) }
    func toggleSessionPinned(_ item: MergedSessionItem) async { await workspace.toggleSessionPinned(item) }
    func markSessionRead(deviceID: String, sessionID: String) async { await workspace.markSessionRead(deviceID: deviceID, sessionID: sessionID) }
    func renameSession(deviceID: String, sessionID: String, title: String) async throws { try await workspace.renameSession(deviceID: deviceID, sessionID: sessionID, title: title) }
    @discardableResult func hideProject(deviceID: String, projectID: String?, cwd: String, name: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? { try await workspace.hideProject(deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, lifecycle: lifecycle) }
    @discardableResult func renameProject(deviceID: String, projectID: String?, cwd: String, currentName: String, newName: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? { try await workspace.renameProject(deviceID: deviceID, projectID: projectID, cwd: cwd, currentName: currentName, newName: newName, lifecycle: lifecycle) }
    @discardableResult func setProjectPinned(deviceID: String, projectID: String?, cwd: String, name: String, pinned: Bool, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> String? { try await workspace.setProjectPinned(deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, pinned: pinned, lifecycle: lifecycle) }
    @discardableResult func unhideProject(deviceID: String, projectID: String, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> Bool { try await workspace.unhideProject(deviceID: deviceID, projectID: projectID, lifecycle: lifecycle) }
    @discardableResult func setSessionHidden(deviceID: String, sessionID: String, hidden: Bool, unpin: Bool? = nil) async throws -> ProjectsListResponseProjectRecord? { try await workspace.setSessionHidden(deviceID: deviceID, sessionID: sessionID, hidden: hidden, unpin: unpin) }
    func deleteSession(deviceID: String, sessionID: String) async throws { try await workspace.deleteSession(deviceID: deviceID, sessionID: sessionID) }
    @discardableResult func createProject(deviceID: String, cwd: String, name: String?, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> ProjectRecord? { try await workspace.createProject(deviceID: deviceID, cwd: cwd, name: name, lifecycle: lifecycle) }
    @discardableResult func updateProject(deviceID: String, projectID: String, name: String? = nil, pinned: Bool? = nil, archived: Bool? = nil, lifecycle: ProjectDeviceLifecycleToken? = nil) async throws -> Bool { try await workspace.updateProject(deviceID: deviceID, projectID: projectID, name: name, pinned: pinned, archived: archived, lifecycle: lifecycle) }
    func markAllSessionsRead(deviceID: String? = nil) async { await workspace.markAllSessionsRead(deviceID: deviceID) }
    func refreshDeviceProjects(deviceID: String) async { await workspace.refreshDeviceProjects(deviceID: deviceID) }

    func isLanDirectOrLanOnly(_ deviceID: String) -> Bool { settings.isLanDirectOrLanOnly(deviceID) }
    func shouldRedactLocalNotification(for deviceID: String) -> Bool { settings.shouldRedactLocalNotification(for: deviceID) }
    func isViewingTarget(deviceID: String, sessionID: String?, encrypted: Bool) -> Bool { settings.isViewingTarget(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted) }
    func handleAPNsDeviceToken(_ tokenData: Data) async { await settings.handleAPNsDeviceToken(tokenData) }
    func handleJPushRegistrationID(_ registrationID: String) async { await settings.handleJPushRegistrationID(registrationID) }
    func setPushEnabled(_ enabled: Bool) async { await settings.setPushEnabled(enabled) }
    func syncPushToStartRegistration(force: Bool = false) async { await settings.syncPushToStartRegistration(force: force) }
    func hydratePushPreferences() async { await settings.hydratePushPreferences() }
    func setNotifySharedActivity(_ enabled: Bool) async { await settings.setNotifySharedActivity(enabled) }
    func markSessionInterrupted(deviceID: String, sessionID: String) { conversation.markSessionInterrupted(deviceID: deviceID, sessionID: sessionID) }
    func clearSessionInterrupted(deviceID: String, sessionID: String) { conversation.clearSessionInterrupted(deviceID: deviceID, sessionID: sessionID) }
    func syncLiveActivity(explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []) { conversation.syncLiveActivity(explicitInteractionAlerts: explicitInteractionAlerts) }
}
