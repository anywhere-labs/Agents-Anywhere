package dev.agentsanywhere.v3.auth

import dev.agentsanywhere.v3.core.auth.AccountLifecycleSnapshot
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.scope.Scope

/**
 * Host contract between [AccountLifecycleCoordinator] and `AppState`.
 *
 * Decouples Android Framework (`Application`, `SharedPreferences`, `Looper`, `LiveKeepAliveService`)
 * from account lifecycle orchestration so deterministic JVM tests can exercise the real
 * [AccountLifecycleCoordinator] + [AccountSessionService] + [AuthSession] + [Scope] stack.
 */
internal interface AccountLifecycleHost {
    val appScope: Scope
    val accountSessionService: AccountSessionService
    val auth: AuthSession

    var debugDemoActive: Boolean
    var accountLifecycle: AccountLifecycleSnapshot
    var signedInProfile: AuthState.SignedIn?

    fun isPersistedLanWorkbenchEnabled(): Boolean
    fun persistLanWorkbenchEnabled(enabled: Boolean)
    fun runOnMain(block: () -> Unit)

    fun onResetTransientControllersForScopeRotation()
    fun onEnterSignedOutWorkspace(accountScope: Scope)
    fun onEnterCloudPendingWorkspace(accountScope: Scope)
    fun onEnterSignedInWorkspace(accountKey: String, accountScope: Scope)
    fun onEnterLanWorkspace(accountScope: Scope)

    fun onBeforeSignOut()
    suspend fun unregisterPushBeforeSignOut()
    fun onCompleteOnboarding()
}
