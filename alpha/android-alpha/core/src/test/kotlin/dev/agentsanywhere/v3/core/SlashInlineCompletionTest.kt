package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.composer.ComposerMentions
import dev.agentsanywhere.v3.core.composer.SlashCommandMatcher
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SlashInlineCompletionTest {
    private fun trigger(text: String, caret: Int = text.length) = SlashCommandMatcher.activeTrigger(text, caret)

    @Test
    fun matchesCommandWordsAnywhereInTheMessage() {
        val first = assertNotNull(trigger("/aa"))
        assertEquals("aa", first.query)
        assertTrue(first.leading)

        val later = assertNotNull(trigger("/aapr write it, then /co"))
        assertEquals(21, later.start)
        assertEquals("co", later.query)
        assertFalse(later.leading)

        val bare = assertNotNull(trigger("line one\n/"))
        assertEquals("", bare.query)
        assertFalse(bare.leading)

        val afterPill = assertNotNull(trigger("${ComposerMentions.MENTION_TOKEN}/rev"))
        assertEquals("rev", afterPill.query)
        assertFalse(afterPill.leading)

        assertTrue(assertNotNull(trigger("  /x")).leading)
    }

    @Test
    fun ignoresPathsUrlsAndFinishedWords() {
        assertNull(trigger("open /Users/foo"))
        assertNull(trigger("see https://example.com/a"))
        assertNull(trigger("and/or"))
        assertNull(trigger("1/2"))
        assertNull(trigger("/aapr "))
        assertNull(trigger("/1st"))
        assertNull(trigger(""))
        // Caret before the slash.
        assertNull(trigger("hi /aapr", 2))
    }

    @Test
    fun completesInPlaceAndKeepsTheRestOfTheText() {
        val text = "/aapr write it, then /co"
        val done = SlashCommandMatcher.completeInline(text, assertNotNull(trigger(text)), "code-review")
        assertEquals("/aapr write it, then /code-review ", done.text)
        assertEquals(done.text.length, done.caret)

        // Caret inside a word: the whole word is replaced and the existing space is reused.
        val mid = "hi /cozzz tail"
        val midDone = SlashCommandMatcher.completeInline(mid, assertNotNull(trigger(mid, 6)), "code-review")
        assertEquals("hi /code-review tail", midDone.text)
        assertEquals("hi /code-review ".length, midDone.caret)
    }

    @Test
    fun laterCommandsAreOnlyTheOnesTheAgentReadsAsText() {
        val skill = AapCommand(id = "aapr", name = "aapr", execution = "turn")
        val action = AapCommand(id = "compact", name = "compact", execution = "action")
        assertEquals(listOf(skill), SlashCommandMatcher.inlineCommands(listOf(skill, action)))
    }
}
