package dev.agentsanywhere.v3.platform

import dev.agentsanywhere.v3.i18n.l10n

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.generated.LanEndpointSpec
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.services.LanDiscoveredPeer
import dev.agentsanywhere.v3.core.services.LanDiscoveryAvailability
import dev.agentsanywhere.v3.core.services.LanDiscoverySessionTracker
import dev.agentsanywhere.v3.core.services.LanDiscoverySnapshot
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android `NsdManager` mDNS browser discovering `_agents-anywhere._tcp.` on the local Wi-Fi/LAN
 * (`docs/v3/lan-mode-spec.md` §2.3).
 *
 * Consumed exclusively by [AndroidLanDiscoveryService]:
 * - Holds a `WifiManager.MulticastLock` strictly while active and releases it cleanly in [stop].
 * - Uses `registerServiceInfoCallback` on Android 14+ (API 34+) and a serialized `resolveService`
 *   queue on Android 10–13 (API 29–33) so concurrent discoveries never hit `FAILURE_ALREADY_ACTIVE`.
 * - Maps missing `NsdManager` -> [LanDiscoveryAvailability.UNSUPPORTED], `SecurityException` ->
 *   [LanDiscoveryAvailability.PERMISSION_DENIED], and NSD errors -> [LanDiscoveryAvailability.UNAVAILABLE].
 */
internal class LanNsdDiscovery(
    private val context: Context,
    rawServiceType: String = AppChannelConfig.current.normalizedLanServiceType,
    private val onSnapshot: (LanDiscoverySnapshot) -> Unit,
) {
    private val serviceType: String = normalizeServiceType(rawServiceType)
    private val serviceTypeToken: String = serviceType.trimEnd('.')

    private val lock = Any()
    private val active = AtomicBoolean(false)
    private val tracker = LanDiscoverySessionTracker(deduplicateByDeviceOrAddress = true)
    private var callbackExecutor: ExecutorService? = null

    private var nsdManager: NsdManager? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val api34Callbacks = ConcurrentHashMap<String, NsdManager.ServiceInfoCallback>()

    // Serialized resolve queue for API 29..33
    private val legacyResolveQueue = ArrayDeque<NsdServiceInfo>()
    private var legacyResolveInFlight = false

    fun start() {
        var immediateSnapshot: LanDiscoverySnapshot? = null
        synchronized(lock) {
            if (!active.compareAndSet(false, true)) return
            val (gen, startedSnapshot) = tracker.beginSession()

            val manager = runCatching {
                context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
            }.getOrElse { err ->
                active.set(false)
                val mapped = classifyFailure(err)
                immediateSnapshot = tracker.failSession(gen, mapped.first, mapped.second)
                return@synchronized
            }

            if (manager == null) {
                active.set(false)
                immediateSnapshot = tracker.failSession(
                    generation = gen,
                    availability = LanDiscoveryAvailability.UNSUPPORTED,
                    errorMessage = l10n("当前系统不支持局域网自动发现，请使用扫码或手动输入地址。"),
                )
                return@synchronized
            }
            nsdManager = manager
            immediateSnapshot = startedSnapshot

            runCatching {
                val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                multicastLock = wifi?.createMulticastLock("aa_v3_lan_mdns")?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }.onFailure {
                Log.d(TAG, "MulticastLock unavailable (continuing NSD discovery): ${it.message}")
            }

            val listener = object : NsdManager.DiscoveryListener {
                override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) {
                    Log.w(TAG, "NSD start discovery failed: code=$errorCode")
                    val snap = synchronized(lock) {
                        if (!isCurrentGenerationLocked(gen)) return
                        val failedSnap = tracker.failSession(
                            generation = gen,
                            availability = LanDiscoveryAvailability.UNAVAILABLE,
                            errorMessage = l10n("无法启动局域网发现（错误码 {0}），请检查 Wi-Fi 连接。", errorCode),
                        )
                        stopLocked(emitIdle = false)
                        failedSnap
                    }
                    snap?.let(onSnapshot)
                }

                override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) {
                    Log.d(TAG, "NSD stop discovery failed: code=$errorCode")
                }

                override fun onDiscoveryStarted(serviceType: String?) {
                    val snap = synchronized(lock) {
                        if (!isCurrentGenerationLocked(gen)) return
                        tracker.updateStatus(gen, LanDiscoveryAvailability.ACTIVE, null)
                    }
                    snap?.let(onSnapshot)
                }

                override fun onDiscoveryStopped(serviceType: String?) {
                    val snap = synchronized(lock) {
                        if (!isCurrentGenerationLocked(gen)) return
                        tracker.updateStatus(gen, LanDiscoveryAvailability.IDLE, null)
                    }
                    snap?.let(onSnapshot)
                }

                override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                    if (!isCurrentGeneration(gen)) return
                    if (!serviceInfo.serviceType.orEmpty().contains(serviceTypeToken, ignoreCase = true)) {
                        return
                    }
                    resolveDiscovered(manager, serviceInfo, gen)
                }

                override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                    val key = serviceInfo.serviceName ?: return
                    val snap = synchronized(lock) {
                        if (!isCurrentGenerationLocked(gen)) return
                        unregisterApi34Callback(manager, key)
                        tracker.removePeer(gen, key)
                    }
                    snap?.let(onSnapshot)
                }
            }
            discoveryListener = listener
            runCatching {
                manager.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener)
            }.onFailure { err ->
                Log.w(TAG, "NSD discoverServices threw: ${err.message}")
                val (mappedAvailability, mappedError) = classifyFailure(err)
                immediateSnapshot = tracker.failSession(gen, mappedAvailability, mappedError)
                stopLocked(emitIdle = false)
            }
        }
        immediateSnapshot?.let(onSnapshot)
    }

    fun stop() {
        stopInternal(emitIdle = true)
    }

    private fun stopInternal(emitIdle: Boolean) {
        val snap: LanDiscoverySnapshot? = synchronized(lock) {
            stopLocked(emitIdle)
        }
        snap?.let(onSnapshot)
    }

    private fun stopLocked(emitIdle: Boolean): LanDiscoverySnapshot? {
        val wasRunning = active.getAndSet(false)
        val hadResources = wasRunning ||
            discoveryListener != null ||
            multicastLock != null ||
            api34Callbacks.isNotEmpty() ||
            callbackExecutor != null ||
            tracker.isActive ||
            tracker.cachedPeerCount > 0
        // Always bump browseGeneration and clear cached peers so late callbacks can never leak.
        val idleSnapshot = tracker.endSession(emitIdle = emitIdle && hadResources)
        if (!hadResources) return null

        val manager = nsdManager
        val listener = discoveryListener
        discoveryListener = null
        if (manager != null && listener != null) {
            runCatching { manager.stopServiceDiscovery(listener) }
        }
        if (manager != null) {
            for (name in api34Callbacks.keys.toList()) {
                unregisterApi34Callback(manager, name)
            }
        } else {
            api34Callbacks.clear()
        }
        legacyResolveQueue.clear()
        legacyResolveInFlight = false
        callbackExecutor?.shutdownNow()
        callbackExecutor = null
        runCatching {
            if (multicastLock?.isHeld == true) {
                multicastLock?.release()
            }
        }
        multicastLock = null
        return idleSnapshot
    }

    private fun isCurrentGeneration(gen: Long): Boolean =
        active.get() && tracker.isCurrent(gen)

    private fun isCurrentGenerationLocked(gen: Long): Boolean =
        active.get() && tracker.isCurrent(gen)

    private fun resolveDiscovered(manager: NsdManager, info: NsdServiceInfo, gen: Long) {
        if (!isCurrentGeneration(gen)) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val serviceKey = info.serviceName ?: return
            val cb = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    api34Callbacks.remove(serviceKey, this)
                }

                override fun onServiceUpdated(updated: NsdServiceInfo) {
                    if (!isCurrentGeneration(gen)) return
                    val parsed = parseServiceInfo(updated) ?: return
                    val snap = synchronized(lock) {
                        if (!isCurrentGenerationLocked(gen) || api34Callbacks[serviceKey] !== this) return
                        tracker.upsertPeer(gen, serviceKey, parsed)
                    }
                    snap?.let(onSnapshot)
                }

                override fun onServiceLost() {
                    val snap = synchronized(lock) {
                        val wasCurrentCallback = api34Callbacks.remove(serviceKey, this)
                        if (!isCurrentGenerationLocked(gen) || !wasCurrentCallback) return
                        tracker.removePeer(gen, serviceKey)
                    }
                    snap?.let(onSnapshot)
                }

                override fun onServiceInfoCallbackUnregistered() {
                    api34Callbacks.remove(serviceKey, this)
                }
            }
            val executor = synchronized(lock) {
                if (!isCurrentGenerationLocked(gen)) return
                unregisterApi34Callback(manager, serviceKey)
                api34Callbacks[serviceKey] = cb
                callbackExecutor ?: Executors.newSingleThreadExecutor { r ->
                    Thread(r, "aa-nsd-callback").apply { isDaemon = true }
                }.also { callbackExecutor = it }
            }
            val registered = runCatching {
                manager.registerServiceInfoCallback(info, executor, cb)
                true
            }.getOrElse {
                api34Callbacks.remove(serviceKey, cb)
                false
            }
            if (registered && !isCurrentGeneration(gen)) {
                if (api34Callbacks.remove(serviceKey, cb)) {
                    runCatching { manager.unregisterServiceInfoCallback(cb) }
                }
            }
        } else {
            synchronized(lock) {
                if (!isCurrentGenerationLocked(gen)) return
                legacyResolveQueue.addLast(info)
                pumpLegacyResolveQueueLocked(manager, gen)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun pumpLegacyResolveQueueLocked(manager: NsdManager, gen: Long) {
        if (!isCurrentGenerationLocked(gen) || legacyResolveInFlight) return
        val next = legacyResolveQueue.removeFirstOrNull() ?: return
        legacyResolveInFlight = true
        runCatching {
            manager.resolveService(
                next,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                        synchronized(lock) {
                            if (!isCurrentGenerationLocked(gen)) return
                            legacyResolveInFlight = false
                            pumpLegacyResolveQueueLocked(manager, gen)
                        }
                    }

                    override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                        if (!isCurrentGeneration(gen)) return
                        val parsed = parseServiceInfo(serviceInfo)
                        val snap = synchronized(lock) {
                            if (!isCurrentGenerationLocked(gen)) return
                            val nextSnap = if (parsed != null) {
                                tracker.upsertPeer(gen, serviceInfo.serviceName ?: parsed.serviceKey, parsed)
                            } else {
                                null
                            }
                            legacyResolveInFlight = false
                            pumpLegacyResolveQueueLocked(manager, gen)
                            nextSnap
                        }
                        snap?.let(onSnapshot)
                    }
                },
            )
        }.onFailure {
            if (isCurrentGenerationLocked(gen)) {
                legacyResolveInFlight = false
                pumpLegacyResolveQueueLocked(manager, gen)
            }
        }
    }

    private fun unregisterApi34Callback(manager: NsdManager, key: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            api34Callbacks.remove(key)?.let { cb ->
                runCatching { manager.unregisterServiceInfoCallback(cb) }
            }
        }
    }

    private fun parseServiceInfo(info: NsdServiceInfo): LanDiscoveredPeer? {
        val attrs = info.attributes.orEmpty()
        fun txt(key: String): String? = attrs[key]?.toString(Charsets.UTF_8)?.trim()?.takeIf { it.isNotEmpty() }

        val txtPort = txt("p")?.toIntOrNull()?.takeIf { it in 1..65535 }
        val port = txtPort ?: info.port.takeIf { it in 1..65535 } ?: LanConstants.DEFAULT_PORT
        val addresses = selectUsableAddresses(info)
        if (addresses.isEmpty()) return null

        val endpoints = addresses.map { host ->
            LanEndpointSpec(
                host = host,
                port = port.toLong(),
                kind = LanCrypto.classifyHostKind(host, defaultKind = LanEndpointKind.LAN).wire,
                label = l10n("局域网发现"),
            )
        }
        val serviceName = info.serviceName?.trim()?.takeIf { it.isNotEmpty() } ?: addresses.first()
        val deviceId = txt("id")
        val displayName = txt("name") ?: serviceName
        val serviceKey = "$serviceName|$serviceType"
        return LanDiscoveredPeer(
            serviceKey = serviceKey,
            serviceName = serviceName,
            deviceId = deviceId,
            displayName = displayName,
            platform = txt("plat"),
            color = txt("c"),
            port = port,
            endpoints = endpoints,
            cloudDeviceId = txt("cid"),
        )
    }

    @Suppress("DEPRECATION")
    private fun selectUsableAddresses(info: NsdServiceInfo): List<String> {
        val candidates: List<InetAddress> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            info.hostAddresses
        } else {
            listOfNotNull(info.host)
        }
        val usable = candidates.filterNot { addr ->
            addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isAnyLocalAddress || addr.isMulticastAddress
        }
        val ordered = usable.filterIsInstance<Inet4Address>() + usable.filterIsInstance<Inet6Address>()
        val seen = LinkedHashSet<String>()
        for (addr in ordered) {
            val cleaned = addr.hostAddress?.substringBefore('%')?.trim()?.takeIf { it.isNotEmpty() } ?: continue
            seen.add(cleaned)
        }
        return seen.toList()
    }

    companion object {
        private const val TAG = "AAv3LanNsd"

        internal fun normalizeServiceType(raw: String): String {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return AppChannelConfig.current.normalizedLanServiceType
            return if (trimmed.endsWith(".")) trimmed else "$trimmed."
        }

        internal fun classifyFailure(err: Throwable): Pair<LanDiscoveryAvailability, String> =
            when (err) {
                is SecurityException -> LanDiscoveryAvailability.PERMISSION_DENIED to
                    l10n("未获得局域网访问权限，请在系统设置中允许网络权限，或改用扫码 / 手动输入地址连接。")
                is UnsupportedOperationException -> LanDiscoveryAvailability.UNSUPPORTED to
                    l10n("当前系统不支持局域网自动发现，请使用扫码或手动输入地址。")
                else -> LanDiscoveryAvailability.UNAVAILABLE to
                    l10n("局域网自动发现启动失败，请检查 Wi-Fi 连接或改用扫码 / 手动输入地址。")
            }
    }
}
