/*
 * Canonical Cordis-Lite Layer 2 peripheral service (`AppRuntimeService`) abstracting platform
 * foreground/background lifecycle, network connectivity state, and static host runtime metadata.
 *
 * 1:1 mirror of iOS `AAClientCore/Services/AppRuntimeService.swift`.
 *
 * Explicit capability contract (ArkTS / HarmonyOS / Android / iOS parity):
 * - NEVER masks platform invisibility or denied permission behind fake defaults:
 *   `AppLifecycleState.UNKNOWN` and `NetworkConnectivityState.UNKNOWN` are first-class states.
 * - `AppRuntimeSnapshot.isForeground` is strictly `true` ONLY when `lifecycle == FOREGROUND`.
 * - Every watcher automatically detaches on `scope.dispose()` with zero abort-listener leaks.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Application foreground/background visibility state. */
public enum class AppLifecycleState {
    FOREGROUND,
    BACKGROUND,
    UNKNOWN,
}

/** Coarse transport connectivity state (never conflates [UNKNOWN] with [OFFLINE] or online). */
public enum class NetworkConnectivityState {
    WIFI,
    CELLULAR,
    ETHERNET,
    OFFLINE,
    UNKNOWN,
    ;

    /** True ONLY when the platform explicitly reports an active online transport. */
    public val isOnline: Boolean
        get() = this == WIFI || this == CELLULAR || this == ETHERNET

    /** True ONLY when the platform explicitly reports no active network connectivity. */
    public val isDefinitelyOffline: Boolean
        get() = this == OFFLINE
}

/** Static host environment metadata resolved once at platform root composition. */
public data class HostRuntimeInfo(
    public val platform: String,
    public val osVersion: String,
    public val appVersion: String,
    public val channel: String,
) {
    public companion object {
        public val UNKNOWN: HostRuntimeInfo = HostRuntimeInfo(
            platform = "unknown",
            osVersion = "unknown",
            appVersion = "0.0.0",
            channel = "release",
        )
    }
}

/** Atomic point-in-time snapshot of application lifecycle, connectivity, and host identity. */
public data class AppRuntimeSnapshot(
    public val lifecycle: AppLifecycleState,
    public val network: NetworkConnectivityState,
    public val host: HostRuntimeInfo,
) {
    /** Strictly `true` only when [lifecycle] is explicitly [AppLifecycleState.FOREGROUND]. */
    public val isForeground: Boolean
        get() = lifecycle == AppLifecycleState.FOREGROUND
}

/**
 * Layer 2 peripheral service mounted on `appScope` at [PeripheralKeys.appRuntime].
 *
 * Platform roots provide concrete drivers (`AndroidAppRuntimeService`, `IOSAppRuntimeService`);
 * tests inject [FakeAppRuntimeService].
 */
public interface AppRuntimeService {
    /** O(1) synchronous snapshot of current lifecycle, connectivity, and host metadata. */
    public val snapshot: AppRuntimeSnapshot

    /**
     * Subscribes to deduplicated [AppLifecycleState] transitions until either the returned
     * [Disposable] is invoked or [scope] is disposed.
     */
    public fun watchLifecycle(scope: Scope, onChange: (AppLifecycleState) -> Unit): Disposable

    /**
     * Subscribes to deduplicated [NetworkConnectivityState] transitions until either the returned
     * [Disposable] is invoked or [scope] is disposed.
     */
    public fun watchNetwork(scope: Scope, onChange: (NetworkConnectivityState) -> Unit): Disposable
}

/**
 * Thread-safe, lock-ordered state & watcher hub shared by [FakeAppRuntimeService] and platform
 * drivers (`AndroidAppRuntimeService`) so callback delivery never occurs while holding internal
 * locks and `scope.dispose()` cleans up both the watcher entry and its `onAbort` handle.
 */
public class AppRuntimeStateHub(
    initialLifecycle: AppLifecycleState = AppLifecycleState.UNKNOWN,
    initialNetwork: NetworkConnectivityState = NetworkConnectivityState.UNKNOWN,
    host: HostRuntimeInfo = HostRuntimeInfo.UNKNOWN,
    private val onError: ((Throwable, String) -> Unit)? = null,
) : AppRuntimeService {

    private class WatcherEntry<T>(
        val id: Long,
        val scope: Scope,
        val callback: (T) -> Unit,
        var lastDelivered: T,
        var detachAbort: Disposable? = null,
        val active: AtomicBoolean = AtomicBoolean(true),
    )

    private val lock = Any()
    private val nextWatcherId = AtomicLong(1L)
    private var closed: Boolean = false
    private var currentSnapshot = AppRuntimeSnapshot(
        lifecycle = initialLifecycle,
        network = initialNetwork,
        host = host,
    )
    private val lifecycleWatchers = LinkedHashMap<Long, WatcherEntry<AppLifecycleState>>()
    private val networkWatchers = LinkedHashMap<Long, WatcherEntry<NetworkConnectivityState>>()

    override val snapshot: AppRuntimeSnapshot
        get() = synchronized(lock) { currentSnapshot }

    public val isClosed: Boolean
        get() = synchronized(lock) { closed }

    public val activeLifecycleWatcherCount: Int
        get() = synchronized(lock) { lifecycleWatchers.size }

    public val activeNetworkWatcherCount: Int
        get() = synchronized(lock) { networkWatchers.size }

    public val activeWatcherCount: Int
        get() = synchronized(lock) { lifecycleWatchers.size + networkWatchers.size }

    /**
     * Permanently closes this hub (idempotent): detaches all watchers (releasing their
     * `scope.onAbort` listeners outside the lock) and blocks all subsequent late updates
     * from mutating [snapshot] or firing callbacks.
     */
    public fun close() {
        val detaches = ArrayList<Disposable>()
        synchronized(lock) {
            if (closed) return
            closed = true
            for (entry in lifecycleWatchers.values) {
                entry.active.set(false)
                entry.detachAbort?.let(detaches::add)
                entry.detachAbort = null
            }
            for (entry in networkWatchers.values) {
                entry.active.set(false)
                entry.detachAbort?.let(detaches::add)
                entry.detachAbort = null
            }
            lifecycleWatchers.clear()
            networkWatchers.clear()
        }
        for (detach in detaches) {
            detach()
        }
    }

    public fun updateLifecycle(next: AppLifecycleState) {
        val deliveries: List<Pair<WatcherEntry<AppLifecycleState>, AppLifecycleState>> = synchronized(lock) {
            if (closed || currentSnapshot.lifecycle == next) return
            currentSnapshot = currentSnapshot.copy(lifecycle = next)
            val targets = ArrayList<Pair<WatcherEntry<AppLifecycleState>, AppLifecycleState>>(lifecycleWatchers.size)
            for (entry in lifecycleWatchers.values) {
                if (entry.active.get() && !entry.scope.isDisposed && entry.lastDelivered != next) {
                    entry.lastDelivered = next
                    targets.add(entry to next)
                }
            }
            targets
        }
        for ((entry, value) in deliveries) {
            if (isClosed || !entry.active.get() || entry.scope.isDisposed) continue
            try {
                entry.callback(value)
            } catch (err: Throwable) {
                onError?.invoke(err, "AppRuntimeService.watchLifecycle")
            }
        }
    }

    public fun updateNetwork(next: NetworkConnectivityState) {
        val deliveries: List<Pair<WatcherEntry<NetworkConnectivityState>, NetworkConnectivityState>> = synchronized(lock) {
            if (closed || currentSnapshot.network == next) return
            currentSnapshot = currentSnapshot.copy(network = next)
            val targets = ArrayList<Pair<WatcherEntry<NetworkConnectivityState>, NetworkConnectivityState>>(networkWatchers.size)
            for (entry in networkWatchers.values) {
                if (entry.active.get() && !entry.scope.isDisposed && entry.lastDelivered != next) {
                    entry.lastDelivered = next
                    targets.add(entry to next)
                }
            }
            targets
        }
        for ((entry, value) in deliveries) {
            if (isClosed || !entry.active.get() || entry.scope.isDisposed) continue
            try {
                entry.callback(value)
            } catch (err: Throwable) {
                onError?.invoke(err, "AppRuntimeService.watchNetwork")
            }
        }
    }

    override fun watchLifecycle(scope: Scope, onChange: (AppLifecycleState) -> Unit): Disposable =
        registerWatcher(scope, lifecycleWatchers, currentValueProvider = { currentSnapshot.lifecycle }, onChange = onChange)

    override fun watchNetwork(scope: Scope, onChange: (NetworkConnectivityState) -> Unit): Disposable =
        registerWatcher(scope, networkWatchers, currentValueProvider = { currentSnapshot.network }, onChange = onChange)

    private fun <T> registerWatcher(
        scope: Scope,
        registry: LinkedHashMap<Long, WatcherEntry<T>>,
        currentValueProvider: () -> T,
        onChange: (T) -> Unit,
    ): Disposable {
        if (scope.isDisposed) return {}
        val id = nextWatcherId.getAndIncrement()
        val entry: WatcherEntry<T>? = synchronized(lock) {
            if (closed || scope.isDisposed) {
                null
            } else {
                WatcherEntry(
                    id = id,
                    scope = scope,
                    callback = onChange,
                    lastDelivered = currentValueProvider(),
                ).also { registry[id] = it }
            }
        }
        if (entry == null) return {}

        val removeOnly: () -> Unit = {
            if (entry.active.compareAndSet(true, false)) {
                val detach = synchronized(lock) {
                    registry.remove(id)
                    val d = entry.detachAbort
                    entry.detachAbort = null
                    d
                }
                detach?.invoke()
            }
        }

        val abortHandle = scope.onAbort {
            if (entry.active.compareAndSet(true, false)) {
                synchronized(lock) {
                    registry.remove(id)
                    entry.detachAbort = null
                }
            }
        }
        var shouldDetachImmediately = false
        synchronized(lock) {
            if (!closed && entry.active.get() && !scope.isDisposed) {
                entry.detachAbort = abortHandle
            } else {
                registry.remove(id)
                shouldDetachImmediately = true
            }
        }
        if (shouldDetachImmediately) {
            entry.active.set(false)
            abortHandle()
            return {}
        }
        return removeOnly
    }
}

/** Deterministic pure-memory test driver for [AppRuntimeService]. */
public class FakeAppRuntimeService(
    initialLifecycle: AppLifecycleState = AppLifecycleState.UNKNOWN,
    initialNetwork: NetworkConnectivityState = NetworkConnectivityState.UNKNOWN,
    host: HostRuntimeInfo = HostRuntimeInfo(
        platform = "android",
        osVersion = "test",
        appVersion = "3.0.0-test",
        channel = "alpha",
    ),
    onError: ((Throwable, String) -> Unit)? = null,
) : AppRuntimeService {
    private val hub = AppRuntimeStateHub(
        initialLifecycle = initialLifecycle,
        initialNetwork = initialNetwork,
        host = host,
        onError = onError,
    )

    override val snapshot: AppRuntimeSnapshot get() = hub.snapshot
    public val activeLifecycleWatcherCount: Int get() = hub.activeLifecycleWatcherCount
    public val activeNetworkWatcherCount: Int get() = hub.activeNetworkWatcherCount
    public val activeWatcherCount: Int get() = hub.activeWatcherCount

    public fun setLifecycle(next: AppLifecycleState) = hub.updateLifecycle(next)
    public fun setNetwork(next: NetworkConnectivityState) = hub.updateNetwork(next)

    override fun watchLifecycle(scope: Scope, onChange: (AppLifecycleState) -> Unit): Disposable =
        hub.watchLifecycle(scope, onChange)

    override fun watchNetwork(scope: Scope, onChange: (NetworkConnectivityState) -> Unit): Disposable =
        hub.watchNetwork(scope, onChange)
}

/** Network connectivity recovery trigger policy for [bindAppRuntimeTransitions]. */
public enum class NetworkRecoveryPolicy {
    /** Trigger recovery only when transitioning to an online transport after explicit [NetworkConnectivityState.OFFLINE]. */
    AFTER_OFFLINE_ONLY,

    /** Trigger recovery whenever transitioning to an online transport from any different known state (e.g. offline -> wifi or wifi -> cellular). */
    ON_ONLINE_TRANSITION,
}

/**
 * Reusable scoped bridge connecting [AppRuntimeService] lifecycle and connectivity watchers to
 * application-root callbacks with deterministic [ClockService]-backed debouncing.
 *
 * Guarantees:
 * - `UNKNOWN` lifecycle NEVER fires `onForeground` or `onBackground`.
 * - `UNKNOWN -> FOREGROUND` reports `returnedFromBackground = false`; `BACKGROUND -> FOREGROUND`
 *   reports `returnedFromBackground = true`.
 * - `UNKNOWN -> WIFI` cold-start initial observation NEVER triggers a spurious reconnect.
 * - Disposing [scope] unregisters all watchers and cancels any pending debounce sleep immediately.
 */
public fun bindAppRuntimeTransitions(
    scope: Scope,
    runtime: AppRuntimeService,
    clock: ClockService,
    recoveryPolicy: NetworkRecoveryPolicy = NetworkRecoveryPolicy.AFTER_OFFLINE_ONLY,
    networkDebounceMs: Long = 0L,
    dispatcher: CoroutineDispatcher = Dispatchers.Unconfined,
    onForeground: (returnedFromBackground: Boolean) -> Unit,
    onBackground: () -> Unit,
    onNetworkRecovered: suspend () -> Unit,
): Disposable {
    if (scope.isDisposed) return {}
    val lock = Any()
    var hasEnteredBackground = runtime.snapshot.lifecycle == AppLifecycleState.BACKGROUND
    var hadNetworkLoss = runtime.snapshot.network == NetworkConnectivityState.OFFLINE
    var lastKnownNetwork: NetworkConnectivityState? =
        runtime.snapshot.network.takeIf { it != NetworkConnectivityState.UNKNOWN }
    val debounceSlot = ScopedTaskSlot()

    val lifecycleSub = runtime.watchLifecycle(scope) { state ->
        when (state) {
            AppLifecycleState.FOREGROUND -> {
                val fromBackground = synchronized(lock) {
                    val prev = hasEnteredBackground
                    hasEnteredBackground = false
                    prev
                }
                onForeground(fromBackground)
            }
            AppLifecycleState.BACKGROUND -> {
                synchronized(lock) { hasEnteredBackground = true }
                debounceSlot.clear()
                onBackground()
            }
            AppLifecycleState.UNKNOWN -> Unit
        }
    }

    val networkSub = runtime.watchNetwork(scope) { next ->
        val shouldRecover = synchronized(lock) {
            when (recoveryPolicy) {
                NetworkRecoveryPolicy.AFTER_OFFLINE_ONLY -> {
                    if (next == NetworkConnectivityState.OFFLINE) {
                        hadNetworkLoss = true
                        false
                    } else if (next.isOnline && hadNetworkLoss) {
                        hadNetworkLoss = false
                        true
                    } else {
                        false
                    }
                }
                NetworkRecoveryPolicy.ON_ONLINE_TRANSITION -> {
                    if (next == NetworkConnectivityState.UNKNOWN) {
                        false
                    } else {
                        val previous = lastKnownNetwork
                        lastKnownNetwork = next
                        previous != null && previous != next && next.isOnline
                    }
                }
            }
        }
        if (shouldRecover && !scope.isDisposed) {
            debounceSlot.replace(scope, "app-runtime-network-recover", dispatcher = dispatcher) { slotScope ->
                if (networkDebounceMs > 0L) {
                    clock.sleep(networkDebounceMs, slotScope)
                }
                if (!slotScope.isDisposed) {
                    onNetworkRecovered()
                }
            }
        }
    }

    return {
        lifecycleSub()
        networkSub()
        debounceSlot.clear()
    }
}
