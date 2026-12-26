/*
 * Cordis-Lite v0.3 Layer 2 peripheral `NotificationService` contract, explicit capability &
 * delivery result models, lock-ordered `PushTokenWatcherHub`, and deterministic
 * `FakeNotificationService` test driver.
 *
 * 1:1 symmetric with iOS `AAClientCore/Services/NotificationService.swift`.
 *
 * Explicit capability contract:
 * - Never masks `UNSUPPORTED` or `DENIED` as success.
 * - Preserves cross-channel `eventId` deduplication semantics (`Suppressed(DUPLICATE_EVENT)`).
 * - `watchPushToken(scope, onChange)` binds to `scope.onAbort` with zero listener leaks and zero
 *   late deliveries after disposal.
 * - OWASP hygiene: `PushTokenUpdate.toString()` never prints raw push tokens.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.NotificationDedupClaimToken
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CompletableDeferred
import java.util.Collections
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

public enum class NotificationPermissionState {
    AUTHORIZED,
    DENIED,
    NOT_DETERMINED,
    PROVISIONAL,
    UNSUPPORTED,
    UNKNOWN;

    /** Strictly true only when OS permission explicitly permits delivering alerts. */
    public val canDeliverAlerts: Boolean
        get() = this == AUTHORIZED || this == PROVISIONAL
}

public enum class NotificationSuppressionReason {
    DUPLICATE_EVENT,
    POLICY_FILTERED,
    COVERED_BY_LIVE_ACTIVITY,
}

public sealed interface NotificationDeliveryResult {
    public data class Delivered(public val eventId: String) : NotificationDeliveryResult
    public data class Suppressed(public val reason: NotificationSuppressionReason) : NotificationDeliveryResult
    public data object Unsupported : NotificationDeliveryResult
    public data object Denied : NotificationDeliveryResult
    public data class Failed(public val message: String) : NotificationDeliveryResult
}

public sealed interface LiveActivitySyncResult {
    public data object Updated : LiveActivitySyncResult
    public data object Unsupported : LiveActivitySyncResult
    public data object Denied : LiveActivitySyncResult
    public data class Failed(public val message: String) : LiveActivitySyncResult
}

public enum class PushTokenProviderKind {
    APNS,
    JPUSH,
    HMS_PUSH,
    FCM,
    CUSTOM,
}

public data class PushTokenUpdate(
    public val provider: PushTokenProviderKind,
    public val token: String,
    public val environment: String? = null,
) {
    override fun toString(): String =
        "PushTokenUpdate(provider=$provider, environment=$environment, tokenLength=${token.length})"
}

public data class LocalNotificationEvent(
    public val eventId: String? = null,
    public val dedupFallbackKey: String? = null,
    public val secondaryTurnKey: String? = null,
    public val deviceId: String,
    public val deviceName: String = "",
    public val deviceColor: String? = null,
    public val sessionId: String? = null,
    public val agentId: String? = null,
    public val agentName: String? = null,
    public val eventType: String = "activity",
    public val title: String,
    public val body: String = "",
    public val encryptedDevice: Boolean = false,
    public val interactionId: String? = null,
    public val interactionTitle: String? = null,
    public val interactionRole: String? = null,
    public val blocking: Boolean? = null,
    public val playSound: Boolean = true,
    public val forceForegroundBanner: Boolean = false,
    public val skipDedup: Boolean = false,
)

public data class LiveActivitySyncState(
    public val enabled: Boolean = true,
    public val activeSessionCount: Int = 0,
    public val primaryDeviceId: String? = null,
    public val primarySessionId: String? = null,
    public val primaryPhase: String? = null,
    public val keepForegroundNotification: Boolean = false,
    public val hasActiveTerminal: Boolean = false,
    public val multiState: LiveUpdateMultiState? = null,
) {
    public companion object {
        public fun fromMultiState(
            state: LiveUpdateMultiState,
            keepForegroundNotification: Boolean = false,
            hasActiveTerminal: Boolean = false,
        ): LiveActivitySyncState = LiveActivitySyncState(
            enabled = !state.isEmpty,
            activeSessionCount = state.totalActiveCount,
            primaryDeviceId = state.primary?.deviceId,
            primarySessionId = state.primary?.sessionId,
            primaryPhase = state.primary?.phase?.wire,
            keepForegroundNotification = keepForegroundNotification,
            hasActiveTerminal = hasActiveTerminal,
            multiState = state,
        )
    }
}

/**
 * Optional platform-bridge publishing capability implemented by push-token-producing
 * [NotificationService] drivers (`AndroidNotificationService`, `FakeNotificationService`)
 * so host lifecycle bridges can publish OS push tokens without downcasting to concrete drivers.
 */
public interface PushTokenPublishing {
    public fun publishPushToken(update: PushTokenUpdate)
}

/**
 * Layer 2 peripheral service mounted on `appScope` at [PeripheralKeys.notification].
 */
public interface NotificationService {
    public suspend fun permissionState(): NotificationPermissionState
    public suspend fun requestPermission(): NotificationPermissionState
    public suspend fun deliverLocal(event: LocalNotificationEvent): NotificationDeliveryResult
    public suspend fun dismiss(eventIds: List<String>)
    public suspend fun dismissAll(clearBadge: Boolean = false)
    public suspend fun setBadgeCount(count: Int) {}
    public suspend fun syncLiveActivity(state: LiveActivitySyncState): LiveActivitySyncResult
    public suspend fun dismissLiveActivity(
        keepForegroundNotification: Boolean = false,
        hasActiveTerminal: Boolean = false,
    ): LiveActivitySyncResult

    public fun watchPushToken(scope: Scope, onChange: (PushTokenUpdate) -> Unit): Disposable
}

/**
 * Thread-safe, lock-ordered push-token watcher hub shared by [FakeNotificationService] and
 * platform drivers (`AndroidNotificationService`). Guarantees:
 * - Callbacks are never invoked while holding the global hub lock (strict acyclic lock order:
 *   `entry.serialLock -> entry.stateLock -> hub.lock`).
 * - Per-entry delivery gate + `scope.onAbort` deactivation + `scope.effect` drain strictly
 *   guarantee ZERO callbacks execute after `scope.dispose()` returns (no disposal-vs-callback
 *   TOCTOU race) while remaining deadlock-free if a callback re-entrantly triggers disposal.
 * - Replays already-published latest tokens on subscribe (when live) without duplicates.
 */
public class PushTokenWatcherHub {
    private class WatcherEntry(
        val id: Long,
        val scope: Scope,
        val callback: (PushTokenUpdate) -> Unit,
        val lastDeliveredByProvider: MutableMap<PushTokenProviderKind, PushTokenUpdate> = HashMap(),
        var detachAbort: Disposable? = null,
        var detachEffect: Disposable? = null,
        var active: Boolean = true,
    ) {
        private val serialLock = ReentrantLock()
        private val stateLock = Any()
        private var deactivated: Boolean = false
        private var inFlightCount: Int = 0
        private var deliveringThreadId: Long = -1L
        private val drainWaiters = ArrayList<CompletableDeferred<Unit>>()

        fun deactivate() {
            synchronized(stateLock) {
                deactivated = true
            }
        }

        fun deliver(value: PushTokenUpdate, isHubOpen: () -> Boolean) {
            serialLock.withLock {
                val threadId = Thread.currentThread().id
                val shouldInvoke = synchronized(stateLock) {
                    if (deactivated || scope.isDisposed || !isHubOpen()) {
                        false
                    } else {
                        inFlightCount += 1
                        deliveringThreadId = threadId
                        true
                    }
                }
                if (!shouldInvoke) return
                try {
                    callback(value)
                } finally {
                    val waiters: List<CompletableDeferred<Unit>> = synchronized(stateLock) {
                        inFlightCount -= 1
                        if (inFlightCount == 0) {
                            deliveringThreadId = -1L
                            if (drainWaiters.isNotEmpty()) {
                                ArrayList(drainWaiters).also { drainWaiters.clear() }
                            } else {
                                emptyList()
                            }
                        } else {
                            emptyList()
                        }
                    }
                    for (waiter in waiters) {
                        waiter.complete(Unit)
                    }
                }
            }
        }

        suspend fun awaitDrain() {
            val waiter: CompletableDeferred<Unit>? = synchronized(stateLock) {
                deactivated = true
                if (inFlightCount == 0 || deliveringThreadId == Thread.currentThread().id) {
                    null
                } else {
                    CompletableDeferred<Unit>().also { drainWaiters.add(it) }
                }
            }
            waiter?.await()
        }
    }

    private val lock = Any()
    private val nextWatcherId = AtomicLong(1L)
    private var closed: Boolean = false
    private val latestByProvider = LinkedHashMap<PushTokenProviderKind, PushTokenUpdate>()
    private val watchers = LinkedHashMap<Long, WatcherEntry>()

    public val activeWatcherCount: Int
        get() = synchronized(lock) { watchers.size }

    public fun latestToken(provider: PushTokenProviderKind): PushTokenUpdate? =
        synchronized(lock) { latestByProvider[provider] }

    private fun isOpen(): Boolean = synchronized(lock) { !closed }

    public fun close() {
        val snapshot: Pair<List<WatcherEntry>, List<Disposable>> = synchronized(lock) {
            if (closed) return
            closed = true
            val entries = ArrayList<WatcherEntry>(watchers.size)
            val handles = ArrayList<Disposable>(watchers.size * 2)
            for (entry in watchers.values) {
                entry.active = false
                entries.add(entry)
                entry.detachAbort?.let(handles::add)
                entry.detachEffect?.let(handles::add)
                entry.detachAbort = null
                entry.detachEffect = null
            }
            watchers.clear()
            entries to handles
        }
        for (entry in snapshot.first) {
            entry.deactivate()
        }
        for (detach in snapshot.second) {
            detach()
        }
    }

    public fun publish(update: PushTokenUpdate) {
        val cleanToken = update.token.trim()
        if (cleanToken.isEmpty()) return
        val normalized = update.copy(token = cleanToken)
        val deliveries: List<Pair<WatcherEntry, PushTokenUpdate>> = synchronized(lock) {
            if (closed) return
            latestByProvider[normalized.provider] = normalized
            val out = ArrayList<Pair<WatcherEntry, PushTokenUpdate>>(watchers.size)
            for (entry in watchers.values) {
                if (!entry.active || entry.scope.isDisposed) continue
                if (entry.lastDeliveredByProvider[normalized.provider] == normalized) continue
                entry.lastDeliveredByProvider[normalized.provider] = normalized
                out.add(entry to normalized)
            }
            out
        }
        for ((entry, value) in deliveries) {
            entry.deliver(value, ::isOpen)
        }
    }

    public fun watch(scope: Scope, onChange: (PushTokenUpdate) -> Unit): Disposable {
        if (scope.isDisposed) return {}
        val initialDeliveries = ArrayList<PushTokenUpdate>()
        val entry: WatcherEntry = synchronized(lock) {
            if (closed || scope.isDisposed) return {}
            val id = nextWatcherId.getAndIncrement()
            val created = WatcherEntry(id = id, scope = scope, callback = onChange)
            for ((provider, token) in latestByProvider) {
                created.lastDeliveredByProvider[provider] = token
                initialDeliveries.add(token)
            }
            watchers[id] = created
            created
        }

        val abortHandle = scope.onAbort {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    entry.detachAbort = null
                    watchers.remove(entry.id)
                }
            }
            entry.deactivate()
        }
        val effectHandle = scope.effect {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    watchers.remove(entry.id)
                }
                entry.detachEffect = null
            }
            entry.awaitDrain()
        }

        val disposedEarly = synchronized(lock) {
            if (!closed && entry.active && !scope.isDisposed) {
                entry.detachAbort = abortHandle
                entry.detachEffect = effectHandle
                false
            } else {
                entry.active = false
                watchers.remove(entry.id)
                true
            }
        }
        if (disposedEarly) {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }

        for (initial in initialDeliveries) {
            entry.deliver(initial, ::isOpen)
            if (scope.isDisposed) break
        }

        return {
            val detaches: Pair<Disposable?, Disposable?> = synchronized(lock) {
                if (!entry.active) return@synchronized (null to null)
                entry.active = false
                val dAbort = entry.detachAbort
                val dEffect = entry.detachEffect
                entry.detachAbort = null
                entry.detachEffect = null
                watchers.remove(entry.id)
                dAbort to dEffect
            }
            entry.deactivate()
            detaches.first?.invoke()
            detaches.second?.invoke()
        }
    }
}

/**
 * Deterministic pure-memory test driver for [NotificationService] with configurable permission,
 * Live Activity capability, delivery failure injection, cross-channel `eventId` dedup, and
 * scoped push-token observation.
 */
public class FakeNotificationService(
    initialPermission: NotificationPermissionState = NotificationPermissionState.AUTHORIZED,
    public var requestPermissionResult: NotificationPermissionState = NotificationPermissionState.AUTHORIZED,
    public var liveActivityResult: LiveActivitySyncResult = LiveActivitySyncResult.Updated,
    public var deliveryFailureMessage: String? = null,
    clock: ClockService = FakeClockService(),
) : NotificationService, PushTokenPublishing {
    @Volatile
    public var currentPermission: NotificationPermissionState = initialPermission

    private val dedup = NotificationEventDedup(clockService = clock)
    private val tokenHub = PushTokenWatcherHub()
    private val deliveredList = Collections.synchronizedList(mutableListOf<LocalNotificationEvent>())
    private val dismissedIdsList = Collections.synchronizedList(mutableListOf<String>())
    private val liveActivityStatesList = Collections.synchronizedList(mutableListOf<LiveActivitySyncState>())
    private val badgeCountsList = Collections.synchronizedList(mutableListOf<Int>())

    @Volatile public var requestPermissionCalls: Int = 0; private set
    @Volatile public var dismissAllCalls: Int = 0; private set
    @Volatile public var dismissLiveActivityCalls: Int = 0; private set

    public val deliveredEvents: List<LocalNotificationEvent>
        get() = synchronized(deliveredList) { deliveredList.toList() }

    public val dismissedEventIds: List<String>
        get() = synchronized(dismissedIdsList) { dismissedIdsList.toList() }

    public val liveActivityStates: List<LiveActivitySyncState>
        get() = synchronized(liveActivityStatesList) { liveActivityStatesList.toList() }

    public val badgeCounts: List<Int>
        get() = synchronized(badgeCountsList) { badgeCountsList.toList() }

    public val activePushTokenWatcherCount: Int
        get() = tokenHub.activeWatcherCount

    public override fun publishPushToken(update: PushTokenUpdate) {
        tokenHub.publish(update)
    }

    public fun emitPushToken(update: PushTokenUpdate) {
        publishPushToken(update)
    }

    public fun clearDedup() {
        dedup.clear()
    }

    override suspend fun permissionState(): NotificationPermissionState = currentPermission

    override suspend fun requestPermission(): NotificationPermissionState {
        requestPermissionCalls += 1
        currentPermission = requestPermissionResult
        return currentPermission
    }

    override suspend fun deliverLocal(event: LocalNotificationEvent): NotificationDeliveryResult {
        when (currentPermission) {
            NotificationPermissionState.UNSUPPORTED -> return NotificationDeliveryResult.Unsupported
            NotificationPermissionState.DENIED -> return NotificationDeliveryResult.Denied
            NotificationPermissionState.NOT_DETERMINED,
            NotificationPermissionState.UNKNOWN -> return NotificationDeliveryResult.Denied
            NotificationPermissionState.AUTHORIZED,
            NotificationPermissionState.PROVISIONAL -> Unit
        }

        var claimToken: NotificationDedupClaimToken? = null
        if (!event.skipDedup) {
            val eventType = NotificationEventType.fromWire(event.eventType) ?: NotificationEventType.ACTIVITY
            val fallbackKey = event.dedupFallbackKey
                ?: NotificationEventId.legacyFallbackKey(event.deviceId, event.sessionId, eventType)
            claimToken = dedup.claimWithToken(
                eventId = event.eventId,
                fallbackKey = fallbackKey,
                secondaryTurnKey = event.secondaryTurnKey,
            ) ?: return NotificationDeliveryResult.Suppressed(NotificationSuppressionReason.DUPLICATE_EVENT)
        }
        deliveryFailureMessage?.let { msg ->
            claimToken?.let(dedup::release)
            return NotificationDeliveryResult.Failed(msg)
        }
        deliveredList.add(event)
        val resolvedId = event.eventId?.trim()?.takeIf { it.isNotEmpty() }
            ?: "${event.deviceId}:${event.sessionId.orEmpty()}:${event.eventType}"
        return NotificationDeliveryResult.Delivered(resolvedId)
    }

    override suspend fun dismiss(eventIds: List<String>) {
        dismissedIdsList.addAll(eventIds)
    }

    override suspend fun dismissAll(clearBadge: Boolean) {
        dismissAllCalls += 1
        if (clearBadge) {
            badgeCountsList.add(0)
        }
    }

    override suspend fun setBadgeCount(count: Int) {
        badgeCountsList.add(count)
    }

    override suspend fun syncLiveActivity(state: LiveActivitySyncState): LiveActivitySyncResult {
        liveActivityStatesList.add(state)
        return liveActivityResult
    }

    override suspend fun dismissLiveActivity(
        keepForegroundNotification: Boolean,
        hasActiveTerminal: Boolean,
    ): LiveActivitySyncResult {
        dismissLiveActivityCalls += 1
        return liveActivityResult
    }

    override fun watchPushToken(scope: Scope, onChange: (PushTokenUpdate) -> Unit): Disposable =
        tokenHub.watch(scope, onChange)
}
