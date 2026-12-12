package dev.agentsanywhere.v3

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.design.GlassSettings
import dev.agentsanywhere.v3.design.initHarmonyFonts
import dev.agentsanywhere.v3.push.NotificationChannels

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

    override fun onCreate() {
        super.onCreate()
        // Pre-bind single-copy HarmonyOS Sans SC CJK font family from assets/fonts/ before frame 1.
        initHarmonyFonts(this)
        NotificationChannels.ensureCreated(this)
        glass = GlassSettings(this)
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
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_UI_HIDDEN && state.panelSheet == null && state.complexWebSheet == null && state.deviceSettingsRequest == null) {
            webPool.evictSheetNow()
        }
    }
}
