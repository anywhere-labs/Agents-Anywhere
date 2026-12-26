/*
 * Pure immutable models, stateless unified-device projector, and zero-TOCTOU scoped watcher hub
 * shared by `LanTopologyEngine` (1:1 symmetric with iOS `AAClientCore/Topology/LanTopologyModels.swift`).
 */
package dev.agentsanywhere.v3.core.topology

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.coroutines.CompletableDeferred
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Connection transport classification for a unified device (1:1 with iOS `LanDeviceConnectionKind`). */
public sealed interface LanDeviceConnectionKind {
    public data object Cloud : LanDeviceConnectionKind

    public data class LanDirect(
        public val record: LanPeerRecord,
        public val runtime: LanPeerRuntimeState,
        public val isOnline: Boolean,
    ) : LanDeviceConnectionKind

    public data class LanRelayed(
        public val entry: LanRelayedPeerEntry,
        public val isHostOnline: Boolean,
    ) : LanDeviceConnectionKind

    public val isLan: Boolean get() = this !is Cloud
    public val isRelayed: Boolean get() = this is LanRelayed
    public val isCloudRelayed: Boolean get() = (this as? LanRelayed)?.entry?.viaCloud == true
}

/** Authoritative immutable snapshot of unified cloud + direct LAN + 1-hop relayed device topology. */
public data class LanTopologySnapshot(
    public val cloudDevices: List<ListDevicesResponseDeviceRecord> = emptyList(),
    public val lanDirectPeers: List<LanPeerRecord> = emptyList(),
    public val lanRuntimeById: Map<String, LanPeerRuntimeState> = emptyMap(),
    public val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap(),
    public val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap(),
    public val lanRelayedPeers: List<LanRelayedPeerEntry> = emptyList(),
    public val unifiedDevices: List<ListDevicesResponseDeviceRecord> = emptyList(),
    public val routeByDeviceId: Map<String, LanDeviceRoute> = emptyMap(),
    public val isSignedInCloud: Boolean = false,
    public val revision: Long = 0L,
) {
    public fun isLanDirectDevice(deviceId: String): Boolean =
        lanDirectPeers.any { it.peerDeviceId == deviceId }

    public fun isLanRelayedDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId }

    public fun isCloudRelayedLanDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId && it.viaCloud }

    public fun isLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || isLanRelayedDevice(deviceId)

    /** True for direct LAN or local 1-hop LAN relayed devices (never routed through cloud servers). */
    public fun isLocalLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || (isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId))

    public val primaryLanHost: LanPeerRecord?
        get() = if (isSignedInCloud) null else lanDirectPeers.firstOrNull()

    public fun isShadowedByCloudDevice(peer: LanPeerRecord): Boolean {
        val cloudIds = cloudDevices.mapTo(HashSet(cloudDevices.size)) { it.id }
        if (peer.peerDeviceId in cloudIds) return true
        val cid = peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
        return cid != null && cid in cloudIds
    }

    public fun firstLevelKnownDeviceIds(): Set<String> = buildSet {
        cloudDevices.forEach { add(it.id) }
        lanDirectPeers.forEach { peer ->
            add(peer.peerDeviceId)
            peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
        }
    }

    public fun lanDeviceMeta(deviceId: String): LanDeviceMeta? {
        lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { rec ->
            return LanDeviceMeta.Direct(
                record = rec,
                runtime = lanRuntimeById[deviceId] ?: LanPeerRuntimeState(),
            )
        }
        lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { entry ->
            return LanDeviceMeta.Relayed(entry)
        }
        return null
    }

    public fun deviceConnectionKind(deviceId: String): LanDeviceConnectionKind {
        lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { rec ->
            val rt = lanRuntimeById[deviceId] ?: LanPeerRuntimeState()
            return LanDeviceConnectionKind.LanDirect(
                record = rec,
                runtime = rt,
                isOnline = rt.status == LanPeerConnectionStatus.ONLINE,
            )
        }
        lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { entry ->
            return LanDeviceConnectionKind.LanRelayed(entry = entry, isHostOnline = entry.relayHostOnline)
        }
        return LanDeviceConnectionKind.Cloud
    }

    public fun trustConnectionKind(deviceId: String): DeviceTrustConnectionKind = when {
        isLanDirectDevice(deviceId) -> DeviceTrustConnectionKind.LanDirect
        isLanRelayedDevice(deviceId) -> DeviceTrustConnectionKind.LanRelayed
        else -> DeviceTrustConnectionKind.Cloud
    }
}

/** Structured outcome returned by [LanTopologyEngine] mutations for thin shell cleanup / UI hooks. */
public data class LanTopologyMutationResult(
    public val snapshot: LanTopologySnapshot,
    public val removedDeviceIds: Set<String> = emptySet(),
    public val newlyOnlineRelayedIds: Set<String> = emptySet(),
    public val devicesChanged: Boolean = false,
    public val errorMessage: String? = null,
)

/** Side-effect event emitted when a direct LAN host tunnel transitions to connected or failed. */
public sealed interface LanDirectConnectEvent {
    public data class Connected(
        public val peerDeviceId: String,
        public val winningEndpoint: LanEndpoint,
        public val latencyMs: Long,
        public val snapshot: LanTopologySnapshot,
    ) : LanDirectConnectEvent

    public data class Failed(
        public val peerDeviceId: String,
        public val message: String,
        public val revoked: Boolean,
        public val snapshot: LanTopologySnapshot,
    ) : LanDirectConnectEvent
}

internal data class LanTopologyProjectionOutput(
    val snapshot: LanTopologySnapshot,
    val cloudInputs: List<CloudDeviceInput>,
    val directLanInputs: List<DirectLanDeviceInput>,
    val relayedLanInputs: List<RelayedLanPeerInput>,
    val antiDetourBlocked: Set<String>,
)

/** Pure stateless unified-device & anti-detour projection builder for [LanTopologyEngine]. */
internal object LanTopologyProjector {
    fun project(
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        lanDirectPeers: List<LanPeerRecord>,
        lanRuntimeById: Map<String, LanPeerRuntimeState>,
        lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>,
        cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>,
        signedInCloud: Boolean,
        revision: Long,
        displayNameResolver: ((String) -> String?)?,
        isCloudHostAccessible: (ListDevicesResponseDeviceRecord) -> Boolean,
        isCloudDeviceDowngraded: (ListDevicesResponseDeviceRecord) -> Boolean,
    ): LanTopologyProjectionOutput {
        val cloudIds = cloudDevices.mapTo(HashSet(cloudDevices.size)) { it.id }
        fun isShadowed(peer: LanPeerRecord): Boolean {
            if (peer.peerDeviceId in cloudIds) return true
            val cid = peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
            return cid != null && cid in cloudIds
        }

        val visibleDirect = if (signedInCloud) emptyList() else lanDirectPeers.take(1).filterNot(::isShadowed)
        val filteredRelayed = if (signedInCloud) {
            val cloudById = cloudDevices.associateBy { it.id }
            val rawCloudRelayed = cloudRelayedByHost.flatMap { (hostId, list) ->
                val cloudHost = cloudById[hostId] ?: return@flatMap emptyList()
                if (DeviceSync.isSharedDevice(cloudHost)) return@flatMap emptyList()
                val hostName = displayNameResolver?.invoke(hostId)?.takeIf { it.isNotBlank() }
                    ?: cloudHost.name.ifBlank { hostId }
                val hostOnline = cloudHost.presence == "online" && isCloudHostAccessible(cloudHost)
                list.map { item ->
                    item.copy(relayHostName = hostName, relayHostOnline = hostOnline, viaCloud = true)
                }
            }
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawCloudRelayed,
                cloudDevices = cloudDevices,
                directLanPeers = emptyList(),
            )
        } else {
            val activeHostId = visibleDirect.firstOrNull()?.peerDeviceId
            val rawRelayed = if (activeHostId != null) lanRelayedByHost[activeHostId].orEmpty() else emptyList()
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawRelayed,
                cloudDevices = cloudDevices,
                directLanPeers = visibleDirect,
            )
        }

        val routes = LinkedHashMap<String, LanDeviceRoute>(visibleDirect.size + filteredRelayed.size)
        for (peer in visibleDirect) routes[peer.peerDeviceId] = LanDeviceRoute.Direct(peer)
        for (relayed in filteredRelayed) {
            if (relayed.peerDeviceId !in routes) routes[relayed.peerDeviceId] = LanDeviceRoute.Relayed(relayed)
        }

        val directRecords = visibleDirect.map { peer ->
            val runtime = lanRuntimeById[peer.peerDeviceId]
            val presence = if (runtime?.status == LanPeerConnectionStatus.ONLINE) "online" else "offline"
            ListDevicesResponseDeviceRecord(
                id = peer.peerDeviceId,
                name = peer.name,
                color = peer.deviceColor,
                platform = peer.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = peer.e2ePublicKey,
                presence = presence,
                createdAt = peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
                lastSeenAt = peer.lastConnectedAt ?: peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
            )
        }
        val relayedRecords = filteredRelayed.map { entry ->
            ListDevicesResponseDeviceRecord(
                id = entry.peerDeviceId,
                name = entry.name,
                color = entry.deviceColor,
                platform = entry.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = entry.e2ePublicKey,
                presence = if (entry.effectiveOnline) "online" else "offline",
                createdAt = "1970-01-01T00:00:00Z",
                lastSeenAt = "1970-01-01T00:00:00Z",
            )
        }
        val unified = cloudDevices + directRecords + relayedRecords

        val snapshot = LanTopologySnapshot(
            cloudDevices = cloudDevices,
            lanDirectPeers = lanDirectPeers,
            lanRuntimeById = lanRuntimeById,
            lanRelayedByHost = lanRelayedByHost,
            cloudRelayedByHost = cloudRelayedByHost,
            lanRelayedPeers = filteredRelayed,
            unifiedDevices = unified,
            routeByDeviceId = routes,
            isSignedInCloud = signedInCloud,
            revision = revision,
        )
        return LanTopologyProjectionOutput(
            snapshot = snapshot,
            cloudInputs = cloudDevices.map { dev ->
                CloudDeviceInput(deviceId = dev.id, online = dev.presence == "online" && isCloudHostAccessible(dev))
            },
            directLanInputs = visibleDirect.map { peer ->
                DirectLanDeviceInput(
                    deviceId = peer.peerDeviceId,
                    reachable = lanRuntimeById[peer.peerDeviceId]?.status == LanPeerConnectionStatus.ONLINE,
                )
            },
            relayedLanInputs = filteredRelayed.map { entry ->
                RelayedLanPeerInput(
                    deviceId = entry.peerDeviceId,
                    relayHostId = entry.relayHostDeviceId,
                    reachable = entry.effectiveOnline,
                )
            },
            antiDetourBlocked = cloudDevices.filter(isCloudDeviceDowngraded).mapTo(LinkedHashSet()) { it.id },
        )
    }
}

/**
 * Reusable lock-ordered, zero-TOCTOU [Scope]-bound watcher fan-out hub.
 *
 * Guarantees:
 * - Strict acyclic lock order: `entry.serialLock -> entry.stateLock -> hub.lock`.
 * - Per-entry `serialLock` serializes concurrent `emit()` deliveries so `deliveringThreadId`
 *   cannot be clobbered while a callback re-entrantly triggers `scope.dispose()`.
 * - Optional monotonic [revisionOf] guard drops stale or duplicate revisions inside `serialLock`
 *   so every subscriber observes strictly increasing revisions even under concurrent emitters.
 * - Zero callbacks execute after `scope.dispose()` returns (`scope.onAbort` + `scope.effect` drain).
 */
internal class ScopedTopologyWatcherHub<T>(
    private val onError: ((Throwable, String) -> Unit)? = null,
    private val revisionOf: ((T) -> Long)? = null,
) {
    private class Entry<T>(
        val id: Long,
        val scope: Scope,
        val callback: (T) -> Unit,
    ) {
        var active: Boolean = true
        var detachAbort: Disposable? = null
        var detachEffect: Disposable? = null

        private val serialLock = ReentrantLock()
        private val stateLock = Any()
        private var deactivated: Boolean = false
        private var inFlightCount: Int = 0
        private var deliveringThreadId: Long = -1L
        private var lastDeliveredRevision: Long? = null
        private val drainWaiters = mutableListOf<CompletableDeferred<Unit>>()

        fun deliver(
            value: T,
            isHubOpen: () -> Boolean,
            revisionOf: ((T) -> Long)?,
            onError: ((Throwable, String) -> Unit)?,
        ) {
            serialLock.withLock {
                val threadId = Thread.currentThread().id
                val rev = revisionOf?.invoke(value)
                val shouldRun = synchronized(stateLock) {
                    if (deactivated || scope.isDisposed || !isHubOpen()) {
                        false
                    } else if (rev != null && lastDeliveredRevision != null && rev <= lastDeliveredRevision!!) {
                        false
                    } else {
                        if (rev != null) {
                            lastDeliveredRevision = rev
                        }
                        inFlightCount += 1
                        deliveringThreadId = threadId
                        true
                    }
                }
                if (!shouldRun) return
                try {
                    callback(value)
                } catch (err: Throwable) {
                    onError?.invoke(err, "ScopedTopologyWatcherHub")
                } finally {
                    val waiters = synchronized(stateLock) {
                        inFlightCount -= 1
                        if (inFlightCount == 0) {
                            deliveringThreadId = -1L
                            val copy = drainWaiters.toList()
                            drainWaiters.clear()
                            copy
                        } else {
                            emptyList()
                        }
                    }
                    for (w in waiters) w.complete(Unit)
                }
            }
        }

        fun deactivate() {
            synchronized(stateLock) { deactivated = true }
        }

        suspend fun awaitDrain() {
            val waiter = synchronized(stateLock) {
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
    private val nextId = AtomicLong(1L)
    private var closed = false
    private val entries = LinkedHashMap<Long, Entry<T>>()

    val activeCount: Int get() = synchronized(lock) { entries.size }
    private fun isOpen(): Boolean = synchronized(lock) { !closed }

    fun watch(scope: Scope, initialValue: T? = null, callback: (T) -> Unit): Disposable {
        if (scope.isDisposed) return {}
        val entry = synchronized(lock) {
            if (closed || scope.isDisposed) return {}
            val id = nextId.getAndIncrement()
            Entry(id, scope, callback).also { entries[id] = it }
        }
        val abortHandle = scope.onAbort {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    entry.detachAbort = null
                    entries.remove(entry.id)
                }
            }
            entry.deactivate()
        }
        val effectHandle = scope.effect {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    entries.remove(entry.id)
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
                entries.remove(entry.id)
                true
            }
        }
        if (disposedEarly) {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }
        if (initialValue != null) entry.deliver(initialValue, ::isOpen, revisionOf, onError)
        return {
            val detaches = synchronized(lock) {
                if (!entry.active) return@synchronized null to null
                entry.active = false
                val dAbort = entry.detachAbort
                val dEffect = entry.detachEffect
                entry.detachAbort = null
                entry.detachEffect = null
                entries.remove(entry.id)
                dAbort to dEffect
            }
            entry.deactivate()
            detaches.first?.invoke()
            detaches.second?.invoke()
        }
    }

    fun emit(value: T) {
        val targets = synchronized(lock) {
            if (closed) emptyList() else entries.values.filter { it.active && !it.scope.isDisposed }
        }
        for (entry in targets) entry.deliver(value, ::isOpen, revisionOf, onError)
    }

    fun close() {
        val (list, handles) = synchronized(lock) {
            if (closed) return
            closed = true
            val copy = entries.values.toList()
            val hs = ArrayList<Disposable>(copy.size * 2)
            for (e in copy) {
                e.active = false
                e.detachAbort?.let(hs::add)
                e.detachEffect?.let(hs::add)
                e.detachAbort = null
                e.detachEffect = null
            }
            entries.clear()
            copy to hs
        }
        list.forEach { it.deactivate() }
        handles.forEach { it() }
    }
}
