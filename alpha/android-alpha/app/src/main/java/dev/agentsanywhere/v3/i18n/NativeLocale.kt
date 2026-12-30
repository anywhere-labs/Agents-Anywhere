package dev.agentsanywhere.v3.i18n

import android.os.LocaleList
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.i18n.CoreLocale
import java.util.Locale

/**
 * Locale state for the native Android UI.
 *
 * The native app historically shipped Chinese copy only. [l10n] keeps each Chinese source string
 * as its key and swaps in the Brazilian Portuguese catalog when the device is set to Portuguese.
 * Unsupported system languages keep the original Chinese copy, matching the previous behaviour.
 *
 * [languageTag] is Compose snapshot state so a system language change also refreshes visible
 * Compose text; [MainActivity] feeds it from the current [android.content.res.Configuration].
 */
object NativeLocale {
    const val ZH_CN = "zh-CN"
    const val PT_BR = "pt-BR"

    var languageTag: String by mutableStateOf(ZH_CN)
        private set

    /** Re-evaluates the device locale list in preference order. */
    fun applySystemLocales(tags: Iterable<String>?) {
        val resolved = resolveLanguageTag(tags)
        languageTag = resolved
        CoreLocale.setLanguageTag(resolved)
    }

    /** Convenience over Android's [LocaleList], which is not a Kotlin [Iterable]. */
    fun applyAndroidLocales(locales: LocaleList?) {
        if (locales == null || locales.isEmpty) {
            applySystemLocales(emptyList())
            return
        }
        applySystemLocales(List(locales.size()) { locales[it].toLanguageTag() })
    }
}

/**
 * Picks the native UI language from a device locale list.
 *
 * Portuguese is intentionally matched by language so pt-BR, pt-BR variants and plain `pt` all use
 * the Brazilian Portuguese catalog. Chinese stays on the original copy; other languages fall back
 * to Chinese, which is the native app's existing default.
 */
fun resolveLanguageTag(tags: Iterable<String>?): String {
    if (tags == null) return NativeLocale.ZH_CN
    for (raw in tags) {
        val normalized = raw.trim().replace('_', '-')
        if (normalized.isEmpty()) continue
        val language = normalized.substringBefore('-').lowercase(Locale.ROOT)
        when (language) {
            "pt" -> return NativeLocale.PT_BR
            "zh" -> return NativeLocale.ZH_CN
        }
    }
    return NativeLocale.ZH_CN
}

/**
 * Translates a Chinese source template for the current native locale.
 *
 * Templates use positional placeholders (`{0}`, `{1}`, ...) instead of Kotlin interpolation so
 * translators can reorder arguments freely. With no translated entry the Chinese source is shown.
 */
fun l10n(source: String, vararg args: Any?): String {
    val template = if (NativeLocale.languageTag == NativeLocale.PT_BR) {
        PtBrCatalog.messages[source] ?: source
    } else {
        source
    }
    return formatNativeTemplate(template, args)
}

private val placeholderPattern = Regex("\\{(\\d+)\\}")

/** Formats numbered placeholders without touching unrelated braces or percent signs. */
internal fun formatNativeTemplate(template: String, args: Array<out Any?>): String {
    if (args.isEmpty()) return template
    return placeholderPattern.replace(template) { match ->
        val index = match.groupValues[1].toIntOrNull()
        if (index == null || index !in args.indices) {
            match.value
        } else {
            args[index]?.toString() ?: "null"
        }
    }
}
