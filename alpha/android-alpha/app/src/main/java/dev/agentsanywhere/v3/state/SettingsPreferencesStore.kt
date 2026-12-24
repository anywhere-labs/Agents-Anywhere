package dev.agentsanywhere.v3.state

import android.content.SharedPreferences
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Owns persistent UI/display/behavior preferences, collaborator local device color overrides,
 * onboarding/privacy consent flags, and account-scoped settings REST queries.
 */
@Stable
class SettingsPreferencesStore(
    private val prefs: SharedPreferences,
    private val auth: AuthSession,
    private val host: Host,
) {
    interface Host {
        fun currentAccountScopeKey(): String
        fun onBroadcastChromePrefs(payload: Map<String, JsonElement>)
        fun onBackgroundKeepAliveChanged(enabled: Boolean)
        fun onPrivacyConsented()
        fun onClearOfflineCache()
        fun onSharedDeviceColorsChanged()
        fun showToast(message: String, tone: String = "default")
    }

    var sortMode by mutableStateOf(prefs.getString("sort_mode", "recent") ?: "recent")
    var appearance by mutableStateOf(prefs.getString("appearance", "system") ?: "system")
    var chatFontSize by mutableStateOf(prefs.getString("chat_font_size", "standard") ?: "standard")
    var chatDetail by mutableStateOf(prefs.getString("chat_detail", "normal") ?: "normal")
    /** Independent step detail level for Subagent tabs inside the workspace panel (defaults to `verbose`, matching Web/iOS PR #1118). */
    var subagentDetail by mutableStateOf(prefs.getString("subagent_detail", "verbose") ?: "verbose")
    var composerPlacement by mutableStateOf(prefs.getString("composer_placement", "auto") ?: "auto")
    var sendWhileRunning by mutableStateOf(prefs.getString("send_while_running", "queue") ?: "queue")
    var panelSheetPrefersLarge by mutableStateOf(prefs.getBoolean("panel_sheet_prefers_large", false))
    var backgroundKeepAliveEnabled by mutableStateOf(prefs.getBoolean("background_keep_alive", true))
        private set
    var privacyConsented by mutableStateOf(prefs.getBoolean("privacy_consented", false))
    var onboardingCompleted by mutableStateOf(prefs.getBoolean("onboarding_v3_seen", false))
        private set
    var sharedDeviceColors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    val chatFontScaleMultiplier: Float
        get() = when (chatFontSize) {
            "small" -> 0.88f
            "large" -> 1.12f
            "extraLarge", "xl" -> 1.24f
            "huge" -> 1.38f
            else -> 1.0f
        }

    fun chromePrefsPayload(): Map<String, JsonElement> = mapOf(
        "detail" to JsonPrimitive(chatDetail),
        "subagent_detail" to JsonPrimitive(subagentDetail),
        "send_while_running" to JsonPrimitive(sendWhileRunning),
    )

    fun broadcastChromePrefs() {
        host.onBroadcastChromePrefs(chromePrefsPayload())
    }

    fun updateSortMode(mode: String) {
        sortMode = mode
        prefs.edit().putString("sort_mode", mode).apply()
    }

    fun updateAppearance(mode: String) {
        appearance = mode
        prefs.edit().putString("appearance", mode).apply()
    }

    fun updateChatFontSize(value: String) {
        chatFontSize = value
        prefs.edit().putString("chat_font_size", value).apply()
    }

    fun updateChatDetail(value: String) {
        chatDetail = value
        prefs.edit().putString("chat_detail", value).apply()
        broadcastChromePrefs()
    }

    fun updateSubagentDetail(value: String) {
        subagentDetail = value
        prefs.edit().putString("subagent_detail", value).apply()
        broadcastChromePrefs()
    }

    fun updateComposerPlacement(mode: String) {
        composerPlacement = mode
        prefs.edit().putString("composer_placement", mode).apply()
    }

    fun updateSendWhileRunning(mode: String) {
        sendWhileRunning = mode
        prefs.edit().putString("send_while_running", mode).apply()
        broadcastChromePrefs()
    }

    fun updatePanelSheetPrefersLarge(large: Boolean) {
        if (panelSheetPrefersLarge == large) return
        panelSheetPrefersLarge = large
        prefs.edit().putBoolean("panel_sheet_prefers_large", large).apply()
    }

    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) {
        backgroundKeepAliveEnabled = enabled
        prefs.edit().putBoolean("background_keep_alive", enabled).apply()
        host.onBackgroundKeepAliveChanged(enabled)
    }

    fun completeOnboarding() {
        if (onboardingCompleted) return
        onboardingCompleted = true
        prefs.edit().putBoolean("onboarding_v3_seen", true).apply()
    }

    fun grantPrivacyConsent() {
        privacyConsented = true
        prefs.edit().putBoolean("privacy_consented", true).apply()
        host.onPrivacyConsented()
    }

    fun clearOfflineCache() {
        host.onClearOfflineCache()
        host.showToast("离线缓存已清空")
    }

    // ── Collaborator local shared-device color overrides ──

    fun loadSharedDeviceColorsForAccount(scopeKey: String) {
        sharedDeviceColors = loadSharedDeviceColors(scopeKey)
    }

    fun clearSharedDeviceColors() {
        sharedDeviceColors = emptyMap()
    }

    fun removeSharedDeviceColor(deviceId: String) {
        if (deviceId !in sharedDeviceColors) return
        val next = sharedDeviceColors - deviceId
        sharedDeviceColors = next
        persistSharedDeviceColors(host.currentAccountScopeKey(), next)
    }

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) {
        val normalized = DeviceSync.normalizeDeviceColor(color)
        val next = if (normalized == null) {
            sharedDeviceColors - deviceId
        } else {
            sharedDeviceColors + (deviceId to normalized)
        }
        sharedDeviceColors = next
        persistSharedDeviceColors(host.currentAccountScopeKey(), next)
        host.onSharedDeviceColorsChanged()
    }

    private fun sharedColorsPrefsKey(scopeKey: String): String = "shared_device_colors_${scopeKey.hashCode()}"

    private fun loadSharedDeviceColors(scopeKey: String): Map<String, String> {
        val raw = prefs.getString(sharedColorsPrefsKey(scopeKey), null) ?: return emptyMap()
        return runCatching {
            val obj = AAJson.parseToJsonElement(raw) as? JsonObject ?: return emptyMap()
            buildMap<String, String> {
                for ((k, v) in obj) {
                    val col = DeviceSync.normalizeDeviceColor((v as? JsonPrimitive)?.content)
                    if (col != null) put(k, col)
                }
            }
        }.getOrDefault(emptyMap())
    }

    private fun persistSharedDeviceColors(scopeKey: String, map: Map<String, String>) {
        val encoded = buildJsonObject {
            for ((k, v) in map) put(k, v)
        }.toString()
        prefs.edit().putString(sharedColorsPrefsKey(scopeKey), encoded).apply()
    }

    // ── Account-scoped Settings REST Queries ──

    suspend fun fetchDriveQuota(): DriveQuotaResponse {
        val client = auth.httpClient()
        return try {
            client.driveQuota(auth.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.driveQuota(auth.validAccessToken(true))
        }
    }

    suspend fun listMcpGrants(): List<McpGrantItem> {
        val client = auth.httpClient()
        return try {
            client.listMcpGrants(auth.validAccessToken(false))
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.listMcpGrants(auth.validAccessToken(true))
        }
    }

    suspend fun revokeMcpGrant(grantId: String) {
        val client = auth.httpClient()
        try {
            client.revokeMcpGrant(auth.validAccessToken(false), grantId)
        } catch (err: ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.revokeMcpGrant(auth.validAccessToken(true), grantId)
        }
    }
}
