/*
 * Layer 4 pure `AccountSessionStateMachine` (locked 1:1 by `native-state-machines.json`) and
 * Cordis-Lite `Scope`-driven `AccountSessionService` owning the `appScope -> accountScope` tree.
 *
 * 1:1 mirror of iOS `AAClientCore/Auth/AccountSessionService.swift`.
 *
 * Invariants:
 * - Zero Android Framework / UI dependencies; runs in pure JVM tests in 0ms with `FakeClockService`.
 * - Single authoritative 4-state account lifecycle: `signed_out` | `cloud_pending` | `signed_in` | `lan`.
 * - Only definitive HTTP 401 on `/auth/refresh` or explicit `signOut()`/`exitLanMode()` rotates to
 *   `signed_out`; transient 5xx / network errors preserve the active cloud `accountScope`.
 * - Lock-ordering discipline: internal `lock` is NEVER held across `Scope`, `ScopedTaskSlot`,
 *   `AuthSession`, `StateFlow` emission, or observer callback invocations.
 */
package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.SystemClockService
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.max

public enum class AccountLifecycleStatus(public val wireValue: String) {
    SignedOut("signed_out"),
    CloudPending("cloud_pending"),
    SignedIn("signed_in"),
    Lan("lan"),
}

public enum class AccountLifecycleAction(public val wireValue: String) {
    RequireSignIn("require_sign_in"),
    UseCachedToken("use_cached_token"),
    StartRefresh("start_refresh"),
    CoalesceRefresh("coalesce_refresh"),
    RotateAccountScope("rotate_account_scope"),
    UpdateTokens("update_tokens"),
    TokensRefreshed("tokens_refreshed"),
    KeepSignedInTransientError("keep_signed_in_transient_error"),
    SignedOut401("signed_out_401"),
    IgnoreStale("ignore_stale"),
    RotateToSignedOut("rotate_to_signed_out"),
    Noop("noop"),
}

public data class AccountLifecycleSnapshot(
    public val status: AccountLifecycleStatus,
    public val accountEpoch: Long,
    public val accountScopeKey: String?,
    public val accessExpiresAtMs: Long?,
    public val refreshInFlight: Boolean,
) {
    public val isSignedIn: Boolean
        get() = status == AccountLifecycleStatus.SignedIn

    public val isCloudPending: Boolean
        get() = status == AccountLifecycleStatus.CloudPending

    public val isCloudAuthenticated: Boolean
        get() = status == AccountLifecycleStatus.SignedIn || status == AccountLifecycleStatus.CloudPending

    public val isLanMode: Boolean
        get() = status == AccountLifecycleStatus.Lan

    public val hasActiveWorkspace: Boolean
        get() = status == AccountLifecycleStatus.SignedIn || status == AccountLifecycleStatus.Lan
}

public data class AccountLifecycleDecision(
    public val action: AccountLifecycleAction,
    public val snapshot: AccountLifecycleSnapshot,
) {
    public val scopeRotated: Boolean
        get() = action == AccountLifecycleAction.RotateAccountScope ||
            action == AccountLifecycleAction.SignedOut401 ||
            action == AccountLifecycleAction.RotateToSignedOut
}

/**
 * Pure deterministic state machine governing account sign-in (`cloud_pending` and `signed_in`),
 * no-login LAN workbench (`lan`), token freshness, single-flight refresh coalescing, transient
 * error preservation, definitive 401 sign-out, and account-scope epoch rotation.
 */
public class AccountSessionStateMachine(
    public val freshMarginMs: Long = DEFAULT_FRESH_MARGIN_MS,
) {
    private var status: AccountLifecycleStatus = AccountLifecycleStatus.SignedOut
    private var accountEpoch: Long = 0L
    private var accountScopeKey: String? = null
    private var accessExpiresAtMs: Long? = null
    private var refreshInFlight: Boolean = false

    private val isCloudAuthenticated: Boolean
        get() = status == AccountLifecycleStatus.SignedIn || status == AccountLifecycleStatus.CloudPending

    public fun snapshot(): AccountLifecycleSnapshot = AccountLifecycleSnapshot(
        status = status,
        accountEpoch = accountEpoch,
        accountScopeKey = accountScopeKey,
        accessExpiresAtMs = accessExpiresAtMs,
        refreshInFlight = refreshInFlight,
    )

    public fun requestAccessToken(
        nowMs: Long,
        forceRefresh: Boolean = false,
    ): AccountLifecycleDecision {
        if (!isCloudAuthenticated) {
            refreshInFlight = false
            return AccountLifecycleDecision(AccountLifecycleAction.RequireSignIn, snapshot())
        }
        val exp = accessExpiresAtMs
        if (!forceRefresh && exp != null && exp - nowMs > freshMarginMs) {
            return AccountLifecycleDecision(AccountLifecycleAction.UseCachedToken, snapshot())
        }
        if (refreshInFlight) {
            return AccountLifecycleDecision(AccountLifecycleAction.CoalesceRefresh, snapshot())
        }
        refreshInFlight = true
        return AccountLifecycleDecision(AccountLifecycleAction.StartRefresh, snapshot())
    }

    public fun signInSucceeded(
        serverUrl: String,
        userId: String,
        ttlMs: Long,
        nowMs: Long,
        activateImmediately: Boolean = true,
    ): AccountLifecycleDecision {
        val nextKey = normalizeAccountScopeKey(serverUrl, userId)
        val targetStatus = if (activateImmediately) {
            AccountLifecycleStatus.SignedIn
        } else {
            AccountLifecycleStatus.CloudPending
        }
        val rotated = status != targetStatus || accountScopeKey != nextKey
        if (rotated) {
            accountEpoch += 1L
        }
        status = targetStatus
        accountScopeKey = nextKey
        accessExpiresAtMs = nowMs + max(MIN_TOKEN_TTL_MS, ttlMs)
        refreshInFlight = false
        val action = if (rotated) {
            AccountLifecycleAction.RotateAccountScope
        } else {
            AccountLifecycleAction.UpdateTokens
        }
        return AccountLifecycleDecision(action, snapshot())
    }

    /**
     * Activates a `cloud_pending` session into the live `signed_in` cloud workspace.
     * Idempotent (`Noop`) when already `signed_in`; returns `RequireSignIn` when `signed_out`/`lan`.
     */
    public fun enterSignedInWorkspace(): AccountLifecycleDecision {
        if (status == AccountLifecycleStatus.SignedIn) {
            return AccountLifecycleDecision(AccountLifecycleAction.Noop, snapshot())
        }
        if (status == AccountLifecycleStatus.CloudPending && !accountScopeKey.isNullOrBlank()) {
            accountEpoch += 1L
            status = AccountLifecycleStatus.SignedIn
            refreshInFlight = false
            return AccountLifecycleDecision(AccountLifecycleAction.RotateAccountScope, snapshot())
        }
        return AccountLifecycleDecision(AccountLifecycleAction.RequireSignIn, snapshot())
    }

    /**
     * Enters the signed-out single-host LAN workbench (`signed_out -> lan`).
     * Blocked (`Noop`) while already in `lan` or while cloud-authenticated (`signed_in` / `cloud_pending`).
     */
    public fun enterLanMode(): AccountLifecycleDecision {
        if (status != AccountLifecycleStatus.SignedOut) {
            return AccountLifecycleDecision(AccountLifecycleAction.Noop, snapshot())
        }
        accountEpoch += 1L
        status = AccountLifecycleStatus.Lan
        accountScopeKey = LAN_SCOPE_KEY
        accessExpiresAtMs = null
        refreshInFlight = false
        return AccountLifecycleDecision(AccountLifecycleAction.RotateAccountScope, snapshot())
    }

    /**
     * Exits the no-login LAN workbench back to `signed_out` (`lan -> signed_out`).
     * Safe `Noop` when not in `lan` (never disturbs a cloud-authenticated session).
     */
    public fun exitLanMode(): AccountLifecycleDecision {
        if (status != AccountLifecycleStatus.Lan) {
            return AccountLifecycleDecision(AccountLifecycleAction.Noop, snapshot())
        }
        accountEpoch += 1L
        status = AccountLifecycleStatus.SignedOut
        accountScopeKey = null
        accessExpiresAtMs = null
        refreshInFlight = false
        return AccountLifecycleDecision(AccountLifecycleAction.RotateToSignedOut, snapshot())
    }

    public fun refreshSucceeded(ttlMs: Long, nowMs: Long): AccountLifecycleDecision {
        refreshInFlight = false
        if (!isCloudAuthenticated) {
            return AccountLifecycleDecision(AccountLifecycleAction.IgnoreStale, snapshot())
        }
        accessExpiresAtMs = nowMs + max(MIN_TOKEN_TTL_MS, ttlMs)
        return AccountLifecycleDecision(AccountLifecycleAction.TokensRefreshed, snapshot())
    }

    public fun refreshFailed(statusCode: Int?): AccountLifecycleDecision {
        refreshInFlight = false
        if (!isCloudAuthenticated) {
            return AccountLifecycleDecision(AccountLifecycleAction.IgnoreStale, snapshot())
        }
        if (statusCode == 401) {
            accountEpoch += 1L
            status = AccountLifecycleStatus.SignedOut
            accountScopeKey = null
            accessExpiresAtMs = null
            return AccountLifecycleDecision(AccountLifecycleAction.SignedOut401, snapshot())
        }
        return AccountLifecycleDecision(AccountLifecycleAction.KeepSignedInTransientError, snapshot())
    }

    public fun signOut(): AccountLifecycleDecision {
        refreshInFlight = false
        if (status == AccountLifecycleStatus.SignedOut) {
            return AccountLifecycleDecision(AccountLifecycleAction.Noop, snapshot())
        }
        accountEpoch += 1L
        status = AccountLifecycleStatus.SignedOut
        accountScopeKey = null
        accessExpiresAtMs = null
        return AccountLifecycleDecision(AccountLifecycleAction.RotateToSignedOut, snapshot())
    }

    /**
     * Synchronously records a label-driven account/workspace scope rotation, keeping [status]
     * strictly aligned with the scope category (`signed_out`, `lan`, `cloud_pending`, or `signed_in`).
     */
    public fun rotateScope(label: String): AccountLifecycleDecision {
        val normalized = label.trim()
        accountEpoch += 1L
        refreshInFlight = false
        accessExpiresAtMs = null
        return when {
            normalized.isEmpty() || normalized == SIGNED_OUT_LABEL -> {
                status = AccountLifecycleStatus.SignedOut
                accountScopeKey = null
                AccountLifecycleDecision(AccountLifecycleAction.RotateToSignedOut, snapshot())
            }
            normalized == LAN_SCOPE_KEY || normalized == LEGACY_ANDROID_LAN_LABEL || normalized == LEGACY_IOS_LAN_LABEL -> {
                status = AccountLifecycleStatus.Lan
                accountScopeKey = LAN_SCOPE_KEY
                AccountLifecycleDecision(AccountLifecycleAction.RotateAccountScope, snapshot())
            }
            normalized.startsWith(CLOUD_PENDING_HYPHEN_PREFIX) || normalized.startsWith(CLOUD_PENDING_UNDERSCORE_PREFIX) -> {
                status = AccountLifecycleStatus.CloudPending
                accountScopeKey = normalized
                AccountLifecycleDecision(AccountLifecycleAction.RotateAccountScope, snapshot())
            }
            else -> {
                status = AccountLifecycleStatus.SignedIn
                accountScopeKey = normalized
                AccountLifecycleDecision(AccountLifecycleAction.RotateAccountScope, snapshot())
            }
        }
    }

    public companion object {
        public const val DEFAULT_FRESH_MARGIN_MS: Long = 60_000L
        public const val MIN_TOKEN_TTL_MS: Long = 30_000L
        public const val LAN_SCOPE_KEY: String = "lan"
        internal const val SIGNED_OUT_LABEL: String = "signed_out"
        internal const val LEGACY_ANDROID_LAN_LABEL: String = "__lan__"
        internal const val LEGACY_IOS_LAN_LABEL: String = "lan-local"
        internal const val CLOUD_PENDING_HYPHEN_PREFIX: String = "cloud-pending:"
        internal const val CLOUD_PENDING_UNDERSCORE_PREFIX: String = "cloud_pending:"

        public fun normalizeAccountScopeKey(serverUrl: String, userId: String): String =
            "${serverUrl.trimEnd('/')}::$userId"
    }
}

public data class AccountScopeTransition(
    public val snapshot: AccountLifecycleSnapshot,
    public val accountScope: Scope?,
    public val action: AccountLifecycleAction = AccountLifecycleAction.RotateAccountScope,
)

/**
 * Cordis-Lite Layer 4 account session domain service.
 *
 * Single authoritative owner of:
 * - the 4-state account lifecycle (`signed_out` | `cloud_pending` | `signed_in` | `lan`),
 * - the `appScope -> accountScope` child lifecycle slot,
 * - production authentication entrypoints (`signInLocal`, `registerLocal`, `completeOidc`,
 *   `exchangeMobileQrLogin`, `pollDeviceFlow`, `enterSignedInWorkspace`, `enterLanMode`,
 *   `exitLanMode`, `signOut`, and `validAccessToken`), and
 * - out-of-band definitive HTTP 401 propagation from [AuthSession].
 */
public class AccountSessionService(
    public val appScope: Scope,
    public val auth: AuthSession,
    private val clock: ClockService = SystemClockService(),
    freshMarginMs: Long = AccountSessionStateMachine.DEFAULT_FRESH_MARGIN_MS,
) {
    private val lock = Any()
    private val stateMachine = AccountSessionStateMachine(freshMarginMs = freshMarginMs)
    private val accountScopeSlot = ScopedTaskSlot()
    private val observers = LinkedHashMap<Long, (AccountScopeTransition) -> Unit>()
    private var nextObserverId: Long = 1L
    private val _state: MutableStateFlow<AccountLifecycleSnapshot>
    public val state: StateFlow<AccountLifecycleSnapshot>

    init {
        val initialSignedIn = auth.state.value as? AuthState.SignedIn
        val initialSnapshot: AccountLifecycleSnapshot
        val initialName: String
        if (initialSignedIn != null) {
            val decision = synchronized(lock) {
                stateMachine.signInSucceeded(
                    serverUrl = initialSignedIn.serverUrl,
                    userId = initialSignedIn.user.id,
                    ttlMs = DEFAULT_ESTIMATED_TTL_MS,
                    nowMs = clock.nowMs(),
                    activateImmediately = true,
                )
            }
            initialSnapshot = decision.snapshot
            initialName = scopeNameFor(initialSnapshot)
        } else {
            initialSnapshot = synchronized(lock) { stateMachine.snapshot() }
            initialName = SIGNED_OUT_SCOPE_NAME
        }
        _state = MutableStateFlow(initialSnapshot)
        state = _state.asStateFlow()
        accountScopeSlot.replaceScope(parent = appScope, name = initialName)
        val detachUnauthorized = auth.setOnUnauthorizedHandler {
            handleDefinitiveUnauthorized()
        }
        appScope.onAbort {
            detachUnauthorized()
            synchronized(lock) {
                observers.clear()
            }
        }
    }

    public val currentAccountScope: Scope?
        get() = accountScopeSlot.currentScope

    public val snapshot: AccountLifecycleSnapshot
        get() = synchronized(lock) { stateMachine.snapshot() }

    public val status: AccountLifecycleStatus
        get() = snapshot.status

    public val isSignedIn: Boolean
        get() = snapshot.isSignedIn

    public val isCloudPending: Boolean
        get() = snapshot.isCloudPending

    public val isLanMode: Boolean
        get() = snapshot.isLanMode

    public val hasActiveWorkspace: Boolean
        get() = snapshot.hasActiveWorkspace

    public val accountEpoch: Long
        get() = snapshot.accountEpoch

    public val accountScopeKey: String?
        get() = snapshot.accountScopeKey

    /**
     * Subscribes to account-scope rotations (sign-in, `cloud_pending`, workspace entry, LAN entry/exit,
     * account switch, 401 revocation, and sign-out). Returns a [Disposable] with zero leak.
     */
    public fun onAccountScopeChanged(
        observer: (AccountScopeTransition) -> Unit,
    ): Disposable {
        if (appScope.isDisposed) {
            return {}
        }
        val id = synchronized(lock) {
            val assigned = nextObserverId++
            observers[assigned] = observer
            assigned
        }
        return {
            synchronized(lock) {
                observers.remove(id)
            }
        }
    }

    /**
     * Cold-start hydration: reconciles persisted cloud credentials (if any) or persisted no-login
     * LAN workbench mode into the single authoritative lifecycle state.
     */
    public suspend fun restorePersistedSession(
        lanWorkbenchPersisted: Boolean = false,
    ): AccountLifecycleSnapshot {
        val restored = (auth.state.value as? AuthState.SignedIn)
            ?: (auth.restoreFromSecretStore() as? AuthState.SignedIn)
        if (restored != null) {
            commitCloudSignIn(
                serverUrl = restored.serverUrl,
                userId = restored.user.id,
                activateImmediately = true,
            )
            return snapshot
        }
        if (lanWorkbenchPersisted) {
            enterLanMode()
        }
        return snapshot
    }

    public suspend fun signInLocal(
        serverUrl: String,
        email: String,
        password: String,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val signedIn = auth.signInLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            activateImmediately = activateImmediately,
        )
        commitCloudSignIn(
            serverUrl = signedIn.serverUrl,
            userId = signedIn.user.id,
            activateImmediately = activateImmediately,
        )
        return signedIn
    }

    public suspend fun registerLocal(
        serverUrl: String,
        email: String,
        password: String,
        displayName: String,
        setupToken: String? = null,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val signedIn = auth.registerLocal(
            serverUrl = serverUrl,
            email = email,
            password = password,
            displayName = displayName,
            setupToken = setupToken,
            activateImmediately = activateImmediately,
        )
        commitCloudSignIn(
            serverUrl = signedIn.serverUrl,
            userId = signedIn.user.id,
            activateImmediately = activateImmediately,
        )
        return signedIn
    }

    public suspend fun completeOidc(
        serverUrl: String,
        code: String,
        state: String,
        redirectUri: String = AuthSession.defaultOidcRedirectUri,
        activateImmediately: Boolean = true,
    ): AuthState.SignedIn {
        val signedIn = auth.completeOidc(
            serverUrl = serverUrl,
            code = code,
            state = state,
            redirectUri = redirectUri,
            activateImmediately = activateImmediately,
        )
        commitCloudSignIn(
            serverUrl = signedIn.serverUrl,
            userId = signedIn.user.id,
            activateImmediately = activateImmediately,
        )
        return signedIn
    }

    public suspend fun exchangeMobileQrLogin(
        payload: MobileLoginPayload,
        requestSecret: String,
        activateImmediately: Boolean = false,
    ): AuthState.SignedIn {
        val signedIn = auth.exchangeMobileQrLogin(
            payload = payload,
            requestSecret = requestSecret,
            activateImmediately = activateImmediately,
        )
        commitCloudSignIn(
            serverUrl = signedIn.serverUrl,
            userId = signedIn.user.id,
            activateImmediately = activateImmediately,
        )
        return signedIn
    }

    public suspend fun pollDeviceFlow(
        serverUrl: String,
        deviceCode: String,
        activateImmediately: Boolean = false,
    ): DeviceFlowPollOutcome {
        val outcome = auth.pollDeviceFlow(
            serverUrl = serverUrl,
            deviceCode = deviceCode,
            activateImmediately = activateImmediately,
        )
        if (outcome is DeviceFlowPollOutcome.Approved) {
            val resolvedUrl = auth.serverUrl ?: ControlHttpClient.normalizeServerUrl(serverUrl)
            commitCloudSignIn(
                serverUrl = resolvedUrl,
                userId = outcome.tokens.user.id,
                activateImmediately = activateImmediately,
            )
        }
        return outcome
    }

    /**
     * Activates a `cloud_pending` session into the live `signed_in` workspace (`cloud_pending -> signed_in`),
     * rotating `accountScope` and publishing stored auth state atomically.
     */
    public suspend fun enterSignedInWorkspace(): AccountLifecycleDecision {
        val decision = synchronized(lock) { stateMachine.enterSignedInWorkspace() }
        _state.value = decision.snapshot
        if (decision.scopeRotated) {
            auth.activateStoredSession()
            rotateAccountScopeAndAwaitPrevious(
                scopeName = scopeNameFor(decision.snapshot),
                decision = decision,
            )
        }
        return decision
    }

    /**
     * Enters the no-login LAN workbench (`signed_out -> lan`). Blocked (`Noop`) if cloud-authenticated.
     */
    public fun enterLanMode(): AccountLifecycleDecision {
        val decision = synchronized(lock) { stateMachine.enterLanMode() }
        _state.value = decision.snapshot
        if (decision.scopeRotated) {
            rotateAccountScopeSync(scopeName = LAN_SCOPE_NAME, decision = decision)
        }
        return decision
    }

    /**
     * Exits the no-login LAN workbench back to `signed_out` (`lan -> signed_out`).
     */
    public fun exitLanMode(): AccountLifecycleDecision {
        val decision = synchronized(lock) { stateMachine.exitLanMode() }
        _state.value = decision.snapshot
        if (decision.scopeRotated) {
            rotateAccountScopeSync(scopeName = SIGNED_OUT_SCOPE_NAME, decision = decision)
        }
        return decision
    }

    /**
     * Returns a fresh access token via [AuthSession.validAccessToken], preserving the active cloud
     * `accountScope` on transient errors (5xx/network) and rotating cleanly to `signed_out` on
     * definitive HTTP 401.
     */
    public suspend fun validAccessToken(forceRefresh: Boolean = false): String {
        val scopeBefore = accountScopeSlot.currentScope
        val startEpoch = synchronized(lock) {
            val snap = stateMachine.snapshot()
            stateMachine.requestAccessToken(nowMs = clock.nowMs(), forceRefresh = forceRefresh)
            snap.accountEpoch
        }
        return try {
            val token = auth.validAccessToken(forceRefresh = forceRefresh)
            val refreshedSnapshot = synchronized(lock) {
                if (stateMachine.snapshot().accountEpoch == startEpoch) {
                    stateMachine.refreshSucceeded(ttlMs = DEFAULT_ESTIMATED_TTL_MS, nowMs = clock.nowMs()).snapshot
                } else {
                    null
                }
            }
            if (refreshedSnapshot != null) {
                _state.value = refreshedSnapshot
            }
            token
        } catch (err: ControlHttpException) {
            val decision = synchronized(lock) {
                if (stateMachine.snapshot().accountEpoch == startEpoch) {
                    stateMachine.refreshFailed(statusCode = if (err.isUnauthorized) 401 else err.statusCode)
                } else {
                    null
                }
            }
            if (decision != null) {
                _state.value = decision.snapshot
                if (decision.scopeRotated) {
                    rotateAccountScopeAndAwaitPrevious(
                        scopeName = SIGNED_OUT_SCOPE_NAME,
                        decision = decision,
                    )
                }
            } else if (err.isUnauthorized && scopeBefore != null && scopeBefore !== accountScopeSlot.currentScope) {
                // Out-of-band `auth.onUnauthorized` already rotated `accountScopeSlot` synchronously;
                // await the previous scope's async teardown so callers observe deterministic cleanup.
                scopeBefore.dispose()
            }
            throw err
        } catch (err: Throwable) {
            val updatedSnapshot = synchronized(lock) {
                if (stateMachine.snapshot().accountEpoch == startEpoch) {
                    stateMachine.refreshFailed(statusCode = null).snapshot
                } else {
                    null
                }
            }
            if (updatedSnapshot != null) {
                _state.value = updatedSnapshot
            }
            throw err
        }
    }

    /**
     * Synchronously disposes the previous `accountScope` (cascading cancellation to all child
     * `deviceScope`s and subscribers), updates [status] consistently with [label], forks a fresh
     * `account:$label` child scope under [appScope], notifies all [onAccountScopeChanged] observers,
     * and returns the new [Scope] (or `null` if [appScope] is already disposed — never minting an
     * orphan root scope).
     */
    public fun rotateAccountScope(label: String): Scope? {
        val decision = synchronized(lock) { stateMachine.rotateScope(label) }
        _state.value = decision.snapshot
        val next = accountScopeSlot.replaceScope(
            parent = appScope,
            name = "account:$label",
        )
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot = decision.snapshot,
                accountScope = next,
                action = decision.action,
            ),
        )
        return next
    }

    public suspend fun signOut() {
        val decision = synchronized(lock) { stateMachine.signOut() }
        _state.value = decision.snapshot
        val previous = if (decision.scopeRotated) {
            val prev = accountScopeSlot.currentScope
            val next = accountScopeSlot.replaceScope(parent = appScope, name = SIGNED_OUT_SCOPE_NAME)
            notifyAccountScopeObservers(
                AccountScopeTransition(
                    snapshot = decision.snapshot,
                    accountScope = next,
                    action = decision.action,
                ),
            )
            prev
        } else {
            null
        }
        auth.signOut()
        previous?.dispose()
    }

    private suspend fun commitCloudSignIn(
        serverUrl: String,
        userId: String,
        activateImmediately: Boolean,
    ) {
        val decision = synchronized(lock) {
            stateMachine.signInSucceeded(
                serverUrl = serverUrl,
                userId = userId,
                ttlMs = DEFAULT_ESTIMATED_TTL_MS,
                nowMs = clock.nowMs(),
                activateImmediately = activateImmediately,
            )
        }
        _state.value = decision.snapshot
        if (decision.scopeRotated) {
            rotateAccountScopeAndAwaitPrevious(
                scopeName = scopeNameFor(decision.snapshot),
                decision = decision,
            )
        }
    }

    private fun handleDefinitiveUnauthorized() {
        val decision = synchronized(lock) { stateMachine.refreshFailed(statusCode = 401) }
        _state.value = decision.snapshot
        if (decision.scopeRotated) {
            rotateAccountScopeSync(scopeName = SIGNED_OUT_SCOPE_NAME, decision = decision)
        }
    }

    private fun rotateAccountScopeSync(
        scopeName: String,
        decision: AccountLifecycleDecision,
    ) {
        val next = accountScopeSlot.replaceScope(parent = appScope, name = scopeName)
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot = decision.snapshot,
                accountScope = next,
                action = decision.action,
            ),
        )
    }

    private suspend fun rotateAccountScopeAndAwaitPrevious(
        scopeName: String,
        decision: AccountLifecycleDecision,
    ) {
        val previous = accountScopeSlot.currentScope
        val next = accountScopeSlot.replaceScope(parent = appScope, name = scopeName)
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot = decision.snapshot,
                accountScope = next,
                action = decision.action,
            ),
        )
        previous?.dispose()
    }

    private fun notifyAccountScopeObservers(transition: AccountScopeTransition) {
        val listenerSnapshot = synchronized(lock) { observers.values.toList() }
        for (listener in listenerSnapshot) {
            try {
                listener(transition)
            } catch (_: Throwable) {
                // Keep account rotation deterministic even if an observer throws.
            }
        }
    }

    private fun scopeNameFor(snapshot: AccountLifecycleSnapshot): String = when (snapshot.status) {
        AccountLifecycleStatus.SignedOut -> SIGNED_OUT_SCOPE_NAME
        AccountLifecycleStatus.Lan -> LAN_SCOPE_NAME
        AccountLifecycleStatus.CloudPending -> "account:cloud-pending:${snapshot.accountScopeKey ?: "unknown"}"
        AccountLifecycleStatus.SignedIn -> "account:${snapshot.accountScopeKey ?: "unknown"}"
    }

    public companion object {
        private const val SIGNED_OUT_SCOPE_NAME = "account:signed_out"
        private const val LAN_SCOPE_NAME = "account:lan"
        private const val DEFAULT_ESTIMATED_TTL_MS = 300_000L

        /**
         * Resolves peripheral services from [appScope] and constructs an [AccountSessionService].
         */
        public fun fromScope(
            appScope: Scope,
            fallbackSecureStore: SecureStore? = null,
            storageKey: String = AuthSession.DEFAULT_STORAGE_KEY,
            freshMarginMs: Long = AccountSessionStateMachine.DEFAULT_FRESH_MARGIN_MS,
        ): AccountSessionService {
            val clock = appScope.require(PeripheralKeys.clock)
            val auth = AuthSession.fromScope(
                scope = appScope,
                fallbackSecureStore = fallbackSecureStore,
                storageKey = storageKey,
            )
            return AccountSessionService(
                appScope = appScope,
                auth = auth,
                clock = clock,
                freshMarginMs = freshMarginMs,
            )
        }
    }
}
