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
    private let blockedBySecurity: Bool

    init(
        root: LocalConfigService,
        boundScope: Scope,
        boundAccountID: String?,
        prefix: String?,
        blockedBySecurity: Bool = false
    ) {
        self.root = root
        self.boundScope = boundScope
        self.boundAccountID = boundAccountID
        self.prefix = prefix
        self.blockedBySecurity = blockedBySecurity
    }

    var currentAccountID: String? { boundAccountID ?? root.currentAccountID }
    var scopePrefix: String? { prefix }
    var isDisposed: Bool { blockedBySecurity || boundScope.isDisposed }

    func schemaVersion(for scope: ConfigScope) -> Int {
        root.schemaVersionInternal(for: scope, boundAccountID: boundAccountID)
    }

    func hydrateSync() { root.hydrateSync() }
    func hydrate() async { await root.hydrate() }
    func hydrateAccount(_ accountID: String) async { await root.hydrateAccount(accountID) }

    func get<T>(_ key: ConfigKey<T>) -> T {
        if blockedBySecurity { return key.defaultValue }
        return root.getInternal(key, boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    func set<T>(_ key: ConfigKey<T>, _ value: T) {
        if blockedBySecurity { return }
        root.setInternal(key, value, boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    func remove<T>(_ key: ConfigKey<T>) {
        if blockedBySecurity { return }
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
        if blockedBySecurity {
            return ScopedLocalConfigView(
                root: root,
                boundScope: scope,
                boundAccountID: boundAccountID,
                prefix: self.prefix,
                blockedBySecurity: true
            )
        }
        return root.createScopedView(
            parentAccountID: boundAccountID,
            parentPrefix: self.prefix,
            segment: prefix,
            scope: scope
        )
    }

    func clearScoped() {
        if blockedBySecurity { return }
        root.clearScopedInternal(boundAccountID: boundAccountID, prefix: prefix, viewScope: boundScope)
    }

    @discardableResult
    func watch<T>(
        _ key: ConfigKey<T>,
        scope: Scope?,
        onChange: @escaping @Sendable (T) -> Void
    ) -> Disposable {
        if blockedBySecurity { return {} }
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
            if key.scope == .scoped {
                try ConfigKeySecurity.assertSafeKeyID(LocalConfigService.qualifiedScopedKey(prefix: prefix, keyID: key.id))
            }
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
        if blockedBySecurity { return {} }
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
