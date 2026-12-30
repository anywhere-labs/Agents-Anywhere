package dev.agentsanywhere.v3

import android.app.Application
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.design.initUiFonts
import dev.agentsanywhere.v3.i18n.NativeLocale
import dev.agentsanywhere.v3.platform.AAGlassConfigStore
import dev.agentsanywhere.v3.platform.AndroidAppRuntimeService
import dev.agentsanywhere.v3.platform.AndroidLanDiscoveryService
import dev.agentsanywhere.v3.push.NotificationChannels
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.IOSLiquidGlass

/**
 * Application entry point for Agents Anywhere v3 Android.
 *
 * Notice:
 * - JPush SDK is deliberately NOT initialized here (privacy compliance invariant);
 *   `AppKernel.pushCoordinator` activates it lazily only after user consent and `/push/config`.
 * - Foreground/background lifecycle and network connectivity signals flow strictly through the
 *   Layer 2 [AndroidAppRuntimeService] peripheral driver mounted on `AppKernel.appScope`.
 */
class App : Application() {
    lateinit var glass: GlassSettings; private set
    lateinit var webPool: WebViewPool; private set
    lateinit var assembly: AppShellAssembly; private set

    override fun onCreate() {
        super.onCreate()
        configureChannelIdentity()
        NativeLocale.applyAndroidLocales(resources.configuration.locales)
        // Pre-bind single-copy MiSans VF font family from assets/fonts/ before frame 1.
        initUiFonts(this)
        // Warm AGSL SkSL compiler paths asynchronously before the first glass surface draws.
        IOSLiquidGlass.prewarmShadersAsync()
        NotificationChannels.ensureCreated(this)
        glass = GlassSettings(this, AAGlassConfigStore(this))
        webPool = WebViewPool(this)
        val appRuntime = AndroidAppRuntimeService(this)
        val lanDiscovery = AndroidLanDiscoveryService(this)
        assembly = AppShellAssembly(
            app = this,
            webPool = webPool,
            appRuntime = appRuntime,
            lanDiscovery = lanDiscovery,
        )
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        val nav = assembly.navigation
        if (level >= TRIM_MEMORY_UI_HIDDEN && nav.panelSheet == null && nav.complexWebSheet == null && nav.deviceSettingsRequest == null) {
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
