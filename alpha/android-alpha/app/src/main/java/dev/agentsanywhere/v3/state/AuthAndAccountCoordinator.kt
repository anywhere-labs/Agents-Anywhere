package dev.agentsanywhere.v3.state

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.HelpCenterUrls
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.auth.resolveUserAvatarUrl
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.design.AvatarImageCache
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Owns cloud authentication state, OIDC/Custom Tabs login, deep-link routing (LAN pairing,
 * share invites, OIDC callbacks), account profile/avatar/help-center resolution, and
 * device-sharing REST actions.
 */
@Stable
class AuthAndAccountCoordinator(
    private val auth: AuthSession,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        fun onAuthStateChanged(next: AuthState)
        fun onOpenAddLanDeviceSheet(initialUri: String)
        fun onBeforeSignOut()
        suspend fun onUnregisterPushBeforeSignOut(clientId: String)
        fun onApplyDeviceUpsert(device: ListDevicesResponseDeviceRecord)
        fun onApplyDeviceRemoved(deviceId: String)
        suspend fun onRemoveLocalDeviceTrust(deviceId: String)
        fun onClearDeviceSettingsRequest()
        fun completeOnboarding()
        fun resolveDeviceName(deviceId: String): String
        fun showToast(message: String, tone: String = "default")
        fun recordFeatureUsed(feature: String)
    }

    var authResolved by mutableStateOf(false)
        private set
    var authState by mutableStateOf<AuthState>(auth.state.value)
        private set
    val isSignedInCloud: Boolean
        get() = authState is AuthState.SignedIn

    var serverWebOrigin by mutableStateOf<String?>(null)
        private set
    var shareAcceptToken by mutableStateOf<String?>(null)
    var pendingShareInviteToken by mutableStateOf<String?>(null)
    var pendingShareServerOrigin by mutableStateOf<String?>(null)

    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null
    private var lastProfileSyncAccountKey: String? = null
    private var lastProfileSyncAtMs: Long = 0L
    private var probedWebOriginServerUrl: String? = null

    val currentUserAvatarUrl: String?
        get() = (authState as? AuthState.SignedIn)?.let { it.user.resolvedAvatarUrl(it.serverUrl) }

    fun start() {
        authResolved = true
        scope.launch {
            auth.state.collect { next ->
                if (!host.isDebugDemoActive) {
                    authState = next
                    host.onAuthStateChanged(next)
                }
            }
        }
    }

    fun resetWebOriginOnSignOut() {
        probedWebOriginServerUrl = null
        serverWebOrigin = null
    }

    fun consumePendingShareInviteOnSignIn() {
        pendingShareInviteToken?.let { token ->
            pendingShareInviteToken = null
            shareAcceptToken = token
        }
    }

    internal fun setDebugDemoAuthState(next: AuthState) {
        authState = next
    }

    fun resolveAvatarUrl(raw: String?): String? =
        resolveUserAvatarUrl(raw, (authState as? AuthState.SignedIn)?.serverUrl)

    fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) {
        probedWebOriginServerUrl = serverUrl
        serverWebOrigin = webOrigin?.trim()?.takeIf { it.isNotEmpty() }
    }

    suspend fun ensureServerWebOriginLoaded(serverUrl: String) {
        if (host.isDebugDemoActive || probedWebOriginServerUrl == serverUrl) return
        val probed = runCatching { auth.probeConfig(serverUrl) }.getOrNull() ?: return
        probedWebOriginServerUrl = serverUrl
        if ((authState as? AuthState.SignedIn)?.serverUrl == serverUrl) {
            serverWebOrigin = probed.webOrigin?.trim()?.takeIf { it.isNotEmpty() }
        }
    }

    fun resolveHelpCenterUrl(slug: String? = null): String {
        val signedIn = authState as? AuthState.SignedIn
        val activeWebOrigin = if (signedIn != null && probedWebOriginServerUrl == signedIn.serverUrl) {
            serverWebOrigin
        } else {
            null
        }
        return HelpCenterUrls.resolveHelpUrl(
            serverUrl = signedIn?.serverUrl,
            webOrigin = activeWebOrigin,
            slug = slug,
        )
    }

    /**
     * Syncs the active account's profile (avatar, display name, plan, entitlements) from `GET /auth/me`.
     * Throttled to once per 15s when `force == false` (matching Web `workbench-provider.tsx` & iOS `AppModel`).
     */
    fun syncAccountProfile(force: Boolean = false) {
        if (host.isDebugDemoActive || authState !is AuthState.SignedIn) return
        val accountKey = auth.accountScopeKey()
        val now = System.currentTimeMillis()
        if (!force && lastProfileSyncAccountKey == accountKey && now - lastProfileSyncAtMs < PROFILE_SYNC_THROTTLE_MS) {
            return
        }
        lastProfileSyncAccountKey = accountKey
        lastProfileSyncAtMs = now
        if (force) {
            AvatarImageCache.clearFailureCooldown(currentUserAvatarUrl)
        }
        scope.launch {
            runCatching { auth.refreshProfile(force = force) }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    Log.d(TAG, "Background /auth/me sync skipped: ${err.message}")
                }
        }
    }

    // ── Authentication & Deep Links ──

    suspend fun signInLocal(serverUrl: String, email: String, password: String) {
        auth.signInLocal(serverUrl, email, password)
    }

    suspend fun enterSignedInWorkspace() {
        host.completeOnboarding()
        auth.activateStoredSession()
    }

    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String {
        val started = auth.startOidc(serverUrl, AppChannelConfig.current.oidcRedirectUri)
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
            host.onOpenAddLanDeviceSheet(raw)
            return
        }
        ShareInviteLinkParser.parse(raw)?.let { parsed ->
            openShareInvite(parsed.token, parsed.serverOrigin)
            return
        }
        if (AppChannelConfig.current.acceptsUrlScheme(uri.scheme) &&
            uri.host == "auth" &&
            uri.path?.startsWith("/callback") == true
        ) {
            val code = uri.getQueryParameter("code") ?: return
            val state = uri.getQueryParameter("state") ?: return
            val serverUrl = pendingOidcServerUrl ?: return
            if (pendingOidcState != null && pendingOidcState != state) {
                host.showToast("登录状态校验失败，请重试", "danger")
                return
            }
            scope.launch {
                try {
                    auth.completeOidc(serverUrl, code, state, AppChannelConfig.current.oidcRedirectUri)
                    pendingOidcServerUrl = null
                    pendingOidcState = null
                } catch (err: Throwable) {
                    host.showToast(err.message ?: "登录未完成，请重试", "danger")
                }
            }
        }
    }

    fun openShareInvite(token: String, serverOrigin: String? = null) {
        val clean = token.trim()
        if (clean.isEmpty()) return
        pendingShareServerOrigin = serverOrigin?.trim()?.takeIf { it.isNotEmpty() }
        if (authState is AuthState.SignedIn) {
            pendingShareInviteToken = null
            shareAcceptToken = clean
        } else {
            pendingShareInviteToken = clean
            shareAcceptToken = null
            host.showToast("请先登录账号以接受设备共享邀请")
        }
    }

    fun dismissShareAcceptSheet() {
        shareAcceptToken = null
    }

    fun switchAccountForShareInvite(token: String) {
        pendingShareInviteToken = token.trim().takeIf { it.isNotEmpty() }
        shareAcceptToken = null
        signOut()
    }

    fun signOut() {
        host.onBeforeSignOut()
        host.completeOnboarding()
        scope.launch {
            auth.clientId?.let { cid -> runCatching { host.onUnregisterPushBeforeSignOut(cid) } }
            auth.signOut()
        }
    }

    // ── Device Sharing REST Actions (`server-v3` PR #1063) ──

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        auth.listDeviceShares(deviceId)

    suspend fun createDeviceShareInvite(
        deviceId: String,
        inviteeEmail: String? = null,
        expiresInHours: Int? = 168,
        maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
    ): CreateShareInviteResponse {
        if (!host.isDebugDemoActive) host.recordFeatureUsed("device_share")
        return auth.createDeviceShareInvite(
            deviceId = deviceId,
            req = CreateShareInviteRequest(
                inviteeEmail = inviteeEmail?.trim()?.takeIf { it.isNotEmpty() },
                expiresInHours = expiresInHours,
                maxUses = maxUses,
            ),
        )
    }

    suspend fun disableAllDeviceSharing(
        deviceId: String,
        shares: List<DeviceShareMemberView>,
        invites: List<DeviceShareInviteView>,
    ): DeviceSync.DisableAllDeviceSharingResult = DeviceSync.disableAllDeviceSharing(
        shares = shares,
        invites = invites,
        revokeShare = { shareId -> auth.revokeDeviceShare(deviceId, shareId) },
        revokeInvite = { inviteId -> auth.revokeDeviceShareInvite(deviceId, inviteId).ok },
    )

    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        auth.revokeDeviceShareInvite(deviceId, inviteId).ok

    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        auth.revokeDeviceShare(deviceId, shareId)

    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        auth.previewShareInvite(token)

    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse {
        val resp = auth.acceptShareInvite(token)
        host.onApplyDeviceUpsert(resp.device)
        return resp
    }

    suspend fun leaveSharedDevice(deviceId: String) {
        val name = host.resolveDeviceName(deviceId)
        auth.leaveSharedDevice(deviceId)
        host.onRemoveLocalDeviceTrust(deviceId)
        host.onApplyDeviceRemoved(deviceId)
        host.onClearDeviceSettingsRequest()
        host.showToast("已退出「$name」的共享。", "success")
    }

    companion object {
        private const val TAG = "AAv3Auth"
        private const val PROFILE_SYNC_THROTTLE_MS = 15_000L
    }
}
