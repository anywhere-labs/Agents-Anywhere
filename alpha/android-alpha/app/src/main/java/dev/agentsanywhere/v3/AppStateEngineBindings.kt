package dev.agentsanywhere.v3

import android.content.Context
import android.net.Uri
import android.os.Looper
import android.util.Log
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.auth.AccountLifecycleEvent
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.push.NotificationPolicyEvent
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenPublishing
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.push.PushRuntimeSnapshot
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Pure UI snapshot/event projection adapter binding Cordis-Lite Core `AppKernel.accountLifecycle`
 * and `AppKernel.notificationEngine` to Compose-observed state on [AppState], plus deep-link /
 * OIDC / cold-process push-bridge routing.
 */
internal class AppStateEngineBindings(
    private val state: AppState,
) {
    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null

    fun attach() {
        state.kernel.accountLifecycle.watch(state.appScope, emitCurrent = true) { snap ->
            runOnMain {
                if (state.accountLifecycleSnapshot.revision <= snap.revision) {
                    state.accountLifecycleSnapshot = snap
                }
            }
        }
        state.kernel.accountLifecycle.watchEvents(state.appScope) { event ->
            runOnMain { handleAccountLifecycleEvent(event) }
        }
        state.kernel.notificationEngine.watch(state.appScope, emitCurrent = true) { snap ->
            runOnMain {
                if (state.notificationPolicySnapshot.revision <= snap.revision) {
                    state.notificationPolicySnapshot = snap
                }
            }
        }
        state.kernel.notificationEngine.watchEvents(state.appScope) { event ->
            runOnMain { handleNotificationPolicyEvent(event) }
        }
        wirePushRuntimeBridge()
    }

    fun pushActiveNotificationContext() {
        state.kernel.notificationEngine.updateActiveContext { prev ->
            prev.copy(
                activeSession = state.activeSession,
                activeInteractions = state.activeInteractions,
                checklistProgress = state.checklistProgress,
            )
        }
    }

    private fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            block()
        } else {
            state.appScope.launch { block() }
        }
    }

    private fun wirePushRuntimeBridge() {
        val publisher = (state.appScope.get(PeripheralKeys.notification) ?: state.notificationService) as? PushTokenPublishing
        PushRuntimeBridge.attach(
            onRegistrationId = { regId ->
                publisher?.publishPushToken(PushTokenUpdate(PushTokenProviderKind.JPUSH, regId))
            },
            onDestinationOpened = { dest ->
                state.appScope.launch { handlePushDestination(dest) }
            },
        )
        state.publishPushRuntimeSnapshot()
    }

    private fun handleAccountLifecycleEvent(event: AccountLifecycleEvent) {
        when (event) {
            AccountLifecycleEvent.ResetTransientControllers -> state.resetTransientControllersForScopeRotation()
            is AccountLifecycleEvent.EnteredSignedOut -> {
                state.keepAliveTimedOut = false
                state.mainHasActiveTerminals = false
                state.sheetHasActiveTerminals = false
                LiveKeepAliveService.stop(state.app)
                state.bridgeCoordinator.cancelAllActiveStreams()
                state.sharedDeviceColors = emptyMap()
                state.dismissedNormalFallbackIds = emptySet()
                state.manualNormalFallbackDeviceId = null
                state.unpairConfirmDeviceId = null
                state.activatedEncryptedDevices.clear()
                state.trustStoreRevision += 1
                state.destination = PrimaryDestination.NewSession()
            }
            is AccountLifecycleEvent.EnteredCloudPending -> {
                state.bridgeCoordinator.cancelAllActiveStreams()
            }
            is AccountLifecycleEvent.EnteredSignedIn -> {
                state.bridgeCoordinator.cancelAllActiveStreams()
                state.accountCacheStore = event.resources.cacheStore
                state.cache = event.resources.cache
                state.wireTunnelPoolRevocation()
                state.attachmentTransfer = AttachmentTransferService(
                    auth = state.auth,
                    tunnels = state.tunnelPool,
                    httpService = state.peripheralServices.http,
                    clock = state.peripheralServices.clock,
                    ownerScope = event.accountScope,
                    onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
                )
                state.observeSubscriptionUsageStore()
                state.sharedDeviceColors = state.loadSharedDeviceColors()
                state.dismissedNormalFallbackIds = emptySet()
                state.manualNormalFallbackDeviceId = null
                state.unpairConfirmDeviceId = null
                state.activatedEncryptedDevices.clear()
                state.trustStoreRevision += 1
                state.wireMainBridge()
                state.pendingShareInviteToken?.let { token ->
                    state.pendingShareInviteToken = null
                    state.shareAcceptToken = token
                }
                flushPendingPushDestinations()
            }
            is AccountLifecycleEvent.EnteredLan -> {
                state.accountCacheStore = event.resources.cacheStore
                state.cache = event.resources.cache
                state.wireTunnelPoolRevocation()
                state.attachmentTransfer = AttachmentTransferService(
                    auth = state.auth,
                    tunnels = state.tunnelPool,
                    httpService = state.peripheralServices.http,
                    clock = state.peripheralServices.clock,
                    ownerScope = event.accountScope,
                    onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
                )
                state.observeSubscriptionUsageStore()
                state.wireMainBridge()
                flushPendingPushDestinations()
            }
            is AccountLifecycleEvent.EncryptedDevicesWarmed -> {
                if (state.activeAccountScopeKey == event.accountKey) {
                    state.activatedEncryptedDevices.addAll(event.localE2eeDeviceIds)
                    state.trustStoreRevision += 1
                }
            }
            AccountLifecycleEvent.ClearUiOverlays -> {
                state.debugDemoActive = false
                state.drawerOpen = false
                PushRuntimeBridge.pendingDestinations.clear()
            }
            AccountLifecycleEvent.CompleteOnboardingRequested -> state.completeOnboarding()
            is AccountLifecycleEvent.ToastMessage -> state.showToast(event.message, event.tone)
            is AccountLifecycleEvent.WebOriginResolved -> Unit
        }
    }

    private fun handleNotificationPolicyEvent(event: NotificationPolicyEvent) {
        when (event) {
            is NotificationPolicyEvent.ToastMessage -> state.showToast(event.message, event.tone)
            is NotificationPolicyEvent.RuntimeMirrorUpdated -> {
                PushRuntimeBridge.updateSnapshot(
                    PushRuntimeSnapshot(
                        isAppForegrounded = event.mirror.isAppForegrounded,
                        activeDeviceId = event.mirror.activeDeviceId,
                        activeSessionId = event.mirror.activeSessionId,
                        sharedDeviceIds = event.mirror.sharedDeviceIds,
                        preferences = event.mirror.preferences,
                    ),
                )
            }
            NotificationPolicyEvent.EvaluateBackgroundKeepAlive -> state.evaluateBackgroundKeepAlive()
            is NotificationPolicyEvent.FeatureUsed -> {
                if (!state.debugDemoActive) state.telemetry.recordFeatureUsed(event.feature)
            }
        }
    }

    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String {
        val started = state.auth.startOidc(serverUrl, AppChannelConfig.current.oidcRedirectUri)
        pendingOidcServerUrl = serverUrl
        pendingOidcState = started.state
        return started.authorizeUrl
    }

    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) {
        val url = prepareOidcAuthorizeUrl(serverUrl)
        CustomTabsLauncher.open(context, url, darkTheme = darkTheme)
    }

    fun handleDeepLink(uri: Uri) {
        val raw = uri.toString()
        if (LanCrypto.parseLanPairingUri(raw) != null) {
            state.openAddLanDeviceSheet(initialUri = raw)
            return
        }
        ShareInviteLinkParser.parse(raw)?.let { parsed ->
            state.openShareInvite(parsed.token, parsed.serverOrigin)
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
                state.showToast("登录状态校验失败，请重试", "danger")
                return
            }
            state.scope.launch {
                try {
                    state.kernel.accountLifecycle.completeOidc(
                        serverUrl = serverUrl,
                        code = code,
                        state = st,
                        redirectUri = AppChannelConfig.current.oidcRedirectUri,
                    )
                    pendingOidcServerUrl = null
                    pendingOidcState = null
                } catch (err: Throwable) {
                    state.showToast(err.message ?: "登录未完成，请重试", "danger")
                }
            }
        }
    }

    fun handlePushDestination(dest: PushNotificationDestination) {
        if (!state.canEnterWorkspace) {
            PushRuntimeBridge.pendingDestinations.enqueue(dest)
            return
        }
        navigateToPushDestination(dest)
    }

    fun flushPendingPushDestinations() {
        val pending = PushRuntimeBridge.pendingDestinations.drainIfReady(state.canEnterWorkspace)
        val latest = pending.lastOrNull() ?: return
        navigateToPushDestination(latest)
    }

    private fun navigateToPushDestination(dest: PushNotificationDestination) {
        val sid = dest.sessionId
        if (!dest.encryptedDevice && !sid.isNullOrBlank()) {
            state.openConversation(dest.deviceId, sid)
        } else {
            state.openDevice(dest.deviceId)
        }
    }

    fun showToast(
        message: String,
        tone: String = "default",
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ) {
        val next = ToastBanner(message = message, tone = tone, actionLabel = actionLabel, onAction = onAction)
        state.toast = next
        val durationMs = if (actionLabel != null) 4_200L else 2_400L
        state.scope.launch {
            delay(durationMs)
            if (state.toast?.id == next.id) state.toast = null
        }
    }

    private companion object {
        const val TAG = "AAv3Bindings"
    }
}
