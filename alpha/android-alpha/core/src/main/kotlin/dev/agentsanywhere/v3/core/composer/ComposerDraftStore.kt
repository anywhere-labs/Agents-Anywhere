/*
 * Cross-platform Composer draft store backed by `LocalConfigDomain` (1:1 mirror of iOS
 * `AAClientCore/Composer/ComposerLogic.swift` `ComposerDraftStore`).
 */
package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.services.LocalConfigDomain

public class ComposerDraftStore(
    private val config: LocalConfigDomain,
    private val keyPrefix: String = CANONICAL_PREFIX,
) {
    private fun configKey(draftKey: String): ConfigKey<String> =
        ConfigKey.dynamicString(
            prefix = keyPrefix,
            suffix = draftKey,
            defaultValue = "",
            legacyKeys = listOf("$LEGACY_PREFIX$draftKey"),
        )

    public fun load(draftKey: String): String {
        if (draftKey.isBlank()) return ""
        return config.get(configKey(draftKey))
    }

    public fun save(draftKey: String, encoded: String) {
        if (draftKey.isBlank()) return
        val key = configKey(draftKey)
        if (encoded.isEmpty()) {
            config.remove(key)
        } else {
            config.set(key, encoded)
        }
    }

    public fun clear(draftKey: String) {
        if (draftKey.isBlank()) return
        config.remove(configKey(draftKey))
    }

    public companion object {
        public const val CANONICAL_PREFIX: String = "composer.draft."
        public const val LEGACY_PREFIX: String = "aa.v3.composerDraft."
    }
}
