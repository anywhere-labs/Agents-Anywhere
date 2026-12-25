package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.HttpService
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.SecretStoreService
import dev.agentsanywhere.v3.core.services.SecureStoreAdapter
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import java.util.UUID

@Serializable
data class StoredSessionRecord(
    @SerialName("server_url") val serverUrl: String,
    @SerialName("refresh_token") val refreshToken: String,
    @SerialName("client_id") val clientId: String,
    val user: UserView,
)

sealed interface AuthState {
    data object SignedOut : AuthState
    data class SignedIn(
        val serverUrl: String,
        val clientId: String,
        val user: UserView,
    ) : AuthState
}

/**
 * Single-flight authentication and token manager.
 *
 * Security & resilience invariants:
 * - `access_token` is held strictly in memory (never written to disk or JS).
 * - `refresh_token` and `client_id` are persisted inside [SecureStore] (Android Keystore AES-GCM).
 * - Concurrent 401 / expiry refreshes are coalesced behind a coroutine [Mutex].
 * - Only a definitive server HTTP 401 on `/auth/refresh` clears credentials; network blips or 5xx
 *   errors NEVER falsely sign the user out.
 */
class AuthSession(
    private val secureStore: SecureStore,
    private val httpClientFactory: (String) -> ControlHttpClient = { url -> ControlHttpClient(url) },
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val storageKey: String = DEFAULT_STORAGE_KEY,
    private val clock: ClockService? = null,
    private val secretStoreService: SecretStoreService? = null,
) {
    constructor(
        secureStore: SecureStore,
        httpService: HttpService,
        clock: ClockService? = null,
        secretStoreService: SecretStoreService? = null,
        storageKey: String = DEFAULT_STORAGE_KEY,
    ) : this(
        secureStore = secureStore,
        httpClientFactory = { url -> ControlHttpClient(url, httpService) },
        nowMs = { clock?.nowMs() ?: System.currentTimeMillis() },
        storageKey = storageKey,
        clock = clock,
        secretStoreService = secretStoreService,
    )

    private val refreshMutex = Mutex()
    private fun currentNowMs(): Long = clock?.nowMs() ?: nowMs()

    @Volatile private var accessToken: String? = null
    @Volatile private var accessExpiresAtMs: Long = 0L
    @Volatile private var stored: StoredSessionRecord? = loadStored()
    @Volatile private var cachedHttp: ControlHttpClient? = null
    @Volatile private var onUnauthorizedHandler: (() -> Unit)? = null

    private val _state = MutableStateFlow(toAuthState(stored))
    val state: StateFlow<AuthState> = _state.asStateFlow()

    val isSignedIn: Boolean get() = stored != null
    val serverUrl: String? get() = stored?.serverUrl
    val clientId: String? get() = stored?.clientId
    val currentUser: UserView? get() = stored?.user

    /**
     * Returns the persisted [AuthState.SignedIn] record even while the session is awaiting
     * explicit workspace activation (`cloud_pending`), or `null` when signed out.
     */
    fun currentSignedInState(): AuthState.SignedIn? =
        stored?.let { AuthState.SignedIn(serverUrl = it.serverUrl, clientId = it.clientId, user = it.user) }

    /**
     * Registers a callback fired outside [refreshMutex] whenever `/auth/refresh` returns a
     * definitive HTTP 401 and local credentials are cleared. Returns a disposer.
     */
    fun setOnUnauthorizedHandler(handler: (() -> Unit)?): dev.agentsanywhere.v3.core.scope.Disposable {
        onUnauthorizedHandler = handler
        if (handler == null) return {}
        return {
            if (onUnauthorizedHandler === handler) {
                onUnauthorizedHandler = null
            }
        }
    }

    fun accountScopeKey(): String {
        val current = stored ?: return "anonymous"
        return "${current.serverUrl}::${current.user.id}"
    }

    fun httpClient(): ControlHttpClient {
        val url = stored?.serverUrl
            ?: throw ControlHttpException(401, "not_signed_in", "Not signed in to a control server", retryable = false)
        val existing = cachedHttp
        if (existing != null && existing.baseUrl == url) return existing
        return httpClientFactory(url).also { cachedHttp = it }
    }

    suspend fun probeConfig(serverUrl: String): AuthConfigResponse =
        httpClientFactory(ControlHttpClient.normalizeServerUrl(serverUrl)).authConfig()

    suspend fun signInLocal(
        serverUrl: String,
        email: String,
        password: String,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        val client = httpClientFactory(normalized)
        val cid = existingOrNewClientId(normalized)
        val tokens = client.login(email = email, password = password, clientId = cid, clientPlatform = "android")
        return commitTokens(normalized, client, tokens, cid, activateImmediately = activateImmediately)
    }

    suspend fun registerLocal(
        serverUrl: String,
        email: String,
        password: String,
        displayName: String,
        setupToken: String? = null,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        val client = httpClientFactory(normalized)
        val cid = existingOrNewClientId(normalized)
        val tokens = client.register(
            email = email,
            password = password,
            displayName = displayName,
            setupToken = setupToken,
            clientId = cid,
            clientPlatform = "android",
        )
        return commitTokens(normalized, client, tokens, cid, activateImmediately = activateImmediately)
    }

    suspend fun startOidc(serverUrl: String, redirectUri: String = defaultOidcRedirectUri): OAuthStartResponse {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        return httpClientFactory(normalized).oauthStart(redirectUri)
    }

    suspend fun completeOidc(
        serverUrl: String,
        code: String,
        state: String,
        redirectUri: String = defaultOidcRedirectUri,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        val client = httpClientFactory(normalized)
        val cid = existingOrNewClientId(normalized)
        val tokens = client.oauthCallback(
            code = code,
            redirectUri = redirectUri,
            state = state,
            clientId = cid,
            clientPlatform = "android",
        )
        return commitTokens(normalized, client, tokens, cid, activateImmediately = activateImmediately)
    }

    // ── Mobile QR Code Login (4-step flow mirrored from iOS QRCodeLoginView) ──

    suspend fun requestMobileQrLogin(
        payload: MobileLoginPayload,
        deviceName: String,
    ): MobileLoginRequestResponse {
        val normalized = ControlHttpClient.normalizeServerUrl(payload.resolvedServerUrl)
        val client = httpClientFactory(normalized)
        val cid = existingOrNewClientId(normalized)
        return client.requestMobileLogin(
            userId = payload.userId,
            loginToken = payload.loginToken,
            deviceName = deviceName,
            clientId = cid,
            clientPlatform = "android",
        )
    }

    suspend fun pollMobileQrLoginStatus(
        payload: MobileLoginPayload,
        requestSecret: String,
    ): MobileLoginStatusResponse {
        val normalized = ControlHttpClient.normalizeServerUrl(payload.resolvedServerUrl)
        return httpClientFactory(normalized).mobileLoginStatus(
            loginToken = payload.loginToken,
            requestSecret = requestSecret,
        )
    }

    suspend fun exchangeMobileQrLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val normalized = ControlHttpClient.normalizeServerUrl(payload.resolvedServerUrl)
        val client = httpClientFactory(normalized)
        val cid = existingOrNewClientId(normalized)
        val tokens = client.exchangeMobileLogin(
            userId = payload.userId,
            loginToken = payload.loginToken,
            requestSecret = requestSecret,
        )
        return commitTokens(normalized, client, tokens, cid, activateImmediately = activateImmediately)
    }

    // ── RFC 8628 Device Flow ──

    suspend fun startDeviceFlow(serverUrl: String, clientName: String): DeviceAuthStartResponse {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        return httpClientFactory(normalized).startDeviceFlow(clientName = clientName, platform = "android")
    }

    suspend fun pollDeviceFlow(
        serverUrl: String,
        deviceCode: String,
        activateImmediately: Boolean = true,
    ): DeviceFlowPollOutcome {
        val normalized = ControlHttpClient.normalizeServerUrl(serverUrl)
        val client = httpClientFactory(normalized)
        val outcome = client.pollDeviceFlow(deviceCode)
        if (outcome is DeviceFlowPollOutcome.Approved) {
            val cid = existingOrNewClientId(normalized)
            commitTokens(normalized, client, outcome.tokens, cid, activateImmediately = activateImmediately)
        }
        return outcome
    }

    /** Publishes an already-persisted session into [state] (used after QR / Device Flow success CTA). */
    fun activateStoredSession() {
        _state.value = toAuthState(stored)
    }

    /**
     * Returns a valid in-memory access token, performing a single-flight `/auth/refresh` when missing,
     * near expiry, or when [forceRefresh] is requested after an upstream 401.
     */
    suspend fun validAccessToken(forceRefresh: Boolean = false): String {
        val currentToken = accessToken
        if (!forceRefresh && !currentToken.isNullOrBlank() && accessExpiresAtMs - currentNowMs() > FRESH_MARGIN_MS) {
            return currentToken
        }
        var unauthorizedError: ControlHttpException? = null
        val token = withContext(NonCancellable) {
            refreshMutex.withLock {
                val rechecked = accessToken
                if (!forceRefresh && !rechecked.isNullOrBlank() && accessExpiresAtMs - currentNowMs() > FRESH_MARGIN_MS) {
                    return@withLock rechecked
                }
                if (forceRefresh && !rechecked.isNullOrBlank() && rechecked != currentToken && accessExpiresAtMs - currentNowMs() > FRESH_MARGIN_MS) {
                    return@withLock rechecked
                }
                val record = stored
                    ?: throw ControlHttpException(401, "not_signed_in", "Not signed in", retryable = false)
                val client = httpClient()
                val refreshed = try {
                    client.refresh(record.refreshToken)
                } catch (err: ControlHttpException) {
                    if (err.isUnauthorized) {
                        clearLocalSession()
                        unauthorizedError = err
                        return@withLock ""
                    }
                    throw err
                }
                commitTokens(
                    record.serverUrl,
                    client,
                    refreshed,
                    record.clientId,
                    activateImmediately = _state.value is AuthState.SignedIn,
                )
                refreshed.accessToken
            }
        }
        unauthorizedError?.let { err ->
            onUnauthorizedHandler?.invoke()
            throw err
        }
        return token
    }

    /**
     * Executes an authenticated relative-path request for `aa.native/3` `http.request`,
     * transparently retrying once after a single-flight refresh if the server answers 401.
     */
    suspend fun proxyAuthenticatedHttp(
        method: String,
        relativePath: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        scope: Scope? = null,
    ): ProxiedHttpResponse {
        val client = httpClient()
        val token = validAccessToken(forceRefresh = false)
        val first = client.proxyRelativeRequest(method, relativePath, headers, body, token, scope = scope)
        if (first.status != 401) return first
        val refreshed = validAccessToken(forceRefresh = true)
        return client.proxyRelativeRequest(method, relativePath, headers, body, refreshed, scope = scope)
    }

    private suspend fun <T> withAuthenticatedClient(block: suspend (ControlHttpClient, String) -> T): T {
        val client = httpClient()
        return try {
            block(client, validAccessToken(forceRefresh = false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            block(client, validAccessToken(forceRefresh = true))
        }
    }

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        withAuthenticatedClient { client, token -> client.listDeviceShares(token, deviceId) }

    suspend fun createDeviceShareInvite(
        deviceId: String,
        req: CreateShareInviteRequest,
    ): CreateShareInviteResponse =
        withAuthenticatedClient { client, token -> client.createDeviceShareInvite(token, deviceId, req) }

    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): OkResponse =
        withAuthenticatedClient { client, token -> client.revokeDeviceShareInvite(token, deviceId, inviteId) }

    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        withAuthenticatedClient { client, token -> client.revokeDeviceShare(token, deviceId, shareId) }

    suspend fun leaveSharedDevice(deviceId: String): RevokeShareResponse =
        withAuthenticatedClient { client, token -> client.leaveSharedDevice(token, deviceId) }

    suspend fun previewShareInvite(inviteToken: String): ShareInvitePreviewResponse =
        withAuthenticatedClient { client, token -> client.previewShareInvite(token, inviteToken) }

    suspend fun acceptShareInvite(inviteToken: String): AcceptShareInviteResponse =
        withAuthenticatedClient { client, token -> client.acceptShareInvite(token, inviteToken) }

    suspend fun refreshProfile(force: Boolean = false): UserView {
        val snapshot = stored
            ?: throw ControlHttpException(401, "not_signed_in", "Not signed in", retryable = false)
        val expectedServerUrl = snapshot.serverUrl
        val expectedUserId = snapshot.user.id
        val client = httpClient()
        val user = try {
            client.me(validAccessToken(false), force = force)
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.me(validAccessToken(true), force = force)
        }
        refreshMutex.withLock {
            val current = stored ?: return@withLock
            if (current.serverUrl != expectedServerUrl || current.user.id != expectedUserId) {
                return@withLock
            }
            if (current.user != user) {
                val updated = current.copy(user = user)
                stored = updated
                persistStored(updated)
                _state.value = toAuthState(updated)
            }
        }
        return user
    }

    suspend fun signOut() {
        val record = stored
        val client = cachedHttp ?: record?.let { httpClientFactory(it.serverUrl) }
        clearLocalSession()
        if (record != null && client != null) {
            runCatching { client.logout(record.refreshToken) }
        }
    }

    private suspend fun commitTokens(
        serverUrl: String,
        client: ControlHttpClient,
        tokens: AuthTokenResponse,
        fallbackClientId: String,
        activateImmediately: Boolean,
    ): AuthState.SignedIn {
        val resolvedClientId = tokens.clientId.ifBlank { fallbackClientId }
        val resolvedRefresh = tokens.refreshToken.ifBlank { stored?.refreshToken.orEmpty() }
        val record = StoredSessionRecord(
            serverUrl = serverUrl,
            refreshToken = resolvedRefresh,
            clientId = resolvedClientId,
            user = tokens.user,
        )
        accessToken = tokens.accessToken
        accessExpiresAtMs = currentNowMs() + tokens.expiresIn.coerceAtLeast(30L) * 1_000L
        stored = record
        cachedHttp = client
        persistStored(record)
        val signedIn = AuthState.SignedIn(serverUrl = serverUrl, clientId = resolvedClientId, user = tokens.user)
        if (activateImmediately) {
            _state.value = signedIn
        }
        return signedIn
    }

    private suspend fun clearLocalSession() {
        accessToken = null
        accessExpiresAtMs = 0L
        stored = null
        cachedHttp = null
        val asyncStore = secretStoreService
        if (asyncStore != null) {
            asyncStore.remove(storageKey)
            if ((asyncStore as? SecureStoreAdapter)?.underlying !== secureStore) {
                secureStore.remove(storageKey)
            }
        } else {
            secureStore.remove(storageKey)
        }
        _state.value = AuthState.SignedOut
    }

    private suspend fun existingOrNewClientId(serverUrl: String): String {
        val existing = stored?.takeIf { it.serverUrl == serverUrl }?.clientId
        if (!existing.isNullOrBlank()) return existing
        val key = "$CLIENT_ID_PREFIX${serverUrl.hashCode()}"
        val asyncStore = secretStoreService
        val fromStore = if (asyncStore != null) asyncStore.get(key) else secureStore.get(key)
        fromStore?.takeIf { it.isNotBlank() }?.let { return it }
        val fresh = "android-${UUID.randomUUID()}"
        if (asyncStore != null) {
            asyncStore.set(key, fresh)
            if ((asyncStore as? SecureStoreAdapter)?.underlying !== secureStore) {
                secureStore.put(key, fresh)
            }
        } else {
            secureStore.put(key, fresh)
        }
        return fresh
    }

    private fun loadStored(): StoredSessionRecord? {
        val raw = secureStore.get(storageKey) ?: return null
        return runCatching { AAJsonWithDefaults.decodeFromString<StoredSessionRecord>(raw) }.getOrNull()
    }

    private suspend fun persistStored(record: StoredSessionRecord) {
        val encoded = AAJsonWithDefaults.encodeToString(StoredSessionRecord.serializer(), record)
        val asyncStore = secretStoreService
        if (asyncStore != null) {
            asyncStore.set(storageKey, encoded)
            if ((asyncStore as? SecureStoreAdapter)?.underlying !== secureStore) {
                secureStore.put(storageKey, encoded)
            }
        } else {
            secureStore.put(storageKey, encoded)
        }
    }

    /** Hydrates persisted session asynchronously from [secretStoreService] when no sync store was preloaded. */
    suspend fun restoreFromSecretStore(): AuthState {
        if (stored != null) return _state.value
        val raw = secretStoreService?.get(storageKey) ?: return _state.value
        val decoded = runCatching { AAJsonWithDefaults.decodeFromString<StoredSessionRecord>(raw) }.getOrNull()
            ?: return _state.value
        stored = decoded
        val next = toAuthState(decoded)
        _state.value = next
        return next
    }

    private fun toAuthState(record: StoredSessionRecord?): AuthState =
        if (record == null) AuthState.SignedOut
        else AuthState.SignedIn(serverUrl = record.serverUrl, clientId = record.clientId, user = record.user)

    companion object {
        const val DEFAULT_STORAGE_KEY = "aa.v3.auth.session"
        const val DEFAULT_OIDC_REDIRECT_URI = "agents-anywhere://auth/callback"
        val defaultOidcRedirectUri: String
            get() = dev.agentsanywhere.v3.core.AppChannelConfig.current.oidcRedirectUri
        private const val CLIENT_ID_PREFIX = "aa.v3.client_id."
        private const val FRESH_MARGIN_MS = 60_000L

        fun withOkHttp(secureStore: SecureStore, okHttpClient: OkHttpClient): AuthSession =
            AuthSession(secureStore = secureStore, httpClientFactory = { url -> ControlHttpClient(url, okHttpClient) })

        /**
         * Resolves peripheral services ([PeripheralKeys.http], [PeripheralKeys.clock],
         * [PeripheralKeys.secretStore]) lexically from [scope] and builds an [AuthSession].
         */
        fun fromScope(
            scope: Scope,
            fallbackSecureStore: SecureStore? = null,
            storageKey: String = DEFAULT_STORAGE_KEY,
        ): AuthSession {
            val httpService = scope.require(PeripheralKeys.http)
            val clockService = scope.require(PeripheralKeys.clock)
            val secretService = scope.require(PeripheralKeys.secretStore)
            val syncStore = fallbackSecureStore
                ?: (secretService as? SecureStoreAdapter)?.underlying
                ?: InMemorySecureStore()
            return AuthSession(
                secureStore = syncStore,
                httpService = httpService,
                clock = clockService,
                secretStoreService = secretService,
                storageKey = storageKey,
            )
        }
    }
}
