package dev.agentsanywhere.v3.state

import android.content.SharedPreferences
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for [SettingsPreferencesStore]: verifies preference persistence, chrome prefs
 * broadcasting, font scale multipliers, and per-account collaborator shared-device color storage.
 */
class SettingsPreferencesStoreTest {

    private class Harness(
        val prefs: FakeSharedPreferences = FakeSharedPreferences(),
    ) {
        var accountScope: String = "acct-1"
        val broadcasts = mutableListOf<Map<String, JsonElement>>()
        val keepAliveEvents = mutableListOf<Boolean>()
        var privacyConsentCallbacks = 0
        var clearCacheCallbacks = 0
        var sharedColorChangeCallbacks = 0
        val toasts = mutableListOf<Pair<String, String>>()

        val store = SettingsPreferencesStore(
            prefs = prefs,
            auth = AuthSession(InMemorySecureStore()),
            host = object : SettingsPreferencesStore.Host {
                override fun currentAccountScopeKey(): String = accountScope
                override fun onBroadcastChromePrefs(payload: Map<String, JsonElement>) {
                    broadcasts.add(payload)
                }
                override fun onBackgroundKeepAliveChanged(enabled: Boolean) {
                    keepAliveEvents.add(enabled)
                }
                override fun onPrivacyConsented() {
                    privacyConsentCallbacks += 1
                }
                override fun onClearOfflineCache() {
                    clearCacheCallbacks += 1
                }
                override fun onSharedDeviceColorsChanged() {
                    sharedColorChangeCallbacks += 1
                }
                override fun showToast(message: String, tone: String) {
                    toasts.add(message to tone)
                }
            },
        )
    }

    @Test
    fun preferenceUpdatesPersistAndBroadcastChromePrefs() {
        val h = Harness()

        assertEquals("recent", h.store.sortMode)
        assertEquals("system", h.store.appearance)
        assertEquals("standard", h.store.chatFontSize)
        assertEquals(1.0f, h.store.chatFontScaleMultiplier, 1e-5f)
        assertEquals("normal", h.store.chatDetail)
        assertEquals("verbose", h.store.subagentDetail)
        assertEquals("queue", h.store.sendWhileRunning)

        h.store.updateSortMode("name")
        h.store.updateAppearance("dark")
        h.store.updateChatFontSize("extraLarge")
        assertEquals(1.24f, h.store.chatFontScaleMultiplier, 1e-5f)

        h.store.updateChatDetail("compact")
        h.store.updateSubagentDetail("minimal")
        h.store.updateSendWhileRunning("steer")
        h.store.updateComposerPlacement("bottom")
        h.store.updatePanelSheetPrefersLarge(true)
        h.store.updateBackgroundKeepAliveEnabled(false)
        h.store.completeOnboarding()
        h.store.grantPrivacyConsent()
        h.store.clearOfflineCache()

        assertEquals(3, h.broadcasts.size)
        assertEquals(
            mapOf(
                "detail" to JsonPrimitive("compact"),
                "subagent_detail" to JsonPrimitive("minimal"),
                "send_while_running" to JsonPrimitive("steer"),
            ),
            h.broadcasts.last(),
        )
        assertEquals(listOf(false), h.keepAliveEvents)
        assertEquals(1, h.privacyConsentCallbacks)
        assertEquals(1, h.clearCacheCallbacks)
        assertTrue(h.store.onboardingCompleted)
        assertTrue(h.store.privacyConsented)
        assertEquals(1, h.toasts.size)

        // Fresh store hydrated from the same SharedPreferences sees persisted values.
        val reloaded = Harness(h.prefs).store
        assertEquals("name", reloaded.sortMode)
        assertEquals("dark", reloaded.appearance)
        assertEquals("extraLarge", reloaded.chatFontSize)
        assertEquals("compact", reloaded.chatDetail)
        assertEquals("minimal", reloaded.subagentDetail)
        assertEquals("steer", reloaded.sendWhileRunning)
        assertEquals("bottom", reloaded.composerPlacement)
        assertTrue(reloaded.panelSheetPrefersLarge)
        assertFalse(reloaded.backgroundKeepAliveEnabled)
        assertTrue(reloaded.onboardingCompleted)
        assertTrue(reloaded.privacyConsented)
    }

    @Test
    fun sharedDeviceColorsAreIsolatedPerAccountAndNormalized() {
        val h = Harness()

        h.store.setLocalSharedDeviceColor("dev-shared-1", "  VIOLET ")
        assertEquals("violet", h.store.sharedDeviceColors["dev-shared-1"])
        assertEquals(1, h.sharedColorChangeCallbacks)

        // Switch account -> empty until loaded for acct-2.
        h.accountScope = "acct-2"
        h.store.loadSharedDeviceColorsForAccount("acct-2")
        assertTrue(h.store.sharedDeviceColors.isEmpty())

        // Switch back to acct-1 -> persisted override restores.
        h.accountScope = "acct-1"
        h.store.loadSharedDeviceColorsForAccount("acct-1")
        assertEquals("violet", h.store.sharedDeviceColors["dev-shared-1"])

        // Setting null/blank clears the override and persists removal.
        h.store.setLocalSharedDeviceColor("dev-shared-1", "   ")
        assertNull(h.store.sharedDeviceColors["dev-shared-1"])
        h.store.loadSharedDeviceColorsForAccount("acct-1")
        assertTrue(h.store.sharedDeviceColors.isEmpty())
    }

    private class FakeSharedPreferences(
        val data: MutableMap<String, Any?> = mutableMapOf(),
    ) : SharedPreferences {
        override fun getAll(): MutableMap<String, *> = data
        override fun getString(key: String?, defValue: String?): String? = (data[key] as? String) ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? MutableSet<String>) ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (data[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun edit(): SharedPreferences.Editor = FakeEditor(data)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    }

    private class FakeEditor(
        private val target: MutableMap<String, Any?>,
    ) : SharedPreferences.Editor {
        private val staged = mutableMapOf<String, Any?>()
        private var clearRequested = false
        override fun putString(key: String?, value: String?) = apply { if (key != null) staged[key] = value }
        override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) staged[key] = values }
        override fun putInt(key: String?, value: Int) = apply { if (key != null) staged[key] = value }
        override fun putLong(key: String?, value: Long) = apply { if (key != null) staged[key] = value }
        override fun putFloat(key: String?, value: Float) = apply { if (key != null) staged[key] = value }
        override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) staged[key] = value }
        override fun remove(key: String?) = apply { if (key != null) staged[key] = null }
        override fun clear() = apply { clearRequested = true }
        override fun commit(): Boolean {
            apply()
            return true
        }
        override fun apply() {
            if (clearRequested) target.clear()
            for ((k, v) in staged) {
                if (v == null) target.remove(k) else target[k] = v
            }
        }
    }
}
