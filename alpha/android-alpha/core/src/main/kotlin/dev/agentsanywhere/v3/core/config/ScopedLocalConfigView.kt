/*
 * Immutable Cordis Scope-bound view of `LocalConfigService` (account-bound and/or entity-prefixed).
 *
 * Mounted onto child scopes via `scope.provide(DomainKeys.localConfig, view)` so downstream
 * services read `scope.require(DomainKeys.localConfig)` with zero manual `accountId` threading
 * or hand-concatenated prefixes. Once `boundScope` disposes, all writes are safely dropped.
 *
 * 1:1 mirror of iOS `AAClientCore/Config/ScopedLocalConfigView.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.LocalConfigDomain

internal class ScopedLocalConfigView(
    private val root: LocalConfigService,
    private val boundScope: Scope,
    private val boundAccountId: String?,
    private val prefix: String?,
) : LocalConfigDomain {
    override val currentAccountId: String?
        get() = boundAccountId ?: root.currentAccountId

    override val scopePrefix: String?
        get() = prefix

    override val isDisposed: Boolean
        get() = boundScope.isDisposed

    override fun schemaVersion(scope: ConfigScope): Int =
        root.schemaVersionInternal(scope, boundAccountId)

    override fun hydrateSync() = root.hydrateSync()

    override suspend fun hydrate() = root.hydrate()

    override suspend fun hydrateAccount(accountId: String) = root.hydrateAccount(accountId)

    override fun <T> get(key: ConfigKey<T>): T =
        root.getInternal(key, boundAccountId, prefix, boundScope)

    override fun <T> set(key: ConfigKey<T>, value: T) =
        root.setInternal(key, value, boundAccountId, prefix, boundScope)

    override fun <T> remove(key: ConfigKey<T>) =
        root.removeInternal(key, boundAccountId, prefix, boundScope)

    override fun forAccount(accountId: String, accountScope: Scope): LocalConfigDomain =
        root.forAccount(accountId, accountScope)

    override fun bindAccountScope(accountId: String, accountScope: Scope): LocalConfigDomain =
        root.bindAccountScope(accountId, accountScope)

    override fun unbindAccountScope() = root.unbindAccountScope()

    override fun scoped(prefix: String, scope: Scope): LocalConfigDomain =
        root.createScopedView(
            parentAccountId = boundAccountId,
            parentPrefix = this.prefix,
            segment = prefix,
            scope = scope,
        )

    override fun clearScoped() =
        root.clearScopedInternal(boundAccountId, prefix, boundScope)

    override fun <T> watch(
        key: ConfigKey<T>,
        scope: Scope?,
        onChange: (T) -> Unit,
    ): Disposable {
        ConfigKeySecurity.assertSafeKeyId(key.securityCheckId)
        val targetScope = scope ?: boundScope
        return root.watchGroupInternal(
            keys = listOf(key),
            scope = targetScope,
            viewScope = boundScope,
            boundAccountId = boundAccountId,
            prefix = prefix,
        ) { _ ->
            onChange(get(key))
        }
    }

    override fun watchGroup(
        keys: Collection<AnyConfigKey>,
        scope: Scope?,
        onChange: (Set<String>) -> Unit,
    ): Disposable {
        val targetScope = scope ?: boundScope
        return root.watchGroupInternal(
            keys = keys,
            scope = targetScope,
            viewScope = boundScope,
            boundAccountId = boundAccountId,
            prefix = prefix,
            onChange = onChange,
        )
    }

    override suspend fun flush() = root.flush()
}
