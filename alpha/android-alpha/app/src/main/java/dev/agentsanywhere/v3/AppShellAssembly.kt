package dev.agentsanywhere.v3

import android.app.Application
import android.os.Build
import android.util.Log
import dev.agentsanywhere.v3.bridge.AppBridgeCoordinator
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.auth.AccountLifecycleEvent
import dev.agentsanywhere.v3.core.kernel.*
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.NotificationPolicyEvent
import dev.agentsanywhere.v3.core.services.*
import dev.agentsanywhere.v3.data.*
import dev.agentsanywhere.v3.debug.DebugDemoSeeder
import dev.agentsanywhere.v3.platform.*
import dev.agentsanywhere.v3.push.*
import dev.agentsanywhere.v3.security.DeviceTrustAndShareController
import dev.agentsanywhere.v3.security.ShellDeviceTrustHost
import dev.agentsanywhere.v3.session.*
import dev.agentsanywhere.v3.settings.*
import dev.agentsanywhere.v3.stores.*
import dev.agentsanywhere.v3.sync.DeviceRpcActions
import dev.agentsanywhere.v3.sync.SidebarProjectionController
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator
import dev.agentsanywhere.v3.topology.LanUiActions
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Minimal process-root composition container for Android Alpha (Wave C-4b-2).
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/App/AppShellAssembly.swift`.
 *
 * Invariants:
 * - ZERO Compose reactive state (`mutableStateOf` / `mutableIntStateOf` / `derivedStateOf`).
 * - ZERO forwarding properties and ZERO business forwarding methods: exposes only [kernel],
 *   the 4 independent thin UI Stores ([navigation], [workspace], [settings], [conversation]),
 *   and thin Android platform bridges / UI action coordinators.
 */
class AppShellAssembly(
    internal val app: Application,
    val webPool: WebViewPool,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val defaultDispatcher: CoroutineDispatcher = Dispatchers.Default,
    kvStorage: KvStorageService? = null,
    appRuntime: AppRuntimeService? = null,
    lanDiscovery: LanDiscoveryService? = null,
    cacheStorage: CacheStorageService? = null,
    notificationService: NotificationService? = null,
) {
    private val secureStore = KeystoreSecureStore(app)
    val liveUpdates = LiveUpdateManager(app)
    private val lanMeshHttpClient = OkHttpService.defaultDirectLanMeshOkHttpClient()

    /** Authoritative Core runtime kernel owning `appScope`, 8 peripheral drivers, and Core domains. */
    val kernel: AppKernel = AppKernel(
        drivers = AppKernelDrivers(
            http = OkHttpService(ioDispatcher = ioDispatcher),
            lanHttp = OkHttpService.directLan(ioDispatcher = ioDispatcher),
            secretStore = SecureStoreAdapter(secureStore, ioDispatcher = ioDispatcher),
            secureStore = secureStore,
            clock = SystemClockService(),
            kvStorage = kvStorage ?: AndroidConfigMigrations.defaultKvStorage(app, ioDispatcher),
            appRuntime = appRuntime ?: AndroidAppRuntimeService(app),
            lanDiscovery = lanDiscovery ?: AndroidLanDiscoveryService(app),
            cacheStorage = cacheStorage ?: AndroidFileCacheStorageService(app),
            notification = notificationService,
            notificationFactory = { rootScope, _, _ ->
                AndroidNotificationService(app, liveUpdates).also { driver ->
                    rootScope.effect { driver.close() }
                }
            },
            eventDedup = PushRuntimeBridge.dedup,
            configMigrations = AndroidConfigMigrations.all(),
            mainDispatcher = mainDispatcher,
            ioDispatcher = ioDispatcher,
            onScopeError = { err, ctx -> Log.w(TAG, "Scope cleanup error ($ctx): ${err.message}", err) },
            onConfigError = { err, ctx -> Log.w("AAv3Config", "LocalConfig error ($ctx): ${err.message}", err) },
            tunnelPoolFactory = ::buildAndroidTunnelPool,
            onLanDebugLog = { msg -> Log.d(TAG, msg) },
            onWorkspaceSyncInfoLog = { msg -> Log.i("AAv3Sync", msg) },
            onWorkspaceSyncWarnLog = { msg -> Log.w("AAv3Sync", msg) },
            pushTokenProvider = AndroidJPushTokenProvider(app),
            pushDeviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
            liveUpdatesEnabledConfigKey = AndroidConfigKeys.liveUpdatesEnabled,
            notifySharedActivityLatestConfigKey = AndroidConfigKeys.notifySharedActivityLatest,
            onAccountDebugLog = { msg -> Log.d("AAv3Account", msg) },
            onNotificationDebugLog = { msg -> Log.d("AAv3Push", msg) },
            onNotificationWarnLog = { msg -> Log.w("AAv3Push", msg) },
            subscriptionUsageFetcher = { deviceId, agentId, refresh ->
                val boundAccount = kernel.accountScope
                val res = workspace.fetchSubscriptionUsage(deviceId, agentId, refresh)
                if (!boundAccount.isDisposed) {
                    runCatching { boundAccount.launch { workspace.recordAgentUsageSupport(deviceId, agentId, res.supported) } }
                }
                res
            },
        ),
    ).also { AndroidConfigMigrations.migrateLegacyDraftsIfNeeded(app, it.localConfig) }

    // ── 4 Independent Thin UI Stores ──
    val navigation: NavigationStore = NavigationStore(kernel)
    val workspace: WorkspaceStore = WorkspaceStore(kernel) { err ->
        Log.d(TAG, "Drive progress report ignored: ${err.message}")
    }
    val settings: SettingsStore = SettingsStore(kernel, ioDispatcher)
    val conversation: ConversationStore = ConversationStore(kernel)

    // ── Thin Android Platform Bridges & UI Action Coordinators ──
    val telemetry = AndroidTelemetryHost(
        app = app,
        serverUrlProvider = { if (workspace.debugDemoActive) null else kernel.auth.serverUrl },
        config = kernel.localConfig,
        httpService = OkHttpService.anonymousTelemetry(ioDispatcher = ioDispatcher),
        clock = kernel.peripherals.clock,
        ownerScope = kernel.appScope,
    )
    internal val lanUiActions = LanUiActions(this)
    internal val deviceTopology = DeviceTopologyCoordinator(this, ioDispatcher)
    internal val deviceTrust = DeviceTrustAndShareController(ShellDeviceTrustHost(this), ioDispatcher)
    internal val sidebarProjection = SidebarProjectionController(this)
    internal val deviceRpcActions = DeviceRpcActions(this)
    internal val bridgeCoordinator = AppBridgeCoordinator(this, ioDispatcher, defaultDispatcher)
    internal val keepAliveCoordinator = BackgroundKeepAliveCoordinator(this, ioDispatcher) {
        kernel.workspaceSyncEngine.cancelAllDeviceWatchers()
        conversationRuntime.stopWatch(clearState = false)
        kernel.workspaceSyncEngine.stopControlPlaneWatch()
        bridgeCoordinator.cancelAllActiveStreams()
    }
    internal val appUpdateCoordinator = AppUpdateCoordinator(
        app = app, config = kernel.localConfig, appScope = kernel.appScope, clock = kernel.peripherals.clock,
        ioDispatcher = ioDispatcher, isDebugDemoActive = { workspace.debugDemoActive },
        isAppForegrounded = { conversation.isAppForegrounded },
        isUpdateSheetOpen = { navigation.updateSheetOpen }, setUpdateSheetOpen = { navigation.updateSheetOpen = it },
        onShowToast = { m, t, a, cb -> navigation.showToast(m, t, a, cb) },
        onCopyToClipboard = { bridgeCoordinator.copyToClipboard(it) },
    )
    internal val appRuntimeController = AppRuntimeController(this)
    internal val conversationRuntime = ConversationRuntimeController(ShellConversationRuntimeHost(this), defaultDispatcher)
    internal val conversationActions = ConversationActionExecutor(ShellConversationActionHost(this, ioDispatcher), conversationRuntime)
    internal val debugDemoSeeder = DebugDemoSeeder(app, this)

    init {
        wireStoreBindings()
        AppRuntimeWiring.attach(
            kernel.appScope, kernel.peripherals.appRuntime, kernel.peripherals.clock, mainDispatcher,
            AppRuntimeLifecycleHost(
                onForeground = { appRuntimeController.onForeground() },
                onBackground = { appRuntimeController.onBackground() },
                onNetworkAvailable = { appRuntimeController.onNetworkAvailable() },
            ),
        )
        kernel.accountLifecycle.start()
    }

    private fun wireStoreBindings() {
        val initialPool = kernel.tunnels
        kernel.accountScope.effect { withContext(ioDispatcher) { initialPool.closeAll() } }
        conversation.bindPlatformProviders({ settings.keepAliveServiceActive }, { conversationRuntime.conversationScope })
        navigation.bindRouteHooks(
            NavigationRouteHooks(
                isDebugDemoActive = { workspace.debugDemoActive },
                isSignedInCloud = { workspace.isSignedInCloud },
                isDeviceEncryptedAndPaired = { id ->
                    val enc = (workspace.devices.firstOrNull { it.id == id }?.modeHint == "encrypted") || kernel.tunnels.requiresE2ee(id)
                    enc to if (enc) deviceTopology.isDevicePaired(id) else null
                },
                activateEncryptedDevice = { deviceTopology.activateEncryptedDevice(it) },
                stopConversationWatch = { conversationRuntime.stopWatch(clearState = it) },
                openOrReconnectConversation = { d, s -> conversationRuntime.openOrReconnect(d, s) },
                navigateMainForDestination = { d, enc, paired -> bridgeCoordinator.navigateMainForDestination(d, overrideEncrypted = enc, overridePaired = paired) },
                syncLiveUpdateFromMerged = { conversation.syncLiveUpdateFromMerged() },
                recordFeatureUsed = { telemetry.recordFeatureUsed(it) },
            ),
        )
        workspace.attach(::handleAccountLifecycleEvent) { settings.publishPushRuntimeSnapshot() }
        settings.attach(::handleNotificationPolicyEvent, { bridgeCoordinator.broadcastChromePrefs() }) { conversation.syncTerminalState(it) }
        lanUiActions.attach(kernel.appScope)
        sidebarProjection.attach(kernel.appScope)
        settings.wirePushRuntimeBridge { dest ->
            navigation.handlePushDestination(dest, workspace.canEnterWorkspace, navigation::openConversation) { navigation.openDevice(it) }
        }
        workspace.observeSubscriptionUsageStore()
        deviceTrust.wireTunnelPoolRevocation()
        bridgeCoordinator.wireDeviceFileReader()
        bridgeCoordinator.wireMainBridge()
        keepAliveCoordinator.wireKeepAliveServiceCallbacks()
        webPool.setOnRenderProcessCrash { if (!workspace.debugDemoActive) telemetry.recordClientError("webview", "webview_crash") }
        telemetry.start()
        appUpdateCoordinator.start()
    }

    private fun buildAndroidTunnelPool(req: AppKernelTunnelPoolRequest): DeviceTunnelPool = DeviceTunnelPool(
        issuer = req.issuer, trustStore = req.trustStore, identityStore = req.identityStore, clock = req.clock,
        ownerScope = req.ownerScope, ioDispatcher = req.ioDispatcher, userDisplayNameProvider = req.userDisplayNameProvider,
        lanRouteResolver = req.lanRouteResolver, lanHttpClient = req.lanHttpClient, lanProber = req.lanProber,
        lanMeshHttpClient = lanMeshHttpClient,
        onConnectionResult = { c, o, ms, e -> if (!workspace.debugDemoActive) telemetry.recordConnectionResult(c, o, ms, e) },
    )

    private fun handleAccountLifecycleEvent(event: AccountLifecycleEvent) {
        when (event) {
            AccountLifecycleEvent.ResetTransientControllers -> {
                conversationRuntime.stopWatch(clearState = true)
                deviceTrust.onAccountScopeReset()
                bridgeCoordinator.onAccountScopeReset()
                keepAliveCoordinator.onAccountScopeReset()
                conversation.resetSendingFlags()
            }
            is AccountLifecycleEvent.EnteredSignedOut -> {
                settings.keepAliveTimedOut = false
                conversation.resetTerminalsForSignOut()
                LiveKeepAliveService.stop(app)
                bridgeCoordinator.cancelAllActiveStreams()
                navigation.resetForSignOut()
            }
            is AccountLifecycleEvent.EnteredCloudPending -> bridgeCoordinator.cancelAllActiveStreams()
            is AccountLifecycleEvent.EnteredSignedIn -> {
                bridgeCoordinator.cancelAllActiveStreams()
                workspace.rebindAccountResources(event.resources.cache, event.accountScope)
                deviceTrust.wireTunnelPoolRevocation()
                bridgeCoordinator.wireMainBridge()
                workspace.sharedDeviceColors = deviceTopology.loadSharedDeviceColors()
                navigation.resetTrustPrompts()
                navigation.consumePendingShareInviteOnSignIn()
                navigation.flushPendingPushDestinations(workspace.canEnterWorkspace, navigation::openConversation) { navigation.openDevice(it) }
            }
            is AccountLifecycleEvent.EnteredLan -> {
                workspace.rebindAccountResources(event.resources.cache, event.accountScope)
                deviceTrust.wireTunnelPoolRevocation()
                bridgeCoordinator.wireMainBridge()
                navigation.flushPendingPushDestinations(workspace.canEnterWorkspace, navigation::openConversation) { navigation.openDevice(it) }
            }
            AccountLifecycleEvent.ClearUiOverlays -> navigation.clearOverlaysOnSignOut()
            AccountLifecycleEvent.CompleteOnboardingRequested -> settings.completeOnboarding()
            is AccountLifecycleEvent.ToastMessage -> navigation.showToast(event.message, event.tone)
            else -> Unit
        }
    }

    private fun handleNotificationPolicyEvent(event: NotificationPolicyEvent) {
        when (event) {
            is NotificationPolicyEvent.ToastMessage -> navigation.showToast(event.message, event.tone)
            NotificationPolicyEvent.EvaluateBackgroundKeepAlive -> keepAliveCoordinator.evaluateBackgroundKeepAlive()
            is NotificationPolicyEvent.FeatureUsed -> if (!workspace.debugDemoActive) telemetry.recordFeatureUsed(event.feature)
            is NotificationPolicyEvent.RuntimeMirrorUpdated -> Unit
        }
    }

    companion object {
        private const val TAG = "AAv3Assembly"
    }
}
