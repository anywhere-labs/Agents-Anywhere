package dev.agentsanywhere.v3.bridge

import org.junit.Assert.assertEquals
import org.junit.Test

class WebViewLocaleTagTest {
    @Test
    fun mapsPortugueseVariantsToPtBr() {
        assertEquals("pt-BR", normalizeWebViewLocaleTag("pt-BR"))
        assertEquals("pt-BR", normalizeWebViewLocaleTag("pt_BR"))
        assertEquals("pt-BR", normalizeWebViewLocaleTag("pt-PT"))
        assertEquals("pt-BR", normalizeWebViewLocaleTag("pt"))
    }

    @Test
    fun preservesChineseAndEnglishAndFallsBackToEnglish() {
        assertEquals("zh-CN", normalizeWebViewLocaleTag("zh-CN"))
        assertEquals("zh-CN", normalizeWebViewLocaleTag("zh-Hant-TW"))
        assertEquals("en", normalizeWebViewLocaleTag("en-US"))
        assertEquals("en", normalizeWebViewLocaleTag("fr-FR"))
    }
}
