package dev.agentsanywhere.v3

import android.content.Intent

/**
 * Debug-only launch hooks parsed from `MainActivity` intent extras for headless emulator visual
 * verification (mirrors `ios-v3/AgentsAnywhere/App/DebugLaunch.swift`).
 *
 * Examples:
 * - `adb shell am start -n dev.agentsanywhere.v3/.MainActivity --ez dark true --es demo_screen signin`
 * - `--es demo_screen qr | qr_confirm | drawer | chat | approval | queue | todo | device_settings_hidden | settings`
 * - `--es debug_update available | downloading | verifying | ready | store`
 */
data class DebugLaunchOptions(
    val darkOverride: Boolean? = null,
    val demoScreen: String? = null,
    val previewSyncPhase: String? = null,
    val glassLabPlate: String? = null,
    val glassFrost: Float? = null,
    val debugUpdate: String? = null,
) {
    companion object {
        fun parse(intent: Intent?): DebugLaunchOptions {
            if (!BuildConfig.DEBUG || intent == null) return DebugLaunchOptions()
            val dark = if (intent.hasExtra("dark")) intent.getBooleanExtra("dark", false) else null
            val demo = intent.getStringExtra("demo_screen")?.trim()?.takeIf { it.isNotEmpty() }
            val syncPhase = intent.getStringExtra("preview_sync_phase")?.trim()?.takeIf { it.isNotEmpty() }
            val glassLab = intent.getStringExtra("glass_lab")?.trim()?.takeIf { it.isNotEmpty() }
            val glassFrost = if (intent.hasExtra("glass_frost")) {
                intent.getFloatExtra("glass_frost", Float.NaN).takeIf { it.isFinite() }?.coerceIn(0f, 1f)
            } else {
                null
            }
            val debugUpdate = intent.getStringExtra("debug_update")?.trim()?.takeIf { it.isNotEmpty() }
            return DebugLaunchOptions(
                darkOverride = dark,
                demoScreen = demo,
                previewSyncPhase = syncPhase,
                glassLabPlate = glassLab,
                glassFrost = glassFrost,
                debugUpdate = debugUpdate,
            )
        }
    }
}
