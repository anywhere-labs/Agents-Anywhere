/*
 * Cross-platform SSOT client configuration key catalog implementing
 * `alpha/contracts/aa-v3/client-config.json`.
 *
 * 1:1 mirror of iOS `AAClientCore/Config/ClientConfigKeys.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.sync.DeviceSync

/**
 * Canonical cross-platform configuration keys shared across Android, iOS, Web, and Desktop.
 *
 * Platform-specific keys (e.g. Android background keep-alive or iOS Live Activity toggles) live
 * in app-layer key registries (`AndroidConfigKeys` / `IOSConfigKeys`) and are consumed through
 * the same [LocalConfigService].
 */
public object ClientConfigKeys {
    public val uiAppearance: ConfigKey<String> = ConfigKey.enumString(
        id = "ui.appearance",
        defaultValue = "system",
        allowedValues = setOf("system", "light", "dark"),
        legacyKeys = listOf("appearance", "aa.v3.appearance"),
        isChromePref = true,
    )

    public val uiSortMode: ConfigKey<String> = ConfigKey.enumString(
        id = "ui.sort_mode",
        defaultValue = "recent",
        allowedValues = setOf("recent", "manual"),
        legacyKeys = listOf("sort_mode"),
    )

    public val uiChatFontSize: ConfigKey<String> = ConfigKey.enumString(
        id = "ui.chat_font_size",
        defaultValue = "standard",
        allowedValues = setOf("small", "standard", "large", "extraLarge", "huge"),
        aliases = mapOf("xl" to "extraLarge"),
        legacyKeys = listOf("chat_font_size", "aa.v3.chatFontSize"),
        isChromePref = true,
    )

    public val chatDetail: ConfigKey<String> = ConfigKey.enumString(
        id = "chat.detail",
        defaultValue = "normal",
        allowedValues = setOf("minimal", "compact", "normal", "verbose"),
        legacyKeys = listOf("chat_detail", "aa.v3.chatDetail"),
        isChromePref = true,
    )

    public val chatSubagentDetail: ConfigKey<String> = ConfigKey.enumString(
        id = "chat.subagent_detail",
        defaultValue = "verbose",
        allowedValues = setOf("minimal", "compact", "normal", "verbose"),
        legacyKeys = listOf("subagent_detail", "aa.v3.subagentDetail"),
        isChromePref = true,
    )

    public val chatSendWhileRunning: ConfigKey<String> = ConfigKey.enumString(
        id = "chat.send_while_running",
        defaultValue = "queue",
        allowedValues = setOf("queue", "steer"),
        legacyKeys = listOf("send_while_running", "aa.v3.sendWhileRunning"),
        isChromePref = true,
    )

    public val composerPlacement: ConfigKey<String> = ConfigKey.enumString(
        id = "composer.placement",
        defaultValue = "auto",
        allowedValues = setOf("auto", "center", "bottom"),
        aliases = mapOf("automatic" to "auto", "centered" to "center"),
        legacyKeys = listOf("composer_placement", "aa.v3.newSessionComposerPlacement"),
    )

    public val chatAutoReorderSessionOnSend: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "chat.auto_reorder_session_on_send",
        defaultValue = true,
        legacyKeys = listOf("aa.v3.autoReorderSessionOnSend"),
    )

    public val chatAutoReorderProjectOnSend: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "chat.auto_reorder_project_on_send",
        defaultValue = true,
        legacyKeys = listOf("aa.v3.autoReorderProjectOnSend"),
    )

    public val notificationsPushEnabled: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.push_enabled",
        defaultValue = true,
        legacyKeys = listOf("push_enabled", "aa.v3.pushEnabled"),
    )

    public val notificationsOnApproval: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.on_approval",
        defaultValue = true,
        legacyKeys = listOf("notify_on_approval", "aa.v3.notifyOnApproval"),
    )

    public val notificationsOnQuestion: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.on_question",
        defaultValue = true,
        legacyKeys = listOf("notify_on_question", "aa.v3.notifyOnQuestion"),
    )

    public val notificationsQuestionSound: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.question_sound",
        defaultValue = false,
        legacyKeys = listOf("question_sound_enabled", "aa.v3.notifyQuestionSound"),
    )

    public val notificationsOnComplete: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.on_complete",
        defaultValue = true,
        legacyKeys = listOf("notify_on_complete", "aa.v3.notifyOnComplete"),
    )

    public val notificationsOnError: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.on_error",
        defaultValue = true,
        legacyKeys = listOf("notify_on_error", "aa.v3.notifyOnError"),
    )

    public val notificationsSound: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.sound",
        defaultValue = true,
        legacyKeys = listOf("notify_sound", "aa.v3.notifySound"),
    )

    /**
     * Platform-aware default per `client-config.json`:
     * Android defaults to `false` (foreground banners allowed); iOS / default is `true`.
     */
    public fun notificationsOnlyWhenBackground(platform: String = "android"): ConfigKey<Boolean> =
        ConfigKey.boolean(
            id = "notifications.only_when_background",
            defaultValue = platform.lowercase() != "android",
            legacyKeys = listOf("only_when_background", "aa.v3.notifyOnlyWhenBackground"),
        )

    public val notificationsOnlyWhenBackground: ConfigKey<Boolean> =
        notificationsOnlyWhenBackground(platform = "android")

    public val notificationsSharedActivity: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "notifications.shared_activity",
        defaultValue = false,
        scope = ConfigScope.Account,
        legacyKeys = listOf("aa.v3.notifySharedActivity"),
        dynamicLegacyKeys = { accountId -> listOf("notify_shared_activity:$accountId") },
    )

    public val workspaceSharedDeviceColors: ConfigKey<Map<String, String>> = ConfigKey.stringMap(
        id = "workspace.shared_device_colors",
        defaultValue = emptyMap(),
        scope = ConfigScope.Account,
        legacyKeys = listOf("aa.v3.localSharedDeviceColors"),
        dynamicLegacyKeys = { accountId -> listOf("shared_device_colors_${accountId.hashCode()}") },
        normalizeEntry = { _, rawColor -> DeviceSync.normalizeDeviceColor(rawColor) },
    )

    public val connectionServerUrl: ConfigKey<String> = ConfigKey.string(
        id = "connection.server_url",
        defaultValue = "",
        legacyKeys = listOf("aa.v3.serverURL"),
    )

    public val connectionWebOrigin: ConfigKey<String?> = ConfigKey.nullableString(
        id = "connection.web_origin",
        defaultValue = null,
        legacyKeys = listOf("aa.v3.webOrigin"),
    )

    public val connectionLanOnlyMode: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "connection.lan_only_mode",
        defaultValue = false,
        legacyKeys = listOf("lan_only_mode", "aa.v3.lanWorkbenchActive"),
    )

    public val appPrivacyConsented: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "app.privacy_consented",
        defaultValue = false,
        legacyKeys = listOf("privacy_consented"),
    )

    public val appOnboardingSeen: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "app.onboarding_seen",
        defaultValue = false,
        legacyKeys = listOf("onboarding_v3_seen"),
    )

    public val telemetryEnabled: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "telemetry.enabled",
        defaultValue = true,
        legacyKeys = listOf("aa_telemetry_enabled", "aa.telemetry.enabled"),
    )

    public val telemetryAnonId: ConfigKey<String?> = ConfigKey.nullableString(
        id = "telemetry.anon_id",
        defaultValue = null,
        legacyKeys = listOf("aa_telemetry_anon_id", "aa.telemetry.anon_id"),
    )

    public val telemetryAnonIdMonth: ConfigKey<String?> = ConfigKey.nullableString(
        id = "telemetry.anon_id_month",
        defaultValue = null,
        legacyKeys = listOf("aa_telemetry_anon_month", "aa.telemetry.anon_id_month"),
    )

    public val updatesAllowPrerelease: ConfigKey<Boolean?> = ConfigKey.nullableBoolean(
        id = "updates.allow_prerelease",
        defaultValue = null,
        legacyKeys = listOf("update_allow_prerelease", "aa.v3.updates.allowPrerelease"),
    )

    public val updatesAutoDownload: ConfigKey<Boolean> = ConfigKey.boolean(
        id = "updates.auto_download",
        defaultValue = true,
        legacyKeys = listOf("update_auto_download"),
    )

    public val updatesIgnoredVersions: ConfigKey<List<String>> = ConfigKey.stringList(
        id = "updates.ignored_versions",
        defaultValue = emptyList(),
        legacyKeys = listOf("update_ignored_version", "aa.v3.updates.ignoredVersions"),
        sortedDistinct = true,
    )

    public val updatesLastCheckedAtMs: ConfigKey<Long?> = ConfigKey.nullableEpochMs(
        id = "updates.last_checked_at_ms",
        defaultValue = null,
        legacyKeys = listOf("update_last_checked_ms", "aa.v3.updates.lastCheckedAt"),
    )

    /** Keys flagged `chrome_pref: true` in `client-config.json`. */
    public val chromePrefKeys: List<AnyConfigKey> = listOf(
        uiAppearance,
        uiChatFontSize,
        chatDetail,
        chatSubagentDetail,
        chatSendWhileRunning,
    )

    /** All 31 canonical shared keys from `client-config.json`. */
    public val allKeys: List<AnyConfigKey> = listOf(
        uiAppearance,
        uiSortMode,
        uiChatFontSize,
        chatDetail,
        chatSubagentDetail,
        chatSendWhileRunning,
        composerPlacement,
        chatAutoReorderSessionOnSend,
        chatAutoReorderProjectOnSend,
        notificationsPushEnabled,
        notificationsOnApproval,
        notificationsOnQuestion,
        notificationsQuestionSound,
        notificationsOnComplete,
        notificationsOnError,
        notificationsSound,
        notificationsOnlyWhenBackground,
        notificationsSharedActivity,
        workspaceSharedDeviceColors,
        connectionServerUrl,
        connectionWebOrigin,
        connectionLanOnlyMode,
        appPrivacyConsented,
        appOnboardingSeen,
        telemetryEnabled,
        telemetryAnonId,
        telemetryAnonIdMonth,
        updatesAllowPrerelease,
        updatesAutoDownload,
        updatesIgnoredVersions,
        updatesLastCheckedAtMs,
    )

    public val keyById: Map<String, AnyConfigKey> = allKeys.associateBy { it.id }
}
