// Cross-platform SSOT client configuration key catalog implementing
// `alpha/contracts/aa-v3/client-config.json`.
//
// 1:1 mirror of Android `:core/config/ClientConfigKeys.kt`.

import Foundation

/// Canonical cross-platform configuration keys shared across iOS, Android, Web, and Desktop.
///
/// Platform-specific keys (e.g. iOS Live Activity toggles or Android background keep-alive) live
/// in app-layer key registries (`IOSConfigKeys` / `AndroidConfigKeys`) and are consumed through
/// the same `LocalConfigService`.
public enum ClientConfigKeys {
    public static let uiAppearance = ConfigKey<String>.enumString(
        id: "ui.appearance",
        defaultValue: "system",
        allowedValues: ["system", "light", "dark"],
        legacyKeys: ["aa.v3.appearance", "appearance"],
        isChromePref: true
    )

    public static let uiSortMode = ConfigKey<String>.enumString(
        id: "ui.sort_mode",
        defaultValue: "recent",
        allowedValues: ["recent", "manual"],
        legacyKeys: ["sort_mode"]
    )

    public static let uiChatFontSize = ConfigKey<String>.enumString(
        id: "ui.chat_font_size",
        defaultValue: "standard",
        allowedValues: ["small", "standard", "large", "extraLarge", "huge"],
        aliases: ["xl": "extraLarge"],
        legacyKeys: ["aa.v3.chatFontSize", "chat_font_size"],
        isChromePref: true
    )

    public static let chatDetail = ConfigKey<String>.enumString(
        id: "chat.detail",
        defaultValue: "normal",
        allowedValues: ["minimal", "compact", "normal", "verbose"],
        legacyKeys: ["aa.v3.chatDetail", "chat_detail"],
        isChromePref: true
    )

    public static let chatSubagentDetail = ConfigKey<String>.enumString(
        id: "chat.subagent_detail",
        defaultValue: "verbose",
        allowedValues: ["minimal", "compact", "normal", "verbose"],
        legacyKeys: ["aa.v3.subagentDetail", "subagent_detail"],
        isChromePref: true
    )

    public static let chatSendWhileRunning = ConfigKey<String>.enumString(
        id: "chat.send_while_running",
        defaultValue: "queue",
        allowedValues: ["queue", "steer"],
        legacyKeys: ["aa.v3.sendWhileRunning", "send_while_running"],
        isChromePref: true
    )

    public static let composerPlacement = ConfigKey<String>.enumString(
        id: "composer.placement",
        defaultValue: "auto",
        allowedValues: ["auto", "center", "bottom"],
        aliases: ["automatic": "auto", "centered": "center"],
        legacyKeys: ["aa.v3.newSessionComposerPlacement", "composer_placement"]
    )

    public static let chatAutoReorderSessionOnSend = ConfigKey<Bool>.boolean(
        id: "chat.auto_reorder_session_on_send",
        defaultValue: true,
        legacyKeys: ["aa.v3.autoReorderSessionOnSend"]
    )

    public static let chatAutoReorderProjectOnSend = ConfigKey<Bool>.boolean(
        id: "chat.auto_reorder_project_on_send",
        defaultValue: true,
        legacyKeys: ["aa.v3.autoReorderProjectOnSend"]
    )

    public static let notificationsPushEnabled = ConfigKey<Bool>.boolean(
        id: "notifications.push_enabled",
        defaultValue: true,
        legacyKeys: ["aa.v3.pushEnabled", "push_enabled"]
    )

    public static let notificationsOnApproval = ConfigKey<Bool>.boolean(
        id: "notifications.on_approval",
        defaultValue: true,
        legacyKeys: ["aa.v3.notifyOnApproval", "notify_on_approval"]
    )

    public static let notificationsOnQuestion = ConfigKey<Bool>.boolean(
        id: "notifications.on_question",
        defaultValue: true,
        legacyKeys: ["aa.v3.notifyOnQuestion", "notify_on_question"]
    )

    public static let notificationsQuestionSound = ConfigKey<Bool>.boolean(
        id: "notifications.question_sound",
        defaultValue: false,
        legacyKeys: ["aa.v3.notifyQuestionSound", "question_sound_enabled"]
    )

    public static let notificationsOnComplete = ConfigKey<Bool>.boolean(
        id: "notifications.on_complete",
        defaultValue: true,
        legacyKeys: ["aa.v3.notifyOnComplete", "notify_on_complete"]
    )

    public static let notificationsOnError = ConfigKey<Bool>.boolean(
        id: "notifications.on_error",
        defaultValue: true,
        legacyKeys: ["aa.v3.notifyOnError", "notify_on_error"]
    )

    public static let notificationsSound = ConfigKey<Bool>.boolean(
        id: "notifications.sound",
        defaultValue: true,
        legacyKeys: ["aa.v3.notifySound", "notify_sound"]
    )

    /// Platform-aware default per `client-config.json`:
    /// iOS / default is `true`; Android defaults to `false`.
    public static func notificationsOnlyWhenBackground(platform: String = "ios") -> ConfigKey<Bool> {
        ConfigKey<Bool>.boolean(
            id: "notifications.only_when_background",
            defaultValue: platform.lowercased() != "android",
            legacyKeys: ["aa.v3.notifyOnlyWhenBackground", "only_when_background"]
        )
    }

    public static let notificationsOnlyWhenBackground: ConfigKey<Bool> =
        notificationsOnlyWhenBackground(platform: "ios")

    public static let notificationsSharedActivity = ConfigKey<Bool>.boolean(
        id: "notifications.shared_activity",
        defaultValue: false,
        scope: .account,
        legacyKeys: ["aa.v3.notifySharedActivity"],
        dynamicLegacyKeys: { accountID in ["notify_shared_activity:\(accountID)"] }
    )

    public static let workspaceSharedDeviceColors = ConfigKey<[String: String]>.stringMap(
        id: "workspace.shared_device_colors",
        defaultValue: [:],
        scope: .account,
        legacyKeys: ["aa.v3.localSharedDeviceColors"],
        normalizeEntry: { _, rawColor in
            let cleaned = rawColor.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return cleaned.isEmpty ? nil : cleaned
        }
    )

    public static let connectionServerURL = ConfigKey<String>.string(
        id: "connection.server_url",
        defaultValue: "",
        legacyKeys: ["aa.v3.serverURL"]
    )

    public static let connectionWebOrigin = ConfigKey<String?>.nullableString(
        id: "connection.web_origin",
        defaultValue: nil,
        legacyKeys: ["aa.v3.webOrigin"]
    )

    public static let connectionLanOnlyMode = ConfigKey<Bool>.boolean(
        id: "connection.lan_only_mode",
        defaultValue: false,
        legacyKeys: ["aa.v3.lanWorkbenchActive", "lan_only_mode"]
    )

    public static let appPrivacyConsented = ConfigKey<Bool>.boolean(
        id: "app.privacy_consented",
        defaultValue: false,
        legacyKeys: ["privacy_consented"]
    )

    public static let appOnboardingSeen = ConfigKey<Bool>.boolean(
        id: "app.onboarding_seen",
        defaultValue: false,
        legacyKeys: ["onboarding_v3_seen"]
    )

    public static let telemetryEnabled = ConfigKey<Bool>.boolean(
        id: "telemetry.enabled",
        defaultValue: true,
        legacyKeys: ["aa.telemetry.enabled", "aa_telemetry_enabled"]
    )

    public static let telemetryAnonID = ConfigKey<String?>.nullableString(
        id: "telemetry.anon_id",
        defaultValue: nil,
        legacyKeys: ["aa.telemetry.anon_id", "aa_telemetry_anon_id"]
    )

    public static let telemetryAnonIDMonth = ConfigKey<String?>.nullableString(
        id: "telemetry.anon_id_month",
        defaultValue: nil,
        legacyKeys: ["aa.telemetry.anon_id_month", "aa_telemetry_anon_month"]
    )

    public static let updatesAllowPrerelease = ConfigKey<Bool?>.nullableBoolean(
        id: "updates.allow_prerelease",
        defaultValue: nil,
        legacyKeys: ["aa.v3.updates.allowPrerelease", "update_allow_prerelease"]
    )

    public static let updatesAutoDownload = ConfigKey<Bool>.boolean(
        id: "updates.auto_download",
        defaultValue: true,
        legacyKeys: ["update_auto_download"]
    )

    public static let updatesIgnoredVersions = ConfigKey<[String]>.stringList(
        id: "updates.ignored_versions",
        defaultValue: [],
        legacyKeys: ["aa.v3.updates.ignoredVersions", "update_ignored_version"],
        sortedDistinct: true
    )

    public static let updatesLastCheckedAtMs = ConfigKey<Int64?>.nullableEpochMs(
        id: "updates.last_checked_at_ms",
        defaultValue: nil,
        legacyKeys: ["aa.v3.updates.lastCheckedAt", "update_last_checked_ms"]
    )

    /// Keys flagged `chrome_pref: true` in `client-config.json`.
    public static let chromePrefKeys: [AnyConfigKey] = [
        uiAppearance.erased,
        uiChatFontSize.erased,
        chatDetail.erased,
        chatSubagentDetail.erased,
        chatSendWhileRunning.erased,
    ]

    /// All 31 canonical shared keys from `client-config.json`.
    public static let allKeys: [AnyConfigKey] = [
        uiAppearance.erased,
        uiSortMode.erased,
        uiChatFontSize.erased,
        chatDetail.erased,
        chatSubagentDetail.erased,
        chatSendWhileRunning.erased,
        composerPlacement.erased,
        chatAutoReorderSessionOnSend.erased,
        chatAutoReorderProjectOnSend.erased,
        notificationsPushEnabled.erased,
        notificationsOnApproval.erased,
        notificationsOnQuestion.erased,
        notificationsQuestionSound.erased,
        notificationsOnComplete.erased,
        notificationsOnError.erased,
        notificationsSound.erased,
        notificationsOnlyWhenBackground.erased,
        notificationsSharedActivity.erased,
        workspaceSharedDeviceColors.erased,
        connectionServerURL.erased,
        connectionWebOrigin.erased,
        connectionLanOnlyMode.erased,
        appPrivacyConsented.erased,
        appOnboardingSeen.erased,
        telemetryEnabled.erased,
        telemetryAnonID.erased,
        telemetryAnonIDMonth.erased,
        updatesAllowPrerelease.erased,
        updatesAutoDownload.erased,
        updatesIgnoredVersions.erased,
        updatesLastCheckedAtMs.erased,
    ]

    public static let keyByID: [String: AnyConfigKey] = Dictionary(
        uniqueKeysWithValues: allKeys.map { ($0.id, $0) }
    )
}
