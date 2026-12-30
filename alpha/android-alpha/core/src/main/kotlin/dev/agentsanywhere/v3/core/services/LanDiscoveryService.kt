/*
 * Canonical Cordis-Lite Layer 2 peripheral service (`LanDiscoveryService`) abstracting mDNS /
 * Bonjour LAN device discovery with explicit capability & permission states.
 *
 * 1:1 mirror of iOS `AAClientCore/Services/LanDiscoveryService.swift`.
 *
 * Explicit capability contract:
 * - NEVER silently masks unsupported hardware, denied local-network permission, or unavailable
 *   OS discovery services behind an empty "active" list. Callers receive explicit
 *   [LanDiscoveryAvailability] values (`idle | active | unsupported | permissionDenied | unavailable | unknown`).
 * - Disposing either the returned [Disposable] or the bound [Scope] immediately stops discovery,
 *   cancels pending resolution, releases platform locks (e.g. `MulticastLock`), and detaches
 *   `scope.onAbort` with zero listener leaks.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.generated.LanEndpointSpec
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Explicit discovery availability & permission capability state. */
public enum class LanDiscoveryAvailability {
    IDLE,
    ACTIVE,
    UNSUPPORTED,
    PERMISSION_DENIED,
    UNAVAILABLE,
    UNKNOWN,
    ;

    public val isSearching: Boolean
        get() = this == ACTIVE
}

/**
 * Unified cross-platform discovered LAN peer (replacing Android `LanDiscoveredService` UI coupling
 * and iOS `LanBonjourCandidate`).
 */
public data class LanDiscoveredPeer(
    public val serviceKey: String,
    public val serviceName: String,
    public val deviceId: String? = null,
    public val displayName: String,
    public val platform: String? = null,
    public val color: String? = null,
    public val port: Int,
    public val endpoints: List<LanEndpointSpec> = emptyList(),
    public val cloudDeviceId: String? = null,
) {
    /** Primary host:port string for display, falling back to `<serviceName>.local:<port>`. */
    public val primaryAddressText: String
        get() {
            val first = endpoints.firstOrNull()
            return if (first != null) {
                LanCrypto.formatEndpointHostPort(first.host, first.port.toInt())
            } else {
                "$serviceName.local:$port"
            }
        }

    /** Converts discovered endpoints into [LanEndpoint] probes, synthesizing `.local` when unresolved. */
    public fun toLanEndpoints(): List<LanEndpoint> {
        if (endpoints.isNotEmpty()) {
            return endpoints.map { spec ->
                LanEndpoint.fromGenerated(spec).copy(
                    label = spec.label ?: l10n("局域网发现"),
                )
            }
        }
        return listOf(
            LanEndpoint(
                host = "$serviceName.local",
                port = port.coerceIn(1, 65535),
                kind = LanEndpointKind.MDNS.wire,
                label = l10n("局域网发现"),
            ),
        )
    }
}

/** Point-in-time snapshot of an active or terminal LAN discovery session. */
public data class LanDiscoverySnapshot(
    public val availability: LanDiscoveryAvailability,
    public val peers: List<LanDiscoveredPeer> = emptyList(),
    public val errorMessage: String? = null,
) {
    public val isSearching: Boolean
        get() = availability == LanDiscoveryAvailability.ACTIVE

    public companion object {
        public val IDLE: LanDiscoverySnapshot = LanDiscoverySnapshot(
            availability = LanDiscoveryAvailability.IDLE,
            peers = emptyList(),
            errorMessage = null,
        )
    }
}

/**
 * Layer 2 peripheral service mounted on `appScope` at [PeripheralKeys.lanDiscovery].
 *
 * Platform roots provide concrete drivers (`AndroidLanDiscoveryService`, `IOSLanDiscoveryService`);
 * tests inject [FakeLanDiscoveryService].
 */
public interface LanDiscoveryService {
    /**
     * Starts browsing for [serviceType] (e.g. `_agents-anywhere._tcp.`) bound to [scope].
     *
     * Stops immediately and releases all underlying resources when either the returned [Disposable]
     * is called or [scope] is disposed.
     */
    public fun startBrowse(
        serviceType: String = LanConstants.mdnsServiceType,
        scope: Scope,
        onSnapshot: (LanDiscoverySnapshot) -> Unit,
    ): Disposable
}

/**
 * Pure, thread-safe generation-guarded session state shared by native mDNS/Bonjour drivers
 * (`LanNsdDiscovery` on Android, `LanBonjourBrowser` on iOS).
 *
 * Guarantees:
 * - Monotonic [currentGeneration] increments on every [beginSession] and [endSession].
 * - [endSession] unconditionally clears cached peers so stopped sessions never retain stale records.
 * - Any late OS callback carrying an older generation (or arriving after [endSession]) is ignored
 *   and produces zero snapshot emissions and zero state mutations.
 */
public class LanDiscoverySessionTracker(
    private val deduplicateByDeviceOrAddress: Boolean = false,
) {
    private val lock = Any()
    private var browseGeneration: Long = 0L
    private var active: Boolean = false
    private var availability: LanDiscoveryAvailability = LanDiscoveryAvailability.IDLE
    private var errorMessage: String? = null
    private val peersByKey = LinkedHashMap<String, LanDiscoveredPeer>()

    public val isActive: Boolean
        get() = synchronized(lock) { active }

    public val currentGeneration: Long
        get() = synchronized(lock) { browseGeneration }

    public val cachedPeerCount: Int
        get() = synchronized(lock) { peersByKey.size }

    public fun isCurrent(generation: Long): Boolean =
        synchronized(lock) { active && browseGeneration == generation }

    public fun beginSession(): Pair<Long, LanDiscoverySnapshot> = synchronized(lock) {
        browseGeneration += 1L
        active = true
        peersByKey.clear()
        availability = LanDiscoveryAvailability.ACTIVE
        errorMessage = null
        browseGeneration to buildSnapshotLocked()
    }

    public fun endSession(emitIdle: Boolean): LanDiscoverySnapshot? = synchronized(lock) {
        browseGeneration += 1L
        active = false
        peersByKey.clear()
        if (emitIdle) {
            availability = LanDiscoveryAvailability.IDLE
            errorMessage = null
            buildSnapshotLocked()
        } else {
            null
        }
    }

    public fun failSession(
        generation: Long,
        availability: LanDiscoveryAvailability,
        errorMessage: String?,
    ): LanDiscoverySnapshot? = synchronized(lock) {
        if (!active || browseGeneration != generation) return null
        this.availability = availability
        this.errorMessage = errorMessage
        peersByKey.clear()
        val snap = buildSnapshotLocked()
        active = false
        browseGeneration += 1L
        snap
    }

    public fun updateStatus(
        generation: Long,
        availability: LanDiscoveryAvailability,
        errorMessage: String?,
    ): LanDiscoverySnapshot? = synchronized(lock) {
        if (!active || browseGeneration != generation) return null
        this.availability = availability
        this.errorMessage = errorMessage
        buildSnapshotLocked()
    }

    public fun upsertPeer(
        generation: Long,
        key: String,
        peer: LanDiscoveredPeer,
    ): LanDiscoverySnapshot? = synchronized(lock) {
        if (!active || browseGeneration != generation) return null
        peersByKey[key] = peer
        buildSnapshotLocked()
    }

    public fun updatePeerEndpoints(
        generation: Long,
        key: String,
        endpoints: List<LanEndpointSpec>,
    ): LanDiscoverySnapshot? = synchronized(lock) {
        if (!active || browseGeneration != generation || endpoints.isEmpty()) return null
        val existing = peersByKey[key] ?: return null
        peersByKey[key] = existing.copy(endpoints = endpoints)
        buildSnapshotLocked()
    }

    public fun removePeer(
        generation: Long,
        key: String,
    ): LanDiscoverySnapshot? = synchronized(lock) {
        if (!active || browseGeneration != generation) return null
        if (peersByKey.remove(key) == null) return null
        buildSnapshotLocked()
    }

    public fun existingEndpoints(generation: Long, key: String): List<LanEndpointSpec> =
        synchronized(lock) {
            if (!active || browseGeneration != generation) return emptyList()
            peersByKey[key]?.endpoints ?: emptyList()
        }

    public fun reconcilePeers(
        generation: Long,
        nextPeers: Map<String, LanDiscoveredPeer>,
    ): Pair<List<String>, LanDiscoverySnapshot>? = synchronized(lock) {
        if (!active || browseGeneration != generation) return null
        val removed = peersByKey.keys.filter { !nextPeers.containsKey(it) }
        peersByKey.clear()
        peersByKey.putAll(nextPeers)
        removed to buildSnapshotLocked()
    }

    private fun buildSnapshotLocked(): LanDiscoverySnapshot {
        val values: Collection<LanDiscoveredPeer> = if (deduplicateByDeviceOrAddress) {
            val deduped = LinkedHashMap<String, LanDiscoveredPeer>()
            for (item in peersByKey.values) {
                val dedupeKey = item.deviceId ?: item.primaryAddressText.lowercase()
                deduped.putIfAbsent(dedupeKey, item)
            }
            deduped.values
        } else {
            peersByKey.values
        }
        val sorted = values.sortedWith(
            compareBy<LanDiscoveredPeer> { it.displayName.lowercase() }.thenBy { it.serviceKey },
        )
        return LanDiscoverySnapshot(
            availability = availability,
            peers = sorted,
            errorMessage = errorMessage,
        )
    }
}

/** Deterministic pure-memory test driver for [LanDiscoveryService]. */
public class FakeLanDiscoveryService(
    initialAvailability: LanDiscoveryAvailability = LanDiscoveryAvailability.ACTIVE,
    initialPeers: List<LanDiscoveredPeer> = emptyList(),
    initialErrorMessage: String? = null,
    private val onError: ((Throwable, String) -> Unit)? = null,
) : LanDiscoveryService {

    private class BrowseSession(
        val id: Long,
        val serviceType: String,
        val scope: Scope,
        val callback: (LanDiscoverySnapshot) -> Unit,
        var detachAbort: Disposable? = null,
        val active: AtomicBoolean = AtomicBoolean(true),
    )

    private val lock = Any()
    private val nextId = AtomicLong(1L)
    private var availability: LanDiscoveryAvailability = initialAvailability
    private var errorMessage: String? = initialErrorMessage
    private val peersByKey = LinkedHashMap<String, LanDiscoveredPeer>().apply {
        for (peer in initialPeers) put(peer.serviceKey, peer)
    }
    private val sessions = LinkedHashMap<Long, BrowseSession>()

    public val activeBrowseCount: Int
        get() = synchronized(lock) { sessions.size }

    public val activeServiceTypes: List<String>
        get() = synchronized(lock) { sessions.values.map { it.serviceType } }

    public val currentSnapshot: LanDiscoverySnapshot
        get() = synchronized(lock) { buildSnapshotLocked() }

    public fun setSnapshot(snapshot: LanDiscoverySnapshot) {
        val targets = synchronized(lock) {
            availability = snapshot.availability
            errorMessage = snapshot.errorMessage
            peersByKey.clear()
            for (peer in snapshot.peers) peersByKey[peer.serviceKey] = peer
            snapshotSessionsLocked()
        }
        deliver(targets.first, targets.second)
    }

    public fun setAvailability(
        availability: LanDiscoveryAvailability,
        errorMessage: String? = null,
    ) {
        val targets = synchronized(lock) {
            this.availability = availability
            this.errorMessage = errorMessage
            snapshotSessionsLocked()
        }
        deliver(targets.first, targets.second)
    }

    public fun upsertPeer(peer: LanDiscoveredPeer) {
        val targets = synchronized(lock) {
            peersByKey[peer.serviceKey] = peer
            snapshotSessionsLocked()
        }
        deliver(targets.first, targets.second)
    }

    public fun removePeer(serviceKey: String) {
        val targets = synchronized(lock) {
            if (peersByKey.remove(serviceKey) == null) return
            snapshotSessionsLocked()
        }
        deliver(targets.first, targets.second)
    }

    public fun clearPeers() {
        val targets = synchronized(lock) {
            if (peersByKey.isEmpty()) return
            peersByKey.clear()
            snapshotSessionsLocked()
        }
        deliver(targets.first, targets.second)
    }

    override fun startBrowse(
        serviceType: String,
        scope: Scope,
        onSnapshot: (LanDiscoverySnapshot) -> Unit,
    ): Disposable {
        if (scope.isDisposed) return {}
        val id = nextId.getAndIncrement()
        val initial: Pair<BrowseSession, LanDiscoverySnapshot>? = synchronized(lock) {
            if (scope.isDisposed) {
                null
            } else {
                val session = BrowseSession(id, serviceType, scope, onSnapshot)
                sessions[id] = session
                session to buildSnapshotLocked()
            }
        }
        if (initial == null) return {}
        val (session, snapshot) = initial

        val abortHandle = scope.onAbort {
            if (session.active.compareAndSet(true, false)) {
                synchronized(lock) {
                    sessions.remove(id)
                    session.detachAbort = null
                }
            }
        }
        var disposedEarly = false
        synchronized(lock) {
            if (session.active.get() && !scope.isDisposed) {
                session.detachAbort = abortHandle
            } else {
                sessions.remove(id)
                disposedEarly = true
            }
        }
        if (disposedEarly) {
            session.active.set(false)
            abortHandle()
            return {}
        }

        // Emit current snapshot immediately so UI renders explicit availability/peers without flicker.
        deliver(listOf(session), snapshot)

        return {
            if (session.active.compareAndSet(true, false)) {
                val detach = synchronized(lock) {
                    sessions.remove(id)
                    val d = session.detachAbort
                    session.detachAbort = null
                    d
                }
                detach?.invoke()
            }
        }
    }

    private fun buildSnapshotLocked(): LanDiscoverySnapshot = LanDiscoverySnapshot(
        availability = availability,
        peers = peersByKey.values.sortedWith(
            compareBy<LanDiscoveredPeer> { it.displayName.lowercase() }.thenBy { it.serviceKey },
        ),
        errorMessage = errorMessage,
    )

    private fun snapshotSessionsLocked(): Pair<List<BrowseSession>, LanDiscoverySnapshot> {
        val snap = buildSnapshotLocked()
        val live = sessions.values.filter { it.active.get() && !it.scope.isDisposed }
        return live to snap
    }

    private fun deliver(targets: List<BrowseSession>, snapshot: LanDiscoverySnapshot) {
        for (session in targets) {
            if (!session.active.get() || session.scope.isDisposed) continue
            try {
                session.callback(snapshot)
            } catch (err: Throwable) {
                onError?.invoke(err, "LanDiscoveryService.onSnapshot")
            }
        }
    }
}
