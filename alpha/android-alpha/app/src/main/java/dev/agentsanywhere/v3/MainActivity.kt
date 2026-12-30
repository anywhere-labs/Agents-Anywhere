package dev.agentsanywhere.v3

import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.lifecycleScope
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import dev.agentsanywhere.v3.i18n.NativeLocale
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.ui.Root
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val appInstance: App get() = application as App
    private var isUnfoldedPosture by mutableStateOf(false)
    private var debugOptions by mutableStateOf(DebugLaunchOptions())

    override fun onCreate(savedInstanceState: Bundle?) {
        App.configureChannelIdentity()
        val splash = installSplashScreen()
        super.onCreate(savedInstanceState)
        NativeLocale.applyAndroidLocales(resources.configuration.locales)

        // Hold native SplashScreen until stored auth state resolves — zero SignInScreen flash on cold start.
        splash.setKeepOnScreenCondition { !appInstance.assembly.workspace.authResolved }

        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        appInstance.glass.refreshAccessibility()
        appInstance.webPool.attachActivity(this)
        // Defer Chromium WebView bootstrap past frame 1 so cold start paints immediately without
        // blocking Activity.onCreate() on WebViewFactory / native library loading.
        window.decorView.post {
            if (!isDestroyed && !isFinishing) {
                appInstance.webPool.startMain()
            }
        }
        handleIncomingIntent(intent)

        // Observe foldable hinge posture (capability-driven adaptive shell, zero hardcoded device models).
        lifecycleScope.launch {
            WindowInfoTracker.getOrCreate(this@MainActivity)
                .windowLayoutInfo(this@MainActivity)
                .collect { info ->
                    val fold = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
                    if (fold != null) {
                        appInstance.assembly.telemetry.onFoldableFeatureDetected()
                    }
                    isUnfoldedPosture = fold != null &&
                        (fold.state == FoldingFeature.State.FLAT || fold.state == FoldingFeature.State.HALF_OPENED) &&
                        fold.orientation == FoldingFeature.Orientation.VERTICAL
                }
        }

        setContent {
            val sysDark = isSystemInDarkTheme()
            val dark = debugOptions.darkOverride ?: when (appInstance.assembly.settings.appearance) {
                "dark" -> true
                "light" -> false
                else -> sysDark
            }
            LaunchedEffect(dark) {
                val style = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            }
            val labPlate = debugOptions.glassLabPlate
            if (BuildConfig.DEBUG && labPlate != null) {
                dev.agentsanywhere.v3.debug.GlassLabScreen(
                    plate = labPlate,
                    dark = dark,
                    frost = debugOptions.glassFrost ?: appInstance.glass.frost,
                )
            } else {
                Root(
                    app = appInstance,
                    darkOverride = debugOptions.darkOverride,
                    isUnfoldedPosture = isUnfoldedPosture,
                    debugDemoScreen = debugOptions.demoScreen,
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        appInstance.glass.refreshAccessibility()
        val assembly = appInstance.assembly
        if (!assembly.workspace.debugDemoActive) {
            assembly.appUpdateCoordinator.resumePendingApkInstallIfPermitted(this)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        NativeLocale.applyAndroidLocales(newConfig.locales)
    }

    override fun onDestroy() {
        appInstance.webPool.attachActivity(null)
        super.onDestroy()
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val assembly = appInstance.assembly
        val parsedDebug = DebugLaunchOptions.parse(intent)
        if (
            parsedDebug.darkOverride != null ||
            parsedDebug.demoScreen != null ||
            parsedDebug.previewSyncPhase != null ||
            parsedDebug.glassLabPlate != null ||
            parsedDebug.glassFrost != null ||
            parsedDebug.debugUpdate != null
        ) {
            debugOptions = parsedDebug
            appInstance.glass.frostOverride = parsedDebug.glassFrost
            if (parsedDebug.demoScreen != null) {
                assembly.debugDemoSeeder.applyDebugDemoScreen(parsedDebug.demoScreen)
            }
            assembly.conversationRuntime.applyDebugSyncPhasePreview(parsedDebug.previewSyncPhase)
            if (parsedDebug.debugUpdate != null) {
                assembly.debugDemoSeeder.applyDebugUpdatePreview(
                    mode = parsedDebug.debugUpdate,
                    demoScreen = parsedDebug.demoScreen,
                )
            }
        }
        intent?.data?.let { uri ->
            assembly.navigation.handleDeepLink(
                uri = uri,
                onOpenLanPairing = { assembly.lanUiActions.openAddLanDeviceSheet(initialUri = it) },
                onOpenShareInvite = { token, origin ->
                    assembly.navigation.openShareInvite(token, origin, assembly.workspace.isSignedInCloud)
                },
            )
        }
        val alreadyEnqueued = intent?.getBooleanExtra(PushRuntimeBridge.EXTRA_ALREADY_ENQUEUED, false) == true
        if (!alreadyEnqueued) {
            AndroidJPushTokenProvider.parseIntent(intent)?.let { dest ->
                assembly.navigation.handlePushDestination(
                    dest = dest,
                    canEnterWorkspace = assembly.workspace.canEnterWorkspace,
                    onOpenConversation = assembly.navigation::openConversation,
                    onOpenDevice = { assembly.navigation.openDevice(it) },
                )
            }
        }
        // Clear consumed notification extras so Activity recreation doesn't re-open stale targets.
        intent?.removeExtra("aa_device_id")
        intent?.removeExtra("aa_session_id")
        intent?.removeExtra(PushRuntimeBridge.EXTRA_ALREADY_ENQUEUED)
    }
}
