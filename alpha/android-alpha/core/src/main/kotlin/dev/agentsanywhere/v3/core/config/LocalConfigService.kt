/*
 * Canonical Cordis-Lite Layer 4 domain service (`LocalConfigService`) owning all non-sensitive
 * client local configuration with:
 * - Synchronous boot hydration + O(1) memory reads + ordered async write-back + dispose flush
 * - Versioned, transactional, forward-compatible schema migration pipeline (`ConfigMigration` +
 *   `__config.schema_version` + one-shot Device->Account claim markers `__config.claimed.*`)
 * - Cordis lexical Scope shadowing via immutable views (`forAccount` + `scoped` + `clearScoped`)
 * - Sensitive-key & reserved `__config.*` meta-key guards
 *
 * 1:1 mirror of iOS `AAClientCore/Config/LocalConfigService.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.KvStorageService
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.services.LocalConfigDomain
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong

/**
 * Unified local configuration service mounted on `appScope` at `DomainKeys.localConfig`.
 *
 * Pass [appScope] = `null` only for detached synchronous cold-process readers (such as Android
 * background push broadcast receivers) where creating a root `Scope` is forbidden.
 */
public class LocalConfigService(
    private val storage: KvStorageService,
    private val appScope: Scope? = null,
    migrations: List<ConfigMigration> = emptyList(),
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val onError: ((Throwable, String) -> Unit)? = null,
) : LocalConfigDomain {

    private sealed interface PendingOp {
        val namespace: String
        val key: String

        data class Set(override val namespace: String, override val key: String, val value: KvValue) : PendingOp
        data class Remove(override val namespace: String, override val key: String) : PendingOp
    }

    private data class Quad<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)
    private data class MigrationRunResult(val mutated: Boolean, val completed: Boolean)

    private val lock = Any()
    private val flushMutex = Mutex()
    private val accountBindingGen = AtomicLong(0L)
    private val watcherRegistry = LocalConfigWatcherRegistry(lock, onError)

    private val deviceMigrations: List<ConfigMigration>
    private val accountMigrations: List<ConfigMigration>

    private val deviceCache: MutableMap<String, KvValue> = LinkedHashMap()
    private val accountCaches: MutableMap<String, MutableMap<String, KvValue>> = LinkedHashMap()
    private val loadedAccounts: MutableSet<String> = LinkedHashSet()
    private val migratedAccounts: MutableSet<String> = LinkedHashSet()
    private val liveAccountScopes: MutableMap<String, MutableList<Scope>> = LinkedHashMap()
    private val pendingOps: ArrayDeque<PendingOp> = ArrayDeque()

    @Volatile private var deviceLoaded: Boolean = false
    @Volatile private var deviceMigrated: Boolean = false
    @Volatile private var syncHydrateUnsupported: Boolean = false
    @Volatile private var activeAccountId: String? = null
    private var accountAbortDisposable: Disposable? = null
    private var drainJob: Job? = null

    init {
        val (validatedDevice, validatedAccount) = ConfigMigrationValidator.validateAll(migrations)
        deviceMigrations = validatedDevice
        accountMigrations = validatedAccount
        appScope?.effect { flush() }
    }

    override val currentAccountId: String? get() = activeAccountId
    override val scopePrefix: String? get() = null
    override val isDisposed: Boolean get() = appScope?.isDisposed == true

    override fun schemaVersion(scope: ConfigScope): Int = schemaVersionInternal(scope, boundAccountId = null)

    internal fun schemaVersionInternal(scope: ConfigScope, boundAccountId: String?): Int {
        ensureHydratedSyncIfNeeded()
        return synchronized(lock) {
            val map = when (scope) {
                ConfigScope.Device -> deviceCache
                ConfigScope.Account -> {
                    val aid = boundAccountId ?: activeAccountId ?: return@synchronized 0
                    accountCaches[aid] ?: return@synchronized 0
                }
                ConfigScope.Scoped -> {
                    val aid = boundAccountId ?: activeAccountId
                    if (aid != null) (accountCaches[aid] ?: return@synchronized 0) else deviceCache
                }
            }
            map[SCHEMA_VERSION_KEY]?.asInt64?.toInt() ?: 0
        }
    }

    override fun hydrateSync() {
        val loaded = storage.loadAllSync(DEVICE_NAMESPACE)
        if (loaded == null) {
            // Purely asynchronous storage driver (e.g. DataStore / ArkData): NEVER mark loaded/migrated,
            // run migrations, or advance `__config.schema_version` on an empty pre-load snapshot.
            syncHydrateUnsupported = true
            return
        }
        val errors = mutableListOf<Pair<Throwable, String>>()
        var needsDrain = false
        val accountsToRefresh: List<String> = synchronized(lock) {
            mergeLoadedInto(deviceCache, loaded)
            replayPendingOpsLocked(DEVICE_NAMESPACE, deviceCache)
            deviceLoaded = true
            syncHydrateUnsupported = false
            if (!deviceMigrated) {
                val res = runMigrationsLocked(ConfigScope.Device, DEVICE_NAMESPACE, null, deviceCache, errors)
                if (res.mutated) needsDrain = true
                if (res.completed) deviceMigrated = true
            }
            collectActiveAccountsForHydrateLocked()
        }
        for (aid in accountsToRefresh) {
            val ns = accountNamespace(aid)
            val loadedAccount = storage.loadAllSync(ns) ?: continue
            synchronized(lock) {
                val map = accountCaches.getOrPut(aid) { LinkedHashMap() }
                mergeLoadedInto(map, loadedAccount)
                replayPendingOpsLocked(ns, map)
                loadedAccounts.add(aid)
                if (aid !in migratedAccounts && canAccountRunMigrationLocked(aid)) {
                    val res = runMigrationsLocked(ConfigScope.Account, ns, aid, map, errors)
                    if (res.mutated) needsDrain = true
                    if (res.completed) migratedAccounts.add(aid)
                }
            }
        }
        reportErrors(errors)
        if (needsDrain) scheduleDrain()
    }

    override suspend fun hydrate() {
        val loaded = storage.loadAll(DEVICE_NAMESPACE)
        val errors = mutableListOf<Pair<Throwable, String>>()
        var needsFlush = false
        val accountsToRefresh: List<String> = synchronized(lock) {
            mergeLoadedInto(deviceCache, loaded)
            replayPendingOpsLocked(DEVICE_NAMESPACE, deviceCache)
            deviceLoaded = true
            syncHydrateUnsupported = false
            if (!deviceMigrated) {
                val res = runMigrationsLocked(ConfigScope.Device, DEVICE_NAMESPACE, null, deviceCache, errors)
                if (res.mutated) needsFlush = true
                if (res.completed) deviceMigrated = true
            }
            collectActiveAccountsForHydrateLocked()
        }
        for (aid in accountsToRefresh) {
            val ns = accountNamespace(aid)
            val loadedAccount = storage.loadAll(ns)
            synchronized(lock) {
                val map = accountCaches.getOrPut(aid) { LinkedHashMap() }
                mergeLoadedInto(map, loadedAccount)
                replayPendingOpsLocked(ns, map)
                loadedAccounts.add(aid)
                if (aid !in migratedAccounts && canAccountRunMigrationLocked(aid)) {
                    val res = runMigrationsLocked(ConfigScope.Account, ns, aid, map, errors)
                    if (res.mutated) needsFlush = true
                    if (res.completed) migratedAccounts.add(aid)
                }
            }
        }
        reportErrors(errors)
        if (needsFlush) flush()
    }

    override suspend fun hydrateAccount(accountId: String) {
        val trimmed = accountId.trim()
        require(trimmed.isNotEmpty()) { "accountId must not be blank" }
        if (!deviceLoaded || !deviceMigrated) {
            hydrate()
        }
        val ns = accountNamespace(trimmed)
        val loadedAccount = storage.loadAll(ns)
        val errors = mutableListOf<Pair<Throwable, String>>()
        var needsFlush = false
        synchronized(lock) {
            val map = accountCaches.getOrPut(trimmed) { LinkedHashMap() }
            mergeLoadedInto(map, loadedAccount)
            replayPendingOpsLocked(ns, map)
            loadedAccounts.add(trimmed)
            if (trimmed !in migratedAccounts && canAccountRunMigrationLocked(trimmed)) {
                val res = runMigrationsLocked(ConfigScope.Account, ns, trimmed, map, errors)
                if (res.mutated) needsFlush = true
                if (res.completed) migratedAccounts.add(trimmed)
            }
        }
        reportErrors(errors)
        if (needsFlush) flush()
    }

    override fun <T> get(key: ConfigKey<T>): T =
        getInternal(key, boundAccountId = null, prefix = null, viewScope = null)

    override fun <T> set(key: ConfigKey<T>, value: T) =
        setInternal(key, value, boundAccountId = null, prefix = null, viewScope = null)

    override fun <T> remove(key: ConfigKey<T>) =
        removeInternal(key, boundAccountId = null, prefix = null, viewScope = null)

    override fun forAccount(accountId: String, accountScope: Scope): LocalConfigDomain {
        val trimmed = accountId.trim()
        require(trimmed.isNotEmpty()) { "accountId must not be blank" }
        ensureDeviceLoadedAndRetryMigrationIfNeeded()

        val view = ScopedLocalConfigView(this, accountScope, trimmed, prefix = null)
        if (accountScope.isDisposed) return view

        trackLiveAccountScope(trimmed, accountScope)
        ensureAccountHydratedAndMigrated(trimmed)
        try {
            accountScope.provide(DomainKeys.localConfig, view)
            accountScope.effect { flush() }
        } catch (_: ScopeDisposedException) {
            // Disposed concurrently; view.isDisposed guards subsequent writes.
        }
        return view
    }

    override fun bindAccountScope(accountId: String, accountScope: Scope): LocalConfigDomain {
        val trimmed = accountId.trim()
        require(trimmed.isNotEmpty()) { "accountId must not be blank" }
        ensureDeviceLoadedAndRetryMigrationIfNeeded()

        if (accountScope.isDisposed) {
            unbindAccountScope()
            return ScopedLocalConfigView(this, accountScope, trimmed, prefix = null)
        }

        val view = forAccount(trimmed, accountScope)
        val gen = accountBindingGen.incrementAndGet()
        val prevAbort: Disposable?
        val rootAccountWatchers: List<Pair<ConfigWatcherEntry, Set<String>>>
        synchronized(lock) {
            prevAbort = accountAbortDisposable
            accountAbortDisposable = null
            activeAccountId = trimmed
            rootAccountWatchers = watcherRegistry.collectRootAccountWatchersLocked()
        }
        prevAbort?.invoke()

        val abortDisposable = accountScope.onAbort { unbindIfMatchingGeneration(gen) }
        var shouldDisposeImmediately = false
        synchronized(lock) {
            if (accountBindingGen.get() == gen && activeAccountId == trimmed) {
                accountAbortDisposable = abortDisposable
            } else {
                shouldDisposeImmediately = true
            }
        }
        if (shouldDisposeImmediately) abortDisposable()

        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
        return view
    }

    override fun unbindAccountScope() {
        accountBindingGen.incrementAndGet()
        val prevAbort: Disposable?
        val rootAccountWatchers: List<Pair<ConfigWatcherEntry, Set<String>>>
        synchronized(lock) {
            prevAbort = accountAbortDisposable
            accountAbortDisposable = null
            val hadAccount = activeAccountId != null
            activeAccountId = null
            rootAccountWatchers = if (hadAccount) watcherRegistry.collectRootAccountWatchersLocked() else emptyList()
        }
        prevAbort?.invoke()
        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
    }

    override fun scoped(prefix: String, scope: Scope): LocalConfigDomain =
        createScopedView(parentAccountId = null, parentPrefix = null, segment = prefix, scope = scope)

    override fun clearScoped() = Unit

    override fun <T> watch(key: ConfigKey<T>, scope: Scope?, onChange: (T) -> Unit): Disposable {
        ConfigKeySecurity.assertSafeKeyId(key.id)
        val targetScope = scope ?: appScope ?: return {}
        return watchGroupInternal(listOf(key), targetScope, null, null, null) { _ -> onChange(get(key)) }
    }

    override fun watchGroup(
        keys: Collection<AnyConfigKey>,
        scope: Scope?,
        onChange: (Set<String>) -> Unit,
    ): Disposable {
        val targetScope = scope ?: appScope ?: return {}
        return watchGroupInternal(keys, targetScope, null, null, null, onChange)
    }

    override suspend fun flush() {
        flushInternal()
    }

    private suspend fun flushInternal(): Boolean = flushMutex.withLock {
        var hadFailures = false
        val writtenOpsAwaitingFlush = ArrayList<PendingOp>()
        while (true) {
            val batch: List<PendingOp> = synchronized(lock) {
                if (pendingOps.isEmpty()) emptyList() else ArrayList(pendingOps).also { pendingOps.clear() }
            }
            if (batch.isEmpty()) break
            val failedNamespaces = HashSet<String>()
            val failedOpsToRequeue = ArrayList<PendingOp>()
            for (idx in batch.indices) {
                val op = batch[idx]
                if (op.key == SCHEMA_VERSION_KEY &&
                    (op.namespace in failedNamespaces || DEVICE_NAMESPACE in failedNamespaces)
                ) {
                    // Never commit a schema version bump to durable storage if an earlier write
                    // in this namespace (or a device claim marker) failed in the same flush batch;
                    // re-queue it behind the failed ops so the next flush/write retries cleanly.
                    failedOpsToRequeue.add(op)
                    continue
                }
                try {
                    when (op) {
                        is PendingOp.Set -> storage.set(op.namespace, op.key, op.value)
                        is PendingOp.Remove -> storage.remove(op.namespace, op.key)
                    }
                    writtenOpsAwaitingFlush.add(op)
                } catch (err: CancellationException) {
                    val remaining = ArrayList<PendingOp>(
                        writtenOpsAwaitingFlush.size + failedOpsToRequeue.size + (batch.size - idx),
                    )
                    remaining.addAll(writtenOpsAwaitingFlush)
                    remaining.addAll(failedOpsToRequeue)
                    for (j in idx until batch.size) remaining.add(batch[j])
                    requeueFailedOps(remaining)
                    throw err
                } catch (err: Throwable) {
                    failedNamespaces.add(op.namespace)
                    failedOpsToRequeue.add(op)
                    onError?.invoke(err, "LocalConfigService.flush(${op.namespace}/${op.key})")
                }
            }
            if (failedOpsToRequeue.isNotEmpty()) {
                hadFailures = true
                requeueFailedOps(failedOpsToRequeue)
                break
            }
        }
        try {
            storage.flush(null)
        } catch (err: CancellationException) {
            if (writtenOpsAwaitingFlush.isNotEmpty()) {
                requeueFailedOps(writtenOpsAwaitingFlush)
            }
            throw err
        } catch (err: Throwable) {
            hadFailures = true
            if (writtenOpsAwaitingFlush.isNotEmpty()) {
                requeueFailedOps(writtenOpsAwaitingFlush)
            }
            onError?.invoke(err, "LocalConfigService.storage.flush")
        }
        hadFailures
    }

    private fun requeueFailedOps(failedOps: List<PendingOp>) {
        if (failedOps.isEmpty()) return
        // Deduplicate within failedOps keeping the latest op per (namespace, key).
        val deduped = LinkedHashMap<Pair<String, String>, PendingOp>(failedOps.size)
        for (op in failedOps) {
            val token = op.namespace to op.key
            deduped.remove(token)
            deduped[token] = op
        }
        synchronized(lock) {
            val existingKeys = HashSet<Pair<String, String>>(pendingOps.size)
            for (op in pendingOps) {
                existingKeys.add(op.namespace to op.key)
            }
            val dataOps = ArrayList<PendingOp>()
            val versionOps = ArrayList<PendingOp>()
            for ((token, op) in deduped) {
                if (token in existingKeys) continue
                if (op.key == SCHEMA_VERSION_KEY) {
                    versionOps.add(op)
                } else {
                    dataOps.add(op)
                }
            }
            for (i in dataOps.lastIndex downTo 0) {
                pendingOps.addFirst(dataOps[i])
            }
            for (op in versionOps) {
                pendingOps.addLast(op)
            }
        }
    }

    // ── Internal operations shared with ScopedLocalConfigView ──

    internal fun createScopedView(
        parentAccountId: String?,
        parentPrefix: String?,
        segment: String,
        scope: Scope,
    ): LocalConfigDomain {
        val cleaned = normalizePrefixSegment(segment)
        require(cleaned.isNotEmpty()) { "Scoped config prefix must not be blank" }
        ConfigKeySecurity.assertSafeKeyId(cleaned)
        ConfigKeySecurity.assertSafeKeyId("$cleaned.")
        val combined = if (parentPrefix.isNullOrEmpty()) cleaned else "$parentPrefix.$cleaned"
        ConfigKeySecurity.assertSafeKeyId(combined)
        ConfigKeySecurity.assertSafeKeyId("$combined.")
        return ScopedLocalConfigView(this, scope, parentAccountId, combined)
    }

    internal fun <T> getInternal(
        key: ConfigKey<T>,
        boundAccountId: String?,
        prefix: String?,
        viewScope: Scope?,
    ): T {
        ConfigKeySecurity.assertSafeKeyId(key.id)
        if (key.scope == ConfigScope.Scoped) {
            ConfigKeySecurity.assertSafeKeyId(qualifiedScopedKey(prefix, key.id))
        }
        if (viewScope?.isDisposed == true && key.scope != ConfigScope.Device) return key.defaultValue
        ensureHydratedSyncIfNeeded()

        var needsDrain = false
        val resolved: T = synchronized(lock) {
            when (key.scope) {
                ConfigScope.Device -> {
                    deviceCache[key.id]?.let { return@synchronized key.decodeRaw(it) ?: key.defaultValue }
                    for (legacyKey in key.legacyKeys) {
                        val decoded = deviceCache[legacyKey]?.let(key::decodeRaw) ?: continue
                        key.encode(decoded)?.let { enc ->
                            deviceCache[key.id] = enc
                            enqueueOpLocked(PendingOp.Set(DEVICE_NAMESPACE, key.id, enc))
                            needsDrain = true
                        }
                        return@synchronized decoded
                    }
                    key.defaultValue
                }

                ConfigScope.Account -> {
                    val accountId = boundAccountId ?: activeAccountId ?: return@synchronized key.defaultValue
                    val ns = accountNamespace(accountId)
                    val targetMap = accountCaches.getOrPut(accountId) { LinkedHashMap() }
                    targetMap[key.id]?.let { return@synchronized key.decodeRaw(it) ?: key.defaultValue }
                    for (legacyKey in key.dynamicLegacyKeys?.invoke(accountId).orEmpty()) {
                        val fromAccount = targetMap[legacyKey]
                        val claimMarkerKey = "$CLAIMED_LEGACY_PREFIX$legacyKey"
                        val fromDevice = if (fromAccount == null && deviceCache[claimMarkerKey]?.asBool != true) {
                            deviceCache[legacyKey]
                        } else {
                            null
                        }
                        val decoded = (fromAccount ?: fromDevice)?.let(key::decodeRaw) ?: continue
                        key.encode(decoded)?.let { enc ->
                            targetMap[key.id] = enc
                            enqueueOpLocked(PendingOp.Set(ns, key.id, enc))
                            if (fromDevice != null) {
                                val markerVal = KvValue.BoolValue(true)
                                deviceCache[claimMarkerKey] = markerVal
                                enqueueOpLocked(PendingOp.Set(DEVICE_NAMESPACE, claimMarkerKey, markerVal))
                            }
                            needsDrain = true
                        }
                        return@synchronized decoded
                    }
                    for (legacyKey in key.legacyKeys) {
                        val fromAccount = targetMap[legacyKey]
                        val claimMarkerKey = "$CLAIMED_LEGACY_PREFIX$legacyKey"
                        val fromDevice = if (fromAccount == null && deviceCache[claimMarkerKey]?.asBool != true) {
                            deviceCache[legacyKey]
                        } else {
                            null
                        }
                        val decoded = (fromAccount ?: fromDevice)?.let(key::decodeRaw) ?: continue
                        key.encode(decoded)?.let { enc ->
                            targetMap[key.id] = enc
                            enqueueOpLocked(PendingOp.Set(ns, key.id, enc))
                            if (fromDevice != null) {
                                val markerVal = KvValue.BoolValue(true)
                                deviceCache[claimMarkerKey] = markerVal
                                enqueueOpLocked(PendingOp.Set(DEVICE_NAMESPACE, claimMarkerKey, markerVal))
                            }
                            needsDrain = true
                        }
                        return@synchronized decoded
                    }
                    key.defaultValue
                }

                ConfigScope.Scoped -> {
                    val physicalKey = qualifiedScopedKey(prefix, key.id)
                    val (ns, targetMap) = resolveScopedPartitionLocked(boundAccountId)
                    targetMap[physicalKey]?.let { return@synchronized key.decodeRaw(it) ?: key.defaultValue }
                    for (legacyKey in key.legacyKeys) {
                        val decoded = (targetMap[legacyKey] ?: deviceCache[legacyKey])?.let(key::decodeRaw) ?: continue
                        key.encode(decoded)?.let { enc ->
                            targetMap[physicalKey] = enc
                            enqueueOpLocked(PendingOp.Set(ns, physicalKey, enc))
                            needsDrain = true
                        }
                        return@synchronized decoded
                    }
                    key.defaultValue
                }
            }
        }
        if (needsDrain) scheduleDrain()
        return resolved
    }

    internal fun <T> setInternal(
        key: ConfigKey<T>,
        value: T,
        boundAccountId: String?,
        prefix: String?,
        viewScope: Scope?,
    ) {
        ConfigKeySecurity.assertSafeKeyId(key.id)
        if (key.scope == ConfigScope.Scoped) {
            ConfigKeySecurity.assertSafeKeyId(qualifiedScopedKey(prefix, key.id))
        }
        if (viewScope?.isDisposed == true) return
        ensureHydratedSyncIfNeeded()

        val normalized = key.normalize(value)
        val encoded = key.encode(normalized) ?: run {
            removeInternal(key, boundAccountId, prefix, viewScope)
            return
        }

        val matching: List<Pair<ConfigWatcherEntry, Set<String>>>
        var didScheduleWrite = false
        synchronized(lock) {
            if (viewScope?.isDisposed == true) return
            val (ns, targetMap, physicalKey) = when (key.scope) {
                ConfigScope.Device -> Triple(DEVICE_NAMESPACE, deviceCache, key.id)
                ConfigScope.Account -> {
                    val accountId = boundAccountId ?: activeAccountId ?: return
                    Triple(accountNamespace(accountId), accountCaches.getOrPut(accountId) { LinkedHashMap() }, key.id)
                }
                ConfigScope.Scoped -> {
                    val physical = qualifiedScopedKey(prefix, key.id)
                    val (partitionNs, partitionMap) = resolveScopedPartitionLocked(boundAccountId)
                    Triple(partitionNs, partitionMap, physical)
                }
            }
            val previousEncoded = targetMap[physicalKey]
            val changed = previousEncoded == null || previousEncoded.let(key::decodeRaw) != normalized
            targetMap[physicalKey] = encoded
            if (previousEncoded != encoded) {
                enqueueOpLocked(PendingOp.Set(ns, physicalKey, encoded))
                didScheduleWrite = true
            }
            matching = if (changed) {
                watcherRegistry.collectMatchingLocked(ns, setOf(physicalKey), activeAccountId)
            } else {
                emptyList()
            }
        }
        if (didScheduleWrite) scheduleDrain()
        watcherRegistry.notifyAll(matching)
    }

    internal fun <T> removeInternal(
        key: ConfigKey<T>,
        boundAccountId: String?,
        prefix: String?,
        viewScope: Scope?,
    ) {
        ConfigKeySecurity.assertSafeKeyId(key.id)
        if (key.scope == ConfigScope.Scoped) {
            ConfigKeySecurity.assertSafeKeyId(qualifiedScopedKey(prefix, key.id))
        }
        if (viewScope?.isDisposed == true) return
        ensureHydratedSyncIfNeeded()

        val matching: List<Pair<ConfigWatcherEntry, Set<String>>>
        synchronized(lock) {
            if (viewScope?.isDisposed == true) return
            val (ns, targetMap, physicalKey, accountId) = when (key.scope) {
                ConfigScope.Device -> Quad(DEVICE_NAMESPACE, deviceCache, key.id, null)
                ConfigScope.Account -> {
                    val aid = boundAccountId ?: activeAccountId ?: return
                    Quad(accountNamespace(aid), accountCaches.getOrPut(aid) { LinkedHashMap() }, key.id, aid)
                }
                ConfigScope.Scoped -> {
                    val physical = qualifiedScopedKey(prefix, key.id)
                    val (partitionNs, partitionMap) = resolveScopedPartitionLocked(boundAccountId)
                    Quad(partitionNs, partitionMap, physical, boundAccountId)
                }
            }
            val hadCanonical = targetMap.remove(physicalKey) != null
            enqueueOpLocked(PendingOp.Remove(ns, physicalKey))

            var hadLegacy = false
            for (legacyKey in key.legacyKeys) {
                if (targetMap.remove(legacyKey) != null) {
                    hadLegacy = true
                    enqueueOpLocked(PendingOp.Remove(ns, legacyKey))
                }
                if (key.scope == ConfigScope.Device && deviceCache.remove(legacyKey) != null) {
                    hadLegacy = true
                    enqueueOpLocked(PendingOp.Remove(DEVICE_NAMESPACE, legacyKey))
                }
            }
            if (accountId != null && key.scope == ConfigScope.Account) {
                for (dynamicKey in key.dynamicLegacyKeys?.invoke(accountId).orEmpty()) {
                    if (targetMap.remove(dynamicKey) != null) {
                        hadLegacy = true
                        enqueueOpLocked(PendingOp.Remove(ns, dynamicKey))
                    }
                    if (deviceCache.remove(dynamicKey) != null) {
                        hadLegacy = true
                        enqueueOpLocked(PendingOp.Remove(DEVICE_NAMESPACE, dynamicKey))
                    }
                }
            }
            matching = if (hadCanonical || hadLegacy) {
                watcherRegistry.collectMatchingLocked(ns, setOf(physicalKey), activeAccountId)
            } else {
                emptyList()
            }
        }
        scheduleDrain()
        watcherRegistry.notifyAll(matching)
    }

    internal fun clearScopedInternal(boundAccountId: String?, prefix: String?, viewScope: Scope?) {
        if (prefix.isNullOrEmpty() || viewScope?.isDisposed == true) return
        ensureHydratedSyncIfNeeded()

        val keyPrefix = "$prefix."
        val matching: List<Pair<ConfigWatcherEntry, Set<String>>>
        synchronized(lock) {
            if (viewScope?.isDisposed == true) return
            val (ns, targetMap) = resolveScopedPartitionLocked(boundAccountId)
            val toRemove = targetMap.keys.filter { !it.startsWith(ConfigKeySecurity.META_PREFIX) && it.startsWith(keyPrefix) }
            if (toRemove.isEmpty()) return
            for (k in toRemove) {
                targetMap.remove(k)
                enqueueOpLocked(PendingOp.Remove(ns, k))
            }
            matching = watcherRegistry.collectMatchingLocked(ns, toRemove.toSet(), activeAccountId)
        }
        scheduleDrain()
        watcherRegistry.notifyAll(matching)
    }

    internal fun watchGroupInternal(
        keys: Collection<AnyConfigKey>,
        scope: Scope,
        viewScope: Scope?,
        boundAccountId: String?,
        prefix: String?,
        onChange: (Set<String>) -> Unit,
    ): Disposable = watcherRegistry.register(keys, scope, viewScope, boundAccountId, prefix, onChange)

    // ── Private helpers ──

    private fun trackLiveAccountScope(accountId: String, accountScope: Scope) {
        synchronized(lock) {
            if (accountScope.isDisposed) return
            val list = liveAccountScopes.getOrPut(accountId) { ArrayList() }
            if (list.none { it === accountScope }) {
                list.add(accountScope)
            }
        }
        accountScope.onAbort {
            synchronized(lock) {
                val list = liveAccountScopes[accountId] ?: return@synchronized
                list.removeAll { it === accountScope || it.isDisposed }
                if (list.isEmpty()) liveAccountScopes.remove(accountId)
            }
        }
    }

    private fun collectActiveAccountsForHydrateLocked(): List<String> {
        val result = LinkedHashSet<String>()
        activeAccountId?.let(result::add)
        val iter = liveAccountScopes.entries.iterator()
        while (iter.hasNext()) {
            val (aid, scopes) = iter.next()
            scopes.removeAll { it.isDisposed }
            if (scopes.isEmpty()) {
                iter.remove()
            } else {
                result.add(aid)
            }
        }
        return result.toList()
    }

    private fun canAccountRunMigrationLocked(accountId: String): Boolean {
        if (activeAccountId == accountId) return true
        val scopes = liveAccountScopes[accountId]
        if (scopes != null) {
            scopes.removeAll { it.isDisposed }
            if (scopes.isEmpty()) {
                liveAccountScopes.remove(accountId)
            } else {
                return true
            }
        }
        if (activeAccountId != null) return false
        for (list in liveAccountScopes.values) {
            if (list.any { !it.isDisposed }) return false
        }
        return true
    }

    private fun ensureDeviceLoadedAndRetryMigrationIfNeeded() {
        val (loaded, migrated, unsupported) = synchronized(lock) {
            Triple(deviceLoaded, deviceMigrated, syncHydrateUnsupported)
        }
        if (!loaded) {
            if (!unsupported) hydrateSync()
            return
        }
        if (!migrated) {
            val errors = mutableListOf<Pair<Throwable, String>>()
            var needsDrain = false
            synchronized(lock) {
                if (deviceLoaded && !deviceMigrated) {
                    val res = runMigrationsLocked(ConfigScope.Device, DEVICE_NAMESPACE, null, deviceCache, errors)
                    if (res.mutated) needsDrain = true
                    if (res.completed) deviceMigrated = true
                }
            }
            reportErrors(errors)
            if (needsDrain) scheduleDrain()
        }
    }

    private fun ensureAccountHydratedAndMigrated(accountId: String) {
        val (alreadyLoaded, alreadyMigrated) = synchronized(lock) {
            (accountId in loadedAccounts) to (accountId in migratedAccounts)
        }
        if (alreadyLoaded && alreadyMigrated) return

        val ns = accountNamespace(accountId)
        val loaded: Map<String, KvValue>? = if (alreadyLoaded) {
            emptyMap()
        } else {
            storage.loadAllSync(ns)
        }
        if (loaded == null) {
            // Purely asynchronous storage driver: register the account namespace so `await hydrate()`
            // or `await hydrateAccount(accountId)` loads and migrates real data without prematurely
            // advancing `__config.schema_version` on an empty pre-load snapshot.
            synchronized(lock) {
                accountCaches.getOrPut(accountId) { LinkedHashMap() }
            }
            return
        }
        val errors = mutableListOf<Pair<Throwable, String>>()
        var needsDrain = false
        synchronized(lock) {
            val map = accountCaches.getOrPut(accountId) { LinkedHashMap() }
            if (!alreadyLoaded) {
                mergeLoadedInto(map, loaded)
                replayPendingOpsLocked(ns, map)
                loadedAccounts.add(accountId)
            }
            if (accountId !in migratedAccounts && canAccountRunMigrationLocked(accountId)) {
                val res = runMigrationsLocked(ConfigScope.Account, ns, accountId, map, errors)
                if (res.mutated) needsDrain = true
                if (res.completed) migratedAccounts.add(accountId)
            }
        }
        reportErrors(errors)
        if (needsDrain) scheduleDrain()
    }

    private fun replayPendingOpsLocked(namespace: String, map: MutableMap<String, KvValue>) {
        for (op in pendingOps) {
            if (op.namespace != namespace) continue
            when (op) {
                is PendingOp.Set -> map[op.key] = op.value
                is PendingOp.Remove -> map.remove(op.key)
            }
        }
    }

    private fun resolveScopedPartitionLocked(boundAccountId: String?): Pair<String, MutableMap<String, KvValue>> =
        if (boundAccountId != null) {
            accountNamespace(boundAccountId) to accountCaches.getOrPut(boundAccountId) { LinkedHashMap() }
        } else {
            DEVICE_NAMESPACE to deviceCache
        }

    private fun runMigrationsLocked(
        scope: ConfigScope,
        namespace: String,
        accountId: String?,
        targetMap: MutableMap<String, KvValue>,
        errorsOut: MutableList<Pair<Throwable, String>>,
    ): MigrationRunResult {
        val applicable = when (scope) {
            ConfigScope.Device -> deviceMigrations
            ConfigScope.Account -> accountMigrations
            ConfigScope.Scoped -> emptyList()
        }
        if (applicable.isEmpty()) return MigrationRunResult(mutated = false, completed = true)
        val targetVersion = applicable.maxOf { it.toVersion }
        var storedVersion = targetMap[SCHEMA_VERSION_KEY]?.asInt64?.toInt() ?: 0
        if (storedVersion >= targetVersion) return MigrationRunResult(mutated = false, completed = true)

        var mutated = false
        while (storedVersion < targetVersion) {
            val migration = applicable.firstOrNull { it.fromVersion == storedVersion }
            if (migration == null) {
                val err = InvalidConfigMigrationChainException(
                    "No migration step found in $scope scope for storedVersion=$storedVersion (target=$targetVersion)",
                )
                errorsOut.add(err to "LocalConfigService.migrate($namespace:v$storedVersion->v$targetVersion)")
                return MigrationRunResult(mutated = mutated, completed = false)
            }
            val tx = MigrationTx(scope, accountId, targetMap, deviceCache)
            try {
                migration.migrate(tx)
            } catch (err: Throwable) {
                errorsOut.add(err to "LocalConfigService.migrate($namespace:${migration.fromVersion}->${migration.toVersion})")
                return MigrationRunResult(mutated = mutated, completed = false)
            }
            for ((claimKey, claimVal) in tx.stagedDeviceClaims) {
                deviceCache[claimKey] = claimVal
                enqueueOpLocked(PendingOp.Set(DEVICE_NAMESPACE, claimKey, claimVal))
            }
            for (removedKey in tx.stagedTargetRemovals) {
                targetMap.remove(removedKey)
                enqueueOpLocked(PendingOp.Remove(namespace, removedKey))
            }
            for ((k, v) in tx.stagedTargetWrites) {
                targetMap[k] = v
                enqueueOpLocked(PendingOp.Set(namespace, k, v))
            }
            storedVersion = migration.toVersion
            val versionVal = KvValue.Int64Value(storedVersion.toLong())
            targetMap[SCHEMA_VERSION_KEY] = versionVal
            enqueueOpLocked(PendingOp.Set(namespace, SCHEMA_VERSION_KEY, versionVal))
            mutated = true
        }
        return MigrationRunResult(mutated = mutated, completed = true)
    }

    private fun reportErrors(errors: List<Pair<Throwable, String>>) {
        val cb = onError ?: return
        for ((err, ctx) in errors) cb(err, ctx)
    }

    private fun ensureHydratedSyncIfNeeded() {
        if (!deviceLoaded && !syncHydrateUnsupported) hydrateSync()
    }

    private fun unbindIfMatchingGeneration(expectedGen: Long) {
        val rootAccountWatchers: List<Pair<ConfigWatcherEntry, Set<String>>>
        synchronized(lock) {
            if (accountBindingGen.get() != expectedGen) return
            accountAbortDisposable = null
            activeAccountId = null
            rootAccountWatchers = watcherRegistry.collectRootAccountWatchersLocked()
        }
        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
    }

    private fun enqueueOpLocked(op: PendingOp) {
        val iter = pendingOps.iterator()
        while (iter.hasNext()) {
            val existing = iter.next()
            if (existing.namespace == op.namespace && existing.key == op.key) iter.remove()
        }
        pendingOps.addLast(op)
    }

    private fun scheduleDrain() {
        val scope = appScope ?: return
        if (scope.isDisposed) return
        synchronized(lock) {
            if (drainJob?.isActive == true) return
            drainJob = try {
                scope.launch(ioDispatcher) {
                    var hadFailures = false
                    try {
                        hadFailures = flushInternal()
                    } finally {
                        var hasMore = false
                        synchronized(lock) {
                            drainJob = null
                            hasMore = !hadFailures && pendingOps.isNotEmpty()
                        }
                        if (hasMore && !scope.isDisposed) scheduleDrain()
                    }
                }
            } catch (_: ScopeDisposedException) {
                null
            }
        }
    }

    private fun mergeLoadedInto(target: MutableMap<String, KvValue>, loaded: Map<String, KvValue>) {
        for ((k, v) in loaded) if (!target.containsKey(k)) target[k] = v
    }

    public companion object {
        public const val DEVICE_NAMESPACE: String = "device"
        public const val ACCOUNT_NAMESPACE_PREFIX: String = "account:"
        public const val SCHEMA_VERSION_KEY: String = "__config.schema_version"
        public const val CLAIMED_LEGACY_PREFIX: String = "__config.claimed."

        public fun accountNamespace(accountId: String): String = "$ACCOUNT_NAMESPACE_PREFIX$accountId"
        internal fun normalizePrefixSegment(raw: String): String = raw.trim().trim('.')
        internal fun qualifiedScopedKey(prefix: String?, keyId: String): String =
            if (prefix.isNullOrEmpty()) keyId else "$prefix.$keyId"
    }
}
