package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapFormFieldInput
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapSelectChoice
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.push.LiveActivityTracker
import dev.agentsanywhere.v3.core.push.LiveUpdateActivity
import dev.agentsanywhere.v3.core.push.ColorOsCardTemplate
import dev.agentsanywhere.v3.core.push.ColorOsFluidCloudExtras
import dev.agentsanywhere.v3.core.push.LiveUpdateAnswer
import dev.agentsanywhere.v3.core.push.LiveUpdateCapsule
import dev.agentsanywhere.v3.core.push.LiveUpdateCardPresenter
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdatePrivacy
import dev.agentsanywhere.v3.core.push.LiveUpdatePrompt
import dev.agentsanywhere.v3.core.push.LiveUpdatePromptKind
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LiveUpdatePromptAndActivityTest {
    private fun json(raw: String): JsonElement = Json.parseToJsonElement(raw)

    private fun choice(label: String, description: String? = null) = AapSelectChoice(label, label, description)

    /** Shape produced by the Claude adapter for `AskUserQuestion`. */
    private fun claudeQuestion(vararg questions: Pair<String, List<AapSelectChoice>>, multi: Boolean = false) = AapInteraction(
        id = "int-q",
        role = "question",
        blocking = true,
        title = if (questions.size == 1) questions[0].first else "Claude has questions",
        actions = listOf(
            AapInteractionAction(
                id = "submit",
                kind = "form",
                label = "Answer",
                submitLabel = "Submit",
                fields = questions.mapIndexed { i, (q, options) ->
                    AapFormField(
                        id = "q$i",
                        label = q,
                        required = true,
                        input = AapFormFieldInput(
                            type = if (multi) "multi_select" else "single_select",
                            options = options,
                            allowCustom = true,
                        ),
                    )
                },
            ),
            AapInteractionAction(id = "decline", kind = "button", label = "Skip"),
        ),
        createdAt = "2026-12-17T00:00:00Z",
    )

    @Test
    fun singleChoiceQuestionWithFewOptionsAnswersFromTheNotification() {
        val prompt = LiveUpdatePrompt.from(
            claudeQuestion("用哪种方式实现？" to listOf(choice("方案 A", "改动最小"), choice("方案 B"), choice("方案 C"))),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        assertEquals(LiveUpdatePromptKind.QUESTION, prompt.kind)
        assertEquals("用哪种方式实现？", prompt.headline)
        assertEquals("方案 A · 改动最小\n方案 B\n方案 C", prompt.body)
        assertEquals(listOf("方案 A", "方案 B", "方案 C"), prompt.buttons.map { it.label })
        assertTrue(prompt.buttons.all { it.actionId == "submit" && !it.requiresUnlock })
        assertEquals("""{"q0":"方案 A"}""", prompt.buttons[0].inputJson)
        assertNull(prompt.cardButton)
        assertEquals("回答", prompt.openLabel)
    }

    @Test
    fun questionsThatNeedTheAppOnlyOfferToOpenIt() {
        val many = LiveUpdatePrompt.from(
            claudeQuestion("选哪个？" to listOf("A", "B", "C", "D").map { choice(it) }),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        assertTrue(many.buttons.isEmpty())
        assertEquals("去回答", many.openLabel)

        val multiSelect = LiveUpdatePrompt.from(
            claudeQuestion("要哪些？" to listOf(choice("A"), choice("B")), multi = true),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        assertTrue(multiSelect.buttons.isEmpty())

        val twoQuestions = LiveUpdatePrompt.from(
            claudeQuestion("第一个？" to listOf(choice("A")), "第二个？" to listOf(choice("B"))),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        assertEquals("Claude Code 有 2 个问题", twoQuestions.headline)
        assertEquals("1. 第一个？\n2. 第二个？", twoQuestions.body)
        assertTrue(twoQuestions.buttons.isEmpty())
    }

    @Test
    fun commandApprovalShowsTheCommandWithDenyOnTheCardAndUnlockToAllow() {
        val interaction = AapInteraction(
            id = "int-bash",
            role = "permission",
            blocking = true,
            title = "Bash",
            itemId = "tool-1",
            actions = listOf(
                AapInteractionAction(id = "allow", kind = "button", label = "Allow", tone = "accent"),
                AapInteractionAction(id = "allow_always", kind = "button", label = "Always allow Bash(rm)"),
                AapInteractionAction(id = "deny", kind = "button", label = "Deny", tone = "danger"),
            ),
            createdAt = "2026-12-17T00:00:00Z",
        )
        val tool = InteractionToolContext.extract(
            json("""{"id":"tool-1","type":"tool","kind":"execute","input":{"command":"rm -rf build && yarn build"}}"""),
            interaction.title,
        )
        val prompt = LiveUpdatePrompt.from(interaction, tool, "Claude Code")
        assertEquals(LiveUpdatePromptKind.APPROVAL, prompt.kind)
        assertEquals("Claude Code 想运行命令", prompt.headline)
        assertEquals("$ rm -rf build && yarn build", prompt.body)
        assertEquals(listOf("拒绝" to false, "允许" to true), prompt.buttons.map { it.label to it.requiresUnlock })
        assertEquals("deny", prompt.cardButton?.actionId)
        assertNull(prompt.openLabel)
    }

    @Test
    fun actionsNeedingConfirmationStayInTheApp() {
        val interaction = AapInteraction(
            id = "int-x",
            role = "permission",
            blocking = true,
            title = "删除分支",
            actions = listOf(
                AapInteractionAction(id = "allow", kind = "button", label = "Allow", tone = "accent", confirm = "确定？"),
                AapInteractionAction(id = "deny", kind = "button", label = "Deny", tone = "danger"),
            ),
            createdAt = "2026-12-17T00:00:00Z",
        )
        val prompt = LiveUpdatePrompt.from(interaction, InteractionToolContext.EMPTY, "Codex")
        assertEquals(listOf("deny"), prompt.buttons.map { it.actionId })
        assertEquals("Codex 请求：删除分支", prompt.headline)
    }

    @Test
    fun planReviewOpensTheApp() {
        val interaction = AapInteraction(
            id = "int-plan",
            role = "plan_approval",
            blocking = true,
            title = "Plan",
            summary = "1. 拆分表单组件\n2. 增加校验",
            actions = listOf(AapInteractionAction(id = "approve", kind = "button", label = "Approve", tone = "accent")),
            createdAt = "2026-12-17T00:00:00Z",
        )
        val prompt = LiveUpdatePrompt.from(interaction, InteractionToolContext.EMPTY, "Claude Code")
        assertEquals(LiveUpdatePromptKind.PLAN, prompt.kind)
        assertTrue(prompt.buttons.isEmpty())
        assertEquals("查看计划", prompt.openLabel)
        assertEquals("1. 拆分表单组件\n2. 增加校验", prompt.body)
    }

    @Test
    fun trackerFollowsTheMostRecentItem() {
        val tracker = LiveActivityTracker()
        assertTrue(
            tracker.ingestEvent(
                json(
                    """{"type":"item_upsert","item":{"id":"t1","seq":3,"type":"tool","kind":"execute","title":"Bash",
                    "status":"in_progress","input":{"command":"yarn test"}}}""",
                ),
            ),
        )
        assertEquals(LiveUpdateActivity("跑命令", "$ yarn test"), tracker.activity())

        tracker.ingestEvent(
            json(
                """{"type":"item_upsert","item":{"id":"t2","seq":4,"type":"tool","kind":"edit","title":"Edit",
                "status":"pending","locations":[{"path":"/home/me/app/src/LoginForm.tsx"}]}}""",
            ),
        )
        assertEquals(LiveUpdateActivity("改文件", "编辑 LoginForm.tsx"), tracker.activity())

        tracker.ingestEvent(json("""{"type":"item_upsert","item":{"id":"t2","seq":4,"type":"tool","kind":"edit","title":"Edit","status":"completed"}}"""))
        assertNull(tracker.activity())

        tracker.ingestEvent(json("""{"type":"item_upsert","item":{"id":"m1","seq":5,"type":"message","parts":[{"type":"text","text":"测试全部通过。"}]}}"""))
        assertEquals("回复中", tracker.activity()?.capsuleText)
        assertEquals("测试全部通过。", tracker.lastReplyText)

        // An older item updating later does not replace the newer activity.
        assertFalse(tracker.ingestEvent(json("""{"type":"item_upsert","item":{"id":"t1","seq":3,"type":"tool","kind":"execute","status":"completed"}}""")))

        tracker.ingestEvent(json("""{"type":"turn_upsert","turn":{"id":"u1","seq":6,"status":"error","error":{"code":"x","message":"额度已用完"}}}"""))
        assertEquals("额度已用完", tracker.lastTurnError)

        tracker.reset()
        assertNull(tracker.activity())
        assertNull(tracker.lastReplyText)
    }

    @Test
    fun trackerRebuildsFromSnapshot() {
        val tracker = LiveActivityTracker()
        tracker.ingestSnapshot(
            json(
                """{"turns":[{"id":"u1","seq":1,"status":"running","items":[
                {"id":"th","seq":2,"type":"thinking","text":"…"},
                {"id":"t1","seq":3,"type":"tool","kind":"search","title":"Grep","status":"in_progress","input":{"pattern":"useForm"}}
                ]}]}""",
            ),
        )
        assertEquals(LiveUpdateActivity("搜索", "搜索 useForm"), tracker.activity())
    }

    private fun entry(
        phase: LiveUpdatePhase = LiveUpdatePhase.RUNNING,
        todoDone: Int = 0,
        todoTotal: Int = 0,
        detail: String? = null,
        activity: LiveUpdateActivity? = null,
        prompt: LiveUpdatePrompt? = null,
        encrypted: Boolean = false,
    ) = LiveUpdatePrivacy.sanitizeEntry(
        LiveUpdateSessionEntry(
            deviceId = "dev-1",
            deviceName = "MacBook Pro",
            sessionId = "s-1",
            agentId = "claude",
            agentName = "Claude Code",
            title = "重构登录页的表单校验",
            detail = detail,
            phase = phase,
            todoDone = todoDone,
            todoTotal = todoTotal,
            encrypted = encrypted,
            activity = activity,
            prompt = prompt,
        ),
    )

    @Test
    fun unlockedRunningCardSaysWhatIsHappening() {
        val withTodo = entry(todoDone = 3, todoTotal = 7, detail = "运行单元测试", activity = LiveUpdateActivity("跑命令", "$ yarn test"))
        val text = assertNotNull(LiveUpdateCardPresenter.present(withTodo, locked = false))
        // The current step is the title; the task name moves down.
        assertEquals("运行单元测试", text.title)
        assertEquals("$ yarn test", text.text)
        assertEquals("$ yarn test\n任务：重构登录页的表单校验", text.expandedText)
        assertEquals("3/7", LiveUpdateCapsule.from(withTodo).shortText)
        assertEquals(ColorOsCardTemplate.PROGRESS, LiveUpdateCapsule.from(withTodo).cardTemplate)

        val noTodos = entry(activity = LiveUpdateActivity("跑命令", "$ yarn test"))
        val noTodoText = assertNotNull(LiveUpdateCardPresenter.present(noTodos, locked = false))
        assertEquals("$ yarn test", noTodoText.title)
        assertEquals("重构登录页的表单校验", noTodoText.text)
        assertEquals("跑命令", LiveUpdateCapsule.from(noTodos).shortText)

        // Nothing known about the current step: keep the default text.
        assertNull(LiveUpdateCardPresenter.present(entry(), locked = false))
    }

    @Test
    fun lockedCardShowsOnlyAgentDeviceAndStatus() {
        val prompt = LiveUpdatePrompt.from(
            claudeQuestion("要删除旧的迁移文件吗？" to listOf(choice("删除"), choice("保留"))),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        val waiting = entry(phase = LiveUpdatePhase.WAITING_QUESTION, prompt = prompt)
        val locked = assertNotNull(LiveUpdateCardPresenter.present(waiting, locked = true, otherActiveCount = 1))
        assertEquals("Claude Code · MacBook Pro", locked.title)
        assertEquals("等待回答 · 另有 1 个任务", locked.text)

        val unlocked = assertNotNull(LiveUpdateCardPresenter.present(waiting, locked = false))
        assertEquals("要删除旧的迁移文件吗？", unlocked.title)
        assertEquals("有提问", LiveUpdateCapsule.from(waiting).shortText)
        assertEquals(LiveUpdateCapsule.AMBER_ARGB, LiveUpdateCapsule.from(waiting).accentArgb)
    }

    @Test
    fun encryptedEntriesDropStepAndRequestDetails() {
        val prompt = LiveUpdatePrompt.from(
            claudeQuestion("要删除旧的迁移文件吗？" to listOf(choice("删除"), choice("保留"))),
            InteractionToolContext.EMPTY,
            "Claude Code",
        )
        val waiting = entry(phase = LiveUpdatePhase.WAITING_QUESTION, prompt = prompt, encrypted = true)
        assertNull(waiting.prompt)
        assertNull(waiting.activity)
        assertNull(LiveUpdateCardPresenter.present(waiting, locked = false))
        assertNull(entry(activity = LiveUpdateActivity("跑命令", "$ ls"), encrypted = true).activity)
        // A finished session keeps no stale request or step.
        assertNull(entry(phase = LiveUpdatePhase.COMPLETED, activity = LiveUpdateActivity("跑命令", "$ ls")).activity)
    }

    @Test
    fun capsuleCountsSessionsThatNeedTheUser() {
        val a = entry(phase = LiveUpdatePhase.WAITING_APPROVAL)
        val b = a.copy(sessionId = "s-2", phase = LiveUpdatePhase.WAITING_QUESTION)
        val c = a.copy(sessionId = "s-3", phase = LiveUpdatePhase.RUNNING)
        val waitingTwo = LiveUpdatePlanner.orderSessions(listOf(a, b, c))
        assertEquals("2 待处理", LiveUpdateCapsule.from(waitingTwo.visibleSessions[0], waitingTwo).shortText)

        val running = LiveUpdatePlanner.orderSessions(listOf(c, c.copy(sessionId = "s-4")))
        assertEquals("2 任务", LiveUpdateCapsule.from(running.visibleSessions[0], running).shortText)

        val json = ColorOsFluidCloudExtras.customUiJson(LiveUpdateCapsule.from(a), hasCardButton = true)
        assertTrue("\"endActionBtns\":\"aa_card_buttons\"" in json)
        assertFalse("endActionBtns" in ColorOsFluidCloudExtras.customUiJson(LiveUpdateCapsule.from(c)))
    }

    @Test
    fun notificationAnswersAreCheckedAgainstTheRequest() {
        val approval = AapInteraction(
            id = "int-1",
            role = "permission",
            blocking = true,
            title = "Bash",
            actions = listOf(
                AapInteractionAction(id = "allow", kind = "button", label = "Allow"),
                AapInteractionAction(id = "deny", kind = "button", label = "Deny"),
            ),
            createdAt = "2026-12-17T00:00:00Z",
        )
        val question = claudeQuestion("用哪种方式？" to listOf(choice("A"), choice("B")))
        val interactions = listOf(approval, question)

        assertEquals(LiveUpdateAnswer.Valid(null), LiveUpdateAnswer.validate(interactions, "int-1", "deny", null))
        assertNull(LiveUpdateAnswer.validate(interactions, "int-1", "deny", """{"q0":"A"}"""))
        assertNull(LiveUpdateAnswer.validate(interactions, "int-1", "missing", null))
        assertNull(LiveUpdateAnswer.validate(interactions, "gone", "deny", null))
        assertEquals(
            LiveUpdateAnswer.Valid(JsonObject(mapOf("q0" to JsonPrimitive("B")))),
            LiveUpdateAnswer.validate(interactions, "int-q", "submit", """{"q0":"B"}"""),
        )
        assertNull(LiveUpdateAnswer.validate(interactions, "int-q", "submit", """{"q0":"Z"}"""))
        assertNull(LiveUpdateAnswer.validate(interactions, "int-q", "submit", """{"q1":"A"}"""))
        assertNull(LiveUpdateAnswer.validate(interactions, "int-q", "submit", null))
        assertNull(LiveUpdateAnswer.validate(interactions, "int-q", "submit", "not json"))
    }
}
