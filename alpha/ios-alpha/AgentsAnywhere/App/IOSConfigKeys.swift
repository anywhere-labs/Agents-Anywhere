// iOS shell-specific configuration keys, chrome.prefs watch group, and v0 -> v1 schema migrations
// extending `ClientConfigKeys` / `ClientConfigMigrations` over the shared `LocalConfigService`.

import AAClientCore
import Foundation

nonisolated enum IOSConfigKeys {
    static let liveActivitiesEnabled = ConfigKey<Bool>.boolean(
        id: "ios.live_activities_enabled",
        defaultValue: true,
        legacyKeys: ["aa.v3.liveActivitiesEnabled"]
    )

    static let liveActivityPushToStartEnabled = ConfigKey<Bool>.boolean(
        id: "ios.live_activity_push_to_start_enabled",
        defaultValue: true,
        legacyKeys: ["aa.v3.liveActivityPushToStartEnabled"]
    )

    static let liveActivityExpandOnProgress = ConfigKey<Bool>.boolean(
        id: "ios.live_activity_expand_on_progress",
        defaultValue: false,
        legacyKeys: ["aa.v3.liveActivityExpandOnProgress"]
    )

    static let panelSheetDetent = ConfigKey<String>.enumString(
        id: "ios.panel_sheet_detent",
        defaultValue: "medium",
        allowedValues: ["medium", "large"],
        legacyKeys: ["aa.v3.panelSheetDetent"]
    )

    static let newSessionLastStart = ConfigKey<String?>.nullableString(
        id: "new_session.last_start",
        defaultValue: nil,
        legacyKeys: ["aa.v3.newSession.lastStart"]
    )

    static let legacyPickerUsagePrefix = "aa.v3.pickerUsageExpanded."
    static let scopedPickerUsagePrefix = "ui.picker_usage_expanded."

    /// Relative scoped key stored under `scoped(prefix: "ui.picker_usage_expanded.\(deviceID)", scope: appScope)`.
    static func pickerUsageExpandedForAgent(deviceID: String, agentID: String) -> ConfigKey<Bool> {
        ConfigKey<Bool>.scopedBoolean(
            id: agentID,
            defaultValue: false,
            legacyKeys: ["\(legacyPickerUsagePrefix)\(deviceID):\(agentID)"]
        )
    }

    /// Complete set of keys projected into `SettingsStore.chromePrefsPayload()`.
    /// Watched once on `appScope` to drive automatic `chrome.prefs` broadcast without manual `didSet` calls.
    static let chromePrefWatchKeys: [AnyConfigKey] =
        ClientConfigKeys.chromePrefKeys + [
            ClientConfigKeys.chatAutoReorderSessionOnSend.erased,
            ClientConfigKeys.chatAutoReorderProjectOnSend.erased,
            ClientConfigKeys.notificationsPushEnabled.erased,
            ClientConfigKeys.notificationsOnlyWhenBackground.erased,
            ClientConfigKeys.notificationsSound.erased,
            ClientConfigKeys.notificationsOnApproval.erased,
            ClientConfigKeys.notificationsOnQuestion.erased,
            ClientConfigKeys.notificationsQuestionSound.erased,
            ClientConfigKeys.notificationsOnComplete.erased,
            ClientConfigKeys.notificationsOnError.erased,
            ClientConfigKeys.notificationsSharedActivity.erased,
        ]
}

nonisolated enum IOSConfigMigrations {
    static func all() -> [ConfigMigration] {
        ClientConfigMigrations.standardV0ToV1(
            platform: "ios",
            extraDeviceMigrator: { tx in
                try tx.migrateKeyIfAbsent(IOSConfigKeys.liveActivitiesEnabled)
                try tx.migrateKeyIfAbsent(IOSConfigKeys.liveActivityPushToStartEnabled)
                try tx.migrateKeyIfAbsent(IOSConfigKeys.liveActivityExpandOnProgress)
                try tx.migrateKeyIfAbsent(IOSConfigKeys.panelSheetDetent)
                try tx.migrateKeyIfAbsent(IOSConfigKeys.newSessionLastStart)
                // Migrate dynamic `aa.v3.composerDraft.<key>` -> `composer.draft.<key>` (preserving legacy keys).
                try tx.migratePrefixIfAbsent(
                    legacyPrefix: ComposerDraftStore.legacyPrefix,
                    canonicalPrefix: ComposerDraftStore.canonicalPrefix
                )
                // Migrate legacy `aa.v3.pickerUsageExpanded.<dev>:<agent>` -> hierarchical `ui.picker_usage_expanded.<dev>.<agent>`.
                for rawKey in tx.keysWithPrefix(IOSConfigKeys.legacyPickerUsagePrefix) {
                    let suffix = String(rawKey.dropFirst(IOSConfigKeys.legacyPickerUsagePrefix.count))
                    guard let colonIdx = suffix.firstIndex(of: ":"),
                          colonIdx > suffix.startIndex,
                          suffix.index(after: colonIdx) < suffix.endIndex
                    else { continue }
                    let devID = String(suffix[..<colonIdx])
                    let agentID = String(suffix[suffix.index(after: colonIdx)...])
                    let canonicalKey = "\(IOSConfigKeys.scopedPickerUsagePrefix)\(devID).\(agentID)"
                    guard let rawVal = tx.get(rawKey) else { continue }
                    let boolVal: KvValue? = switch rawVal {
                    case .bool(let b): .bool(b)
                    case .int64(let i): .bool(i != 0)
                    default: nil
                    }
                    if let boolVal {
                        try tx.setIfAbsent(canonicalKey, boolVal)
                    }
                }
            }
        )
    }
}
