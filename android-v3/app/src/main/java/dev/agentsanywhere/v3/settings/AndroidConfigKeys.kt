/*
 * Android shell-specific configuration keys and v0 -> v1 schema migrations extending
 * `ClientConfigKeys` / `ClientConfigMigrations` over the shared `LocalConfigService`.
 */
package dev.agentsanywhere.v3.settings

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import dev.agentsanywhere.v3.core.composer.ComposerDraftStore
import dev.agentsanywhere.v3.core.config.ClientConfigMigrations
import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.config.ConfigMigration
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.KvStorageService
import dev.agentsanywhere.v3.core.services.KvValue
import dev.agentsanywhere.v3.core.services.LocalConfigDomain
import dev.agentsanywhere.v3.data.SharedPreferencesKvStorage
import dev.agentsanywhere.v3.push.NotificationPrefsStore
import kotlinx.coroutines.CoroutineDispatcher

internal object AndroidConfigKeys {
    val backgroundKeepAliveEnabled: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "android.background_keep_alive",
        defaultValue = true,
        legacyKeys = listOf("background_keep_alive"),
    )

    val liveUpdatesEnabled: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "android.live_updates_enabled",
        defaultValue = true,
        legacyKeys = listOf("live_updates_enabled"),
    )

    val panelSheetPrefersLarge: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "android.panel_sheet_prefers_large",
        defaultValue = false,
        legacyKeys = listOf("panel_sheet_prefers_large"),
    )

    /**
     * Device-level mirror of the latest active account's `notifications.shared_activity` toggle,
     * consulted by cold-process `AAJPushMessageReceiver` before any `accountScope` exists.
     */
    val notifySharedActivityLatest: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "android.notify_shared_activity_latest",
        defaultValue = false,
        legacyKeys = listOf("notify_shared_activity_latest"),
    )

    /** Relative scoped key stored under `scoped("ui.picker_usage_expanded.$deviceId", appScope)`. */
    fun pickerUsageExpandedForAgent(deviceId: String, agentId: String): ConfigKey<Boolean> =
        ConfigKey.scopedBoolean(
            id = agentId,
            defaultValue = false,
            legacyKeys = listOf("$LEGACY_PICKER_USAGE_PREFIX$deviceId:$agentId"),
        )

    /** One-shot marker recording that legacy `aa.v3.drafts` entries were migrated into `LocalConfigService`. */
    val legacyDraftsMigrated: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "android.legacy_drafts_migrated",
        defaultValue = false,
    )

    const val LEGACY_DRAFTS_PREFS_NAME: String = "aa.v3.drafts"
    const val LEGACY_PICKER_USAGE_PREFIX: String = "aa.v3.pickerUsageExpanded."
    const val SCOPED_PICKER_USAGE_PREFIX: String = "ui.picker_usage_expanded."
}

internal object AndroidConfigMigrations {
    fun all(): List<ConfigMigration> = ClientConfigMigrations.standardV0ToV1(
        platform = "android",
        extraDeviceMigrator = { tx ->
            tx.migrateKeyIfAbsent(AndroidConfigKeys.backgroundKeepAliveEnabled)
            tx.migrateKeyIfAbsent(AndroidConfigKeys.liveUpdatesEnabled)
            tx.migrateKeyIfAbsent(AndroidConfigKeys.panelSheetPrefersLarge)
            tx.migrateKeyIfAbsent(AndroidConfigKeys.notifySharedActivityLatest)
            // Migrate legacy `aa.v3.pickerUsageExpanded.<deviceId>:<agentId>` into hierarchical scoped keys.
            for (rawKey in tx.keysWithPrefix(AndroidConfigKeys.LEGACY_PICKER_USAGE_PREFIX)) {
                val suffix = rawKey.removePrefix(AndroidConfigKeys.LEGACY_PICKER_USAGE_PREFIX)
                val colonIdx = suffix.indexOf(':')
                if (colonIdx <= 0 || colonIdx == suffix.lastIndex) continue
                val devId = suffix.substring(0, colonIdx)
                val agId = suffix.substring(colonIdx + 1)
                val canonicalKey = "${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$devId.$agId"
                val rawVal = tx.get(rawKey) ?: continue
                val boolVal = when (rawVal) {
                    is KvValue.BoolValue -> rawVal
                    is KvValue.Int64Value -> KvValue.BoolValue(rawVal.value != 0L)
                    else -> continue
                }
                tx.setIfAbsent(canonicalKey, boolVal)
            }
        },
    )

    fun defaultKvStorage(context: Context, ioDispatcher: CoroutineDispatcher): KvStorageService =
        SharedPreferencesKvStorage(
            prefs = context.getSharedPreferences(NotificationPrefsStore.PREFS_NAME, Context.MODE_PRIVATE),
            ioDispatcher = ioDispatcher,
        )

    fun createHydratedService(
        storage: KvStorageService,
        appScope: Scope,
        ioDispatcher: CoroutineDispatcher,
    ): LocalConfigDomain = LocalConfigService(
        storage = storage,
        appScope = appScope,
        migrations = all(),
        ioDispatcher = ioDispatcher,
        onError = { err, ctx -> Log.w("AAv3Config", "LocalConfig error ($ctx): ${err.message}", err) },
    ).also { it.hydrateSync() }

    /**
     * One-shot, idempotent migration of legacy `aa.v3.drafts` SharedPreferences entries into
     * [LocalConfigDomain] (`composer.draft.*`). Preserves any newer canonical draft already saved.
     */
    fun migrateLegacyDraftsIfNeeded(context: Context, config: LocalConfigDomain) {
        if (config.get(AndroidConfigKeys.legacyDraftsMigrated)) return
        val legacyPrefs = context.getSharedPreferences(AndroidConfigKeys.LEGACY_DRAFTS_PREFS_NAME, Context.MODE_PRIVATE)
        migrateLegacyDraftsFromPrefsIfNeeded(legacyPrefs, config)
    }

    internal fun migrateLegacyDraftsFromPrefsIfNeeded(legacyPrefs: SharedPreferences, config: LocalConfigDomain) {
        if (config.get(AndroidConfigKeys.legacyDraftsMigrated)) return
        val draftStore = ComposerDraftStore(config)
        for ((key, raw) in legacyPrefs.all) {
            val value = raw as? String ?: continue
            if (key.isBlank() || value.isEmpty()) continue
            if (draftStore.load(key).isEmpty()) {
                runCatching { draftStore.save(key, value) }
            }
        }
        config.set(AndroidConfigKeys.legacyDraftsMigrated, true)
    }
}
