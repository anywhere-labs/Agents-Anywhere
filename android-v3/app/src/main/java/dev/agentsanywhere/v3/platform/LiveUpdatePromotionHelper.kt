package dev.agentsanywhere.v3.platform

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings

/**
 * Status and settings deep link for Android 16 promoted Live Updates (`POST_PROMOTED_NOTIFICATIONS`).
 *
 * Promotion puts the ongoing task notification into the status-bar chip on Android 16 and into
 * ColorOS 16 Fluid Cloud (流体云). Some systems (e.g. ColorOS 16) leave it off by default and only let
 * the user turn it on under the app's notification settings (「实时更新」), so the app can only
 * report the state and open that page.
 */
object LiveUpdatePromotionHelper {
    /** `false` only on Android 16+ when the user or system has not allowed promoted notifications. */
    fun canPromote(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.BAKLAVA) return true
        val nm = context.getSystemService(NotificationManager::class.java) ?: return true
        return runCatching { nm.canPostPromotedNotifications() }.getOrDefault(true)
    }

    /** Whether this Android version supports promoted Live Updates at all. */
    val isSupported: Boolean get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA

    /**
     * Opens the per-app promotion setting, falling back to the app notification settings and then
     * the app details page.
     */
    fun openSettings(context: Context): Boolean {
        val pkg = context.packageName
        val candidates = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
                add(Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
            }
            add(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
            add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(Uri.fromParts("package", pkg, null)))
        }
        return candidates.any { intent ->
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(intent); true }.getOrDefault(false)
        }
    }
}
