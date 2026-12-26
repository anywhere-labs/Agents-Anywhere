package dev.agentsanywhere.v3.platform

import android.app.Application
import android.content.Context
import android.os.Build
import android.webkit.WebView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.WebViewCompat
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.HttpService
import dev.agentsanywhere.v3.core.services.LocalConfigDomain
import dev.agentsanywhere.v3.core.telemetry.LocalConfigTelemetryStore
import dev.agentsanywhere.v3.core.telemetry.RotatingAnonIdProvider
import dev.agentsanywhere.v3.core.telemetry.TELEMETRY_PREF_ENABLED
import dev.agentsanywhere.v3.core.telemetry.TelemetryReporter
import dev.agentsanywhere.v3.core.telemetry.TelemetryStore
import dev.agentsanywhere.v3.core.telemetry.classifyThrowableErrorCode
import dev.agentsanywhere.v3.core.telemetry.formatAndroidOsVersion
import dev.agentsanywhere.v3.core.telemetry.parseWebViewMajorVersion
import dev.agentsanywhere.v3.core.telemetry.resolveTelemetryChannel
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android runtime host for the Product Improvement Program (anonymous telemetry & diagnostics).
 *
 * Keeps Android Framework concerns (`WebViewCompat.getCurrentWebViewPackage`,
 * `smallestScreenWidthDp` / foldable posture, `BuildConfig.AA_APP_CHANNEL`) decoupled from
 * the UI shell and persists opt-in / monthly rotating `anon_id` via [LocalConfigDomain].
 */
class AndroidTelemetryHost(
    private val app: Application,
    private val serverUrlProvider: () -> String?,
    config: LocalConfigDomain,
    httpService: HttpService,
    clock: ClockService,
    ownerScope: Scope,
) {
    private val store: TelemetryStore = LocalConfigTelemetryStore(config)
    private val anonIds = RotatingAnonIdProvider(store)
    private val foldableObserved = AtomicBoolean(false)

    @Volatile
    private var cachedWebViewMajor: Int? = null

    /** Local Android app-level Product Improvement Program switch (`aa_telemetry_enabled`, default `true`). */
    var enabled by mutableStateOf(store.getBoolean(TELEMETRY_PREF_ENABLED, true))
        private set

    val reporter: TelemetryReporter = TelemetryReporter(
        isEnabledProvider = { enabled },
        serverUrlProvider = serverUrlProvider,
        anonIdProvider = { nowMs -> anonIds.getOrRotate(nowMs) },
        httpService = httpService,
        clock = clock,
        ownerScope = ownerScope,
        channelProvider = {
            val activeChannel = AppChannelConfig.current.channel.ifBlank { BuildConfig.AA_APP_CHANNEL }
            resolveTelemetryChannel(channel = activeChannel, appVersion = BuildConfig.VERSION_NAME)
        },
        platform = "android",
        appVersionProvider = { BuildConfig.VERSION_NAME },
        osVersionProvider = { formatAndroidOsVersion(Build.VERSION.RELEASE) },
        webviewMajorProvider = { detectWebViewMajorCached() },
        formFactorProvider = { detectFormFactor() },
        envProvider = { System.getenv() },
    )

    fun start() {
        reporter.start()
        reporter.recordClientActive()
    }

    fun onForeground() {
        reporter.recordClientActive()
    }

    fun onBackground() {
        reporter.flushAsync()
    }

    /** Called by [MainActivity] whenever `WindowInfoTracker` reports a `FoldingFeature`. */
    fun onFoldableFeatureDetected() {
        foldableObserved.set(true)
    }

    /** Persists the Android app-level opt-in toggle and clears any queued events immediately on opt-out. */
    fun updateEnabled(next: Boolean) {
        enabled = next
        store.putBoolean(TELEMETRY_PREF_ENABLED, next)
        if (!next) {
            reporter.clearBuffer()
        } else {
            reporter.recordClientActive()
        }
    }

    fun recordFeatureUsed(feature: String) {
        reporter.recordFeatureUsed(feature)
    }

    fun recordConnectionResult(
        connection: String,
        outcome: String,
        latencyMs: Long,
        error: Throwable? = null,
    ) {
        reporter.recordConnectionResult(
            connection = connection,
            outcome = outcome,
            latencyMs = latencyMs,
            errorCode = if (outcome == "error") classifyThrowableErrorCode(error) else null,
        )
    }

    fun recordClientError(module: String, errorCode: String) {
        reporter.recordClientError(module = module, errorCode = errorCode)
    }

    fun recordClientError(module: String, error: Throwable) {
        reporter.recordClientError(module = module, errorCode = classifyThrowableErrorCode(error))
    }

    suspend fun flushNow(): Boolean = reporter.flushNow()

    private fun detectWebViewMajorCached(): Int? {
        cachedWebViewMajor?.let { return it }
        val resolved = detectAndroidWebViewMajorVersion(app)
        if (resolved != null) {
            cachedWebViewMajor = resolved
        }
        return resolved
    }

    private fun detectFormFactor(): String = resolveAndroidFormFactor(
        isFoldable = foldableObserved.get(),
        smallestScreenWidthDp = runCatching { app.resources.configuration.smallestScreenWidthDp }.getOrDefault(0),
    )

    companion object {
        /**
         * Detects the live Android System WebView major milestone (e.g. `133`, `144`) via
         * `WebViewCompat.getCurrentWebViewPackage` with API 26+ `WebView.getCurrentWebViewPackage`
         * fallback. Never throws and never initializes the Chromium renderer process.
         */
        fun detectAndroidWebViewMajorVersion(context: Context): Int? {
            val versionName = runCatching {
                WebViewCompat.getCurrentWebViewPackage(context)?.versionName
            }.getOrNull()
                ?: runCatching {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        WebView.getCurrentWebViewPackage()?.versionName
                    } else {
                        null
                    }
                }.getOrNull()
            return parseWebViewMajorVersion(versionName)
        }

        fun resolveAndroidFormFactor(isFoldable: Boolean, smallestScreenWidthDp: Int): String = when {
            isFoldable -> "foldable"
            smallestScreenWidthDp >= 600 -> "tablet"
            smallestScreenWidthDp > 0 -> "phone"
            else -> "unknown"
        }
    }
}
