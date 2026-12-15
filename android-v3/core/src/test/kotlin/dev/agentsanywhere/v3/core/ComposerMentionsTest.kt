package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.composer.AtTriggerMatch
import dev.agentsanywhere.v3.core.composer.CompilePromptContext
import dev.agentsanywhere.v3.core.composer.ComposerMention
import dev.agentsanywhere.v3.core.composer.ComposerMentions
import dev.agentsanywhere.v3.core.composer.ComposerSegment
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ComposerMentionsTest {
    private val fileSame = ComposerMention.File(
        key = "file:dev1:/repo/README.md",
        label = "README.md",
        deviceId = "dev1",
        deviceName = "mac",
        deviceColor = "rose",
        path = "/repo/README.md",
        isDir = false,
    )

    private val fileRemote = ComposerMention.File(
        key = "file:dev2:/srv/app.ts",
        label = "app.ts",
        deviceId = "dev2",
        deviceName = "linux-box",
        deviceColor = "teal",
        path = "/srv/app.ts",
        isDir = false,
    )

    private val sessionMention = ComposerMention.Session(
        key = "session:dev1:s-99",
        label = "修复登录态",
        deviceId = "dev1",
        deviceName = "mac",
        sessionId = "s-99",
        agent = "claude",
        agentName = "Claude Code",
        cwd = "/repo",
    )

    private val encryptedDeviceMention = ComposerMention.Device(
        key = "device:dev-enc",
        label = "MateBook",
        deviceId = "dev-enc",
        deviceName = "MateBook",
        deviceEncrypted = true,
        presence = "online",
    )

    private val projectMention = ComposerMention.Project(
        key = "project:dev2:/work/web",
        label = "Web",
        deviceId = "dev2",
        deviceName = "linux-box",
        cwd = "/work/web",
    )

    private val agentMention = ComposerMention.Agent(
        key = "agent:dev1:codex",
        label = "Codex",
        deviceId = "dev1",
        deviceName = "mac",
        agentId = "codex",
        agentName = "Codex",
    )

    @Test
    fun `detectAtTrigger supports CJK adjacency, ignores emails, and stops on space`() {
        assertEquals(AtTriggerMatch(3, 6, "会话"), ComposerMentions.detectAtTrigger("请参考@会话"))
        assertEquals(AtTriggerMatch(1, 6, "file"), ComposerMentions.detectAtTrigger("(@file"))
        assertEquals(AtTriggerMatch(0, 1, ""), ComposerMentions.detectAtTrigger("@"))
        assertNull(ComposerMentions.detectAtTrigger("user@example.com"))
        assertNull(ComposerMentions.detectAtTrigger("a.b+1@test"))
        assertNull(ComposerMentions.detectAtTrigger("参考 @file "))
    }

    @Test
    fun `draft codec preserves plain text compatibility and round-trips structured mentions`() {
        val plain = ComposerMentions.encodeComposerDraft(listOf(ComposerSegment.Text("hello world")))
        assertEquals("hello world", plain)
        assertEquals(listOf(ComposerSegment.Text("hello world")), ComposerMentions.decodeComposerDraft(plain))

        val rich = listOf(
            ComposerSegment.Text("请看 "),
            ComposerSegment.Mention(fileSame),
            ComposerSegment.Text(" 和 "),
            ComposerSegment.Mention(sessionMention),
        )
        val encoded = ComposerMentions.encodeComposerDraft(rich)
        assertTrue(encoded.startsWith("""{"__aaComposerDraft":1,"""))
        val decoded = ComposerMentions.decodeComposerDraft(encoded)
        assertEquals(rich, decoded)
    }

    @Test
    fun `token editor insert, atomic backspace reconcile, and remove keep mentions 1-to-1`() {
        val trigger = ComposerMentions.detectAtTriggerInTokenText("请看@rea", 6)
        assertNotNull(trigger)
        val afterInsert = ComposerMentions.insertMentionAtTrigger(
            currentText = "请看@rea",
            currentMentions = emptyList(),
            trigger = trigger,
            fallbackCaret = 6,
            mention = fileSame,
        )
        assertEquals("请看${ComposerMentions.MENTION_TOKEN} ", afterInsert.text)
        assertEquals(listOf(fileSame), afterInsert.mentions)

        // Backspace deleting the single `\uFFFC` token atomically removes the mention.
        val deletedText = afterInsert.text.removeRange(2, 3)
        val (reconciledText, reconciledMentions) = ComposerMentions.reconcileTokenEdit(
            oldText = afterInsert.text,
            oldMentions = afterInsert.mentions,
            newText = deletedText,
        )
        assertEquals("请看 ", reconciledText)
        assertTrue(reconciledMentions.isEmpty())
    }

    @Test
    fun `compileComposerPrompt returns trimmed plain text when zero mentions`() {
        val out = ComposerMentions.compileComposerPrompt(
            listOf(ComposerSegment.Text("  普通消息  ")),
            CompilePromptContext(currentDeviceId = "dev1"),
        )
        assertEquals("普通消息", out)
        assertFalse(out.contains("---"))
    }

    @Test
    fun `compileComposerPrompt expands all 5 kinds, deduplicates guidance, and marks E2EE devices`() {
        val segments = listOf(
            ComposerSegment.Text("参考"),
            ComposerSegment.Mention(fileSame),
            ComposerSegment.Text("、"),
            ComposerSegment.Mention(fileSame), // duplicate should be deduplicated in guidance block
            ComposerSegment.Text("、"),
            ComposerSegment.Mention(fileRemote),
            ComposerSegment.Text("、"),
            ComposerSegment.Mention(sessionMention),
            ComposerSegment.Text("、"),
            ComposerSegment.Mention(projectMention),
            ComposerSegment.Text("、"),
            ComposerSegment.Mention(agentMention),
            ComposerSegment.Text("与"),
            ComposerSegment.Mention(encryptedDeviceMention),
        )

        val compiled = ComposerMentions.compileComposerPrompt(
            segments,
            CompilePromptContext(currentDeviceId = "dev1", isOrchesAssistant = false, locale = "zh-CN"),
        )
        assertTrue(compiled.contains("@[README.md](#r1)"))
        assertTrue(compiled.contains("@[app.ts](#r2)"))
        assertTrue(compiled.contains("@[修复登录态](#r3)"))
        assertTrue(compiled.contains("@[Web](#r4)"))
        assertTrue(compiled.contains("@[Codex](#r5)"))
        assertTrue(compiled.contains("@[MateBook](#r6)"))
        assertTrue(compiled.contains("\n\n<aa-refs>\n"))
        assertTrue(compiled.contains("当前设备可直接读取本地路径，或 orches files read dev1 \"/repo/README.md\""))
        assertTrue(compiled.contains("orches sessions read dev1 s-99 --max-turns 6"))
        assertTrue(compiled.contains("orches sessions create dev1 codex"))
        assertTrue(compiled.contains("端到端加密设备（云端 orches MCP 不可访问"))

        // Verify duplicate fileSame only appears once in <aa-refs>.
        val refsSection = compiled.substringAfter("\n\n<aa-refs>\n")
        val firstIdx = refsSection.indexOf("README.md")
        assertTrue(firstIdx >= 0 && refsSection.indexOf("label=\"README.md\"", firstIdx + 1) < 0)

        // Verify lossless parse round-trip
        val parsed = ComposerMentions.parseCompiledComposerPrompt(compiled)
        assertEquals(ComposerMentions.normalizeSegments(segments), parsed?.segments)

        // Verify Orches Assistant mode switches guidance to built-in MCP tool names.
        val orchesCompiled = ComposerMentions.compileComposerPrompt(
            listOf(ComposerSegment.Text("帮我看 "), ComposerSegment.Mention(sessionMention)),
            CompilePromptContext(currentDeviceId = "dev1", isOrchesAssistant = true, locale = "zh-CN"),
        )
        assertTrue(orchesCompiled.contains("Agents Anywhere 工具"))
        assertTrue(orchesCompiled.contains("read_session / send_message"))
    }

    @Test
    fun `compileComposerPrompt and parseCompiledComposerPrompt match shared SSOT vectors`() {
        val contractsDir = java.io.File(System.getProperty("aa.contracts"))
        val file = java.io.File(contractsDir, "composer-mentions-vectors.json")
        assertTrue(file.exists(), "Expected SSOT vectors at ${file.absolutePath}")

        val root = dev.agentsanywhere.v3.core.AAJson.parseToJsonElement(file.readText()) as kotlinx.serialization.json.JsonObject
        val cases = root["compile_and_parse_cases"] as kotlinx.serialization.json.JsonArray
        assertTrue(cases.size >= 5)

        for (rawCase in cases) {
            val c = rawCase as kotlinx.serialization.json.JsonObject
            val name = (c["name"] as kotlinx.serialization.json.JsonPrimitive).content
            val ctxObj = c["context"] as kotlinx.serialization.json.JsonObject
            val curDev = (ctxObj["current_device_id"] as? kotlinx.serialization.json.JsonPrimitive)
                ?.takeIf { it.isString }?.content
            val isOrches = (ctxObj["is_orches_assistant"] as kotlinx.serialization.json.JsonPrimitive).content == "true"
            val locale = (ctxObj["locale"] as kotlinx.serialization.json.JsonPrimitive).content
            val ctx = CompilePromptContext(currentDeviceId = curDev, isOrchesAssistant = isOrches, locale = locale)

            // Decode segments using the exact draft decoder so JSON shapes are verified 1:1
            val draftJson = kotlinx.serialization.json.buildJsonObject {
                put("__aaComposerDraft", kotlinx.serialization.json.JsonPrimitive(1))
                put("segments", c["segments"]!!)
            }.toString()
            val segs = ComposerMentions.decodeComposerDraft(draftJson)
            val expectedCompiled = (c["expected_compiled"] as kotlinx.serialization.json.JsonPrimitive).content
            val expectedDisplay = (c["expected_display_text"] as kotlinx.serialization.json.JsonPrimitive).content

            val compiled = ComposerMentions.compileComposerPrompt(segs, ctx)
            assertEquals(expectedCompiled, compiled, "compile mismatch on vector $name")

            val parsed = ComposerMentions.parseCompiledComposerPrompt(compiled)
            assertEquals(ComposerMentions.normalizeSegments(segs), parsed?.segments, "segments mismatch on vector $name")
            assertEquals(expectedDisplay, parsed?.displayText, "displayText mismatch on vector $name")
            assertEquals(ComposerMentions.normalizeSegments(segs), ComposerMentions.decodeComposerDraft(compiled))
        }

        val nonMatching = root["non_matching_raw_inputs"] as kotlinx.serialization.json.JsonArray
        for (raw in nonMatching) {
            val text = (raw as kotlinx.serialization.json.JsonPrimitive).content
            assertEquals(null, ComposerMentions.parseCompiledComposerPrompt(text))
        }
    }

    @Test
    fun `titleFromMessage, QueuedMessageRecall, and appendPromptToSegments resolve compiled aa-refs cleanly`() {
        val compiled = ComposerMentions.compileComposerPrompt(
            listOf(
                ComposerSegment.Text("请看 "),
                ComposerSegment.Mention(sessionMention),
                ComposerSegment.Text(" 和 "),
                ComposerSegment.Mention(fileSame),
            ),
            CompilePromptContext(currentDeviceId = "dev1", locale = "zh-CN"),
        )
        assertEquals(
            "请看 @修复登录态 和 @README.md",
            dev.agentsanywhere.v3.core.merge.SessionTitles.titleFromMessage(compiled),
        )

        val queued = dev.agentsanywhere.v3.core.aap.AapQueuedMessage(
            id = "q1",
            parts = listOf(dev.agentsanywhere.v3.core.aap.AapContentPart(type = "text", text = compiled)),
            createdAt = "2026-12-15T08:00:00Z",
        )
        assertEquals(
            "请看 @修复登录态 和 @README.md",
            dev.agentsanywhere.v3.core.composer.QueuedMessageRecall.previewText(queued),
        )
        assertEquals(
            "请看 @修复登录态 和 @README.md",
            dev.agentsanywhere.v3.core.composer.QueuedMessageRecall.copyableText(queued),
        )

        val appended = ComposerMentions.appendPromptToSegments(
            listOf(ComposerSegment.Text("补充：")),
            compiled,
        )
        assertEquals(ComposerSegment.Text("补充：\n请看 "), appended[0])
        assertEquals(ComposerSegment.Mention(sessionMention), appended[1])
    }
}
