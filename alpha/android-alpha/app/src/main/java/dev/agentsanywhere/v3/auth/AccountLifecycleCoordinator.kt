package dev.agentsanywhere.v3.auth

import dev.agentsanywhere.v3.core.auth.AccountLifecycleDecision
import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.auth.AccountScopeTransition
import dev.agentsanywhere.v3.core.auth.AccountSessionStateMachine
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.core.scope.Disposable
import kotlinx.coroutines.launch

/**
 * Single production entry coordinator for Android account authentication and workspace-mode
 * transitions (`signed_out` | `cloud_pending` | `signed_in` | `lan`).
 *
 * Invariants:
 * - Every auth flow (`bootstrap`, `signInLocal`, `registerLocal`, `completeOidc`,
 *   `exchangeMobileQrLogin`, `pollDeviceFlow`, `enterSignedInWorkspace`, `enterLanMode`,
 *   `exitLanMode`, `signOut`, and out-of-band HTTP 401 revocation) funnels through
 *   [AccountLifecycleHost.accountSessionService].
 * - UI flags (`isSignedInCloud`, `isCloudPending`, `lanOnlyMode`, `canEnterWorkspace`, `authState`)
 *   are strictly derived from [AccountLifecycleHost.accountLifecycle] rather than mutated independently.
 */
internal class AccountLifecycleCoordinator(
    private val host: AccountLifecycleHost,
) {
    private var lastHandledEpoch: Long = -1L
    private var lifecycleDisposer: Disposable? = null
    private var debugSignedInOverride: AuthState.SignedIn? = null

    /**
     * Subscribes to [AccountSessionService] transitions, observes profile-only updates from
     * [AuthSession.state], and performs initial cold-start hydration (cloud session or persisted LAN).
     */
    fun start() {
        if (lifecycleDisposer != null) return
        lifecycleDisposer = host.accountSessionService.onAccountScopeChanged { transition ->
            host.runOnMain {
                applyTransition(transition)
            }
        }
        host.appScope.onAbort {
            lifecycleDisposer?.invoke()
            lifecycleDisposer = null
        }

        // Observe `auth.state` strictly for live profile updates (display name / avatar) of the
        // currently active signed-in account — NEVER for sign-in, sign-out, or scope rotation.
        host.appScope.launch {
            host.auth.state.collect { next ->
                if (host.debugDemoActive) return@collect
                val signedIn = next as? AuthState.SignedIn ?: return@collect
                val current = host.accountLifecycle
                if (current.status != AccountLifecycleStatus.SignedIn) return@collect
                val incomingKey = AccountSessionStateMachine.normalizeAccountScopeKey(
                    signedIn.serverUrl,
                    signedIn.user.id,
                )
                if (current.accountScopeKey == incomingKey && host.signedInProfile != signedIn) {
                    host.signedInProfile = signedIn
                }
            }
        }

        bootstrapInitialState()
    }

    private fun bootstrapInitialState() {
        val initial = host.accountSessionService.snapshot
        when (initial.status) {
            AccountLifecycleStatus.SignedIn -> {
                applyTransition(
                    AccountScopeTransition(
                        snapshot = initial,
                        accountScope = host.accountSessionService.currentAccountScope,
                    ),
                )
            }
            AccountLifecycleStatus.SignedOut -> {
                if (host.isPersistedLanWorkbenchEnabled()) {
                    // Emits `AccountLifecycleStatus.Lan` through the observer above.
                    host.accountSessionService.enterLanMode()
                } else {
                    lastHandledEpoch = initial.accountEpoch
                    host.accountLifecycle = initial
                    host.signedInProfile = null
                }
            }
            AccountLifecycleStatus.CloudPending,
            AccountLifecycleStatus.Lan,
            -> {
                applyTransition(
                    AccountScopeTransition(
                        snapshot = initial,
                        accountScope = host.accountSessionService.currentAccountScope,
                    ),
                )
            }
        }
    }

    suspend fun signInLocal(
        serverUrl: String,
        email: String,
        password: String,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        host.debugDemoActive = false
        debugSignedInOverride = null
        return host.accountSessionService.signInLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            activateImmediately = activateImmediately,
        )
    }

    suspend fun registerLocal(
        serverUrl: String,
        email: String,
        password: String,
        displayName: String,
        setupToken: String? = null,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        host.debugDemoActive = false
        debugSignedInOverride = null
        return host.accountSessionService.registerLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            displayName = displayName,
            setupToken = setupToken,
            activateImmediately = activateImmediately,
        )
    }

    suspend fun completeOidc(
        serverUrl: String,
        code: String,
        state: String,
        redirectUri: String = AuthSession.defaultOidcRedirectUri,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        host.debugDemoActive = false
        debugSignedInOverride = null
        return host.accountSessionService.completeOidc(
            serverUrl = serverUrl,
            code = code,
            state = state,
            redirectUri = redirectUri,
            activateImmediately = activateImmediately,
        )
    }

    suspend fun exchangeMobileQrLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Boolean = false,
    ): AuthState.SignedIn {
        host.debugDemoActive = false
        debugSignedInOverride = null
        return host.accountSessionService.exchangeMobileQrLogin(
            payload = payload,
            requestSecret = requestSecret,
            activateImmediately = activateImmediately,
        )
    }

    suspend fun pollDeviceFlow(
        serverUrl: String,
        deviceCode: String,
        activateImmediately: Boolean = false,
    ): DeviceFlowPollOutcome {
        host.debugDemoActive = false
        debugSignedInOverride = null
        return host.accountSessionService.pollDeviceFlow(
            serverUrl = serverUrl,
            deviceCode = deviceCode,
            activateImmediately = activateImmediately,
        )
    }

    suspend fun enterSignedInWorkspace(): AccountLifecycleDecision {
        host.onCompleteOnboarding()
        return host.accountSessionService.enterSignedInWorkspace()
    }

    fun enterLanMode(): AccountLifecycleDecision =
        host.accountSessionService.enterLanMode()

    fun exitLanMode(): AccountLifecycleDecision =
        host.accountSessionService.exitLanMode()

    suspend fun signOut() {
        host.onBeforeSignOut()
        debugSignedInOverride = null
        if (host.accountSessionService.isSignedIn || host.accountSessionService.isCloudPending) {
            host.unregisterPushBeforeSignOut()
        }
        host.accountSessionService.signOut()
    }

    /**
     * Debug-only helper allowing `DebugDemoSeeder` to drive visual preview states through
     * [AccountSessionService] rather than bypassing it with direct UI flag mutations.
     */
    fun applyDebugDemoLifecycle(
        scopeLabel: String,
        signedInOverride: AuthState.SignedIn? = null,
    ) {
        host.debugDemoActive = true
        debugSignedInOverride = signedInOverride
        host.accountSessionService.rotateAccountScope(scopeLabel)
    }

    internal fun applyTransition(transition: AccountScopeTransition) {
        val snap = transition.snapshot
        if (lastHandledEpoch >= 0L && snap.accountEpoch <= lastHandledEpoch) {
            return
        }
        lastHandledEpoch = snap.accountEpoch
        host.accountLifecycle = snap

        val nextScope = transition.accountScope ?: host.accountSessionService.currentAccountScope ?: host.appScope
        host.onResetTransientControllersForScopeRotation()

        if (host.debugDemoActive) {
            host.signedInProfile = if (snap.status == AccountLifecycleStatus.SignedIn) {
                debugSignedInOverride ?: host.auth.currentSignedInState()
            } else {
                null
            }
            return
        }

        when (snap.status) {
            AccountLifecycleStatus.SignedOut -> {
                host.signedInProfile = null
                host.persistLanWorkbenchEnabled(false)
                host.onEnterSignedOutWorkspace(nextScope)
            }
            AccountLifecycleStatus.CloudPending -> {
                host.signedInProfile = null
                host.persistLanWorkbenchEnabled(false)
                host.onEnterCloudPendingWorkspace(nextScope)
            }
            AccountLifecycleStatus.SignedIn -> {
                host.signedInProfile = host.auth.currentSignedInState()
                host.persistLanWorkbenchEnabled(false)
                val key = snap.accountScopeKey ?: host.auth.accountScopeKey()
                host.onEnterSignedInWorkspace(key, nextScope)
            }
            AccountLifecycleStatus.Lan -> {
                host.signedInProfile = null
                host.persistLanWorkbenchEnabled(true)
                host.onEnterLanWorkspace(nextScope)
            }
        }
    }
}
