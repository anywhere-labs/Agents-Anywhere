package dev.agentsanywhere.v3

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.design.initUiFonts
import dev.agentsanywhere.v3.platform.AAGlassConfigStore
import dev.agentsanywhere.v3.push.NotificationChannels
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.IOSLiquidGlass
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Application entry point for Agents Anywhere v3 Android.
 *
 * Notice: JPush SDK is deliberately NOT initialized here (privacy compliance invariant);
 * [AppState.pushCoordinator] activates it lazily only after user consent and `/push/config`.
 */
class App : Application() {
    lateinit var glass: GlassSettings; private set
    lateinit var webPool: WebViewPool; private set
    lateinit var state: AppState; private set

    private val hadNetworkLoss = AtomicBoolean(false)

    override fun onCreate() {
        super.onCreate()
        configureChannelIdentity()
        // Pre-bind single-copy MiSans VF font family from assets/fonts/ before frame 1.
        initUiFonts(this)
        // Warm AGSL SkSL compiler paths asynchronously before the first glass surface draws.
        IOSLiquidGlass.prewarmShadersAsync()
        NotificationChannels.ensureCreated(this)
        glass = GlassSettings(this, AAGlassConfigStore(this))
        webPool = WebViewPool(this)
        state = AppState(this, webPool)

        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStart(owner: LifecycleOwner) {
                    state.onForeground()
                }

                override fun onStop(owner: LifecycleOwner) {
                    state.onBackground()
                }
            },
        )

        registerNetworkRecoveryCallback()
    }

    private fun registerNetworkRecoveryCallback() {
        runCatching {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            cm.registerDefaultNetworkCallback(
                object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        if (hadNetworkLoss.getAndSet(false)) {
                            state.onNetworkAvailable()
                        }
                    }

                    override fun onLost(network: Network) {
                        hadNetworkLoss.set(true)
                    }
                },
            )
        }
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_UI_HIDDEN && state.panelSheet == null && state.complexWebSheet == null && state.deviceSettingsRequest == null) {
            webPool.evictSheetNow()
        }
    }

    companion object {
        internal fun configureChannelIdentity() {
            AppChannelConfig.configure(
                channel = BuildConfig.AA_APP_CHANNEL,
                appName = BuildConfig.AA_APP_NAME,
                urlScheme = BuildConfig.AA_URL_SCHEME,
                defaultServerUrl = BuildConfig.AA_DEFAULT_SERVER_URL,
                lanServiceType = BuildConfig.AA_LAN_SERVICE_TYPE,
            )
        }
    }
}
