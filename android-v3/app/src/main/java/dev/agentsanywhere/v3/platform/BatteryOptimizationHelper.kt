package dev.agentsanywhere.v3.platform

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

/**
 * Play-Store-compliant battery optimization status & system settings helper.
 *
 * Deliberately does NOT declare or invoke `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` (restricted on
 * Google Play). Instead inspects [PowerManager.isIgnoringBatteryOptimizations] and directs users
 * to the standard system battery settings / app info page where they can opt into Unrestricted mode.
 */
object BatteryOptimizationHelper {
    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return runCatching { pm.isIgnoringBatteryOptimizations(context.packageName) }.getOrDefault(false)
    }

    /**
     * Opens the system battery settings for this app. Prefers the app details page (where Pixel,
     * HyperOS, HarmonyOS, ColorOS, and OriginOS all expose per-app battery / Unrestricted controls),
     * with fallback to the global battery optimization list.
     */
    fun openBatterySettings(context: Context): Boolean {
        val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val startedDetails = runCatching { context.startActivity(appDetails); true }.getOrDefault(false)
        if (startedDetails) return true

        val batteryList = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching { context.startActivity(batteryList); true }.getOrDefault(false)
    }
}
