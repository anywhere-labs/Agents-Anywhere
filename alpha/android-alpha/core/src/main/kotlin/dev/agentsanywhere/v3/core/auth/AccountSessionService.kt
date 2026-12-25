/*
 * Layer 4 pure `AccountSessionStateMachine` (locked 1:1 by `native-state-machines.json`) and
 * Cordis-Lite `Scope`-driven `AccountSessionService` owning the `appScope -> accountScope` tree.
 *
 * 1:1 mirror of iOS `AAClientCore/Auth/AccountSessionService.swift`.
 *
 * Invariants:
 * - Zero Android Framework / UI dependencies; runs in pure JVM tests in 0ms with `FakeClockService`.
 * - Only definitive HTTP 401 on `/auth/refresh` or explicit `signOut()` rotates to `signed_out`;
 *   transient 5xx / network errors preserve the active signed-in `accountScope`.
 * - Lock-ordering discipline: internal `lock` is NEVER held across `Scope`, `ScopedTaskSlot`,
 *   `AuthSession`, or observer callback invocations.
 */
package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.SystemClockService
import kotlin.math.max

public enum class AccountLifecycleStatus(public val wireValue: String) {
    SignedOut("signed_out"),
    SignedIn("signed_in"),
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
)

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
 * Pure deterministic state machine governing account sign-in, token freshness, single-flight
 * refresh coalescing, transient error preservation, definitive 401 sign-out, and account-scope
 * epoch rotation.
 */
public class AccountSessionStateMachine(
    public val freshMarginMs: Long = DEFAULT_FRESH_MARGIN_MS,
) {
    private var status: AccountLifecycleStatus = AccountLifecycleStatus.SignedOut
    private var accountEpoch: Long = 0L
    private var accountScopeKey: String? = null
    private var accessExpiresAtMs: Long? = null
    private var refreshInFlight: Boolean = false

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
        if (status != AccountLifecycleStatus.SignedIn) {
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
    ): AccountLifecycleDecision {
        val nextKey = normalizeAccountScopeKey(serverUrl, userId)
        val rotated = status != AccountLifecycleStatus.SignedIn || accountScopeKey != nextKey
        if (rotated) {
            accountEpoch += 1L
        }
        status = AccountLifecycleStatus.SignedIn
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

    public fun refreshSucceeded(ttlMs: Long, nowMs: Long): AccountLifecycleDecision {
        refreshInFlight = false
        if (status != AccountLifecycleStatus.SignedIn) {
            return AccountLifecycleDecision(AccountLifecycleAction.IgnoreStale, snapshot())
        }
        accessExpiresAtMs = nowMs + max(MIN_TOKEN_TTL_MS, ttlMs)
        return AccountLifecycleDecision(AccountLifecycleAction.TokensRefreshed, snapshot())
    }

    public fun refreshFailed(statusCode: Int?): AccountLifecycleDecision {
        refreshInFlight = false
        if (status != AccountLifecycleStatus.SignedIn) {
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
     * Synchronously records a shell-driven account/workspace scope rotation (cloud sign-in,
     * OAuth/QR/Device-Flow handoff, no-login LAN workbench `"lan"`, or `"signed_out"`).
     */
    public fun rotateScope(label: String): AccountLifecycleSnapshot {
        accountEpoch += 1L
        refreshInFlight = false
        if (label == SIGNED_OUT_LABEL) {
            status = AccountLifecycleStatus.SignedOut
            accountScopeKey = null
            accessExpiresAtMs = null
        } else {
            accountScopeKey = label
        }
        return snapshot()
    }

    public companion object {
        public const val DEFAULT_FRESH_MARGIN_MS: Long = 60_000L
        public const val MIN_TOKEN_TTL_MS: Long = 30_000L
        internal const val SIGNED_OUT_LABEL: String = "signed_out"

        public fun normalizeAccountScopeKey(serverUrl: String, userId: String): String =
            "${serverUrl.trimEnd('/')}::$userId"
    }
}

public data class AccountScopeTransition(
    public val snapshot: AccountLifecycleSnapshot,
    public val accountScope: Scope?,
)

/**
 * Cordis-Lite Layer 4 account session domain service.
 *
 * Owns the `appScope -> accountScope` child lifecycle slot, rotates `accountScope` atomically on
 * sign-in, account switch, definitive 401, or sign-out, and delegates credential persistence &
 * single-flight token refresh to [AuthSession].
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

    init {
        val initialSignedIn = auth.state.value as? AuthState.SignedIn
        val initialName = if (initialSignedIn != null) {
            val decision = synchronized(lock) {
                stateMachine.signInSucceeded(
                    serverUrl = initialSignedIn.serverUrl,
                    userId = initialSignedIn.user.id,
                    ttlMs = DEFAULT_ESTIMATED_TTL_MS,
                    nowMs = clock.nowMs(),
                )
            }
            "account:${decision.snapshot.accountScopeKey}"
        } else {
            SIGNED_OUT_SCOPE_NAME
        }
        accountScopeSlot.replaceScope(parent = appScope, name = initialName)
        appScope.onAbort {
            synchronized(lock) {
                observers.clear()
            }
        }
    }

    public val currentAccountScope: Scope?
        get() = accountScopeSlot.currentScope

    public val snapshot: AccountLifecycleSnapshot
        get() = synchronized(lock) { stateMachine.snapshot() }

    public val isSignedIn: Boolean
        get() = snapshot.status == AccountLifecycleStatus.SignedIn

    public val accountEpoch: Long
        get() = snapshot.accountEpoch

    public val accountScopeKey: String?
        get() = snapshot.accountScopeKey

    /**
     * Subscribes to account-scope rotations (sign-in, account switch, 401 revocation, sign-out).
     * Returns a [Disposable] that removes the observer with zero leak.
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

    public suspend fun signInLocal(
        serverUrl: String,
        email: String,
        password: String,
    ): AuthState.SignedIn {
        val signedIn = auth.signInLocal(serverUrl = serverUrl, email = email, password = password)
        val decision = synchronized(lock) {
            stateMachine.signInSucceeded(
                serverUrl = signedIn.serverUrl,
                userId = signedIn.user.id,
                ttlMs = DEFAULT_ESTIMATED_TTL_MS,
                nowMs = clock.nowMs(),
            )
        }
        if (decision.scopeRotated) {
            rotateAccountScopeAndAwaitPrevious(
                scopeName = "account:${decision.snapshot.accountScopeKey}",
                snapshot = decision.snapshot,
            )
        }
        return signedIn
    }

    /**
     * Returns a fresh access token via [AuthSession.validAccessToken], preserving the signed-in
     * `accountScope` on transient errors (5xx/network) and rotating cleanly to `signed_out` on
     * definitive HTTP 401.
     */
    public suspend fun validAccessToken(forceRefresh: Boolean = false): String {
        val startEpoch = synchronized(lock) {
            val snap = stateMachine.snapshot()
            stateMachine.requestAccessToken(nowMs = clock.nowMs(), forceRefresh = forceRefresh)
            snap.accountEpoch
        }
        return try {
            val token = auth.validAccessToken(forceRefresh = forceRefresh)
            synchronized(lock) {
                if (stateMachine.snapshot().accountEpoch == startEpoch) {
                    stateMachine.refreshSucceeded(ttlMs = DEFAULT_ESTIMATED_TTL_MS, nowMs = clock.nowMs())
                }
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
            if (decision != null && decision.scopeRotated) {
                rotateAccountScopeAndAwaitPrevious(
                    scopeName = SIGNED_OUT_SCOPE_NAME,
                    snapshot = decision.snapshot,
                )
            }
            throw err
        } catch (err: Throwable) {
            synchronized(lock) {
                if (stateMachine.snapshot().accountEpoch == startEpoch) {
                    stateMachine.refreshFailed(statusCode = null)
                }
            }
            throw err
        }
    }

    /**
     * Synchronously disposes the previous `accountScope` (cascading cancellation to all child
     * `deviceScope`s and subscribers), forks a fresh `account:$label` child scope under [appScope]
     * (falling back to an independent root scope if [appScope] is already disposed), notifies all
     * [onAccountScopeChanged] observers synchronously, and returns the new [Scope].
     */
    public fun rotateAccountScope(label: String): Scope {
        val snap = synchronized(lock) { stateMachine.rotateScope(label) }
        val next = accountScopeSlot.replaceScope(
            parent = appScope,
            name = "account:$label",
            fallbackToRoot = true,
        ) ?: Scope.root("account:$label")
        notifyAccountScopeObservers(AccountScopeTransition(snapshot = snap, accountScope = next))
        return next
    }

    public suspend fun signOut() {
        val decision = synchronized(lock) { stateMachine.signOut() }
        auth.signOut()
        if (decision.scopeRotated) {
            rotateAccountScopeAndAwaitPrevious(
                scopeName = SIGNED_OUT_SCOPE_NAME,
                snapshot = decision.snapshot,
            )
        }
    }

    private suspend fun rotateAccountScopeAndAwaitPrevious(
        scopeName: String,
        snapshot: AccountLifecycleSnapshot,
    ) {
        val previous = accountScopeSlot.currentScope
        val next = accountScopeSlot.replaceScope(parent = appScope, name = scopeName)
        notifyAccountScopeObservers(AccountScopeTransition(snapshot = snapshot, accountScope = next))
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

    public companion object {
        private const val SIGNED_OUT_SCOPE_NAME = "account:signed_out"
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
