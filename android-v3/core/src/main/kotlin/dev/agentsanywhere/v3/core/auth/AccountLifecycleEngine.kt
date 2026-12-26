/*
 * Pure Core `AccountLifecycleEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
 *
 * 1:1 symmetric with iOS `AAClientCore/Auth/AccountLifecycleEngine.swift`.
 *
 * Guarantees:
 * - Zero Android SDK / Compose / UI imports.
 * - Single authoritative orchestrator for cold-start session restoration, cloud auth flows,
 *   LAN-only workbench transitions, sign-out / HTTP 401 teardown, account-scoped resource
 *   binding (`AppKernel.bindAccountResources`), `webOrigin` probing, and throttled `/auth/me`
 *   profile refreshes.
 * - Broadcasts immutable snapshots & typed lifecycle events via shared Layer 1 `ScopedSnapshotHub`.
 */
package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.kernel.BoundAccountResources
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.NotificationPolicyEngine
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.NotificationService
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEngine
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext

/** Authoritative immutable snapshot emitted by [AccountLifecycleEngine] via [ScopedSnapshotHub]. */
public data class AccountLifecycleEngineSnapshot(
    public val lifecycle: AccountLifecycleSnapshot = AccountLifecycleSnapshot(
        status = AccountLifecycleStatus.SignedOut,
        accountEpoch = 0L,
        accountScopeKey = null,
        accessExpiresAtMs = null,
        refreshInFlight = false,
    ),
    public val signedInProfile: AuthState.SignedIn? = null,
    public val hasResolvedAuth: Boolean = false,
    public val serverUrl: String = "",
    public val serverWebOrigin: String? = null,
    public val probedWebOriginServerUrl: String? = null,
    public val activeAccountScopeKey: String? = null,
    public val boundResources: BoundAccountResources? = null,
    public val revision: Long = 0L,
) {
    public val currentUser: UserView?
        get() = signedInProfile?.user

    public val authState: AuthState
        get() = if (lifecycle.status == AccountLifecycleStatus.SignedIn) {
            signedInProfile ?: AuthState.SignedOut
        } else {
            AuthState.SignedOut
        }

    public val isSignedInCloud: Boolean get() = lifecycle.isSignedIn
    public val isCloudPending: Boolean get() = lifecycle.isCloudPending
    public val lanOnlyMode: Boolean get() = lifecycle.isLanMode
    public val canEnterWorkspace: Boolean get() = lifecycle.hasActiveWorkspace
}

/** Typed lifecycle events emitted by [AccountLifecycleEngine] so UI shells react without reverse Host callbacks. */
public sealed interface AccountLifecycleEvent {
    public data object ResetTransientControllers : AccountLifecycleEvent
    public data class EnteredSignedOut(public val accountScope: Scope) : AccountLifecycleEvent
    public data class EnteredCloudPending(public val accountScope: Scope) : AccountLifecycleEvent
    public data class EnteredSignedIn(
        public val accountKey: String,
        public val accountScope: Scope,
        public val resources: BoundAccountResources,
    ) : AccountLifecycleEvent
    public data class EnteredLan(
        public val accountScope: Scope,
        public val resources: BoundAccountResources,
    ) : AccountLifecycleEvent
    public data class EncryptedDevicesWarmed(
        public val accountKey: String,
        public val localE2eeDeviceIds: Set<String>,
    ) : AccountLifecycleEvent
    public data class WebOriginResolved(
        public val serverUrl: String,
        public val webOrigin: String?,
    ) : AccountLifecycleEvent
    public data object ClearUiOverlays : AccountLifecycleEvent
    public data object CompleteOnboardingRequested : AccountLifecycleEvent
    public data class ToastMessage(
        public val message: String,
        public val tone: String = "default",
    ) : AccountLifecycleEvent
}

/**
 * Pure Core account authentication & workspace lifecycle engine owned by `AppKernel`.
 */
public class AccountLifecycleEngine(
    private val appScope: Scope,
    private val accountSession: AccountSessionService,
    private val auth: AuthSession,
    private val localConfig: LocalConfigService,
    private val lanTopology: LanTopologyEngine,
    private val workspaceSyncEngine: WorkspaceSyncEngine,
    private val notificationEngine: NotificationPolicyEngine,
    private val control: ControlPlaneClient,
    private val tunnelsProvider: () -> DeviceTunnelPool?,
    private val notificationService: NotificationService,
    private val identityStore: ClientIdentityStore,
    private val clock: ClockService,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val bindAccountResources: (accountId: String?, accountScopeKey: String, accountScope: Scope) -> BoundAccountResources,
    private val unbindAccountConfig: () -> Unit,
    private val onError: ((Throwable, String) -> Unit)? = null,
    private val onDebugLog: ((String) -> Unit)? = null,
) {
    private val lock = Any()
    private val snapshotHub = ScopedSnapshotHub<AccountLifecycleEngineSnapshot>(
        onError = onError,
        revisionOf = { it.revision },
    )
    private val eventHub = ScopedSnapshotHub<AccountLifecycleEvent>(onError = onError)

    private var started: Boolean = false
    private var lifecycleDisposer: Disposable? = null
    private var lastHandledEpoch: Long = -1L
    private var suspendedState: Boolean = false
    private var debugSignedInOverride: AuthState.SignedIn? = null
    private var lastProfileSyncAccountKey: String? = null
    private var lastProfileSyncAtMs: Long = Long.MIN_VALUE
    private var cacheHydrationJob: Job? = null
    private var revisionCounter: Long = 0L

    @Volatile
    private var currentSnapshot: AccountLifecycleEngineSnapshot = run {
        val initialLifecycle = accountSession.snapshot
        val initialSignedIn = if (initialLifecycle.isSignedIn) auth.currentSignedInState() else null
        AccountLifecycleEngineSnapshot(
            lifecycle = initialLifecycle,
            signedInProfile = initialSignedIn,
            hasResolvedAuth = false,
            serverUrl = initialSignedIn?.serverUrl ?: localConfig.get(ClientConfigKeys.connectionServerUrl),
            serverWebOrigin = localConfig.get(ClientConfigKeys.connectionWebOrigin),
            activeAccountScopeKey = initialLifecycle.accountScopeKey,
            boundResources = null,
            revision = 0L,
        )
    }

    init {
        appScope.onAbort {
            val disposer = synchronized(lock) {
                val d = lifecycleDisposer
                lifecycleDisposer = null
                d
            }
            disposer?.invoke()
            snapshotHub.close()
            eventHub.close()
        }
    }

    public val snapshot: AccountLifecycleEngineSnapshot get() = currentSnapshot
    public val activeWatcherCount: Int get() = snapshotHub.activeCount + eventHub.activeCount

    public fun watch(
        scope: Scope,
        emitCurrent: Boolean = false,
        onChange: (AccountLifecycleEngineSnapshot) -> Unit,
    ): Disposable = snapshotHub.watch(scope, initialValue = if (emitCurrent) snapshot else null, callback = onChange)

    public fun watchEvents(
        scope: Scope,
        onEvent: (AccountLifecycleEvent) -> Unit,
    ): Disposable = eventHub.watch(scope, initialValue = null, callback = onEvent)

    public fun setSuspended(suspended: Boolean) {
        synchronized(lock) { suspendedState = suspended }
    }

    public fun isSuspended(): Boolean = synchronized(lock) { suspendedState }

    /**
     * Subscribes to [AccountSessionService] transitions, observes profile-only updates from
     * [AuthSession.state], and performs cold-start session restoration (cloud or persisted LAN).
     * Idempotent across repeated calls.
     */
    public fun start() {
        val shouldStart = synchronized(lock) {
            if (started || appScope.isDisposed) {
                false
            } else {
                started = true
                true
            }
        }
        if (!shouldStart) return

        val disposer = accountSession.onAccountScopeChanged { transition ->
            applyTransition(transition)
        }
        synchronized(lock) {
            if (appScope.isDisposed) {
                disposer()
                return
            }
            lifecycleDisposer = disposer
        }

        // Observe `auth.state` strictly for live profile updates (display name / avatar / entitlements)
        // of the active signed-in account — never for sign-in, sign-out, or scope rotation.
        launchOn(appScope) {
            auth.state.collect { next ->
                if (isSuspended()) return@collect
                val signedIn = next as? AuthState.SignedIn ?: return@collect
                val snap = currentSnapshot
                if (snap.lifecycle.status != AccountLifecycleStatus.SignedIn) return@collect
                val incomingKey = AccountSessionStateMachine.normalizeAccountScopeKey(
                    signedIn.serverUrl,
                    signedIn.user.id,
                )
                if (snap.lifecycle.accountScopeKey == incomingKey && snap.signedInProfile != signedIn) {
                    mutateAndPublish { it.copy(signedInProfile = signedIn, serverUrl = signedIn.serverUrl) }
                }
            }
        }

        bootstrapInitialState()
    }

    private fun bootstrapInitialState() {
        val initial = accountSession.snapshot
        when (initial.status) {
            AccountLifecycleStatus.SignedIn,
            AccountLifecycleStatus.CloudPending,
            AccountLifecycleStatus.Lan,
            -> {
                applyTransition(
                    AccountScopeTransition(
                        snapshot = initial,
                        accountScope = accountSession.currentAccountScope,
                    ),
                )
            }
            AccountLifecycleStatus.SignedOut -> {
                if (localConfig.get(ClientConfigKeys.connectionLanOnlyMode)) {
                    accountSession.enterLanMode()
                } else {
                    synchronized(lock) { lastHandledEpoch = initial.accountEpoch }
                    mutateAndPublish {
                        it.copy(
                            lifecycle = initial,
                            signedInProfile = null,
                            activeAccountScopeKey = null,
                            boundResources = null,
                        )
                    }
                }
            }
        }
        mutateAndPublish { it.copy(hasResolvedAuth = true) }
    }

    // ── Cloud Auth & Workspace Entrypoints ──

    public suspend fun signInLocal(
        serverUrl: String,
        email: String,
        password: String,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        clearDebugOverride()
        return accountSession.signInLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            activateImmediately = activateImmediately,
        )
    }

    public suspend fun registerLocal(
        serverUrl: String,
        email: String,
        password: String,
        displayName: String,
        setupToken: String? = null,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        clearDebugOverride()
        return accountSession.registerLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            displayName = displayName,
            setupToken = setupToken,
            activateImmediately = activateImmediately,
        )
    }

    public suspend fun completeOidc(
        serverUrl: String,
        code: String,
        state: String,
        redirectUri: String = AuthSession.defaultOidcRedirectUri,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        clearDebugOverride()
        return accountSession.completeOidc(
            serverUrl = serverUrl,
            code = code,
            state = state,
            redirectUri = redirectUri,
            activateImmediately = activateImmediately,
        )
    }

    public suspend fun exchangeMobileQrLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Boolean = false,
    ): AuthState.SignedIn {
        clearDebugOverride()
        return accountSession.exchangeMobileQrLogin(
            payload = payload,
            requestSecret = requestSecret,
            activateImmediately = activateImmediately,
        )
    }

    public suspend fun pollDeviceFlow(
        serverUrl: String,
        deviceCode: String,
        activateImmediately: Boolean = false,
    ): DeviceFlowPollOutcome {
        clearDebugOverride()
        return accountSession.pollDeviceFlow(
            serverUrl = serverUrl,
            deviceCode = deviceCode,
            activateImmediately = activateImmediately,
        )
    }

    public suspend fun enterSignedInWorkspace(): AccountLifecycleDecision {
        emitEvent(AccountLifecycleEvent.CompleteOnboardingRequested)
        return accountSession.enterSignedInWorkspace()
    }

    public fun enterLanMode(): AccountLifecycleDecision = accountSession.enterLanMode()

    public fun exitLanMode(): AccountLifecycleDecision = accountSession.exitLanMode()

    public suspend fun signOut() {
        clearDebugOverride()
        emitEvent(AccountLifecycleEvent.ClearUiOverlays)
        emitEvent(AccountLifecycleEvent.CompleteOnboardingRequested)
        if (accountSession.isSignedIn || accountSession.isCloudPending) {
            notificationEngine.unregisterPushBeforeSignOut()
        }
        accountSession.signOut()
    }

    /**
     * Debug-only helper allowing visual demo previews to drive lifecycle state through
     * [AccountSessionService] rather than bypassing it with ad-hoc UI flags.
     */
    public fun applyDebugDemoLifecycle(
        scopeLabel: String,
        signedInOverride: AuthState.SignedIn? = null,
    ) {
        synchronized(lock) {
            suspendedState = true
            debugSignedInOverride = signedInOverride
        }
        accountSession.rotateAccountScope(scopeLabel)
    }

    // ── Server Web Origin & Account Profile Sync ──

    public fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) {
        val cleaned = webOrigin?.trim()?.takeIf { it.isNotEmpty() }
        if (cleaned != null) {
            localConfig.set(ClientConfigKeys.connectionWebOrigin, cleaned)
        } else {
            localConfig.remove(ClientConfigKeys.connectionWebOrigin)
        }
        mutateAndPublish {
            it.copy(
                probedWebOriginServerUrl = serverUrl,
                serverWebOrigin = cleaned,
            )
        }
        emitEvent(AccountLifecycleEvent.WebOriginResolved(serverUrl = serverUrl, webOrigin = cleaned))
    }

    public suspend fun ensureServerWebOriginLoaded(serverUrl: String) {
        if (isSuspended()) return
        if (currentSnapshot.probedWebOriginServerUrl == serverUrl) return
        val probed = runCatching { auth.probeConfig(serverUrl) }.getOrNull() ?: return
        val cleaned = probed.webOrigin?.trim()?.takeIf { it.isNotEmpty() }
        val activeServer = (currentSnapshot.authState as? AuthState.SignedIn)?.serverUrl
        mutateAndPublish {
            it.copy(
                probedWebOriginServerUrl = serverUrl,
                serverWebOrigin = if (activeServer == serverUrl) cleaned else it.serverWebOrigin,
            )
        }
        if (activeServer == serverUrl) {
            if (cleaned != null) {
                localConfig.set(ClientConfigKeys.connectionWebOrigin, cleaned)
            } else {
                localConfig.remove(ClientConfigKeys.connectionWebOrigin)
            }
            emitEvent(AccountLifecycleEvent.WebOriginResolved(serverUrl = serverUrl, webOrigin = cleaned))
        }
    }

    public fun resolveHelpCenterUrl(slug: String? = null): String {
        val snap = currentSnapshot
        val signedIn = snap.authState as? AuthState.SignedIn
        val activeWebOrigin = if (signedIn != null && snap.probedWebOriginServerUrl == signedIn.serverUrl) {
            snap.serverWebOrigin
        } else {
            null
        }
        return HelpCenterUrls.resolveHelpUrl(
            serverUrl = signedIn?.serverUrl,
            webOrigin = activeWebOrigin,
            slug = slug,
        )
    }

    public fun syncAccountProfile(force: Boolean = false) {
        if (isSuspended()) return
        if (currentSnapshot.lifecycle.status != AccountLifecycleStatus.SignedIn) return
        val accountKey = currentSnapshot.activeAccountScopeKey ?: auth.accountScopeKey()
        val now = clock.nowMs()
        val shouldRun = synchronized(lock) {
            if (!force && lastProfileSyncAccountKey == accountKey && now - lastProfileSyncAtMs < PROFILE_SYNC_THROTTLE_MS) {
                false
            } else {
                lastProfileSyncAccountKey = accountKey
                lastProfileSyncAtMs = now
                true
            }
        }
        if (!shouldRun) return
        val boundScope = accountSession.currentAccountScope ?: return
        if (boundScope.isDisposed) return
        launchOn(boundScope) {
            runCatching { auth.refreshProfile(force = force) }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    onDebugLog?.invoke("Background /auth/me sync skipped: ${err.message}")
                }
        }
    }

    // ── Core Transition Handler ──

    internal fun applyTransition(transition: AccountScopeTransition) {
        val nextLifecycle = transition.snapshot
        val shouldApply = synchronized(lock) {
            if (lastHandledEpoch >= 0L && nextLifecycle.accountEpoch <= lastHandledEpoch) {
                false
            } else {
                lastHandledEpoch = nextLifecycle.accountEpoch
                cacheHydrationJob = null
                true
            }
        }
        if (!shouldApply) return

        val nextScope = transition.accountScope ?: accountSession.currentAccountScope ?: appScope
        lanTopology.disposeAllPeerScopes()
        notificationEngine.onAccountScopeReset()
        emitEvent(AccountLifecycleEvent.ResetTransientControllers)

        if (isSuspended()) {
            val overrideProfile = synchronized(lock) { debugSignedInOverride }
            val profile = if (nextLifecycle.status == AccountLifecycleStatus.SignedIn) {
                overrideProfile ?: auth.currentSignedInState()
            } else {
                null
            }
            mutateAndPublish {
                it.copy(
                    lifecycle = nextLifecycle,
                    signedInProfile = profile,
                    activeAccountScopeKey = nextLifecycle.accountScopeKey,
                    serverUrl = profile?.serverUrl ?: it.serverUrl,
                )
            }
            return
        }

        when (nextLifecycle.status) {
            AccountLifecycleStatus.SignedOut -> handleEnterSignedOut(nextLifecycle, nextScope)
            AccountLifecycleStatus.CloudPending -> handleEnterCloudPending(nextLifecycle, nextScope)
            AccountLifecycleStatus.SignedIn -> handleEnterSignedIn(nextLifecycle, nextScope)
            AccountLifecycleStatus.Lan -> handleEnterLan(nextLifecycle, nextScope)
        }
    }

    private fun handleEnterSignedOut(nextLifecycle: AccountLifecycleSnapshot, accountScope: Scope) {
        localConfig.set(ClientConfigKeys.connectionLanOnlyMode, false)
        localConfig.remove(ClientConfigKeys.connectionWebOrigin)
        unbindAccountConfig()
        lanTopology.hydratePersistedPeers(takeSinglePrimary = false)
        lanTopology.clearCloudLanListUnsupported()
        workspaceSyncEngine.resetForAccountScopeRotation(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
        notificationEngine.onSignedOutCleanup()

        mutateAndPublish {
            it.copy(
                lifecycle = nextLifecycle,
                signedInProfile = null,
                activeAccountScopeKey = null,
                probedWebOriginServerUrl = null,
                serverWebOrigin = null,
                boundResources = null,
            )
        }
        emitEvent(AccountLifecycleEvent.EnteredSignedOut(accountScope))

        launchOn(appScope) {
            notificationService.dismissLiveActivity()
        }
        launchOn(appScope) {
            if (!auth.isSignedIn) {
                withContext(ioDispatcher) {
                    runCatching { tunnelsProvider()?.closeAll() }
                    runCatching { control.close() }
                }
            }
        }
        lanTopology.recomputeUnifiedDevices()
    }

    private fun handleEnterCloudPending(nextLifecycle: AccountLifecycleSnapshot, accountScope: Scope) {
        localConfig.set(ClientConfigKeys.connectionLanOnlyMode, false)
        unbindAccountConfig()
        workspaceSyncEngine.setDevicesLoaded(false, null)
        mutateAndPublish {
            it.copy(
                lifecycle = nextLifecycle,
                signedInProfile = null,
                activeAccountScopeKey = nextLifecycle.accountScopeKey,
                boundResources = null,
            )
        }
        emitEvent(AccountLifecycleEvent.EnteredCloudPending(accountScope))
        lanTopology.recomputeUnifiedDevices()
        notificationEngine.publishRuntimeSnapshot()
    }

    private fun handleEnterSignedIn(nextLifecycle: AccountLifecycleSnapshot, accountScope: Scope) {
        val profile = auth.currentSignedInState()
        val accountKey = nextLifecycle.accountScopeKey ?: auth.accountScopeKey()
        localConfig.set(ClientConfigKeys.connectionLanOnlyMode, false)
        if (profile != null && profile.serverUrl.isNotBlank()) {
            localConfig.set(ClientConfigKeys.connectionServerUrl, profile.serverUrl)
        }

        val resources = bindAccountResources(accountKey, accountKey, accountScope)
        lanTopology.clearCloudLanListUnsupported()
        notificationEngine.loadLocalNotificationPreferencesForCurrentAccount()

        mutateAndPublish {
            it.copy(
                lifecycle = nextLifecycle,
                signedInProfile = profile,
                serverUrl = profile?.serverUrl ?: it.serverUrl,
                activeAccountScopeKey = accountKey,
                boundResources = resources,
            )
        }
        emitEvent(AccountLifecycleEvent.EnteredSignedIn(accountKey, accountScope, resources))

        val targetCache = resources.cache
        val targetTrustStore = resources.trustStore
        val hydration = launchOn(accountScope) {
            val (localE2eeIds, cachedDevices, slices) = withContext(ioDispatcher) {
                targetCache.purgeLegacySnapshots()
                targetTrustStore.warmCache()
                runCatching { identityStore.getOrCreateKeyPair() }
                val e2eeIds = targetTrustStore.localE2eeDeviceIds()
                val cached = targetCache.devices()
                val cachedSlices = if (cached.isNotEmpty()) {
                    targetCache.allSessionSlices(cached.map { it.id })
                } else {
                    emptyMap()
                }
                Triple(e2eeIds, cached, cachedSlices)
            }
            if (accountScope.isDisposed || currentSnapshot.activeAccountScopeKey != accountKey) return@launchOn
            emitEvent(AccountLifecycleEvent.EncryptedDevicesWarmed(accountKey, localE2eeIds))
            if (cachedDevices.isNotEmpty() && !workspaceSyncEngine.snapshot.devicesLoaded && lanTopology.snapshot.cloudDevices.isEmpty()) {
                lanTopology.setCloudDevices(cachedDevices)
                workspaceSyncEngine.hydrateCachedSessions(slices)
            }
        }
        synchronized(lock) { cacheHydrationJob = hydration }

        workspaceSyncEngine.startControlPlaneSync()
        syncAccountProfile(force = false)
        notificationEngine.syncPush()
        notificationEngine.syncPushPreferencesFromServer(force = true)
        notificationEngine.publishRuntimeSnapshot()
    }

    private fun handleEnterLan(nextLifecycle: AccountLifecycleSnapshot, accountScope: Scope) {
        localConfig.set(ClientConfigKeys.connectionLanOnlyMode, true)
        val resources = bindAccountResources(null, LAN_ONLY_CACHE_SCOPE, accountScope)
        resources.cache.purgeLegacySnapshots()
        notificationEngine.loadLocalNotificationPreferencesForCurrentAccount()

        mutateAndPublish {
            it.copy(
                lifecycle = nextLifecycle,
                signedInProfile = null,
                activeAccountScopeKey = nextLifecycle.accountScopeKey,
                boundResources = resources,
            )
        }
        emitEvent(AccountLifecycleEvent.EnteredLan(accountScope, resources))

        val lanSnap = lanTopology.hydratePersistedPeers(takeSinglePrimary = true)
        workspaceSyncEngine.setDevicesLoaded(true, null)
        if (lanSnap.unifiedDevices.isNotEmpty()) {
            val slices = resources.cache.allSessionSlices(lanSnap.unifiedDevices.map { it.id })
            workspaceSyncEngine.hydrateCachedSessions(slices)
        }
        lanTopology.connectAllDirectPeers(forceRefresh = false)
        notificationEngine.publishRuntimeSnapshot()
    }

    private fun clearDebugOverride() {
        synchronized(lock) {
            suspendedState = false
            debugSignedInOverride = null
        }
    }

    private fun mutateAndPublish(transform: (AccountLifecycleEngineSnapshot) -> AccountLifecycleEngineSnapshot) {
        val next = synchronized(lock) {
            revisionCounter += 1L
            val updated = transform(currentSnapshot).copy(revision = revisionCounter)
            currentSnapshot = updated
            updated
        }
        snapshotHub.emit(next)
    }

    private fun emitEvent(event: AccountLifecycleEvent) {
        eventHub.emit(event)
    }

    private fun launchOn(scope: Scope, block: suspend () -> Unit): Job? {
        if (scope.isDisposed) return null
        return try {
            scope.launch { block() }
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    public companion object {
        public const val LAN_ONLY_CACHE_SCOPE: String = "__lan__"
        private const val PROFILE_SYNC_THROTTLE_MS: Long = 15_000L
    }
}
