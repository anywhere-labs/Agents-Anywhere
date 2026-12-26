package dev.agentsanywhere.v3.platform

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.AppRuntimeSnapshot
import dev.agentsanywhere.v3.core.services.AppRuntimeStateHub
import dev.agentsanywhere.v3.core.services.HostRuntimeInfo
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android production Layer 2 driver for [AppRuntimeService].
 *
 * Encapsulates `ProcessLifecycleOwner` and `ConnectivityManager.registerDefaultNetworkCallback`
 * so `App.kt` and `AppShellAssembly.kt` have zero direct OS connectivity or process-lifecycle coupling.
 * Unregisters both callbacks cleanly when the bound `appScope` disposes.
 */
class AndroidAppRuntimeService(
    context: Context,
) : AppRuntimeService {
    private val appContext: Context = context.applicationContext
    private val attached = AtomicBoolean(false)
    private val lock = Any()

    private val hub = AppRuntimeStateHub(
        initialLifecycle = AppLifecycleState.UNKNOWN,
        initialNetwork = NetworkConnectivityState.UNKNOWN,
        host = HostRuntimeInfo(
            platform = "android",
            osVersion = formatOsVersion(),
            appVersion = BuildConfig.VERSION_NAME,
            channel = AppChannelConfig.current.channel,
        ),
        onError = { err, ctx -> Log.w(TAG, "AppRuntimeService watcher error ($ctx): ${err.message}", err) },
    )

    private var detached = false
    private var lifecycleObserver: DefaultLifecycleObserver? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override val snapshot: AppRuntimeSnapshot
        get() = hub.snapshot

    override fun watchLifecycle(scope: Scope, onChange: (AppLifecycleState) -> Unit): Disposable =
        hub.watchLifecycle(scope, onChange)

    override fun watchNetwork(scope: Scope, onChange: (NetworkConnectivityState) -> Unit): Disposable =
        hub.watchNetwork(scope, onChange)

    /**
     * Attaches OS lifecycle and connectivity observers to [appScope] (idempotent).
     * Registers a cleanup effect on [appScope] to unregister both observers on dispose.
     */
    fun attach(appScope: Scope) {
        if (appScope.isDisposed || !attached.compareAndSet(false, true)) return
        appScope.effect { detach() }
        registerLifecycleObserver()
        registerNetworkCallback()
    }

    private fun isActiveLifecycleObserver(obs: DefaultLifecycleObserver): Boolean =
        synchronized(lock) { !detached && lifecycleObserver === obs }

    private fun isActiveNetworkCallback(cb: ConnectivityManager.NetworkCallback): Boolean =
        synchronized(lock) { !detached && networkCallback === cb }

    private fun registerLifecycleObserver() {
        val attachTask = Runnable {
            runCatching {
                val lifecycle = ProcessLifecycleOwner.get().lifecycle
                val observer = object : DefaultLifecycleObserver {
                    override fun onStart(owner: LifecycleOwner) {
                        if (!isActiveLifecycleObserver(this)) return
                        hub.updateLifecycle(AppLifecycleState.FOREGROUND)
                    }

                    override fun onStop(owner: LifecycleOwner) {
                        if (!isActiveLifecycleObserver(this)) return
                        hub.updateLifecycle(AppLifecycleState.BACKGROUND)
                    }
                }
                val shouldAttach = synchronized(lock) {
                    if (detached) {
                        false
                    } else {
                        lifecycleObserver = observer
                        true
                    }
                }
                if (!shouldAttach) return@Runnable
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                    if (isActiveLifecycleObserver(observer)) {
                        hub.updateLifecycle(AppLifecycleState.FOREGROUND)
                    }
                }
                lifecycle.addObserver(observer)
            }.onFailure { err ->
                Log.w(TAG, "ProcessLifecycleOwner unavailable (reporting UNKNOWN): ${err.message}")
                if (!synchronized(lock) { detached }) {
                    hub.updateLifecycle(AppLifecycleState.UNKNOWN)
                }
            }
        }
        runOnMainIfAvailable(attachTask)
    }

    private fun registerNetworkCallback() {
        runCatching {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (cm == null) {
                if (!synchronized(lock) { detached }) {
                    hub.updateNetwork(NetworkConnectivityState.UNKNOWN)
                }
                return
            }
            // Initial synchronous snapshot (explicitly UNKNOWN if capabilities cannot be queried).
            if (!synchronized(lock) { detached }) {
                hub.updateNetwork(resolveCurrentNetworkState(cm))
            }

            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (!isActiveNetworkCallback(this)) return
                    val mapped = runCatching {
                        val caps = cm.getNetworkCapabilities(network)
                        mapNetworkCapabilities(hasActiveNetwork = true, caps = caps)
                    }.getOrDefault(NetworkConnectivityState.UNKNOWN)
                    if (!isActiveNetworkCallback(this)) return
                    hub.updateNetwork(mapped)
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    if (!isActiveNetworkCallback(this)) return
                    hub.updateNetwork(mapNetworkCapabilities(hasActiveNetwork = true, caps = networkCapabilities))
                }

                override fun onLost(network: Network) {
                    if (!isActiveNetworkCallback(this)) return
                    val remaining = runCatching {
                        val active = cm.activeNetwork
                        if (active == null || active == network) {
                            NetworkConnectivityState.OFFLINE
                        } else {
                            mapNetworkCapabilities(hasActiveNetwork = true, caps = cm.getNetworkCapabilities(active))
                        }
                    }.getOrDefault(NetworkConnectivityState.OFFLINE)
                    if (!isActiveNetworkCallback(this)) return
                    hub.updateNetwork(remaining)
                }

                override fun onUnavailable() {
                    if (!isActiveNetworkCallback(this)) return
                    hub.updateNetwork(NetworkConnectivityState.OFFLINE)
                }
            }
            val shouldRegister = synchronized(lock) {
                if (detached) {
                    false
                } else {
                    connectivityManager = cm
                    networkCallback = callback
                    true
                }
            }
            if (!shouldRegister) return
            try {
                cm.registerDefaultNetworkCallback(callback)
            } catch (err: Throwable) {
                synchronized(lock) {
                    if (networkCallback === callback) {
                        connectivityManager = null
                        networkCallback = null
                    }
                }
                throw err
            }
            val detachedDuringRegister = synchronized(lock) { detached }
            if (detachedDuringRegister) {
                runCatching { cm.unregisterNetworkCallback(callback) }
            }
        }.onFailure { err ->
            Log.w(TAG, "ConnectivityManager unavailable or denied (reporting UNKNOWN): ${err.message}")
            if (!synchronized(lock) { detached }) {
                hub.updateNetwork(NetworkConnectivityState.UNKNOWN)
            }
        }
    }

    private fun detach() {
        val (obs, cm, cb) = synchronized(lock) {
            detached = true
            val o = lifecycleObserver
            val m = connectivityManager
            val c = networkCallback
            lifecycleObserver = null
            connectivityManager = null
            networkCallback = null
            Triple(o, m, c)
        }
        hub.close()
        if (obs != null) {
            runOnMainIfAvailable {
                runCatching { ProcessLifecycleOwner.get().lifecycle.removeObserver(obs) }
            }
        }
        if (cm != null && cb != null) {
            runCatching { cm.unregisterNetworkCallback(cb) }
        }
    }

    private fun resolveCurrentNetworkState(cm: ConnectivityManager): NetworkConnectivityState =
        runCatching {
            val active = cm.activeNetwork ?: return NetworkConnectivityState.OFFLINE
            mapNetworkCapabilities(hasActiveNetwork = true, caps = cm.getNetworkCapabilities(active))
        }.getOrDefault(NetworkConnectivityState.UNKNOWN)

    private fun runOnMainIfAvailable(action: Runnable) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            action.run()
        } else {
            Handler(mainLooper).post(action)
        }
    }

    companion object {
        private const val TAG = "AAv3AppRuntime"

        private fun formatOsVersion(): String {
            val rel = Build.VERSION.RELEASE?.trim().orEmpty()
            return if (rel.isNotEmpty()) "Android $rel" else "Android API ${Build.VERSION.SDK_INT}"
        }

        internal fun mapNetworkCapabilities(
            hasActiveNetwork: Boolean,
            caps: NetworkCapabilities?,
        ): NetworkConnectivityState {
            if (!hasActiveNetwork) return NetworkConnectivityState.OFFLINE
            if (caps == null) return NetworkConnectivityState.UNKNOWN
            return mapTransportFlags(
                hasActiveNetwork = true,
                hasWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                hasCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                hasEthernet = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET),
            )
        }

        /** Pure JVM-testable transport mapping preserving explicit `OFFLINE` vs `UNKNOWN`. */
        internal fun mapTransportFlags(
            hasActiveNetwork: Boolean,
            hasWifi: Boolean,
            hasCellular: Boolean,
            hasEthernet: Boolean,
        ): NetworkConnectivityState = when {
            !hasActiveNetwork -> NetworkConnectivityState.OFFLINE
            hasWifi -> NetworkConnectivityState.WIFI
            hasEthernet -> NetworkConnectivityState.ETHERNET
            hasCellular -> NetworkConnectivityState.CELLULAR
            else -> NetworkConnectivityState.UNKNOWN
        }
    }
}
