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
        assertTrue(compiled.contains("`/repo/README.md`"))
        assertTrue(compiled.contains("`/srv/app.ts` (linux-box)"))
        assertTrue(compiled.contains("「修复登录态」(`session:s-99`, Claude Code @ mac)"))
        assertTrue(compiled.contains("Web (`/work/web`, linux-box)"))
        assertTrue(compiled.contains("Codex (`codex` @ mac)"))
        assertTrue(compiled.contains("MateBook (`device:dev-enc`)"))
        assertTrue(compiled.contains("\n\n---\n引用资源（可通过 `orches` CLI 读取或协同"))
        assertTrue(compiled.contains("当前设备可直接读取本地路径，或使用 `orches files read dev1 \"/repo/README.md\"`"))
        assertTrue(compiled.contains("orches sessions read dev1 s-99 --max-turns 6"))
        assertTrue(compiled.contains("orches sessions create dev1 codex"))
        assertTrue(compiled.contains("该设备已开启端到端加密，云端 `orches` MCP 无法访问"))

        // Verify duplicate fileSame only appears once in the guidance block.
        val guidanceSection = compiled.substringAfter("\n\n---\n")
        val firstIdx = guidanceSection.indexOf("README.md")
        val lastIdx = guidanceSection.lastIndexOf("README.md")
        assertTrue(firstIdx >= 0 && guidanceSection.indexOf("- 文件 `README.md`", firstIdx + 1) < 0)
        assertTrue(lastIdx >= firstIdx)

        // Verify Orches Assistant mode switches guidance to built-in MCP tool names.
        val orchesCompiled = ComposerMentions.compileComposerPrompt(
            listOf(ComposerSegment.Text("帮我看 "), ComposerSegment.Mention(sessionMention)),
            CompilePromptContext(currentDeviceId = "dev1", isOrchesAssistant = true, locale = "zh-CN"),
        )
        assertTrue(orchesCompiled.contains("Agents Anywhere 工具"))
        assertTrue(orchesCompiled.contains("`get_session` / `send_message`"))
    }
}
