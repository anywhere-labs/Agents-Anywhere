package dev.agentsanywhere.v3.data

import android.content.SharedPreferences
import dev.agentsanywhere.v3.core.composer.ComposerDraftStore
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.config.ConfigScope
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.InMemoryKvStorage
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.telemetry.LocalConfigTelemetryStore
import dev.agentsanywhere.v3.core.telemetry.RotatingAnonIdProvider
import dev.agentsanywhere.v3.core.telemetry.TELEMETRY_PREF_ENABLED
import dev.agentsanywhere.v3.push.NotificationPrefsStore
import dev.agentsanywhere.v3.settings.AndroidConfigKeys
import dev.agentsanywhere.v3.settings.AndroidConfigMigrations
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import java.util.concurrent.ConcurrentHashMap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM tests covering:
 * 1. `SharedPreferencesKvStorage` mixed-type legacy reads (`Boolean`/`Long`/`Int`/`Float`/`String`/`Set<String>`)
 *    with zero `ClassCastException` and namespace isolation;
 * 2. `NotificationPrefsStore` cold-process parity with `LocalConfigService`;
 * 3. Android production `AndroidConfigMigrations.all()` + application-entry round-trip (write ->
 *    `InMemoryKvStorage` -> cold restore -> auto `chrome.prefs` broadcast -> account isolation).
 */
class SharedPreferencesKvStorageAndConfigTest {

    private class FakeSharedPreferences(
        initial: Map<String, Any?> = emptyMap(),
        sharedBacking: ConcurrentHashMap<String, Any>? = null,
        var failCommit: Boolean = false,
    ) : SharedPreferences {
        private val store = sharedBacking ?: ConcurrentHashMap<String, Any>()

        init {
            if (sharedBacking == null) {
                for ((k, v) in initial) if (v != null) store[k] = v
            }
        }

        override fun getAll(): MutableMap<String, *> = HashMap(store)
        override fun getString(key: String?, defValue: String?): String? =
            (store[key] as? String) ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? {
            @Suppress("UNCHECKED_CAST")
            return (store[key] as? Set<String>)?.toMutableSet() ?: defValues
        }
        override fun getInt(key: String?, defValue: Int): Int = (store[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (store[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (store[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (store[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = key != null && store.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val updates = LinkedHashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) updates[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) updates[key] = values?.toSet() }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) updates[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) updates[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) updates[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) updates[key] = value }
            override fun remove(key: String?) = apply { if (key != null) updates[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                if (failCommit) return false
                if (clearAll) store.clear()
                for ((k, v) in updates) {
                    if (v == null) store.remove(k) else store[k] = v
                }
                return true
            }
            override fun apply() {
                commit()
            }
        }
    }

    @Test
    fun sharedPreferencesKvStorageReadsMixedLegacyTypesWithoutClassCastException() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val accountScopeKey = "https://cloud.example::u1"
        val legacyColorsKey = "shared_device_colors_${accountScopeKey.hashCode()}"
        val prefs = FakeSharedPreferences(
            mapOf(
                "appearance" to "dark",
                "chat_font_size" to "xl",
                "push_enabled" to false,
                "only_when_background" to true,
                "background_keep_alive" to false,
                "update_last_checked_ms" to 1735200000000L,
                "update_ignored_version" to "v3.0.4",
                "aa.v3.pickerUsageExpanded.dev1:claude" to true,
                legacyColorsKey to """{"dev-shared":"teal"}""",
                "notify_shared_activity:$accountScopeKey" to true,
                "notify_shared_activity_latest" to true,
                // Corrupted / unexpected legacy type must never throw ClassCastException
                "notify_sound" to "false",
            ),
        )

        val storage = SharedPreferencesKvStorage(prefs, ioDispatcher = dispatcher)
        val appScope = Scope.root("android-mig", dispatcher = dispatcher)
        val config = LocalConfigService(
            storage = storage,
            appScope = appScope,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        )
        config.hydrate()

        assertEquals(1, config.schemaVersion(ConfigScope.Device))
        assertEquals("dark", config.get(ClientConfigKeys.uiAppearance))
        assertEquals("extraLarge", config.get(ClientConfigKeys.uiChatFontSize))
        assertEquals(false, config.get(ClientConfigKeys.notificationsPushEnabled))
        assertEquals(true, config.get(ClientConfigKeys.notificationsOnlyWhenBackground))
        assertEquals(false, config.get(ClientConfigKeys.notificationsSound))
        assertEquals(false, config.get(AndroidConfigKeys.backgroundKeepAliveEnabled))
        assertEquals(1735200000000L, config.get(ClientConfigKeys.updatesLastCheckedAtMs))
        assertEquals(listOf("v3.0.4"), config.get(ClientConfigKeys.updatesIgnoredVersions))
        assertEquals(
            true,
            config.scoped("${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}dev1", appScope)
                .get(AndroidConfigKeys.pickerUsageExpandedForAgent("dev1", "claude")),
        )

        // Account scope v0->v1 migrates per-account JSON colors + shared activity flag cleanly.
        val acctScope = appScope.fork("account:u1", dispatcher = dispatcher)
        val acctConfig = config.bindAccountScope(accountScopeKey, acctScope)
        config.flush()

        assertEquals(1, acctConfig.schemaVersion(ConfigScope.Account))
        assertEquals(mapOf("dev-shared" to "teal"), acctConfig.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertEquals(true, acctConfig.get(ClientConfigKeys.notificationsSharedActivity))

        // Cold-process NotificationPrefsStore reads exact same SSOT without Scope.root or ClassCastException.
        val coldLoaded = NotificationPrefsStore.load(prefs)
        assertEquals(false, coldLoaded.pushEnabled)
        assertEquals(true, coldLoaded.onlyWhenBackground)
        assertEquals(false, coldLoaded.notifySound)
        assertEquals(true, coldLoaded.notifySharedActivity)

        val coldForAccount = NotificationPrefsStore.load(prefs, accountScope = accountScopeKey)
        assertEquals(true, coldForAccount.notifySharedActivity)
        assertEquals(false, NotificationPrefsStore.load(prefs, accountScope = "https://cloud.example::u2").notifySharedActivity)

        appScope.disposeAsync()
    }

    @Test
    fun appEntryBehavioralRoundTripColdRestoreChromeBroadcastAndAccountIsolation() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val backingStorage = InMemoryKvStorage()

        // ── Boot #1: write preferences, verify auto chrome.prefs broadcast, telemetry, and account isolation ──
        val boot1Scope = Scope.root("boot1", dispatcher = dispatcher)
        val boot1Config = LocalConfigService(
            storage = backingStorage,
            appScope = boot1Scope,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        ).also {
            boot1Scope.provide(DomainKeys.localConfig, it)
            it.hydrate()
        }

        val chromeBroadcasts = mutableListOf<Set<String>>()
        boot1Config.watchGroup(ClientConfigKeys.chromePrefKeys, boot1Scope) { changed ->
            chromeBroadcasts.add(changed)
        }

        boot1Config.set(ClientConfigKeys.chatDetail, "compact")
        boot1Config.set(ClientConfigKeys.chatSubagentDetail, "minimal")
        boot1Config.set(ClientConfigKeys.chatSendWhileRunning, "steer")
        boot1Config.set(AndroidConfigKeys.backgroundKeepAliveEnabled, false)
        assertEquals(
            "chromePrefKeys watcher must fire automatically without firing on unrelated Android keys",
            listOf(
                setOf("chat.detail"),
                setOf("chat.subagent_detail"),
                setOf("chat.send_while_running"),
            ),
            chromeBroadcasts,
        )

        val telemetryStore = LocalConfigTelemetryStore(boot1Config)
        telemetryStore.putBoolean(TELEMETRY_PREF_ENABLED, false)
        val anonId = RotatingAnonIdProvider(telemetryStore).getOrRotate(nowMs = 1775001600000L)

        // Account A writes shared colors & notification prefs via Cordis lexical scope lookup.
        val acctScopeA = boot1Scope.fork("account:A", dispatcher = dispatcher)
        boot1Config.bindAccountScope("acct-A", acctScopeA)
        val cfgA = acctScopeA.require(DomainKeys.localConfig)
        cfgA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "coral"))
        NotificationPrefsStore.save(
            cfgA,
            NotificationPreferences(
                pushEnabled = false,
                notifySharedActivity = true,
                onlyWhenBackground = true,
            ),
        )

        // Account B stays completely isolated; late write on disposed cfgA is rejected.
        acctScopeA.disposeAsync()
        val acctScopeB = boot1Scope.fork("account:B", dispatcher = dispatcher)
        boot1Config.bindAccountScope("acct-B", acctScopeB)
        val cfgB = acctScopeB.require(DomainKeys.localConfig)
        cfgA.set(ClientConfigKeys.workspaceSharedDeviceColors, mapOf("dev-1" to "crimson"))
        assertEquals(emptyMap<String, String>(), cfgB.get(ClientConfigKeys.workspaceSharedDeviceColors))
        assertFalse(cfgB.get(ClientConfigKeys.notificationsSharedActivity))

        boot1Scope.dispose()
        assertTrue(backingStorage.flushCount > 0)

        // ── Boot #2 (Cold Start): reconstruct fresh LocalConfigService over same InMemoryKvStorage ──
        val boot2Scope = Scope.root("boot2", dispatcher = dispatcher)
        val boot2Config = LocalConfigService(
            storage = backingStorage,
            appScope = boot2Scope,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        ).also { it.hydrate() }

        assertEquals("compact", boot2Config.get(ClientConfigKeys.chatDetail))
        assertEquals("minimal", boot2Config.get(ClientConfigKeys.chatSubagentDetail))
        assertEquals("steer", boot2Config.get(ClientConfigKeys.chatSendWhileRunning))
        assertFalse(boot2Config.get(AndroidConfigKeys.backgroundKeepAliveEnabled))
        assertFalse(LocalConfigTelemetryStore(boot2Config).getBoolean(TELEMETRY_PREF_ENABLED, true))
        assertEquals(anonId, RotatingAnonIdProvider(LocalConfigTelemetryStore(boot2Config)).getOrRotate(nowMs = 1775001600000L))

        val restoredAcctA = boot2Scope.fork("account:A", dispatcher = dispatcher)
        val restoredCfgA = boot2Config.bindAccountScope("acct-A", restoredAcctA)
        assertEquals(mapOf("dev-1" to "coral"), restoredCfgA.get(ClientConfigKeys.workspaceSharedDeviceColors))
        val restoredNotifs = NotificationPrefsStore.load(restoredCfgA)
        assertFalse(restoredNotifs.pushEnabled)
        assertTrue(restoredNotifs.notifySharedActivity)
        assertTrue(restoredNotifs.onlyWhenBackground)

        boot2Scope.disposeAsync()
    }

    @Test
    fun composerDraftStoreMigratesLegacyDraftsPrefsOnceAndPreservesNewerDrafts() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val mainPrefs = FakeSharedPreferences()
        val legacyDrafts = FakeSharedPreferences().apply {
            edit()
                .putString("new_session", "legacy new draft")
                .putString("conv:dev1:ses1", "legacy conv draft")
                .apply()
        }

        val scope1 = Scope.root("drafts-boot1", dispatcher = dispatcher)
        val storage = SharedPreferencesKvStorage(mainPrefs, ioDispatcher = dispatcher)
        val config1 = LocalConfigService(
            storage = storage,
            appScope = scope1,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        ).also { it.hydrate() }

        // Pre-existing canonical draft must NOT be overwritten by legacy draft migration.
        val drafts1 = ComposerDraftStore(config1)
        drafts1.save("new_session", "newer canonical draft")
        AndroidConfigMigrations.migrateLegacyDraftsFromPrefsIfNeeded(legacyDrafts, config1)

        assertEquals("newer canonical draft", drafts1.load("new_session"))
        assertEquals("legacy conv draft", drafts1.load("conv:dev1:ses1"))
        assertTrue(config1.get(AndroidConfigKeys.legacyDraftsMigrated))

        // Clearing a draft removes it durably; second boot does NOT re-import from legacyPrefs.
        drafts1.clear("conv:dev1:ses1")
        scope1.dispose()

        val scope2 = Scope.root("drafts-boot2", dispatcher = dispatcher)
        val config2 = LocalConfigService(
            storage = SharedPreferencesKvStorage(mainPrefs, ioDispatcher = dispatcher),
            appScope = scope2,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        ).also { it.hydrate() }
        AndroidConfigMigrations.migrateLegacyDraftsFromPrefsIfNeeded(legacyDrafts, config2)
        val drafts2 = ComposerDraftStore(config2)
        assertEquals("newer canonical draft", drafts2.load("new_session"))
        assertEquals("", drafts2.load("conv:dev1:ses1"))

        scope2.dispose()
    }

    @Test
    fun multiProcessColdStartNotificationPrefsParityWithMainProcessCanonicalWrites() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val sharedDiskMap = ConcurrentHashMap<String, Any>()

        // Process 1 (Main App): writes all 9 notification preferences via LocalConfigService.
        val mainPrefs = FakeSharedPreferences(sharedBacking = sharedDiskMap)
        val mainScope = Scope.root("main-process", dispatcher = dispatcher)
        val mainConfig = LocalConfigService(
            storage = SharedPreferencesKvStorage(mainPrefs, ioDispatcher = dispatcher),
            appScope = mainScope,
            migrations = AndroidConfigMigrations.all(),
            ioDispatcher = dispatcher,
        ).also { it.hydrate() }

        val acctScopeKey = "https://cloud.example::u-cold"
        val acctScope = mainScope.fork("account:u-cold", dispatcher = dispatcher)
        val acctConfig = mainConfig.bindAccountScope(acctScopeKey, acctScope)

        val expected = NotificationPreferences(
            pushEnabled = false,
            notifyOnApproval = false,
            notifyOnQuestion = true,
            questionSoundEnabled = false,
            notifyOnComplete = false,
            notifyOnError = true,
            notifySound = false,
            onlyWhenBackground = true,
            notifySharedActivity = true,
        )
        NotificationPrefsStore.save(acctConfig, expected)
        mainConfig.flush()

        // Process 2 (Independent cold receiver e.g. AAJPushMessageReceiver): opens a brand-new
        // SharedPreferences view over the same backing map without creating any Scope.root.
        val coldReceiverPrefs = FakeSharedPreferences(sharedBacking = sharedDiskMap)
        val coldLoadedForAccount = NotificationPrefsStore.load(coldReceiverPrefs, accountScope = acctScopeKey)
        assertEquals(expected, coldLoadedForAccount)

        // Different account sees device prefs intact and account-scoped shared_activity defaulted to false.
        val coldLoadedOtherAccount = NotificationPrefsStore.load(coldReceiverPrefs, accountScope = "https://cloud.example::u-other")
        assertEquals(expected.copy(notifySharedActivity = false), coldLoadedOtherAccount)

        // Latest fallback without explicit accountScope still mirrors the last written shared_activity flag.
        val coldLoadedLatest = NotificationPrefsStore.load(coldReceiverPrefs)
        assertEquals(expected, coldLoadedLatest)

        mainScope.dispose()
    }

    @Test
    fun sharedPreferencesKvStorageFlushThrowsIOExceptionWhenCommitReturnsFalse() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val prefs = FakeSharedPreferences(failCommit = true)
        val storage = SharedPreferencesKvStorage(prefs, ioDispatcher = dispatcher)
        val failure = runCatching { storage.flush(null) }.exceptionOrNull()
        assertTrue("Expected IOException when SharedPreferences.Editor.commit() returns false, got $failure", failure is java.io.IOException)

        prefs.failCommit = false
        storage.flush(null)
    }
}
