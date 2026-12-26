// Process-root assembly container for iOS Alpha (Wave C-4b-1).
//
// Invariants:
// - Strictly NOT `@Observable`: never introduces a global invalidation root.
// - ZERO forwarding properties and ZERO business forwarding methods: exposes only the assembled
//   `AppKernel`, 4 independent `@Observable` UI Stores (`NavigationStore`, `WorkspaceStore`,
//   `SettingsStore`, `ConversationStore`), and 3 thin Apple platform coordinators
//   (`LiveActivityCoordinator`, `AppUpdateChecker`, `TelemetryReporter`).
// - All cross-store and platform bindings use strictly weak captures and release cleanly on
//   `kernel.appScope` disposal (zero retain cycles).

import AAClientCore
import Foundation
import UIKit

@MainActor
final class AppShellAssembly {
    let kernel: AppKernel
    let navigation: NavigationStore
    let workspace: WorkspaceStore
    let settings: SettingsStore
    let conversation: ConversationStore
    let liveActivity: LiveActivityCoordinator
    let updateChecker: AppUpdateChecker
    let telemetry: TelemetryReporter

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
        let clock = SystemClockService()
        let eventDedup = SharedNotificationEventDedup(clock: clock)
        let defaultNotificationDriver: IOSNotificationService? = notificationService == nil
            ? IOSNotificationService(eventDedup: eventDedup)
            : nil
        let drivers = AppKernelDrivers(
            http: URLSessionHttpService(),
            lanHttp: URLSessionHttpService.directLan(),
            secretStore: LegacySecretStoreAdapter(store: secrets),
            legacySecrets: secrets,
            clock: clock,
            kvStorage: kvStorage ?? UserDefaultsKvStorage(),
            appRuntime: appRuntime,
            appRuntimeFactory: { rootScope in
                let driver = IOSAppRuntimeService(initialLifecycle: initialLifecycle)
                driver.attach(to: rootScope)
                return driver
            },
            lanDiscovery: lanDiscovery ?? IOSLanDiscoveryService(),
            cacheStorage: activeCacheStorage,
            notification: notificationService ?? defaultNotificationDriver,
            eventDedup: eventDedup,
            configMigrations: IOSConfigMigrations.all(),
            pushFallbackRoute: .disabled,
            pushDeviceLabel: UIDevice.current.name,
            apnsBuildEnvironment: apnsEnv,
            liveActivitiesEnabledKey: IOSConfigKeys.liveActivitiesEnabled,
            liveActivityPushToStartKey: IOSConfigKeys.liveActivityPushToStartEnabled,
            liveActivityExpandOnProgressKey: IOSConfigKeys.liveActivityExpandOnProgress
        )
        let kernel = try! AppKernel(drivers: drivers)
        let liveActivity = LiveActivityCoordinator(
            auth: kernel.auth,
            appScope: kernel.appScope,
            eventDedup: kernel.eventDedup
        )
        if let iosDriver = defaultNotificationDriver {
            iosDriver.attachLiveActivityCoordinator(liveActivity)
            _ = kernel.appScope.effect { iosDriver.close() }
        }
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

    func bootstrap() async {
        settings.startTelemetryIfNeeded(telemetry: telemetry)
        settings.startAppUpdateChecksIfNeeded(updateChecker: updateChecker) { [weak conversation] in
            conversation?.isAppInForeground ?? true
        }
        #if DEBUG
        if await DebugLaunch.apply(to: self) { await kernel.accountLifecycle.bootstrap(skipRestore: true); return }
        #endif
        await kernel.accountLifecycle.bootstrap()
        #if DEBUG
        if workspace.hasActiveWorkspace { DebugLaunch.applyPostAuthOptions(to: self) }
        #endif
    }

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
}
