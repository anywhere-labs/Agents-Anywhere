// Immutable Cordis Scope-bound view of `LocalConfigService` (account-bound and/or entity-prefixed).
//
// Mounted onto child scopes via `scope.provide(DomainKeys.localConfig, view)` so downstream
// services read `scope.require(DomainKeys.localConfig)` with zero manual `accountID` threading
// or hand-concatenated prefixes. Once `boundScope` disposes, all writes are safely dropped.
//
// 1:1 mirror of Android `:core/config/ScopedLocalConfigView.kt`.

import Foundation

final class ScopedLocalConfigView: LocalConfigDomain, @unchecked Sendable {
    private let root: LocalConfigService
    private let boundScope: Scope
    private let boundAccountID: String?
    private let prefix: String?

    init(
        root: LocalConfigService,
        boundScope: Scope,
        boundAccountID: String?,
        prefix: String?
    ) {
        self.root = root
        self.boundScope = boundScope
        self.boundAccountID = boundAccountID
        self.prefix = prefix
    }

    var currentAccountID: String? { boundAccountID ?? root.currentAccountID }
    var scopePrefix: String? { prefix }
    var isDisposed: Bool { boundScope.isDisposed }

    func schemaVersion(for scope: ConfigScope) -> Int {
        root.schemaVersionInternal(for: scope, boundAccountID: boundAccountID)
    }

    func hydrateSync() { root.hydrateSync() }
    func hydrate() async { await root.hydrate() }

    func get<T>(_ key: ConfigKey<T>) -> T {
        root.getInternal(key, boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    func set<T>(_ key: ConfigKey<T>, _ value: T) {
        root.setInternal(key, value, boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    func remove<T>(_ key: ConfigKey<T>) {
        root.removeInternal(key, boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    @discardableResult
    func forAccount(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        root.forAccount(accountID: accountID, accountScope: accountScope)
    }

    @discardableResult
    func bindAccountScope(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        root.bindAccountScope(accountID: accountID, accountScope: accountScope)
    }

    func unbindAccountScope() { root.unbindAccountScope() }

    func scoped(prefix: String, scope: Scope) -> any LocalConfigDomain {
        root.createScopedView(
            parentAccountID: boundAccountID,
            parentPrefix: self.prefix,
            segment: prefix,
            scope: scope
        )
    }

    func clearScoped() {
        root.clearScopedInternal(boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    @discardableResult
    func watch<T>(
        _ key: ConfigKey<T>,
        scope: Scope?,
        onChange: @escaping @Sendable (T) -> Void
    ) -> Disposable {
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
        } catch {
            root.reportSecurityError(error, context: "LocalConfigService.watch")
            return {}
        }
        let targetScope = scope ?? boundScope
        return root.watchGroupInternal(
            [key.erased],
            scope: targetScope,
            viewScope: boundScope,
            boundAccountID: boundAccountID,
            prefix: prefix
        ) { [weak self] _ in
            guard let self else { return }
            onChange(self.get(key))
        }
    }

    @discardableResult
    func watchGroup(
        _ keys: [AnyConfigKey],
        scope: Scope?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable {
        let targetScope = scope ?? boundScope
        return root.watchGroupInternal(
            keys,
            scope: targetScope,
            viewScope: boundScope,
            boundAccountID: boundAccountID,
            prefix: prefix,
            onChange: onChange
        )
    }

    func flush() async { await root.flush() }
}
