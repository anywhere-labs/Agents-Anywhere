package dev.agentsanywhere.v3.platform

import android.content.SharedPreferences
import dev.anywherelabs.uikit.GlassConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies that moving `aa.glass` SharedPreferences storage out of `:ui-kit` into `:app`
 * preserves all pre-existing preference keys, defaults, and upgrade round-trips identically.
 */
class AAGlassConfigStoreTest {
    @Test
    fun `fresh preferences load defaults with sheet glass disabled`() {
        val prefs = FakeSharedPreferences()
        val loaded = AAGlassConfigStore(prefs).load()
        assertEquals("aa.glass", AAGlassConfigStore.PREFS_NAME)
        assertTrue(loaded.enabled)
        assertFalse(loaded.ignorePowerSaver)
        assertEquals(0.5f, loaded.frost, 1e-5f)
        assertFalse(loaded.sheetGlass)
        assertTrue(loaded.softEdge)
        assertTrue(loaded.overscrollBounce)
    }

    @Test
    fun `legacy upgrade migrates unmigrated sheet glass true to false once while preserving other settings`() {
        val prefs = FakeSharedPreferences(
            mutableMapOf(
                "enabled" to true,
                "ignorePowerSaver" to true,
                "frost" to 0.78f,
                "sheetGlass" to true,
                "softEdge" to false,
            ),
        )
        val store = AAGlassConfigStore(prefs)
        val loaded = store.load()
        assertTrue(loaded.enabled)
        assertTrue(loaded.ignorePowerSaver)
        assertEquals(0.78f, loaded.frost, 1e-5f)
        assertFalse(loaded.sheetGlass)
        assertFalse(loaded.softEdge)
        assertTrue(loaded.overscrollBounce)
        assertEquals(false, prefs.data[AAGlassConfigStore.KEY_SHEET_GLASS])
        assertEquals(true, prefs.data[AAGlassConfigStore.KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED])

        // Re-enabling manually after migration persists across subsequent loads.
        store.save(loaded.copy(sheetGlass = true))
        assertTrue(store.load().sheetGlass)
    }

    @Test
    fun `existing aa glass values with migration marker preserve explicit opt-in`() {
        val prefs = FakeSharedPreferences(
            mutableMapOf(
                "enabled" to false,
                "ignorePowerSaver" to true,
                "frost" to 0.78f,
                "sheetGlass" to true,
                "sheetGlassDefaultOffV1" to true,
                "softEdge" to false,
            ),
        )
        val loaded = AAGlassConfigStore(prefs).load()
        assertFalse(loaded.enabled)
        assertTrue(loaded.ignorePowerSaver)
        assertEquals(0.78f, loaded.frost, 1e-5f)
        assertTrue(loaded.sheetGlass)
        assertFalse(loaded.softEdge)
        assertTrue(loaded.overscrollBounce)
    }

    @Test
    fun `corrupt or out of range frost is safely normalized`() {
        val nanPrefs = FakeSharedPreferences(mutableMapOf("frost" to Float.NaN))
        assertEquals(GlassConfig.DEFAULT_FROST, AAGlassConfigStore(nanPrefs).load().frost, 1e-5f)

        val highPrefs = FakeSharedPreferences(mutableMapOf("frost" to 2.5f))
        assertEquals(1.0f, AAGlassConfigStore(highPrefs).load().frost, 1e-5f)

        val lowPrefs = FakeSharedPreferences(mutableMapOf("frost" to -0.4f))
        assertEquals(0.0f, AAGlassConfigStore(lowPrefs).load().frost, 1e-5f)
    }

    @Test
    fun `save writes exact legacy keys plus migration marker and round trips cleanly`() {
        val prefs = FakeSharedPreferences()
        val store = AAGlassConfigStore(prefs)
        val updated = GlassConfig(
            enabled = true,
            ignorePowerSaver = true,
            frost = 0.25f,
            sheetGlass = true,
            softEdge = true,
            overscrollBounce = false,
        )
        store.save(updated)

        assertEquals(true, prefs.data["enabled"])
        assertEquals(true, prefs.data["ignorePowerSaver"])
        assertEquals(0.25f, prefs.data["frost"] as Float, 1e-5f)
        assertEquals(true, prefs.data["sheetGlass"])
        assertEquals(true, prefs.data[AAGlassConfigStore.KEY_SHEET_GLASS_DEFAULT_OFF_MIGRATED])
        assertEquals(true, prefs.data["softEdge"])
        assertEquals(false, prefs.data["overscrollBounce"])
        assertEquals(updated, store.load())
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
