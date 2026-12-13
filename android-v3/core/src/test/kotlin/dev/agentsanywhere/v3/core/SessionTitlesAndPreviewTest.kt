package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionTitles
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionTitlesAndPreviewTest {

    private fun summary(id: String, title: String, updatedAt: String = "2026-12-14T00:00:00Z") =
        MergedSessionSummary(
            id = id,
            title = title,
            agent = "codex",
            deviceId = "dev-1",
            cwd = "/repo",
            state = "running",
            updatedAt = updatedAt,
        )

    private fun aapSession(id: String, title: String, updatedAt: String = "2026-12-14T00:00:00Z") =
        AapSession(
            id = id,
            agent = AapAgentRef(id = "codex", title = "Codex"),
            title = title,
            cwd = "/repo",
            status = "running",
            createdAt = updatedAt,
            updatedAt = updatedAt,
        )

    @Test
    fun titleFromMessageExtractsFirstNonEmptyLineCollapsesSpacesAndTruncatesCodePoints() {
        assertNull(SessionTitles.titleFromMessage(null))
        assertNull(SessionTitles.titleFromMessage(""))
        assertNull(SessionTitles.titleFromMessage("   \n\t \r\n "))

        assertEquals(
            "排查登录页 闪烁问题",
            SessionTitles.titleFromMessage("\n  \n  排查登录页   闪烁问题  \n第二行不进入标题"),
        )

        val exact40 = "a".repeat(40)
        assertEquals(exact40, SessionTitles.titleFromMessage(exact40))

        val over40 = "a".repeat(39) + "  bcde"
        assertEquals("${"a".repeat(39)}…", SessionTitles.titleFromMessage(over40))

        // Emoji surrogate pairs must never be split in half
        val emojis = "🚀".repeat(42)
        assertEquals("${"🚀".repeat(40)}…", SessionTitles.titleFromMessage(emojis))
    }

    @Test
    fun isInitialTitleAndConversationTitleMatchWebV3Semantics() {
        for (p in listOf(null, "", "   ", "Untitled", " Untitled ", "Untitled session", "New session", "New conversation", "新对话")) {
            assertTrue(SessionTitles.isInitialTitle(p), "Expected placeholder for: '$p'")
        }
        for (real in listOf("排查网络重连", "Fix login redirect", "Untitled draft")) {
            assertFalse(SessionTitles.isInitialTitle(real), "Expected non-placeholder for: '$real'")
        }

        assertEquals("用户首句", SessionTitles.conversationTitle("Untitled session", "用户首句"))
        assertEquals("用户首句", SessionTitles.conversationTitle("新对话", "用户首句"))
        assertEquals("用户首句", SessionTitles.conversationTitle("", "用户首句"))
        assertEquals("用户首句", SessionTitles.conversationTitle(null, "用户首句"))
        assertEquals("正式标题", SessionTitles.conversationTitle("正式标题", "用户首句"))
        assertEquals("新对话", SessionTitles.conversationTitle("新对话", null))
        assertEquals("新对话", SessionTitles.conversationTitle("新对话", ""))
    }

    @Test
    fun sessionMergeKeepsLocalPreviewUntilAgentReplacesPlaceholderAndNeverPollutesRawSlice() {
        val placeholders = listOf("Untitled session", "New conversation", "新对话", "")
        for (placeholder in placeholders) {
            val raw = summary("s-1", title = placeholder)
            var state = SessionMerge.prependSession(
                SessionMerge.createState(),
                raw,
                previewTitle = "用户首句",
            )

            // Full slice snapshot with the same placeholder retains preview in memory while keeping raw slice clean
            state = SessionMerge.applyEvent(
                state = state,
                source = MergeEventSource.CLIENT_TUNNEL,
                result = MergeDeviceResult(
                    deviceId = "dev-1",
                    status = "ok",
                    value = DeviceSessionSlicePayload(projects = listOf("/repo"), sessions = listOf(raw)),
                ),
                localE2eeDevices = emptySet(),
            )

            // Watch upsert with the same placeholder still retains preview
            state = SessionMerge.applyWatchEvent(
                state,
                "dev-1",
                AapSessionsWatchEvent(type = "session_upsert", session = aapSession("s-1", placeholder)),
            )

            // Raw slice (which LocalCache persists) MUST keep raw placeholder, never preview!
            assertEquals(placeholder, state.byDevice["dev-1"]?.sessions?.first()?.title)
            // Merged sidebar view displays local preview
            assertEquals("用户首句", SessionMerge.mergedSessions(state).first().title)
            assertEquals("用户首句", SessionTitles.conversationTitle(placeholder, SessionMerge.mergedSessions(state).first().title))
            assertEquals("正式标题", SessionTitles.conversationTitle("正式标题", SessionMerge.mergedSessions(state).first().title))

            // Agent publishes real title -> preview is dropped immediately
            state = SessionMerge.applyWatchEvent(
                state,
                "dev-1",
                AapSessionsWatchEvent(type = "session_upsert", session = aapSession("s-1", "正式标题")),
            )
            assertEquals("正式标题", SessionMerge.mergedSessions(state).first().title)
            assertTrue(state.byDevice["dev-1"]?.titlePreviews.isNullOrEmpty())
            assertEquals("正式标题", SessionTitles.conversationTitle(placeholder, SessionMerge.mergedSessions(state).first().title))

            // Even if later renamed to "新对话", dropped preview NEVER resurrects
            state = SessionMerge.applyWatchEvent(
                state,
                "dev-1",
                AapSessionsWatchEvent(type = "session_upsert", session = aapSession("s-1", "新对话")),
            )
            assertEquals("新对话", SessionMerge.mergedSessions(state).first().title)
        }
    }

    @Test
    fun dropsPreviewWhenUserRenamesToDifferentPlaceholderOrPatchesMeta() {
        val raw = summary("s-2", title = "Untitled session")
        val initial = SessionMerge.prependSession(SessionMerge.createState(), raw, previewTitle = "用户首句")
        assertEquals("用户首句", SessionMerge.mergedSessions(initial).first().title)

        // Watch upsert changes placeholder "Untitled session" -> "新对话" (different string -> preview drops)
        val viaWatch = SessionMerge.applyWatchEvent(
            initial,
            "dev-1",
            AapSessionsWatchEvent(type = "session_upsert", session = aapSession("s-2", "新对话")),
        )
        assertEquals("新对话", SessionMerge.mergedSessions(viaWatch).first().title)

        // Optimistic manual rename via patchSessionMeta immediately drops stale preview too
        val viaPatch = SessionMerge.patchSessionMeta(initial, "dev-1", "s-2", title = "手动命名")
        assertEquals("手动命名", SessionMerge.mergedSessions(viaPatch).first().title)
        assertTrue(viaPatch.byDevice["dev-1"]?.titlePreviews.isNullOrEmpty())
    }

    @Test
    fun fastAgentTitlePublishedBeforeCreateReturnsTakesPrecedenceOverLocalPreview() {
        val realSummary = summary("s-3", title = "正式标题")
        val initial = SessionMerge.createState(
            mapOf("dev-1" to DeviceSessionSlicePayload(projects = listOf("/repo"), sessions = listOf(realSummary))),
        )

        val next1 = SessionMerge.prependSession(initial, realSummary.copy(title = "新对话"), previewTitle = "用户首句")
        assertEquals("正式标题", SessionMerge.mergedSessions(next1).first().title)
        assertTrue(next1.byDevice["dev-1"]?.titlePreviews.isNullOrEmpty())

        val next2 = SessionMerge.prependSession(initial, realSummary.copy(title = ""), previewTitle = "用户首句")
        assertEquals("正式标题", SessionMerge.mergedSessions(next2).first().title)

        val next3 = SessionMerge.prependSession(initial, realSummary, previewTitle = "用户首句")
        assertEquals("正式标题", SessionMerge.mergedSessions(next3).first().title)
    }
}
