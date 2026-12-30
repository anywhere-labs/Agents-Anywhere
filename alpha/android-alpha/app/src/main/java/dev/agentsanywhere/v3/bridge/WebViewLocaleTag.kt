package dev.agentsanywhere.v3.bridge

/** Maps an Android/BCP-47 language tag to the locale tag understood by the embedded web bundle. */
internal fun normalizeWebViewLocaleTag(languageTag: String): String = when {
    languageTag.startsWith("zh", ignoreCase = true) -> "zh-CN"
    languageTag.startsWith("pt", ignoreCase = true) -> "pt-BR"
    else -> "en"
}
