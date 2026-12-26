package dev.agentsanywhere.v3.platform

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
    private val resolvedByServiceName = ConcurrentHashMap<String, LanDiscoveredPeer>()
    private var callbackExecutor: ExecutorService? = null

    private var nsdManager: NsdManager? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val api34Callbacks = ConcurrentHashMap<String, NsdManager.ServiceInfoCallback>()

    // Serialized resolve queue for API 29..33
    private val legacyResolveQueue = ArrayDeque<NsdServiceInfo>()
    private var legacyResolveInFlight = false
    private var availability: LanDiscoveryAvailability = LanDiscoveryAvailability.IDLE
    private var errorMessage: String? = null

    fun start() {
        var immediateSnapshot: LanDiscoverySnapshot? = null
        synchronized(lock) {
            if (!active.compareAndSet(false, true)) return
            resolvedByServiceName.clear()
            errorMessage = null

            val manager = runCatching {
                context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
            }.getOrElse { err ->
                active.set(false)
                val mapped = classifyFailure(err)
                availability = mapped.first
                errorMessage = mapped.second
                immediateSnapshot = buildSnapshotLocked()
                return@synchronized
            }

            if (manager == null) {
                active.set(false)
                availability = LanDiscoveryAvailability.UNSUPPORTED
                errorMessage = "当前系统不支持局域网自动发现，请使用扫码或手动输入地址。"
                immediateSnapshot = buildSnapshotLocked()
                return@synchronized
            }
            nsdManager = manager
            availability = LanDiscoveryAvailability.ACTIVE
            immediateSnapshot = buildSnapshotLocked()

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
                        availability = LanDiscoveryAvailability.UNAVAILABLE
                        errorMessage = "无法启动局域网发现（错误码 $errorCode），请检查 Wi-Fi 连接。"
                        buildSnapshotLocked()
                    }
                    stopInternal(emitIdle = false)
                    onSnapshot(snap)
                }

                override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) {
                    Log.d(TAG, "NSD stop discovery failed: code=$errorCode")
                }

                override fun onDiscoveryStarted(serviceType: String?) {
                    val snap = synchronized(lock) {
                        if (!active.get()) return
                        availability = LanDiscoveryAvailability.ACTIVE
                        errorMessage = null
                        buildSnapshotLocked()
                    }
                    onSnapshot(snap)
                }

                override fun onDiscoveryStopped(serviceType: String?) {
                    val snap = synchronized(lock) {
                        if (!active.get()) return
                        availability = LanDiscoveryAvailability.IDLE
                        buildSnapshotLocked()
                    }
                    onSnapshot(snap)
                }

                override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                    if (!active.get()) return
                    if (!serviceInfo.serviceType.orEmpty().contains(serviceTypeToken, ignoreCase = true)) {
                        return
                    }
                    resolveDiscovered(manager, serviceInfo)
                }

                override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                    val key = serviceInfo.serviceName ?: return
                    unregisterApi34Callback(manager, key)
                    if (resolvedByServiceName.remove(key) != null) {
                        publishSnapshot()
                    }
                }
            }
            discoveryListener = listener
            runCatching {
                manager.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener)
            }.onFailure { err ->
                Log.w(TAG, "NSD discoverServices threw: ${err.message}")
                val (mappedAvailability, mappedError) = classifyFailure(err)
                availability = mappedAvailability
                errorMessage = mappedError
                immediateSnapshot = buildSnapshotLocked()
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
        if (!wasRunning && discoveryListener == null && multicastLock == null) return null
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
        if (emitIdle) {
            availability = LanDiscoveryAvailability.IDLE
            return buildSnapshotLocked()
        }
        return null
    }

    private fun resolveDiscovered(manager: NsdManager, info: NsdServiceInfo) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val serviceKey = info.serviceName ?: return
            unregisterApi34Callback(manager, serviceKey)
            val cb = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    api34Callbacks.remove(serviceKey)
                }

                override fun onServiceUpdated(updated: NsdServiceInfo) {
                    if (!active.get()) return
                    parseServiceInfo(updated)?.let { parsed ->
                        resolvedByServiceName[serviceKey] = parsed
                        publishSnapshot()
                    }
                }

                override fun onServiceLost() {
                    api34Callbacks.remove(serviceKey)
                    if (resolvedByServiceName.remove(serviceKey) != null) {
                        publishSnapshot()
                    }
                }

                override fun onServiceInfoCallbackUnregistered() {
                    api34Callbacks.remove(serviceKey)
                }
            }
            api34Callbacks[serviceKey] = cb
            val executor = synchronized(lock) {
                if (!active.get()) {
                    api34Callbacks.remove(serviceKey)
                    return
                }
                callbackExecutor ?: Executors.newSingleThreadExecutor { r ->
                    Thread(r, "aa-nsd-callback").apply { isDaemon = true }
                }.also { callbackExecutor = it }
            }
            runCatching {
                manager.registerServiceInfoCallback(info, executor, cb)
            }.onFailure {
                api34Callbacks.remove(serviceKey)
            }
        } else {
            synchronized(lock) {
                legacyResolveQueue.addLast(info)
                pumpLegacyResolveQueueLocked(manager)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun pumpLegacyResolveQueueLocked(manager: NsdManager) {
        if (!active.get() || legacyResolveInFlight) return
        val next = legacyResolveQueue.removeFirstOrNull() ?: return
        legacyResolveInFlight = true
        runCatching {
            manager.resolveService(
                next,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                        synchronized(lock) {
                            legacyResolveInFlight = false
                            pumpLegacyResolveQueueLocked(manager)
                        }
                    }

                    override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                        if (active.get()) {
                            parseServiceInfo(serviceInfo)?.let { parsed ->
                                resolvedByServiceName[serviceInfo.serviceName ?: parsed.serviceKey] = parsed
                                publishSnapshot()
                            }
                        }
                        synchronized(lock) {
                            legacyResolveInFlight = false
                            pumpLegacyResolveQueueLocked(manager)
                        }
                    }
                },
            )
        }.onFailure {
            legacyResolveInFlight = false
            pumpLegacyResolveQueueLocked(manager)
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
                label = "局域网发现",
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

    private fun buildSnapshotLocked(): LanDiscoverySnapshot {
        val deduped = LinkedHashMap<String, LanDiscoveredPeer>()
        for (item in resolvedByServiceName.values) {
            val key = item.deviceId ?: item.primaryAddressText.lowercase()
            deduped.putIfAbsent(key, item)
        }
        val sorted = deduped.values.sortedWith(
            compareBy<LanDiscoveredPeer> { it.displayName.lowercase() }.thenBy { it.serviceKey },
        )
        return LanDiscoverySnapshot(
            availability = availability,
            peers = sorted,
            errorMessage = errorMessage,
        )
    }

    private fun publishSnapshot() {
        val snap = synchronized(lock) {
            if (!active.get()) return
            buildSnapshotLocked()
        }
        onSnapshot(snap)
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
                    "未获得局域网访问权限，请在系统设置中允许网络权限，或改用扫码 / 手动输入地址连接。"
                is UnsupportedOperationException -> LanDiscoveryAvailability.UNSUPPORTED to
                    "当前系统不支持局域网自动发现，请使用扫码或手动输入地址。"
                else -> LanDiscoveryAvailability.UNAVAILABLE to
                    "局域网自动发现启动失败，请检查 Wi-Fi 连接或改用扫码 / 手动输入地址。"
            }
    }
}
