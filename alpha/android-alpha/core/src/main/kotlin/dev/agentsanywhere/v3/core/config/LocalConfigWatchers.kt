/*
 * Scope-bound watcher registry backing `LocalConfigService.watch` / `watchGroup`.
 *
 * 1:1 mirror of iOS `AAClientCore/Config/LocalConfigWatchers.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import java.util.concurrent.atomic.AtomicLong

internal data class WatchedConfigTarget(
    val namespace: String?,
    val physicalKey: String,
    val logicalKeyId: String,
    val isAccountScoped: Boolean,
)

internal data class ConfigWatcherEntry(
    val id: Long,
    val targets: List<WatchedConfigTarget>,
    val scope: Scope,
    val viewScope: Scope?,
    val onChange: (Set<String>) -> Unit,
    var abortDisposable: Disposable? = null,
    var viewAbortDisposable: Disposable? = null,
)

internal class LocalConfigWatcherRegistry(
    private val lock: Any,
    private val onError: ((Throwable, String) -> Unit)?,
) {
    private val nextWatcherId = AtomicLong(1L)
    private val watchers: MutableMap<Long, ConfigWatcherEntry> = LinkedHashMap()

    fun register(
        keys: Collection<AnyConfigKey>,
        scope: Scope,
        viewScope: Scope?,
        boundAccountId: String?,
        prefix: String?,
        onChange: (Set<String>) -> Unit,
    ): Disposable {
        if (keys.isEmpty() || scope.isDisposed || viewScope?.isDisposed == true) return {}
        val targets = ArrayList<WatchedConfigTarget>(keys.size)
        for (k in keys) {
            ConfigKeySecurity.assertSafeKeyId(k.securityCheckId)
            val target = when (k.scope) {
                ConfigScope.Device -> WatchedConfigTarget(
                    namespace = LocalConfigService.DEVICE_NAMESPACE,
                    physicalKey = k.id,
                    logicalKeyId = k.id,
                    isAccountScoped = false,
                )
                ConfigScope.Account -> WatchedConfigTarget(
                    namespace = boundAccountId?.let(LocalConfigService::accountNamespace),
                    physicalKey = k.id,
                    logicalKeyId = k.id,
                    isAccountScoped = true,
                )
                ConfigScope.Scoped -> {
                    val physicalKey = LocalConfigService.qualifiedScopedKey(prefix, k.id)
                    ConfigKeySecurity.assertSafeKeyId(physicalKey)
                    WatchedConfigTarget(
                        namespace = boundAccountId?.let(LocalConfigService::accountNamespace)
                            ?: LocalConfigService.DEVICE_NAMESPACE,
                        physicalKey = physicalKey,
                        logicalKeyId = k.id,
                        isAccountScoped = boundAccountId != null,
                    )
                }
            }
            targets.add(target)
        }

        val id = nextWatcherId.getAndIncrement()
        val entry = ConfigWatcherEntry(
            id = id,
            targets = targets,
            scope = scope,
            viewScope = viewScope,
            onChange = onChange,
        )
        synchronized(lock) {
            if (scope.isDisposed || viewScope?.isDisposed == true) return {}
            watchers[id] = entry
        }

        val abortDisposable = scope.onAbort {
            unregister(id, cancelAbortHooks = true)
        }
        val viewAbortDisposable = if (viewScope != null && viewScope !== scope) {
            viewScope.onAbort {
                unregister(id, cancelAbortHooks = true)
            }
        } else {
            null
        }

        var disposedEarly = false
        synchronized(lock) {
            if (watchers.containsKey(id)) {
                entry.abortDisposable = abortDisposable
                entry.viewAbortDisposable = viewAbortDisposable
            } else {
                disposedEarly = true
            }
        }
        if (disposedEarly) {
            abortDisposable()
            viewAbortDisposable?.invoke()
            return {}
        }
        return {
            unregister(id, cancelAbortHooks = true)
        }
    }

    fun collectMatchingLocked(
        namespace: String,
        changedPhysicalKeys: Set<String>,
        activeAccountId: String?,
    ): List<Pair<ConfigWatcherEntry, Set<String>>> {
        if (watchers.isEmpty() || changedPhysicalKeys.isEmpty()) return emptyList()
        val activeNs = activeAccountId?.let(LocalConfigService::accountNamespace)
        val result = ArrayList<Pair<ConfigWatcherEntry, Set<String>>>()
        for (entry in watchers.values) {
            if (entry.scope.isDisposed || entry.viewScope?.isDisposed == true) continue
            val matchedLogical = LinkedHashSet<String>()
            for (target in entry.targets) {
                val expectedNs = target.namespace ?: activeNs
                if (expectedNs == namespace && target.physicalKey in changedPhysicalKeys) {
                    matchedLogical.add(target.logicalKeyId)
                }
            }
            if (matchedLogical.isNotEmpty()) {
                result.add(entry to matchedLogical)
            }
        }
        return result
    }

    fun collectRootAccountWatchersLocked(): List<Pair<ConfigWatcherEntry, Set<String>>> {
        if (watchers.isEmpty()) return emptyList()
        val result = ArrayList<Pair<ConfigWatcherEntry, Set<String>>>()
        for (entry in watchers.values) {
            if (entry.scope.isDisposed || entry.viewScope?.isDisposed == true) continue
            val matched = LinkedHashSet<String>()
            for (target in entry.targets) {
                if (target.isAccountScoped && target.namespace == null) {
                    matched.add(target.logicalKeyId)
                }
            }
            if (matched.isNotEmpty()) {
                result.add(entry to matched)
            }
        }
        return result
    }

    fun notifyAll(matches: List<Pair<ConfigWatcherEntry, Set<String>>>) {
        for ((entry, keys) in matches) {
            if (entry.scope.isDisposed || entry.viewScope?.isDisposed == true || keys.isEmpty()) continue
            try {
                entry.onChange(keys)
            } catch (err: Throwable) {
                onError?.invoke(err, "LocalConfigService.watcher(${keys.joinToString(",")})")
            }
        }
    }

    private fun unregister(id: Long, cancelAbortHooks: Boolean) {
        val removed = synchronized(lock) {
            watchers.remove(id)
        }
        if (cancelAbortHooks && removed != null) {
            removed.abortDisposable?.invoke()
            removed.viewAbortDisposable?.invoke()
        }
    }
}
