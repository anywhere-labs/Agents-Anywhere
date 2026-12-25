/*
 * Layer 4 pure Core `WorkspaceSyncService` implementing `WorkspaceSyncDomain` (zero Android SDK
 * dependencies, 0ms deterministic with `FakeClockService`).
 *
 * 1:1 mirror of iOS `AAClientCore/Sync/WorkspaceSyncService.swift`.
 *
 * Owns:
 * - Unified `WatchRetryPolicy`, `WatchErrorClassifier`, and `ClockService`-driven `WatchBackoffController`.
 * - Account-level `controlWatchSlot` & `sessionsListSlot` (auto-cleared on `AccountSessionService` rotation).
 * - Per-device `DeviceWatchSlots` (`sessionWatch`, `deviceWatch`, `cacheSave`) mounted onto each
 *   device's `deviceScope` in `DeviceTopologyService` so offline/removal/account switch disposes all 3 atomically.
 * - `startDeviceWatch(...)` consuming typed `DeviceClient.watch()` through `scopeDeviceRpcPlugins`.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.RpcKeys
import dev.agentsanywhere.v3.core.generated.scopeDeviceRpcPlugins
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.scope.ServiceKey
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlin.math.min
import kotlin.random.Random

public enum class WatchErrorKind {
    Unsupported,
    Terminal,
    Retryable,
}

public object WatchErrorClassifier {
    public fun isTerminalPairingCode(code: PairingErrorCode): Boolean = when (code) {
        PairingErrorCode.E2E_NOT_PAIRED,
        PairingErrorCode.E2E_REQUIRED_LOCALLY,
        PairingErrorCode.TUNNEL_REVOKED,
        PairingErrorCode.DEVICE_PUB_MISMATCH,
        PairingErrorCode.PAIRING_INVALIDATED,
        -> true
        else -> false
    }

    public fun classify(error: Throwable): WatchErrorKind {
        if (DeviceSync.isMethodNotFoundError(error)) {
            return WatchErrorKind.Unsupported
        }
        if (error is PermissionDeniedException) {
            return WatchErrorKind.Terminal
        }
        if (error is PairingException && isTerminalPairingCode(error.code)) {
            return WatchErrorKind.Terminal
        }
        return WatchErrorKind.Retryable
    }
}

public data class WatchRetryPolicy(
    public val initialBackoffMs: Long = 1_000L,
    public val maxBackoffMs: Long = 15_000L,
    public val healthyResetMs: Long = 10_000L,
    public val maxJitterMs: Long = 350L,
) {
    public companion object {
        public val Default: WatchRetryPolicy = WatchRetryPolicy()
        public val DeviceWatch: WatchRetryPolicy = WatchRetryPolicy(
            initialBackoffMs = 1_000L,
            maxBackoffMs = 30_000L,
            healthyResetMs = 10_000L,
            maxJitterMs = 350L,
        )
        public val SessionsWatch: WatchRetryPolicy = WatchRetryPolicy(
            initialBackoffMs = 2_000L,
            maxBackoffMs = 30_000L,
            healthyResetMs = 10_000L,
            maxJitterMs = 350L,
        )
        public val TodoWatch: WatchRetryPolicy = WatchRetryPolicy(
            initialBackoffMs = 1_000L,
            maxBackoffMs = 10_000L,
            healthyResetMs = 10_000L,
            maxJitterMs = 300L,
        )
    }
}

/**
 * Deterministic `ClockService`-backed exponential backoff tracker for long-lived watch streams.
 * Resets back to [WatchRetryPolicy.initialBackoffMs] once a stream stays healthy for at least
 * [WatchRetryPolicy.healthyResetMs] monotonic milliseconds.
 */
public class WatchBackoffController(
    private val clock: ClockService,
    public val policy: WatchRetryPolicy = WatchRetryPolicy.Default,
    private val jitterProvider: (Long) -> Long = { maxMs ->
        if (maxMs <= 0L) 0L else Random.nextLong(0L, maxMs + 1L)
    },
) {
    private val lock = Any()
    private var currentBackoffMs: Long = policy.initialBackoffMs
    private var streamStartedMonoMs: Long? = null

    public fun markStreamStarted() {
        synchronized(lock) {
            streamStartedMonoMs = clock.monotonicMs()
        }
    }

    public fun onEventReceived() {
        synchronized(lock) {
            val started = streamStartedMonoMs ?: return
            if (clock.monotonicMs() - started >= policy.healthyResetMs) {
                currentBackoffMs = policy.initialBackoffMs
            }
        }
    }

    public fun nextDelayMs(): Long = synchronized(lock) {
        val started = streamStartedMonoMs
        if (started != null && clock.monotonicMs() - started >= policy.healthyResetMs) {
            currentBackoffMs = policy.initialBackoffMs
        }
        val base = currentBackoffMs
        val jitter = if (policy.maxJitterMs > 0L) {
            jitterProvider(policy.maxJitterMs).coerceIn(0L, policy.maxJitterMs)
        } else {
            0L
        }
        currentBackoffMs = min(policy.maxBackoffMs, currentBackoffMs * 2L)
        streamStartedMonoMs = null
        base + jitter
    }

    public fun reset() {
        synchronized(lock) {
            currentBackoffMs = policy.initialBackoffMs
            streamStartedMonoMs = null
        }
    }
}

/** Per-device watch & cache-save slots mounted directly onto each device's `deviceScope`. */
public class DeviceWatchSlots {
    public val sessionWatch: ScopedTaskSlot = ScopedTaskSlot()
    public val deviceWatch: ScopedTaskSlot = ScopedTaskSlot()
    public val cacheSave: ScopedTaskSlot = ScopedTaskSlot()

    public fun clearAll() {
        sessionWatch.clear()
        deviceWatch.clear()
        cacheSave.clear()
    }
}

private val deviceWatchSlotsKey: ServiceKey<DeviceWatchSlots> = ServiceKey("sync:deviceWatchSlots")

/**
 * Cordis-Lite Layer 4 workspace sync domain service.
 *
 * Coordinates account-level control-plane watch slots and per-device `DeviceWatchSlots` mounted on
 * `DeviceTopologyService` scopes, with `ClockService`-driven deterministic watch retries.
 */
public class WorkspaceSyncService(
    public val appScope: Scope,
    private val accountSession: AccountSessionService,
    private val deviceTopology: DeviceTopologyService,
    public val clock: ClockService,
) : WorkspaceSyncDomain {
    private val slotsLock = Any()

    public val controlWatchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val sessionsListSlot: ScopedTaskSlot = ScopedTaskSlot()

    init {
        val detach = accountSession.onAccountScopeChanged {
            controlWatchSlot.clear()
            sessionsListSlot.clear()
        }
        appScope.onAbort {
            detach()
            controlWatchSlot.clear()
            sessionsListSlot.clear()
        }
    }

    public val isControlWatchActive: Boolean
        get() = controlWatchSlot.isActive

    public val isSessionsListActive: Boolean
        get() = sessionsListSlot.isActive

    public fun stopControlWatch() {
        controlWatchSlot.clear()
    }

    public fun stopSessionsList() {
        sessionsListSlot.clear()
    }

    public fun deviceSlots(deviceId: String): DeviceWatchSlots? =
        deviceTopology.deviceScope(deviceId)?.get(deviceWatchSlotsKey)

    public fun ensureDeviceSlots(deviceId: String): Pair<Scope, DeviceWatchSlots>? {
        val scope = deviceTopology.ensureDeviceScope(deviceId) ?: return null
        if (!scope.isLive) return null
        val slots = synchronized(slotsLock) {
            scope.get(deviceWatchSlotsKey)?.let { return@synchronized it }
            val created = DeviceWatchSlots()
            try {
                scope.provide(deviceWatchSlotsKey, created)
                created
            } catch (_: ScopeDisposedException) {
                null
            }
        } ?: return null
        return scope to slots
    }

    public fun isDeviceWatchActive(deviceId: String): Boolean =
        deviceSlots(deviceId)?.deviceWatch?.isActive == true

    public fun isSessionWatchActive(deviceId: String): Boolean =
        deviceSlots(deviceId)?.sessionWatch?.isActive == true

    public fun isCacheSaveActive(deviceId: String): Boolean =
        deviceSlots(deviceId)?.cacheSave?.isActive == true

    /**
     * Pauses low-priority `Device/watch` loops across all active device scopes in background while
     * keeping `sessionWatch`, `cacheSave`, and the authoritative `deviceScope` (with RPC plugins) live.
     */
    public fun pauseDeviceSettingsWatchers() {
        for (deviceId in deviceTopology.activeDeviceScopeIds) {
            deviceSlots(deviceId)?.deviceWatch?.clear()
        }
    }

    /**
     * Pauses BOTH `Device/watch` and `watch_sessions` loops across all active device scopes for
     * backgrounding while strictly preserving queued/in-flight `cacheSave` writes and the
     * authoritative `deviceScope`.
     */
    public fun pauseAllWatchLoopsForBackground() {
        for (deviceId in deviceTopology.activeDeviceScopeIds) {
            deviceSlots(deviceId)?.let { slots ->
                slots.deviceWatch.clear()
                slots.sessionWatch.clear()
            }
        }
    }

    public fun stopDeviceWatchers(deviceId: String) {
        deviceTopology.disposeDeviceScope(deviceId)
    }

    public fun stopAllDeviceWatchers() {
        deviceTopology.disposeAllDeviceScopes()
    }

    /**
     * Launches a scoped `aa.v3.Device/watch` stream loop inside [deviceId]'s `deviceScope` using
     * `scopeDeviceRpcPlugins(watchScope, deviceId).device.watch()` and [clock]-driven backoff.
     */
    public fun startDeviceWatch(
        deviceId: String,
        retryPolicy: WatchRetryPolicy = WatchRetryPolicy.DeviceWatch,
        jitterProvider: (Long) -> Long = { maxMs ->
            if (maxMs <= 0L) 0L else Random.nextLong(0L, maxMs + 1L)
        },
        shouldContinue: () -> Boolean = { true },
        onAttemptStart: (() -> Unit)? = null,
        classifyError: suspend (Throwable) -> Throwable = { it },
        onEvent: suspend (DeviceWatchEvent) -> Unit,
        onUnsupported: suspend () -> Unit = {},
        onTerminalError: suspend (Throwable) -> Unit = {},
        onRetryableError: suspend (Throwable) -> Unit = {},
    ): Scope? {
        val (deviceScope, slots) = ensureDeviceSlots(deviceId) ?: return null
        return slots.deviceWatch.replace(parent = deviceScope, name = "device-watch:$deviceId") { watchScope ->
            val backoff = WatchBackoffController(
                clock = clock,
                policy = retryPolicy,
                jitterProvider = jitterProvider,
            )
            val deviceClient = try {
                scopeDeviceRpcPlugins(watchScope, deviceId).device
            } catch (_: Throwable) {
                deviceScope.get(RpcKeys.device) ?: return@replace
            }

            while (!watchScope.isDisposed && shouldContinue()) {
                onAttemptStart?.invoke()
                backoff.markStreamStarted()
                try {
                    deviceClient.watch().collect { event ->
                        if (watchScope.isDisposed) throw CancellationException("watchScope disposed")
                        backoff.onEventReceived()
                        onEvent(event)
                    }
                } catch (e: CancellationException) {
                    if (watchScope.isDisposed) return@replace
                    throw e
                } catch (err: Throwable) {
                    if (watchScope.isDisposed) return@replace
                    val classified = classifyError(err)
                    if (watchScope.isDisposed) return@replace
                    when (WatchErrorClassifier.classify(classified)) {
                        WatchErrorKind.Unsupported -> {
                            onUnsupported()
                            return@replace
                        }
                        WatchErrorKind.Terminal -> {
                            onTerminalError(classified)
                            return@replace
                        }
                        WatchErrorKind.Retryable -> {
                            onRetryableError(classified)
                        }
                    }
                }

                if (watchScope.isDisposed || !shouldContinue()) return@replace
                val delayMs = backoff.nextDelayMs()
                try {
                    clock.sleep(delayMs, scope = watchScope)
                } catch (_: CancellationException) {
                    return@replace
                }
            }
        }
    }

    public companion object {
        public fun fromScope(appScope: Scope): WorkspaceSyncService = WorkspaceSyncService(
            appScope = appScope,
            accountSession = appScope.require(DomainKeys.accountSession),
            deviceTopology = appScope.require(DomainKeys.deviceTopology),
            clock = appScope.require(PeripheralKeys.clock),
        )
    }
}
