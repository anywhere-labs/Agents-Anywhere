package dev.anywherelabs.uikit

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.PowerManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import kotlin.math.abs

/**
 * Effective Liquid Glass rendering mode read by glass surfaces via [LocalGlassMode]:
 * - [Blur]: real-time optical refraction + hardware Gaussian blur (Android 12+).
 * - [Off]: opaque solid surfaces + calibrated highlight stroke + drop shadow, zero backdrop recording.
 */
enum class GlassMode { Blur, Off }

/**
 * Persistence-agnostic snapshot of user-configurable Liquid Glass preferences.
 * Host apps supply their own [GlassConfigStore] (e.g. SharedPreferences or DataStore) so `:ui-kit`
 * stays decoupled from application storage filenames and key schemas.
 */
@Immutable
data class GlassConfig(
    val enabled: Boolean = true,
    val ignorePowerSaver: Boolean = false,
    val frost: Float = DEFAULT_FROST,
    val sheetGlass: Boolean = false,
    val softEdge: Boolean = true,
    val overscrollBounce: Boolean = true,
) {
    fun normalized(): GlassConfig = copy(
        frost = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: DEFAULT_FROST,
    )

    companion object {
        const val DEFAULT_FROST: Float = 0.5f
    }
}

/** Storage adapter injected by host applications to persist [GlassConfig]. */
interface GlassConfigStore {
    fun load(): GlassConfig
    fun save(config: GlassConfig)
}

/** Default ephemeral [GlassConfigStore] for standalone samples, previews, and tests. */
class InMemoryGlassConfigStore(initial: GlassConfig = GlassConfig()) : GlassConfigStore {
    private var current: GlassConfig = initial.normalized()
    override fun load(): GlassConfig = current
    override fun save(config: GlassConfig) {
        current = config.normalized()
    }
}

/**
 * Runtime Liquid Glass state holder combining host-persisted [GlassConfig], API level,
 * system power-saver status, and accessibility contrast / reduced-motion overrides.
 */
class GlassSettings(
    private val context: Context,
    private val store: GlassConfigStore = InMemoryGlassConfigStore(),
) {
    private val power: PowerManager? = context.getSystemService(PowerManager::class.java)
    private val initial: GlassConfig = store.load().normalized()

    /** Below Android 12 there is no RenderEffect blur pipeline. */
    val supported: Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

    var enabled by mutableStateOf(initial.enabled); private set
    var ignorePowerSaver by mutableStateOf(initial.ignorePowerSaver); private set

    /**
     * Liquid Glass tint/opacity level in `0..1`, aligned with iOS 27 `UIViewGlassGetTintAmount`:
     * - `0.0`: Clear (lowest blur & veil, crisp edge refraction)
     * - `0.5`: Default (standard Liquid Glass balance)
     * - `1.0`: Tinted (strongest blur & highest opacity veil for maximum contrast)
     */
    private var frostSaved by mutableFloatStateOf(initial.frost)
    var frostOverride by mutableStateOf<Float?>(null)
    val frost: Float get() = frostOverride ?: frostSaved
    val isDefaultFrost: Boolean get() = abs(frost - DEFAULT_FROST) < 0.015f

    /** Localized frost stop label using [strings] (defaults to [UIKitDefaultStrings]). */
    fun frostDescription(
        value: Float = frost,
        strings: UIKitStrings = UIKitDefaultStrings,
    ): String = when {
        value < 0.12f -> strings.frostClear
        value < 0.45f -> strings.frostMoreClear
        value <= 0.55f -> strings.frostDefault
        value < 0.88f -> strings.frostMoreTinted
        else -> strings.frostTinted
    }

    /** Whether floating modal sheets/menus also sample live root backdrop blur. */
    private var sheetGlassSaved by mutableStateOf(initial.sheetGlass)
    var sheetGlassOverride by mutableStateOf<Boolean?>(null)
    val sheetGlass: Boolean get() = sheetGlassOverride ?: sheetGlassSaved

    /** Progressive soft-edge blur & cosine fade for [TopEdge] / [BottomEdge]. */
    private var softEdgeSaved by mutableStateOf(initial.softEdge)
    var softEdgeOverride by mutableStateOf<Boolean?>(null)
    val softEdge: Boolean get() = softEdgeOverride ?: softEdgeSaved

    /** Opt-in iOS-style rubber-band overscroll resistance for Compose scroll containers. */
    private var overscrollBounceSaved by mutableStateOf(initial.overscrollBounce)
    var overscrollBounceOverride by mutableStateOf<Boolean?>(null)
    val overscrollBounce: Boolean get() = overscrollBounceOverride ?: overscrollBounceSaved

    var powerSave by mutableStateOf(power?.isPowerSaveMode == true); private set

    /** Optional runtime override (`"blur"` / `"tint"` / `"off"`), e.g. from debug launch extras. */
    var debugOverride by mutableStateOf<String?>(null)

    init {
        runCatching {
            ContextCompat.registerReceiver(
                context,
                object : BroadcastReceiver() {
                    override fun onReceive(c: Context, intent: Intent) {
                        powerSave = power?.isPowerSaveMode == true
                    }
                },
                IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        }
    }

    /** System high-contrast (Android 14+) or reduced-motion: fall back to solid high-contrast surfaces. */
    var accessibilitySolid by mutableStateOf(false); private set

    fun refreshAccessibility() {
        val contrast = if (Build.VERSION.SDK_INT >= 34) {
            context.getSystemService(android.app.UiModeManager::class.java)?.contrast ?: 0f
        } else {
            0f
        }
        val animations = android.provider.Settings.Global.getFloat(
            context.contentResolver,
            android.provider.Settings.Global.ANIMATOR_DURATION_SCALE,
            1f,
        )
        accessibilitySolid = contrast > 0f || animations == 0f
    }

    val pausedForPowerSaver: Boolean get() = supported && enabled && powerSave && !ignorePowerSaver

    val mode: GlassMode
        get() {
            when (debugOverride) {
                "tint", "off" -> return GlassMode.Off
                "blur" -> return if (supported) GlassMode.Blur else GlassMode.Off
            }
            return if (!supported || !enabled || pausedForPowerSaver || accessibilitySolid) GlassMode.Off else GlassMode.Blur
        }

    fun snapshot(): GlassConfig = GlassConfig(
        enabled = enabled,
        ignorePowerSaver = ignorePowerSaver,
        frost = frostSaved,
        sheetGlass = sheetGlassSaved,
        softEdge = softEdgeSaved,
        overscrollBounce = overscrollBounceSaved,
    )

    private fun persist() {
        store.save(snapshot())
    }

    fun updateEnabled(value: Boolean) {
        debugOverride = null
        enabled = value
        persist()
    }

    fun updateSheetGlass(value: Boolean) {
        sheetGlassOverride = null
        sheetGlassSaved = value
        persist()
    }

    fun updateSoftEdge(value: Boolean) {
        softEdgeOverride = null
        softEdgeSaved = value
        persist()
    }

    fun updateOverscrollBounce(value: Boolean) {
        overscrollBounceOverride = null
        overscrollBounceSaved = value
        persist()
    }

    fun updateFrost(value: Float) {
        if (!value.isFinite()) return
        frostOverride = null
        frostSaved = value.coerceIn(0f, 1f)
        persist()
    }

    fun resetFrost() = updateFrost(DEFAULT_FROST)

    fun updateIgnorePowerSaver(value: Boolean) {
        ignorePowerSaver = value
        persist()
    }

    companion object {
        const val DEFAULT_FROST: Float = GlassConfig.DEFAULT_FROST
    }
}

/** Composable convenience resolving [GlassSettings.frostDescription] with [LocalUIKitStrings]. */
@Composable
fun GlassSettings.localizedFrostDescription(value: Float = frost): String =
    frostDescription(value = value, strings = LocalUIKitStrings.current)
