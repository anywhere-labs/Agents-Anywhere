package dev.agentsanywhere.v3.platform

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanDiscoveredService
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android `NsdManager` mDNS browser discovering `_agents-anywhere._tcp.` on the local Wi-Fi/LAN
 * (`docs/v3/lan-mode-spec.md` §2.3).
 *
 * - Holds a `WifiManager.MulticastLock` strictly while active and releases it cleanly in [stop].
 * - Uses `registerServiceInfoCallback` on Android 14+ (API 34+) and a serialized `resolveService`
 *   queue on Android 10–13 (API 29–33) so concurrent discoveries never hit `FAILURE_ALREADY_ACTIVE`.
 */
class LanNsdDiscovery(
    private val context: Context,
) {
    private val _services = MutableStateFlow<List<LanDiscoveredService>>(emptyList())
    val services: StateFlow<List<LanDiscoveredService>> = _services.asStateFlow()

    private val _scanning = MutableStateFlow(false)
    val scanning: StateFlow<Boolean> = _scanning.asStateFlow()

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error.asStateFlow()

    private val lock = Any()
    private val active = AtomicBoolean(false)
    private val resolvedByServiceName = ConcurrentHashMap<String, LanDiscoveredService>()
    private val callbackExecutor: Executor = Executors.newSingleThreadExecutor()

    private var nsdManager: NsdManager? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val api34Callbacks = ConcurrentHashMap<String, NsdManager.ServiceInfoCallback>()

    // Serialized resolve queue for API 29..33
    private val legacyResolveQueue = ArrayDeque<NsdServiceInfo>()
    private var legacyResolveInFlight = false

    fun start() {
        synchronized(lock) {
            if (!active.compareAndSet(false, true)) return
            resolvedByServiceName.clear()
            _services.value = emptyList()
            _error.value = null

            val manager = context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
            if (manager == null) {
                active.set(false)
                _error.value = "当前系统不支持局域网自动发现，请使用扫码或手动输入地址。"
                return
            }
            nsdManager = manager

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
                    _scanning.value = false
                    _error.value = "无法启动局域网发现（错误码 $errorCode），请检查 Wi-Fi 连接。"
                    stop()
                }

                override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) {
                    Log.d(TAG, "NSD stop discovery failed: code=$errorCode")
                    _scanning.value = false
                }

                override fun onDiscoveryStarted(serviceType: String?) {
                    _scanning.value = true
                    _error.value = null
                }

                override fun onDiscoveryStopped(serviceType: String?) {
                    _scanning.value = false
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
                _scanning.value = false
                _error.value = "局域网自动发现启动失败，请使用扫码或手动输入地址。"
                stop()
            }
        }
    }

    fun stop() {
        synchronized(lock) {
            if (!active.getAndSet(false) && discoveryListener == null && multicastLock == null) return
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
            runCatching {
                if (multicastLock?.isHeld == true) {
                    multicastLock?.release()
                }
            }
            multicastLock = null
            _scanning.value = false
        }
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
            runCatching {
                manager.registerServiceInfoCallback(info, callbackExecutor, cb)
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
                                resolvedByServiceName[serviceInfo.serviceName ?: parsed.endpointKey] = parsed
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

    private fun parseServiceInfo(info: NsdServiceInfo): LanDiscoveredService? {
        val attrs = info.attributes.orEmpty()
        fun txt(key: String): String? = attrs[key]?.toString(Charsets.UTF_8)?.trim()?.takeIf { it.isNotEmpty() }

        val hostAddr = selectBestAddress(info) ?: return null
        val txtPort = txt("p")?.toIntOrNull()?.takeIf { it in 1..65535 }
        val port = txtPort ?: info.port.takeIf { it in 1..65535 } ?: LanConstants.DEFAULT_PORT
        val deviceId = txt("id")
        val displayName = txt("name") ?: info.serviceName?.trim()?.takeIf { it.isNotEmpty() } ?: hostAddr
        return LanDiscoveredService(
            serviceName = info.serviceName ?: displayName,
            deviceId = deviceId,
            displayName = displayName,
            host = hostAddr,
            port = port,
            platform = txt("plat"),
            deviceColor = txt("c"),
            cloudDeviceId = txt("cid"),
        )
    }

    @Suppress("DEPRECATION")
    private fun selectBestAddress(info: NsdServiceInfo): String? {
        val candidates: List<InetAddress> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            info.hostAddresses
        } else {
            listOfNotNull(info.host)
        }
        val usable = candidates.filterNot { addr ->
            addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isAnyLocalAddress || addr.isMulticastAddress
        }
        val preferred = usable.firstOrNull { it is Inet4Address }
            ?: usable.firstOrNull { it is Inet6Address }
            ?: return null
        return preferred.hostAddress?.substringBefore('%')?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun publishSnapshot() {
        val deduped = LinkedHashMap<String, LanDiscoveredService>()
        for (item in resolvedByServiceName.values) {
            val key = item.deviceId ?: item.endpointKey.lowercase()
            deduped.putIfAbsent(key, item)
        }
        _services.value = deduped.values.sortedWith(
            compareBy<LanDiscoveredService> { it.displayName.lowercase() }.thenBy { it.endpointKey },
        )
    }

    companion object {
        private const val TAG = "AAv3LanNsd"
        private val serviceType: String
            get() = AppChannelConfig.current.normalizedLanServiceType
        private val serviceTypeToken: String
            get() = AppChannelConfig.current.lanServiceTypeToken
    }
}
