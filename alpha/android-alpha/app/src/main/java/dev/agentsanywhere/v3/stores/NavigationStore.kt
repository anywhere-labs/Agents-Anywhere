package dev.agentsanywhere.v3.stores

import dev.agentsanywhere.v3.i18n.l10n

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.NewSessionPrefill
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.ToastBanner
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.sync.markSessionRead
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.anywherelabs.uikit.MenuRequest
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Platform-bridge callbacks wired by the app shell when navigating between top-level routes. */
data class NavigationRouteHooks(
    val isDebugDemoActive: () -> Boolean = { false },
    val isSignedInCloud: () -> Boolean = { false },
    val isDeviceEncryptedAndPaired: (deviceId: String) -> Pair<Boolean, Boolean?> = { false to null },
    val activateEncryptedDevice: (deviceId: String) -> Unit = {},
    val stopConversationWatch: (clearState: Boolean) -> Unit = {},
    val openOrReconnectConversation: (deviceId: String, sessionId: String) -> Unit = { _, _ -> },
    val navigateMainForDestination: (dest: PrimaryDestination, overrideEncrypted: Boolean?, overridePaired: Boolean?) -> Unit = { _, _, _ -> },
    val syncLiveUpdateFromMerged: () -> Unit = {},
    val recordFeatureUsed: (feature: String) -> Unit = {},
)

/**
 * Pure UI navigation, sheet/dialog/popover, toast, and deep-link routing Store for Android Compose.
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/Stores/NavigationStore.swift`.
 *
 * Invariants:
 * - Zero domain state machines or network sync loops; owns only UI routing & transient overlay state.
 * - Independent `@Stable` Compose snapshot state so toggling sheets/drawers/toasts never invalidates
 *   [WorkspaceStore] or [SettingsStore].
 * - Zero `Application`/`AppShellAssembly` dependency — can be mounted headlessly against a Fake `AppKernel`.
 */
@Stable
class NavigationStore(
    private val kernel: AppKernel,
) {
    private val _destination = mutableStateOf<PrimaryDestination>(PrimaryDestination.NewSession())
    var destination: PrimaryDestination
        get() = _destination.value
        set(value) {
            _destination.value = value
            val conv = value as? PrimaryDestination.Conversation
            kernel.notificationEngine.setActiveDestination(conv?.deviceId, conv?.sessionId)
        }

    var drawerOpen by mutableStateOf(false)
    var splitSidebarOpen by mutableStateOf(true)

    // Native sheets & overlays
    var panelSheet by mutableStateOf<PanelSheetState?>(null)
    var complexWebSheet by mutableStateOf<ComplexWebSheetState?>(null)
    var deviceSettingsRequest by mutableStateOf<DeviceSettingsRequest?>(null)
    var settingsOpen by mutableStateOf(false)
    var pendingSettingsSection by mutableStateOf<String?>(null)
    var onSettingsWebNav: ((tab: String, path: String?, slotId: String?) -> Boolean)? = null
    var onDeviceSettingsWebNav: ((tab: String) -> Boolean)? = null
    var updateSheetOpen by mutableStateOf(false)
    var newConversationOpen by mutableStateOf(false)
    var newSessionPrefill by mutableStateOf(NewSessionPrefill())
    var sasPairingSheet by mutableStateOf<SasPairingUiState?>(null)
    var addLanDeviceSheetOpen by mutableStateOf(false)
    var addLanFromSignIn by mutableStateOf(false)
    var pendingLanPairingUri by mutableStateOf<String?>(null)
    var debugLanConnectInitialMode by mutableStateOf<String?>(null)
    var shareAcceptToken by mutableStateOf<String?>(null)
    var pendingShareInviteToken by mutableStateOf<String?>(null)
    var pendingShareServerOrigin by mutableStateOf<String?>(null)
    var sessionDetailsOpen by mutableStateOf(false)
    var exportContextOpen by mutableStateOf(false)
    var renameSessionPrompt by mutableStateOf<Triple<String, String, String>?>(null)
    var activeMenu by mutableStateOf<MenuRequest?>(null)
    var activeOverlay by mutableStateOf<ActiveNativeOverlay?>(null)
    var toast by mutableStateOf<ToastBanner?>(null)

    // Trust / normal-mode fallback prompts
    var dismissedNormalFallbackIds by mutableStateOf<Set<String>>(emptySet())
    var manualNormalFallbackDeviceId by mutableStateOf<String?>(null)
    var confirmingNormalFallback by mutableStateOf(false)
    var unpairConfirmDeviceId by mutableStateOf<String?>(null)
    var unpairingDevice by mutableStateOf(false)

    // Debug-only UI preview toggles
    var debugForceScrollToBottom by mutableStateOf(false)
    var debugTodoExpanded by mutableStateOf(false)
    var debugSettingsInitialAbout by mutableStateOf(false)
    var debugSettingsInitialPage by mutableStateOf<String?>(null)

    // Pending OIDC state while Chrome Custom Tabs is active
    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null
    private var routeHooks: NavigationRouteHooks = NavigationRouteHooks()

    fun bindRouteHooks(hooks: NavigationRouteHooks) {
        routeHooks = hooks
    }

    fun openConversation(deviceId: String, sessionId: String) {
        activeMenu = null
        drawerOpen = false
        if (!kernel.appScope.isDisposed) {
            runCatching { kernel.appScope.launch { kernel.peripherals.notification.dismiss(listOf("$deviceId::$sessionId")) } }
        }
        kernel.notificationEngine.recordSessionOpened(deviceId, sessionId)
        routeHooks.activateEncryptedDevice(deviceId)
        val dest = PrimaryDestination.Conversation(deviceId, sessionId)
        destination = dest
        kernel.notificationEngine.publishRuntimeSnapshot()
        routeHooks.syncLiveUpdateFromMerged()
        val acct = kernel.accountScope
        if (!acct.isDisposed) {
            runCatching { acct.launch { kernel.workspaceSyncEngine.markSessionRead(deviceId, sessionId) } }
        }
        routeHooks.navigateMainForDestination(dest, null, null)
        if (!routeHooks.isDebugDemoActive()) {
            routeHooks.openOrReconnectConversation(deviceId, sessionId)
        }
    }

    fun openDevice(deviceId: String, tab: String? = null, closeDrawer: Boolean = true) {
        activeMenu = null
        if (closeDrawer) drawerOpen = false
        routeHooks.stopConversationWatch(true)
        val (isEncrypted, paired) = routeHooks.isDeviceEncryptedAndPaired(deviceId)
        if (paired != false) {
            routeHooks.activateEncryptedDevice(deviceId)
        }
        val dest = PrimaryDestination.Device(deviceId, tab)
        destination = dest
        if (!routeHooks.isDebugDemoActive()) {
            when (tab?.trim()?.lowercase()) {
                "terminals" -> routeHooks.recordFeatureUsed("terminal")
                "files" -> routeHooks.recordFeatureUsed("files")
                "previews" -> routeHooks.recordFeatureUsed("port_preview")
            }
        }
        kernel.notificationEngine.publishRuntimeSnapshot()
        routeHooks.navigateMainForDestination(dest, isEncrypted, paired)
    }

    fun openDrive(path: String = "/") {
        if (!routeHooks.isSignedInCloud()) return
        activeMenu = null
        drawerOpen = false
        routeHooks.stopConversationWatch(true)
        val dest = PrimaryDestination.Drive(path)
        destination = dest
        routeHooks.navigateMainForDestination(dest, null, null)
    }

    fun openOrches() {
        activeMenu = null
        drawerOpen = false
        routeHooks.stopConversationWatch(true)
        destination = PrimaryDestination.Orches
        if (!routeHooks.isDebugDemoActive()) routeHooks.recordFeatureUsed("orches_cloud")
        routeHooks.navigateMainForDestination(PrimaryDestination.Orches, null, null)
    }

    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null) {
        activeMenu = null
        drawerOpen = false
        routeHooks.stopConversationWatch(true)
        newSessionPrefill = NewSessionPrefill(deviceId, agentId, cwd)
        destination = PrimaryDestination.NewSession(deviceId, agentId, cwd)
    }

    fun openPanelSheet(tab: String, path: String? = null, slotId: String? = null, terminalId: String? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        if (!routeHooks.isDebugDemoActive()) {
            when (tab.trim().lowercase()) {
                "terminal" -> routeHooks.recordFeatureUsed("terminal")
                "files", "file" -> routeHooks.recordFeatureUsed("files")
                "diff" -> routeHooks.recordFeatureUsed("git_diff")
            }
        }
        panelSheet = PanelSheetState(conv.deviceId, conv.sessionId, tab, path, slotId, terminalId)
    }

    fun openDeviceSettings(deviceId: String, section: DeviceSettingsSection? = null) {
        activeMenu = null
        deviceSettingsRequest = DeviceSettingsRequest(deviceId = deviceId, initialSection = section)
    }

    fun openRenameConversationPrompt(deviceId: String, sessionId: String, currentTitle: String) {
        renameSessionPrompt = Triple(deviceId, sessionId, currentTitle)
    }

    fun openShareInvite(token: String, serverOrigin: String? = null, isSignedInCloud: Boolean) {
        val clean = token.trim()
        if (clean.isEmpty()) return
        pendingShareServerOrigin = serverOrigin?.trim()?.takeIf { it.isNotEmpty() }
        if (isSignedInCloud) {
            pendingShareInviteToken = null
            shareAcceptToken = clean
        } else {
            pendingShareInviteToken = clean
            shareAcceptToken = null
            showToast(l10n("请先登录账号以接受设备共享邀请"))
        }
    }

    fun dismissShareAcceptSheet() {
        shareAcceptToken = null
    }

    fun switchAccountForShareInvite(token: String, onSignOut: () -> Unit) {
        pendingShareInviteToken = token.trim().takeIf { it.isNotEmpty() }
        shareAcceptToken = null
        onSignOut()
    }

    fun activeNormalFallbackDevice(workspace: WorkspaceStore): ListDevicesResponseDeviceRecord? {
        val list = workspace.normalModeDowngradeDevices
        val manual = manualNormalFallbackDeviceId
        return if (manual != null) {
            list.firstOrNull { it.id == manual }
        } else {
            list.firstOrNull { it.id !in dismissedNormalFallbackIds }
        }
    }

    fun consumePendingShareInviteOnSignIn() {
        pendingShareInviteToken?.let { token ->
            pendingShareInviteToken = null
            shareAcceptToken = token
        }
    }

    fun resetTrustPrompts() {
        dismissedNormalFallbackIds = emptySet()
        manualNormalFallbackDeviceId = null
        unpairConfirmDeviceId = null
    }

    fun resetForSignOut() {
        resetTrustPrompts()
        destination = PrimaryDestination.NewSession()
    }

    fun clearOverlaysOnSignOut() {
        drawerOpen = false
        PushRuntimeBridge.pendingDestinations.clear()
    }

    fun showToast(
        message: String,
        tone: String = "default",
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ) {
        val next = ToastBanner(message = message, tone = tone, actionLabel = actionLabel, onAction = onAction)
        toast = next
        if (kernel.appScope.isDisposed) return
        val durationMs = if (actionLabel != null) 4_200L else 2_400L
        runCatching {
            kernel.appScope.launch {
                delay(durationMs)
                if (toast?.id == next.id) toast = null
            }
        }
    }

    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String {
        val started = kernel.auth.startOidc(serverUrl, AppChannelConfig.current.oidcRedirectUri)
        pendingOidcServerUrl = serverUrl
        pendingOidcState = started.state
        return started.authorizeUrl
    }

    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) {
        val url = prepareOidcAuthorizeUrl(serverUrl)
        CustomTabsLauncher.open(context, url, darkTheme = darkTheme)
    }

    fun handleDeepLink(
        uri: Uri,
        onOpenLanPairing: (String) -> Unit,
        onOpenShareInvite: (token: String, serverOrigin: String?) -> Unit,
    ) {
        val raw = uri.toString()
        if (LanCrypto.parseLanPairingUri(raw) != null) {
            onOpenLanPairing(raw)
            return
        }
        ShareInviteLinkParser.parse(raw)?.let { parsed ->
            onOpenShareInvite(parsed.token, parsed.serverOrigin)
            return
        }
        if (AppChannelConfig.current.acceptsUrlScheme(uri.scheme) &&
            uri.host == "auth" &&
            uri.path?.startsWith("/callback") == true
        ) {
            val code = uri.getQueryParameter("code") ?: return
            val st = uri.getQueryParameter("state") ?: return
            val serverUrl = pendingOidcServerUrl ?: return
            if (pendingOidcState != null && pendingOidcState != st) {
                showToast(l10n("登录状态校验失败，请重试"), "danger")
                return
            }
            if (kernel.appScope.isDisposed) return
            runCatching {
                kernel.appScope.launch {
                    try {
                        kernel.accountLifecycle.completeOidc(
                            serverUrl = serverUrl,
                            code = code,
                            state = st,
                            redirectUri = AppChannelConfig.current.oidcRedirectUri,
                        )
                        pendingOidcServerUrl = null
                        pendingOidcState = null
                    } catch (err: Throwable) {
                        showToast(err.message ?: l10n("登录未完成，请重试"), "danger")
                    }
                }
            }
        }
    }

    fun handlePushDestination(
        dest: PushNotificationDestination,
        canEnterWorkspace: Boolean,
        onOpenConversation: (deviceId: String, sessionId: String) -> Unit,
        onOpenDevice: (deviceId: String) -> Unit,
    ) {
        if (!canEnterWorkspace) {
            PushRuntimeBridge.pendingDestinations.enqueue(dest)
            return
        }
        navigateToPushDestination(dest, onOpenConversation, onOpenDevice)
    }

    fun flushPendingPushDestinations(
        canEnterWorkspace: Boolean,
        onOpenConversation: (deviceId: String, sessionId: String) -> Unit,
        onOpenDevice: (deviceId: String) -> Unit,
    ) {
        val pending = PushRuntimeBridge.pendingDestinations.drainIfReady(canEnterWorkspace)
        val latest = pending.lastOrNull() ?: return
        navigateToPushDestination(latest, onOpenConversation, onOpenDevice)
    }

    private fun navigateToPushDestination(
        dest: PushNotificationDestination,
        onOpenConversation: (deviceId: String, sessionId: String) -> Unit,
        onOpenDevice: (deviceId: String) -> Unit,
    ) {
        val sid = dest.sessionId
        if (!dest.encryptedDevice && !sid.isNullOrBlank()) {
            onOpenConversation(dest.deviceId, sid)
        } else {
            onOpenDevice(dest.deviceId)
        }
    }
}
