// Layer 4 pure `AccountSessionStateMachine` (locked 1:1 by `native-state-machines.json`) and
// Cordis-Lite `Scope`-driven `AccountSessionService` owning the `appScope -> accountScope` tree.
//
// 1:1 mirror of Android `:core/auth/AccountSessionService.kt`.
//
// Invariants:
// - Zero UIKit / SwiftUI dependencies; runs in pure SwiftPM tests in 0ms with `FakeClockService`.
// - Single authoritative 4-state account lifecycle: `signed_out` | `cloud_pending` | `signed_in` | `lan`.
// - Only definitive HTTP 401 on `/auth/refresh` or explicit `signOut()`/`exitLanMode()` rotates to
//   `signed_out`; transient 5xx / network errors preserve the active cloud `accountScope`.
// - Lock-ordering discipline: internal `lock` is NEVER held across `Scope`, `ScopedTaskSlot`,
//   `AuthSession`, or observer callback invocations.

import Foundation

public enum AccountLifecycleStatus: String, Equatable, Sendable {
    case signedOut = "signed_out"
    case cloudPending = "cloud_pending"
    case signedIn = "signed_in"
    case lan = "lan"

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

    public var isSignedIn: Bool { status == .signedIn }
    public var isCloudPending: Bool { status == .cloudPending }
    public var isCloudAuthenticated: Bool { status == .signedIn || status == .cloudPending }
    public var isLanMode: Bool { status == .lan }
    public var hasActiveWorkspace: Bool { status == .signedIn || status == .lan }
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

/// Pure deterministic state machine governing account sign-in (`cloud_pending` and `signed_in`),
/// no-login LAN workbench (`lan`), token freshness, single-flight refresh coalescing, transient
/// error preservation, definitive 401 sign-out, and account-scope epoch rotation.
public struct AccountSessionStateMachine: Equatable, Sendable {
    public static let defaultFreshMarginMs: Int64 = 60_000
    public static let minTokenTtlMs: Int64 = 30_000
    public static let lanScopeKey: String = "lan"

    public let freshMarginMs: Int64
    private var status: AccountLifecycleStatus = .signedOut
    private var accountEpoch: Int64 = 0
    private var accountScopeKey: String?
    private var accessExpiresAtMs: Int64?
    private var refreshInFlight: Bool = false

    private var isCloudAuthenticated: Bool {
        status == .signedIn || status == .cloudPending
    }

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
        guard isCloudAuthenticated else {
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
        nowMs: Int64,
        activateImmediately: Bool = true
    ) -> AccountLifecycleDecision {
        let nextKey = Self.normalizeAccountScopeKey(serverURL: serverURL, userID: userID)
        let targetStatus: AccountLifecycleStatus = activateImmediately ? .signedIn : .cloudPending
        let rotated = (status != targetStatus || accountScopeKey != nextKey)
        if rotated {
            accountEpoch += 1
        }
        status = targetStatus
        accountScopeKey = nextKey
        accessExpiresAtMs = nowMs + max(Self.minTokenTtlMs, ttlMs)
        refreshInFlight = false
        return AccountLifecycleDecision(
            action: rotated ? .rotateAccountScope : .updateTokens,
            snapshot: snapshot()
        )
    }

    /// Activates a `cloud_pending` session into the live `signed_in` cloud workspace.
    /// Idempotent (`.noop`) when already `.signedIn`; returns `.requireSignIn` when `.signedOut`/`.lan`.
    @discardableResult
    public mutating func enterSignedInWorkspace() -> AccountLifecycleDecision {
        if status == .signedIn {
            return AccountLifecycleDecision(action: .noop, snapshot: snapshot())
        }
        if status == .cloudPending, let key = accountScopeKey, !key.isEmpty {
            accountEpoch += 1
            status = .signedIn
            refreshInFlight = false
            return AccountLifecycleDecision(action: .rotateAccountScope, snapshot: snapshot())
        }
        return AccountLifecycleDecision(action: .requireSignIn, snapshot: snapshot())
    }

    /// Enters the signed-out single-host LAN workbench (`signed_out -> lan`).
    /// Blocked (`.noop`) when already `.lan` or cloud-authenticated (`.signedIn` / `.cloudPending`).
    @discardableResult
    public mutating func enterLanMode() -> AccountLifecycleDecision {
        guard status == .signedOut else {
            return AccountLifecycleDecision(action: .noop, snapshot: snapshot())
        }
        accountEpoch += 1
        status = .lan
        accountScopeKey = Self.lanScopeKey
        accessExpiresAtMs = nil
        refreshInFlight = false
        return AccountLifecycleDecision(action: .rotateAccountScope, snapshot: snapshot())
    }

    /// Exits the no-login LAN workbench back to `signed_out` (`lan -> signed_out`).
    /// Safe `.noop` when not in `.lan` (never disturbs a cloud-authenticated session).
    @discardableResult
    public mutating func exitLanMode() -> AccountLifecycleDecision {
        guard status == .lan else {
            return AccountLifecycleDecision(action: .noop, snapshot: snapshot())
        }
        accountEpoch += 1
        status = .signedOut
        accountScopeKey = nil
        accessExpiresAtMs = nil
        refreshInFlight = false
        return AccountLifecycleDecision(action: .rotateToSignedOut, snapshot: snapshot())
    }

    @discardableResult
    public mutating func refreshSucceeded(ttlMs: Int64, nowMs: Int64) -> AccountLifecycleDecision {
        refreshInFlight = false
        guard isCloudAuthenticated else {
            return AccountLifecycleDecision(action: .ignoreStale, snapshot: snapshot())
        }
        accessExpiresAtMs = nowMs + max(Self.minTokenTtlMs, ttlMs)
        return AccountLifecycleDecision(action: .tokensRefreshed, snapshot: snapshot())
    }

    @discardableResult
    public mutating func refreshFailed(statusCode: Int?) -> AccountLifecycleDecision {
        refreshInFlight = false
        guard isCloudAuthenticated else {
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

    /// Synchronously records a label-driven account/workspace scope rotation, keeping `status`
    /// strictly aligned with the scope category (`signed_out`, `lan`, `cloud_pending`, or `signed_in`).
    @discardableResult
    public mutating func rotateScope(_ label: String) -> AccountLifecycleDecision {
        let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines)
        accountEpoch += 1
        refreshInFlight = false
        accessExpiresAtMs = nil
        if normalized.isEmpty || normalized == "signed_out" {
            status = .signedOut
            accountScopeKey = nil
            return AccountLifecycleDecision(action: .rotateToSignedOut, snapshot: snapshot())
        } else if normalized == Self.lanScopeKey || normalized == "__lan__" || normalized == "lan-local" {
            status = .lan
            accountScopeKey = Self.lanScopeKey
            return AccountLifecycleDecision(action: .rotateAccountScope, snapshot: snapshot())
        } else if normalized.hasPrefix("cloud-pending:") || normalized.hasPrefix("cloud_pending:") {
            status = .cloudPending
            accountScopeKey = normalized
            return AccountLifecycleDecision(action: .rotateAccountScope, snapshot: snapshot())
        } else {
            status = .signedIn
            accountScopeKey = normalized
            return AccountLifecycleDecision(action: .rotateAccountScope, snapshot: snapshot())
        }
    }
}

public struct AccountScopeTransition: Sendable {
    public let snapshot: AccountLifecycleSnapshot
    public let accountScope: Scope?
    public let action: AccountLifecycleAction

    public init(
        snapshot: AccountLifecycleSnapshot,
        accountScope: Scope?,
        action: AccountLifecycleAction = .rotateAccountScope
    ) {
        self.snapshot = snapshot
        self.accountScope = accountScope
        self.action = action
    }
}

/// Cordis-Lite Layer 4 account session domain service.
///
/// Single authoritative owner of:
/// - the 4-state account lifecycle (`signed_out` | `cloud_pending` | `signed_in` | `lan`),
/// - the `appScope -> accountScope` child lifecycle slot,
/// - production authentication entrypoints (`restorePersistedSession`, `signInLocal`,
///   `registerLocal`, `completeOAuth`, `completeTokenLogin`, `enterSignedInWorkspace`,
///   `enterLanMode`, `exitLanMode`, `signOut`, and `validAccessToken`), and
/// - out-of-band definitive HTTP 401 propagation from `AuthSession`.
public final class AccountSessionService: @unchecked Sendable {
    private static let signedOutScopeName = "account:signed_out"
    private static let lanScopeName = "account:lan"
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
        let detachUnauthorized = auth.setOnUnauthorizedHandler { [weak self] in
            self?.handleDefinitiveUnauthorized()
        }
        appScope.onAbort { [weak self] in
            detachUnauthorized()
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

    public var status: AccountLifecycleStatus {
        snapshot.status
    }

    public var isSignedIn: Bool {
        snapshot.isSignedIn
    }

    public var isCloudPending: Bool {
        snapshot.isCloudPending
    }

    public var isLanMode: Bool {
        snapshot.isLanMode
    }

    public var hasActiveWorkspace: Bool {
        snapshot.hasActiveWorkspace
    }

    public var accountEpoch: Int64 {
        snapshot.accountEpoch
    }

    public var accountScopeKey: String? {
        snapshot.accountScopeKey
    }

    /// Cold-start hydration: reconciles persisted cloud credentials (if any) or persisted no-login
    /// LAN workbench mode into the single authoritative lifecycle state.
    @discardableResult
    public func restorePersistedSession(
        lanWorkbenchPersisted: Bool = false
    ) async -> AccountLifecycleSnapshot {
        if let url = await auth.serverURL, let user = await auth.user {
            await commitCloudSignIn(
                serverURL: url.absoluteString,
                userID: user.id,
                activateImmediately: true
            )
            return snapshot
        }
        if lanWorkbenchPersisted {
            _ = enterLanMode()
        }
        return snapshot
    }

    /// Hydrates the state machine and rotates `accountScope` if `auth` already restored a persisted
    /// session from Keychain / `SecretStore`.
    public func syncFromPersistedAuth() async {
        _ = await restorePersistedSession(lanWorkbenchPersisted: false)
    }

    /// Subscribes to account-scope rotations (sign-in, `cloud_pending`, workspace entry, LAN entry/exit,
    /// account switch, 401 revocation, and sign-out). Returns a `Disposable` with zero leak.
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
        password: String,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        let user = try await auth.signInLocal(serverURL: serverURL, email: email, password: password)
        let resolvedURL = await auth.serverURL?.absoluteString ?? serverURL
        await commitCloudSignIn(
            serverURL: resolvedURL,
            userID: user.id,
            activateImmediately: activateImmediately
        )
        return user
    }

    public func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        let user = try await auth.registerLocal(
            serverURL: serverURL,
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken
        )
        let resolvedURL = await auth.serverURL?.absoluteString ?? serverURL
        await commitCloudSignIn(
            serverURL: resolvedURL,
            userID: user.id,
            activateImmediately: activateImmediately
        )
        return user
    }

    public func completeOAuth(
        serverURL: String,
        code: String,
        redirectURI: String,
        state: String,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        let user = try await auth.completeOAuth(
            serverURL: serverURL,
            code: code,
            redirectURI: redirectURI,
            state: state
        )
        let resolvedURL = await auth.serverURL?.absoluteString ?? serverURL
        await commitCloudSignIn(
            serverURL: resolvedURL,
            userID: user.id,
            activateImmediately: activateImmediately
        )
        return user
    }

    public func completeTokenLogin(
        serverURL: String,
        response: AuthTokenResponse,
        activateImmediately: Bool = true
    ) async throws -> UserView {
        let user = try await auth.completeTokenLogin(serverURL: serverURL, response: response)
        let resolvedURL = await auth.serverURL?.absoluteString ?? serverURL
        await commitCloudSignIn(
            serverURL: resolvedURL,
            userID: user.id,
            activateImmediately: activateImmediately
        )
        return user
    }

    /// Activates a `cloud_pending` session into the live `signed_in` workspace (`cloud_pending -> signed_in`).
    @discardableResult
    public func enterSignedInWorkspace() async -> AccountLifecycleDecision {
        let decision = lock.withLock { stateMachine.enterSignedInWorkspace() }
        if decision.scopeRotated {
            await rotateAccountScopeAndAwaitPrevious(
                scopeName: Self.scopeNameFor(decision.snapshot),
                decision: decision
            )
        }
        return decision
    }

    /// Enters the no-login LAN workbench (`signed_out -> lan`). Blocked (`.noop`) if cloud-authenticated.
    @discardableResult
    public func enterLanMode() -> AccountLifecycleDecision {
        let decision = lock.withLock { stateMachine.enterLanMode() }
        if decision.scopeRotated {
            rotateAccountScopeSync(scopeName: Self.lanScopeName, decision: decision)
        }
        return decision
    }

    /// Exits the no-login LAN workbench back to `signed_out` (`lan -> signed_out`).
    @discardableResult
    public func exitLanMode() -> AccountLifecycleDecision {
        let decision = lock.withLock { stateMachine.exitLanMode() }
        if decision.scopeRotated {
            rotateAccountScopeSync(scopeName: Self.signedOutScopeName, decision: decision)
        }
        return decision
    }

    /// Returns a fresh access token via `AuthSession.validAccessToken`, preserving the active cloud
    /// `accountScope` on transient errors (5xx/network) and rotating cleanly to `signed_out` on
    /// definitive HTTP 401.
    public func validAccessToken(forceRefresh: Bool = false) async throws -> String {
        let scopeBefore = accountScopeSlot.currentScope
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
                    decision: decision
                )
            } else if err.isAuthFailure, let scopeBefore, scopeBefore !== accountScopeSlot.currentScope {
                // Out-of-band `auth.onUnauthorized` already rotated `accountScopeSlot` synchronously;
                // await the previous scope's async teardown so callers observe deterministic cleanup.
                await scopeBefore.dispose()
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
    /// `deviceScope`s and subscribers), updates `status` consistently with `label`, forks a fresh
    /// `account:\(label)` child scope under `appScope`, notifies all `onAccountScopeChanged`
    /// observers synchronously, and returns the new `Scope` (or `nil` if `appScope` is already
    /// disposed — never minting an orphan root scope).
    @discardableResult
    public func rotateAccountScope(_ label: String) -> Scope? {
        let decision = lock.withLock { stateMachine.rotateScope(label) }
        let next = accountScopeSlot.replaceScope(
            under: appScope,
            name: "account:\(label)"
        )
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot: decision.snapshot,
                accountScope: next,
                action: decision.action
            )
        )
        return next
    }

    public func signOut() async {
        let decision = lock.withLock { stateMachine.signOut() }
        let previous: Scope?
        if decision.scopeRotated {
            let prev = accountScopeSlot.currentScope
            let next = accountScopeSlot.replaceScope(under: appScope, name: Self.signedOutScopeName)
            notifyAccountScopeObservers(
                AccountScopeTransition(
                    snapshot: decision.snapshot,
                    accountScope: next,
                    action: decision.action
                )
            )
            previous = prev
        } else {
            previous = nil
        }
        await auth.signOut()
        if let previous {
            await previous.dispose()
        }
    }

    private func commitCloudSignIn(
        serverURL: String,
        userID: String,
        activateImmediately: Bool
    ) async {
        let decision = lock.withLock {
            stateMachine.signInSucceeded(
                serverURL: serverURL,
                userID: userID,
                ttlMs: Self.defaultEstimatedTtlMs,
                nowMs: clock.nowMs(),
                activateImmediately: activateImmediately
            )
        }
        if decision.scopeRotated {
            await rotateAccountScopeAndAwaitPrevious(
                scopeName: Self.scopeNameFor(decision.snapshot),
                decision: decision
            )
        }
    }

    private func handleDefinitiveUnauthorized() {
        let decision = lock.withLock { stateMachine.refreshFailed(statusCode: 401) }
        if decision.scopeRotated {
            rotateAccountScopeSync(scopeName: Self.signedOutScopeName, decision: decision)
        }
    }

    private func rotateAccountScopeSync(
        scopeName: String,
        decision: AccountLifecycleDecision
    ) {
        let next = accountScopeSlot.replaceScope(under: appScope, name: scopeName)
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot: decision.snapshot,
                accountScope: next,
                action: decision.action
            )
        )
    }

    private func rotateAccountScopeAndAwaitPrevious(
        scopeName: String,
        decision: AccountLifecycleDecision
    ) async {
        let previous = accountScopeSlot.currentScope
        let next = accountScopeSlot.replaceScope(under: appScope, name: scopeName)
        notifyAccountScopeObservers(
            AccountScopeTransition(
                snapshot: decision.snapshot,
                accountScope: next,
                action: decision.action
            )
        )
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

    private static func scopeNameFor(_ snapshot: AccountLifecycleSnapshot) -> String {
        switch snapshot.status {
        case .signedOut:
            return Self.signedOutScopeName
        case .lan:
            return Self.lanScopeName
        case .cloudPending:
            return "account:cloud-pending:\(snapshot.accountScopeKey ?? "unknown")"
        case .signedIn:
            return "account:\(snapshot.accountScopeKey ?? "unknown")"
        }
    }
}
