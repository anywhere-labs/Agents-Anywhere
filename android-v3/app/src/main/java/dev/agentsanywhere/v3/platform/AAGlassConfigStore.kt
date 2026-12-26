package dev.agentsanywhere.v3.platform

import android.content.Context
import android.content.SharedPreferences
import dev.anywherelabs.uikit.GlassConfig
import dev.anywherelabs.uikit.GlassConfigStore

/**
 * Agents Anywhere persistence adapter for `:ui-kit`'s [GlassConfig].
 * Keeps the legacy SharedPreferences filename (`aa.glass`) and key names verbatim so existing users
 * upgrading from prior v3 releases retain their Liquid Glass settings, with a one-time migration
 * turning off legacy `sheetGlass` (alerts/menus root backdrop blur) so default-off also applies to
 * upgrades where prior `save()` persisted the old `true` default alongside unrelated settings.
 */
class AAGlassConfigStore internal constructor(
    private val prefs: SharedPreferences,
) : GlassConfigStore {
    constructor(context: Context) : this(
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
    )

    override fun load(): GlassConfig {
        val migrated = prefs.getBoolean(KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED, false)
        val sheetGlass = if (!migrated && prefs.contains(KEY_SHEET_GLASS)) {
            // Prior releases persisted `sheetGlass = true` whenever any sibling glass/bounce
            // toggle was saved. Reset once on upgrade; manual re-enables set the migration flag.
            prefs.edit()
                .putBoolean(KEY_SHEET_GLASS, DEFAULT_SHEET_GLASS)
                .putBoolean(KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED, true)
                .apply()
            DEFAULT_SHEET_GLASS
        } else {
            prefs.getBoolean(KEY_SHEET_GLASS, DEFAULT_SHEET_GLASS)
        }
        return GlassConfig(
            enabled = prefs.getBoolean(KEY_ENABLED, DEFAULT_ENABLED),
            ignorePowerSaver = prefs.getBoolean(KEY_IGNORE_POWER_SAVER, DEFAULT_IGNORE_POWER_SAVER),
            frost = prefs.getFloat(KEY_FROST, GlassConfig.DEFAULT_FROST),
            sheetGlass = sheetGlass,
            softEdge = prefs.getBoolean(KEY_SOFT_EDGE, DEFAULT_SOFT_EDGE),
            overscrollBounce = prefs.getBoolean(KEY_OVERSCROLL_BOUNCE, DEFAULT_OVERSCROLL_BOUNCE),
        ).normalized()
    }

    override fun save(config: GlassConfig) {
        val normalized = config.normalized()
        prefs.edit()
            .putBoolean(KEY_ENABLED, normalized.enabled)
            .putBoolean(KEY_IGNORE_POWER_SAVER, normalized.ignorePowerSaver)
            .putFloat(KEY_FROST, normalized.frost)
            .putBoolean(KEY_SHEET_GLASS, normalized.sheetGlass)
            .putBoolean(KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED, true)
            .putBoolean(KEY_SOFT_EDGE, normalized.softEdge)
            .putBoolean(KEY_OVERSCROLL_BOUNCE, normalized.overscrollBounce)
            .apply()
    }

    companion object {
        const val PREFS_NAME = "aa.glass"
        const val KEY_ENABLED = "enabled"
        const val KEY_IGNORE_POWER_SAVER = "ignorePowerSaver"
        const val KEY_FROST = "frost"
        const val KEY_SHEET_GLASS = "sheetGlass"
        const val KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED = "sheetGlassDefaultOffV1"
        const val KEY_SOFT_EDGE = "softEdge"
        const val KEY_OVERSCROLL_BOUNCE = "overscrollBounce"

        const val DEFAULT_ENABLED = true
        const val DEFAULT_IGNORE_POWER_SAVER = false
        const val DEFAULT_SHEET_GLASS = false
        const val DEFAULT_SOFT_EDGE = true
        const val DEFAULT_OVERSCROLL_BOUNCE = true
    }
}
