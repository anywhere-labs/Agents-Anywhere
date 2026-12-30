package dev.agentsanywhere.v3.core.i18n

import java.util.Locale

/**
 * Pure-JVM locale state for user-facing copy produced by the Android core module.
 *
 * The app shell updates this alongside its Compose-observable NativeLocale state. Defaults to
 * Chinese so existing core tests and unsupported device languages keep the original copy.
 */
object CoreLocale {
    const val ZH_CN = "zh-CN"
    const val PT_BR = "pt-BR"

    @Volatile
    var languageTag: String = ZH_CN
        private set

    fun setLanguageTag(tag: String?) {
        languageTag = resolveLanguageTag(listOfNotNull(tag))
    }

    fun applySystemLocales(tags: Iterable<String>?) {
        languageTag = resolveLanguageTag(tags)
    }

    fun resolveLanguageTag(tags: Iterable<String>?): String {
        if (tags == null) return ZH_CN
        for (raw in tags) {
            val normalized = raw.trim().replace('_', '-')
            if (normalized.isEmpty()) continue
            when (normalized.substringBefore('-').lowercase(Locale.ROOT)) {
                "pt" -> return PT_BR
                "zh" -> return ZH_CN
            }
        }
        return ZH_CN
    }
}

/**
 * Translates a Chinese source template used by the core module. Positional placeholders (`{0}`,
 * `{1}`, ...) are replaced from [args]; unknown source strings fall back to the Chinese original.
 */
fun l10n(source: String, vararg args: Any?): String {
    val template = if (CoreLocale.languageTag == CoreLocale.PT_BR) {
        PtBrCoreCatalog.messages[source] ?: source
    } else {
        source
    }
    return formatCoreTemplate(template, args)
}

private val corePlaceholderPattern = Regex("\\{(\\d+)\\}")

internal fun formatCoreTemplate(template: String, args: Array<out Any?>): String {
    if (args.isEmpty()) return template
    return corePlaceholderPattern.replace(template) { match ->
        val index = match.groupValues[1].toIntOrNull()
        if (index == null || index !in args.indices) {
            match.value
        } else {
            args[index]?.toString() ?: "null"
        }
    }
}
