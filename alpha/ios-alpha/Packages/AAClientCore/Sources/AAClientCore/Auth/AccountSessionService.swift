// Layer 4 pure `AccountSessionStateMachine` (locked 1:1 by `native-state-machines.json`) and
// Cordis-Lite `Scope`-driven `AccountSessionService` owning the `appScope -> accountScope` tree.
//
// 1:1 mirror of Android `:core/auth/AccountSessionService.kt`.
//
// Invariants:
// - Zero UIKit / SwiftUI dependencies; runs in pure SwiftPM tests in 0ms with `FakeClockService`.
// - Only definitive HTTP 401 on `/auth/refresh` or explicit `signOut()` rotates to `signed_out`;
//   transient 5xx / network errors preserve the active signed-in `accountScope`.
// - Lock-ordering discipline: internal `lock` is NEVER held across `Scope`, `ScopedTaskSlot`,
//   `AuthSession`, or observer callback invocations.

import Foundation

public enum AccountLifecycleStatus: String, Equatable, Sendable {
    case signedOut = "signed_out"
    case signedIn = "signed_in"

    public var wireValue: String { rawValue }
}

public enum AccountLifecycleAction: String, Equatable, Sendable {
    case requireSignIn = "require_sign_in"
    case useCachedToken = "use_cached_token"
    case startRefresh = "start_refresh"
    case coalesceRefresh = "coalesce_refresh"
    case rotateAccountScope = "rotate_account_scope"
    case updateTokens = "update_tokens"
    case tokensRefreshed = "tokens_refreshed"
    case keepSignedInTransientError = "keep_signed_in_transient_error"
    case signedOut401 = "signed_out_401"
    case ignoreStale = "ignore_stale"
    case rotateToSignedOut = "rotate_to_signed_out"
    case noop = "noop"

    public var wireValue: String { rawValue }
}

public struct AccountLifecycleSnapshot: Equatable, Sendable {
    public let status: AccountLifecycleStatus
    public let accountEpoch: Int64
    public let accountScopeKey: String?
    public let accessExpiresAtMs: Int64?
    public let refreshInFlight: Bool

    public init(
        status: AccountLifecycleStatus,
        accountEpoch: Int64,
        accountScopeKey: String?,
        accessExpiresAtMs: Int64?,
        refreshInFlight: Bool
    ) {
        self.status = status
        self.accountEpoch = accountEpoch
        self.accountScopeKey = accountScopeKey
        self.accessExpiresAtMs = accessExpiresAtMs
        self.refreshInFlight = refreshInFlight
    }
}

public struct AccountLifecycleDecision: Equatable, Sendable {
    public let action: AccountLifecycleAction
    public let snapshot: AccountLifecycleSnapshot

    public init(action: AccountLifecycleAction, snapshot: AccountLifecycleSnapshot) {
        self.action = action
        self.snapshot = snapshot
    }

    public var scopeRotated: Bool {
        action == .rotateAccountScope || action == .signedOut401 || action == .rotateToSignedOut
    }
}

/// Pure deterministic state machine governing account sign-in, token freshness, single-flight
/// refresh coalescing, transient error preservation, definitive 401 sign-out, and account-scope
/// epoch rotation.
public struct AccountSessionStateMachine: Equatable, Sendable {
    public static let defaultFreshMarginMs: Int64 = 60_000
    public static let minTokenTtlMs: Int64 = 30_000

    public let freshMarginMs: Int64
    private var status: AccountLifecycleStatus = .signedOut
    private var accountEpoch: Int64 = 0
    private var accountScopeKey: String?
    private var accessExpiresAtMs: Int64?
    private var refreshInFlight: Bool = false

    public init(freshMarginMs: Int64 = AccountSessionStateMachine.defaultFreshMarginMs) {
        self.freshMarginMs = freshMarginMs
    }

    public static func normalizeAccountScopeKey(serverURL: String, userID: String) -> String {
        var trimmed = serverURL
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return "\(trimmed)::\(userID)"
    }

    public func snapshot() -> AccountLifecycleSnapshot {
        AccountLifecycleSnapshot(
            status: status,
            accountEpoch: accountEpoch,
            accountScopeKey: accountScopeKey,
            accessExpiresAtMs: accessExpiresAtMs,
            refreshInFlight: refreshInFlight
        )
    }

    @discardableResult
    public mutating func requestAccessToken(
        nowMs: Int64,
        forceRefresh: Bool = false
    ) -> AccountLifecycleDecision {
        guard status == .signedIn else {
            refreshInFlight = false
            return AccountLifecycleDecision(action: .requireSignIn, snapshot: snapshot())
        }
        if !forceRefresh, let exp = accessExpiresAtMs, exp - nowMs > freshMarginMs {
            return AccountLifecycleDecision(action: .useCachedToken, snapshot: snapshot())
        }
        if refreshInFlight {
            return AccountLifecycleDecision(action: .coalesceRefresh, snapshot: snapshot())
        }
        refreshInFlight = true
        return AccountLifecycleDecision(action: .startRefresh, snapshot: snapshot())
    }

    @discardableResult
    public mutating func signInSucceeded(
        serverURL: String,
        userID: String,
        ttlMs: Int64,
        nowMs: Int64
    ) -> AccountLifecycleDecision {
        let nextKey = Self.normalizeAccountScopeKey(serverURL: serverURL, userID: userID)
        let rotated = (status != .signedIn || accountScopeKey != nextKey)
        if rotated {
            accountEpoch += 1
        }
        status = .signedIn
        accountScopeKey = nextKey
        accessExpiresAtMs = nowMs + max(Self.minTokenTtlMs, ttlMs)
        refreshInFlight = false
        return AccountLifecycleDecision(
            action: rotated ? .rotateAccountScope : .updateTokens,
            snapshot: snapshot()
        )
    }

    @discardableResult
    public mutating func refreshSucceeded(ttlMs: Int64, nowMs: Int64) -> AccountLifecycleDecision {
        refreshInFlight = false
        guard status == .signedIn else {
            return AccountLifecycleDecision(action: .ignoreStale, snapshot: snapshot())
        }
        accessExpiresAtMs = nowMs + max(Self.minTokenTtlMs, ttlMs)
        return AccountLifecycleDecision(action: .tokensRefreshed, snapshot: snapshot())
    }

    @discardableResult
    public mutating func refreshFailed(statusCode: Int?) -> AccountLifecycleDecision {
        refreshInFlight = false
        guard status == .signedIn else {
            return AccountLifecycleDecision(action: .ignoreStale, snapshot: snapshot())
        }
        if statusCode == 401 {
            accountEpoch += 1
            status = .signedOut
            accountScopeKey = nil
            accessExpiresAtMs = nil
            return AccountLifecycleDecision(action: .signedOut401, snapshot: snapshot())
        }
        return AccountLifecycleDecision(action: .keepSignedInTransientError, snapshot: snapshot())
    }

    @discardableResult
    public mutating func signOut() -> AccountLifecycleDecision {
        refreshInFlight = false
        guard status != .signedOut else {
            return AccountLifecycleDecision(action: .noop, snapshot: snapshot())
        }
        accountEpoch += 1
        status = .signedOut
        accountScopeKey = nil
        accessExpiresAtMs = nil
        return AccountLifecycleDecision(action: .rotateToSignedOut, snapshot: snapshot())
    }

    /// Synchronously records a shell-driven account/workspace scope rotation (cloud sign-in,
    /// OAuth/QR/Device-Flow handoff, no-login LAN workbench `"lan"`, or `"signed_out"`).
    @discardableResult
    public mutating func rotateScope(_ label: String) -> AccountLifecycleSnapshot {
        accountEpoch += 1
        refreshInFlight = false
        if label == "signed_out" {
            status = .signedOut
            accountScopeKey = nil
            accessExpiresAtMs = nil
        } else {
            accountScopeKey = label
        }
        return snapshot()
    }
}

public struct AccountScopeTransition: Sendable {
    public let snapshot: AccountLifecycleSnapshot
    public let accountScope: Scope?

    public init(snapshot: AccountLifecycleSnapshot, accountScope: Scope?) {
        self.snapshot = snapshot
        self.accountScope = accountScope
    }
}

/// Cordis-Lite Layer 4 account session domain service.
///
/// Owns the `appScope -> accountScope` child lifecycle slot, rotates `accountScope` atomically on
/// sign-in, account switch, definitive 401, or sign-out, and delegates credential persistence &
/// single-flight token refresh to `AuthSession`.
public final class AccountSessionService: @unchecked Sendable {
    private static let signedOutScopeName = "account:signed_out"
    private static let defaultEstimatedTtlMs: Int64 = 300_000

    public let appScope: Scope
    public let auth: AuthSession
    private let clock: any ClockService
    private let lock = NSLock()
    private var stateMachine: AccountSessionStateMachine
    private let accountScopeSlot = ScopedTaskSlot()
    private var observers: [(UInt64, @Sendable (AccountScopeTransition) -> Void)] = []
    private var nextObserverID: UInt64 = 1

    public init(
        appScope: Scope,
        auth: AuthSession,
        clock: any ClockService = SystemClockService(),
        freshMarginMs: Int64 = AccountSessionStateMachine.defaultFreshMarginMs
    ) {
        self.appScope = appScope
        self.auth = auth
        self.clock = clock
        self.stateMachine = AccountSessionStateMachine(freshMarginMs: freshMarginMs)
        _ = accountScopeSlot.replaceScope(under: appScope, name: Self.signedOutScopeName)
        appScope.onAbort { [weak self] in
            guard let self else { return }
            self.lock.withLock {
                self.observers.removeAll()
            }
        }
    }

    /// Resolves peripheral services from `appScope` and constructs an `AccountSessionService`.
    public static func fromScope(
        _ appScope: Scope,
        identity: ClientIdentityStore,
        fallbackStore: any SecretStore,
        freshMarginMs: Int64 = AccountSessionStateMachine.defaultFreshMarginMs
    ) throws -> AccountSessionService {
        let clock = try appScope.require(PeripheralKeys.clock)
        let auth = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: fallbackStore)
        return AccountSessionService(
            appScope: appScope,
            auth: auth,
            clock: clock,
            freshMarginMs: freshMarginMs
        )
    }

    public var currentAccountScope: Scope? {
        accountScopeSlot.currentScope
    }

    public var snapshot: AccountLifecycleSnapshot {
        lock.withLock { stateMachine.snapshot() }
    }

    public var isSignedIn: Bool {
        snapshot.status == .signedIn
    }

    public var accountEpoch: Int64 {
        snapshot.accountEpoch
    }

    public var accountScopeKey: String? {
        snapshot.accountScopeKey
    }

    /// Hydrates the state machine and rotates `accountScope` if `auth` already restored a persisted
    /// session from Keychain / `SecretStore`.
    public func syncFromPersistedAuth() async {
        guard let url = await auth.serverURL, let user = await auth.user else { return }
        let decision = lock.withLock {
            stateMachine.signInSucceeded(
                serverURL: url.absoluteString,
                userID: user.id,
                ttlMs: Self.defaultEstimatedTtlMs,
                nowMs: clock.nowMs()
            )
        }
        if decision.scopeRotated {
            await rotateAccountScopeAndAwaitPrevious(
                scopeName: "account:\(decision.snapshot.accountScopeKey ?? "unknown")",
                snapshot: decision.snapshot
            )
        }
    }

    /// Subscribes to account-scope rotations (sign-in, account switch, 401 revocation, sign-out).
    /// Returns a `Disposable` that removes the observer with zero leak.
    @discardableResult
    public func onAccountScopeChanged(
        _ observer: @escaping @Sendable (AccountScopeTransition) -> Void
    ) -> Disposable {
        guard !appScope.isDisposed else {
            return {}
        }
        let id: UInt64 = lock.withLock {
            let assigned = nextObserverID
            nextObserverID += 1
            observers.append((assigned, observer))
            return assigned
        }
        return { [weak self] in
            guard let self else { return }
            self.lock.withLock {
                self.observers.removeAll { $0.0 == id }
            }
        }
    }

    public func signInLocal(
        serverURL: String,
        email: String,
        password: String
    ) async throws -> UserView {
        let user = try await auth.signInLocal(serverURL: serverURL, email: email, password: password)
        let resolvedURL = await auth.serverURL?.absoluteString ?? serverURL
        let decision = lock.withLock {
            stateMachine.signInSucceeded(
                serverURL: resolvedURL,
                userID: user.id,
                ttlMs: Self.defaultEstimatedTtlMs,
                nowMs: clock.nowMs()
            )
        }
        if decision.scopeRotated {
            await rotateAccountScopeAndAwaitPrevious(
                scopeName: "account:\(decision.snapshot.accountScopeKey ?? "unknown")",
                snapshot: decision.snapshot
            )
        }
        return user
    }

    /// Returns a fresh access token via `AuthSession.validAccessToken`, preserving the signed-in
    /// `accountScope` on transient errors (5xx/network) and rotating cleanly to `signed_out` on
    /// definitive HTTP 401.
    public func validAccessToken(forceRefresh: Bool = false) async throws -> String {
        let startEpoch: Int64 = lock.withLock {
            let snap = stateMachine.snapshot()
            _ = stateMachine.requestAccessToken(nowMs: clock.nowMs(), forceRefresh: forceRefresh)
            return snap.accountEpoch
        }
        do {
            let token = try await auth.validAccessToken(forceRefresh: forceRefresh)
            lock.withLock {
                if stateMachine.snapshot().accountEpoch == startEpoch {
                    _ = stateMachine.refreshSucceeded(ttlMs: Self.defaultEstimatedTtlMs, nowMs: clock.nowMs())
                }
            }
            return token
        } catch let err as ControlHTTPError {
            let statusCode: Int?
            if err.isAuthFailure {
                statusCode = 401
            } else if case .serverError(let code, _, _) = err {
                statusCode = code
            } else {
                statusCode = nil
            }
            let decision: AccountLifecycleDecision? = lock.withLock {
                guard stateMachine.snapshot().accountEpoch == startEpoch else { return nil }
                return stateMachine.refreshFailed(statusCode: statusCode)
            }
            if let decision, decision.scopeRotated {
                await rotateAccountScopeAndAwaitPrevious(
                    scopeName: Self.signedOutScopeName,
                    snapshot: decision.snapshot
                )
            }
            throw err
        } catch {
            lock.withLock {
                if stateMachine.snapshot().accountEpoch == startEpoch {
                    _ = stateMachine.refreshFailed(statusCode: nil)
                }
            }
            throw error
        }
    }

    /// Synchronously disposes the previous `accountScope` (cascading cancellation to all child
    /// `deviceScope`s and subscribers), forks a fresh `account:\(label)` child scope under `appScope`
    /// (falling back to an independent root scope if `appScope` is already disposed), notifies all
    /// `onAccountScopeChanged` observers synchronously, and returns the new `Scope`.
    @discardableResult
    public func rotateAccountScope(_ label: String) -> Scope {
        let snap = lock.withLock { stateMachine.rotateScope(label) }
        let next = accountScopeSlot.replaceScope(
            under: appScope,
            name: "account:\(label)",
            fallbackToRoot: true
        ) ?? Scope.root("account:\(label)")
        notifyAccountScopeObservers(AccountScopeTransition(snapshot: snap, accountScope: next))
        return next
    }

    public func signOut() async {
        let decision = lock.withLock { stateMachine.signOut() }
        await auth.signOut()
        if decision.scopeRotated {
            await rotateAccountScopeAndAwaitPrevious(
                scopeName: Self.signedOutScopeName,
                snapshot: decision.snapshot
            )
        }
    }

    private func rotateAccountScopeAndAwaitPrevious(
        scopeName: String,
        snapshot: AccountLifecycleSnapshot
    ) async {
        let previous = accountScopeSlot.currentScope
        let next = accountScopeSlot.replaceScope(under: appScope, name: scopeName)
        notifyAccountScopeObservers(AccountScopeTransition(snapshot: snapshot, accountScope: next))
        if let previous {
            await previous.dispose()
        }
    }

    private func notifyAccountScopeObservers(_ transition: AccountScopeTransition) {
        let listenerSnapshot = lock.withLock { observers.map { $0.1 } }
        for listener in listenerSnapshot {
            listener(transition)
        }
    }
}
