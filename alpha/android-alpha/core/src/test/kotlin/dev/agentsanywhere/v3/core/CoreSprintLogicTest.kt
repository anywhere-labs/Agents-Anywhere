package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapCommandInvocation
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapFormFieldInput
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelectChoice
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.MobileQrParser
import dev.agentsanywhere.v3.core.auth.MobileQrScanOutcome
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.auth.PushConfigResponse
import dev.agentsanywhere.v3.core.bridge.BridgeInsets
import dev.agentsanywhere.v3.core.bridge.BridgeOutboundQueue
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTheme
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.merge.DeviceMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.composer.ComposerChipLayoutSolver
import dev.agentsanywhere.v3.core.composer.ComposerSelectionPartition
import dev.agentsanywhere.v3.core.composer.ComposerSessionAccess
import dev.agentsanywhere.v3.core.composer.FileMentionMatcher
import dev.agentsanywhere.v3.core.composer.FormSubmitOutcome
import dev.agentsanywhere.v3.core.composer.InteractionFormState
import dev.agentsanywhere.v3.core.composer.InteractionPlanAPartition
import dev.agentsanywhere.v3.core.composer.QueuedMessageRecall
import dev.agentsanywhere.v3.core.composer.SlashCommandMatcher
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.AndroidPushRoute
import dev.agentsanywhere.v3.core.push.LiveUpdateArbitrator
import dev.agentsanywhere.v3.core.push.LiveUpdateCandidate
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePrivacy
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushPayloadParser
import dev.agentsanywhere.v3.core.push.PushTokenProvider
import dev.agentsanywhere.v3.core.push.PushTokenRegistrar
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreSprintLogicTest {

    @Test
    fun sidebarTreeFoldsWorktreesFiltersScratchAndEnforcesUnifiedHideAndRecovery() {
        assertEquals("/Users/alice/repo", SidebarTree.projectCwdOf("/Users/alice/repo/.claude/worktrees/feat-x"))
        assertTrue(SidebarTree.isWorktreePath("/Users/alice/repo/.claude/worktrees/feat-x"))
        assertTrue(SidebarTree.isThrowawayPath("/tmp/scratch-run"))
        assertTrue(SidebarTree.isScratchPath("/Users/alice/Documents/Claude/temp", agent = "claude"))

        val sessions = listOf(
            MergedSessionSummary(
                id = "s-hidden-proj-normal",
                deviceId = "d1",
                agent = "claude",
                title = "Inside hidden project",
                cwd = "/Users/alice/archived-repo",
                state = "idle",
                updatedAt = "2026-12-12T08:00:00Z",
            ),
            MergedSessionSummary(
                id = "s-hidden-proj-pinned",
                deviceId = "d1",
                agent = "claude",
                title = "Pinned inside hidden project",
                cwd = "/Users/alice/archived-repo",
                state = "idle",
                pinned = true,
                updatedAt = "2026-12-12T09:00:00Z",
            ),
            MergedSessionSummary(
                id = "s-individually-archived",
                deviceId = "d1",
                agent = "codex",
                title = "Hidden individually",
                cwd = "/Users/alice/archived-repo",
                state = "idle",
                archived = true,
                updatedAt = "2026-12-12T07:00:00Z",
            ),
            MergedSessionSummary(
                id = "s-visible-worktree",
                deviceId = "d1",
                agent = "claude",
                title = "Worktree task",
                cwd = "/Users/alice/main-repo/.claude/worktrees/branch-1",
                state = "running",
                updatedAt = "2026-12-12T10:00:00Z",
            ),
            MergedSessionSummary(
                id = "s-scratch",
                deviceId = "d1",
                agent = "claude",
                title = "Quick scratch",
                cwd = "/Users/alice/Documents/Claude",
                state = "idle",
                updatedAt = "2026-12-12T11:00:00Z",
            ),
        )
        val projects = mapOf(
            "d1" to listOf(
                SidebarProjectInput(
                    id = "p-arch",
                    cwd = "/Users/alice/archived-repo",
                    name = "Archived Repo",
                    pinned = false,
                    manual = true,
                    archived = true,
                    updatedAt = "2026-12-12T06:00:00Z",
                ),
            ),
        )

        val visible = SidebarTree.filterVisibleSessions(sessions, projects)
        assertEquals(
            setOf("s-hidden-proj-pinned", "s-visible-worktree", "s-scratch"),
            visible.map { it.id }.toSet(),
            "Pinned session in hidden project stays visible; non-pinned & individually archived sessions are hidden",
        )

        val hiddenItems = SidebarTree.collectHiddenItemsForDevice("d1", sessions, projects["d1"]!!)
        assertEquals(1, hiddenItems.hiddenProjects.size)
        assertEquals(1, hiddenItems.hiddenProjects.first().hiddenSessionCount)
        assertEquals(1, hiddenItems.hiddenSessions.size)
        assertEquals("p-arch", hiddenItems.hiddenSessions.first().parentProjectId)
        assertEquals("Archived Repo", hiddenItems.hiddenSessions.first().parentProjectName)

        val parent = SidebarTree.findHiddenParentProject(sessions[2], projects["d1"]!!)
        assertEquals("p-arch", parent?.id)

        val built = SidebarTree.buildProjects(
            deviceIds = listOf("d1"),
            sessions = sessions,
            projectsByDevice = projects,
        )
        assertEquals(1, built.regular.size)
        assertEquals("/Users/alice/main-repo", built.regular.first().cwd)
        assertTrue(built.regular.first().hasRunning)
        assertEquals(listOf("s-scratch"), built.recentTemporary.map { it.id })

        // Ranked items with valid sortKey precede legacy/unranked empty-sortKey items in manual mode,
        // newly created items with top sortKey sit #1, pinned projects honor sortKey in recent mode,
        // and running projects tie-break by updatedAt DESC.
        val rankedManual = SidebarTree.buildProjects(
            deviceIds = listOf("d1"),
            sessions = listOf(
                MergedSessionSummary(id = "s-old", title = "Old", agent = "codex", deviceId = "d1", cwd = "/work/alpha", state = "idle", sortKey = "a0", updatedAt = "2026-12-12T08:00:00Z"),
                MergedSessionSummary(id = "s-new-top", title = "New", agent = "codex", deviceId = "d1", cwd = "/work/alpha", state = "idle", sortKey = "F", updatedAt = "2026-12-12T12:00:00Z"),
                MergedSessionSummary(id = "s-legacy", title = "Legacy", agent = "codex", deviceId = "d1", cwd = "/work/alpha", state = "idle", sortKey = "", updatedAt = "2026-01-01T00:00:00Z"),
                MergedSessionSummary(id = "s-legacy-proj", title = "Legacy Proj", agent = "codex", deviceId = "d1", cwd = "/work/legacy-unrecorded", state = "idle", sortKey = "", updatedAt = "2026-01-01T00:00:00Z"),
            ),
            projectsByDevice = mapOf(
                "d1" to listOf(
                    SidebarProjectInput(id = "p-alpha", cwd = "/work/alpha", name = "Alpha", pinned = false, sortKey = "a0", archived = false, manual = true, updatedAt = "2026-12-12T08:00:00Z"),
                    SidebarProjectInput(id = "p-new-top", cwd = "/work/new-top", name = "New Top", pinned = false, sortKey = "F", archived = false, manual = true, updatedAt = "2026-12-12T12:00:00Z"),
                ),
            ),
            sortModeByDevice = mapOf("d1" to SessionSortMode.MANUAL),
        )
        assertEquals(listOf("/work/new-top", "/work/alpha", "/work/legacy-unrecorded"), rankedManual.regular.map { it.cwd })
        assertEquals(listOf("s-new-top", "s-old", "s-legacy"), rankedManual.regular[1].sessions.map { it.id })

        val pinnedAndRunning = SidebarTree.buildProjects(
            deviceIds = listOf("d1"),
            sessions = listOf(
                MergedSessionSummary(id = "s-run-old", title = "Run Old", agent = "codex", deviceId = "d1", cwd = "/work/aaa-run", state = "running", updatedAt = "2026-12-12T08:00:00Z"),
                MergedSessionSummary(id = "s-run-new", title = "Run New", agent = "codex", deviceId = "d1", cwd = "/work/zzz-run", state = "running", updatedAt = "2026-12-12T12:00:00Z"),
            ),
            projectsByDevice = mapOf(
                "d1" to listOf(
                    SidebarProjectInput(id = "pin2", cwd = "/work/pin2", name = "Pin 2", pinned = true, sortKey = "b0", archived = false, manual = true, updatedAt = "2026-12-12T12:00:00Z"),
                    SidebarProjectInput(id = "pin1", cwd = "/work/pin1", name = "Pin 1", pinned = true, sortKey = "a0", archived = false, manual = true, updatedAt = "2026-12-12T07:00:00Z"),
                ),
            ),
            sortModeByDevice = mapOf("d1" to SessionSortMode.RECENT),
        )
        assertEquals(listOf("pin1", "pin2"), pinnedAndRunning.pinned.map { it.projectId })
        assertEquals(listOf("/work/zzz-run", "/work/aaa-run"), pinnedAndRunning.regular.map { it.cwd })

        // SessionMerge.mergedSessions must be strictly transitive when mixing ranked sortKey and missing sortKey pinned sessions.
        val sA = MergedSessionSummary(id = "A", title = "A", agent = "codex", deviceId = "d1", cwd = "/work", state = "idle", pinned = true, sortKey = "F", updatedAt = "2026-12-01T00:00:00Z")
        val sB = MergedSessionSummary(id = "B", title = "B", agent = "codex", deviceId = "d1", cwd = "/work", state = "idle", pinned = true, sortKey = "V", updatedAt = "2026-12-18T00:00:00Z")
        val sC = MergedSessionSummary(id = "C", title = "C", agent = "codex", deviceId = "d2", cwd = "/work", state = "idle", pinned = true, sortKey = null, updatedAt = "2026-12-10T00:00:00Z")
        val perms = listOf(
            listOf(sA, sB, sC), listOf(sA, sC, sB),
            listOf(sB, sA, sC), listOf(sB, sC, sA),
            listOf(sC, sA, sB), listOf(sC, sB, sA),
        )
        for (perm in perms) {
            val state = SessionMergeState(
                byDevice = mapOf("d" to DeviceMergeState(status = "ok", stale = false, sessions = perm)),
            )
            assertEquals(listOf("A", "B", "C"), SessionMerge.mergedSessions(state, SessionSortMode.RECENT).map { it.id })
            assertEquals(listOf("A", "B", "C"), SessionMerge.mergedSessions(state, SessionSortMode.MANUAL).map { it.id })
        }
    }

    @Test
    fun sidebarTreeGroupsNativeProjectRootsWithoutChangingExecutionCwd() {
        val root = "/home/zhi/.zcode/workspace/b2913dd4-8d63-4407-b61d-49fa5db63e58"
        val sessions = listOf(
            MergedSessionSummary(
                id = "z1", title = "One", agent = "zcode", deviceId = "d1",
                cwd = "/home/zhi/.zcode/workspace/draft-one", state = "idle",
                projectRoot = root, projectName = "工具汇总", updatedAt = "2026-12-20T10:00:00Z",
            ),
            MergedSessionSummary(
                id = "z2", title = "Two", agent = "zcode", deviceId = "d1",
                cwd = "/home/zhi/.zcode/workspace/draft-two", state = "idle",
                projectRoot = root, projectName = "工具汇总", updatedAt = "2026-12-20T11:00:00Z",
            ),
        )
        val built = SidebarTree.buildProjects(
            deviceIds = listOf("d1"),
            sessions = sessions,
            projectsByDevice = mapOf(
                "d1" to listOf(
                    SidebarProjectInput(
                        id = "p-tools", cwd = root, name = "工具汇总", pinned = false,
                        manual = true, updatedAt = "2026-12-20T11:00:00Z",
                    ),
                ),
            ),
        )
        assertEquals(1, built.regular.size)
        assertEquals(root, built.regular.first().cwd)
        assertEquals("工具汇总", built.regular.first().name)
        assertEquals(listOf("z2", "z1"), built.regular.first().sessions.map { it.id })
        assertEquals(
            listOf("/home/zhi/.zcode/workspace/draft-two", "/home/zhi/.zcode/workspace/draft-one"),
            built.regular.first().sessions.map { it.cwd },
        )
    }

    @Test
    fun sessionMergeWatchEventTrackingAndLiveTunnelProtection() {
        val base = SessionMergeState()
        val snapEvent = AAJson.decodeFromString(
            AapSessionsWatchEvent.serializer(),
            """
            {
              "type": "sessions_snapshot",
              "sessions": [
                { "id": "s1", "agent": { "id": "claude", "title": "Claude" }, "title": "Hello", "cwd": "/work/a", "status": "running", "created_at": "2026-12-12T09:00:00Z", "updated_at": "2026-12-12T10:00:00Z" }
              ]
            }
            """.trimIndent(),
        )
        val first = SessionMerge.applyWatchEventTracked(base, "d1", snapEvent)
        assertTrue(first.changed)
        assertTrue(first.state.hasLiveTunnelSlice("d1"))

        // Identical snapshot produces changed == false (prevents unnecessary 600ms disk churn / recomposition).
        val redundant = SessionMerge.applyWatchEventTracked(first.state, "d1", snapEvent)
        assertFalse(redundant.changed)

        // Updating session metadata marks patched values and preserves live tunnel status.
        val patched = SessionMerge.patchSessionMeta(redundant.state, "d1", "s1", pinned = true, archived = true)
        assertEquals(true, patched.byDevice["d1"]?.sessions?.first()?.pinned)
        assertEquals(true, patched.byDevice["d1"]?.sessions?.first()?.archived)
        assertTrue(patched.hasLiveTunnelSlice("d1"))

        // Merging a control-plane result for d2 does not mark d2 as a live tunnel slice.
        val mergedD2 = SessionMerge.applyEvent(
            state = patched,
            source = MergeEventSource.CONTROL_PLANE,
            result = MergeDeviceResult(
                deviceId = "d2",
                status = "ok",
                value = DeviceSessionSlicePayload(projects = emptyList(), sessions = emptyList()),
            ),
            localE2eeDevices = emptySet(),
        )
        assertFalse(mergedD2.hasLiveTunnelSlice("d2"))
    }

    @Test
    fun composerLogicPartitionsSelectionsFoldsChipsMatchesCommandsAndRecallsAttachments() {
        val selections = listOf(
            AapSelection(
                id = "model",
                kind = "single",
                role = "model",
                label = "Model",
                value = JsonPrimitive("claude-opus-4"),
                options = listOf(AapSelectionOption("claude-opus-4", "Claude Opus 4 (Recommended)")),
            ),
            AapSelection(
                id = "effort",
                kind = "single",
                role = "effort",
                label = "Effort",
                value = JsonPrimitive("high"),
                options = listOf(AapSelectionOption("high", "高")),
            ),
            AapSelection(
                id = "permission",
                kind = "single",
                role = "permission",
                label = "Mode",
                value = JsonPrimitive("auto_edit"),
                options = listOf(AapSelectionOption("auto_edit", "自动编辑")),
            ),
        )
        val part = ComposerSelectionPartition.partition(selections)
        assertEquals("Claude Opus 4", part.navModelPillLabel)
        assertEquals("Claude Opus 4" to "高", part.composerModelParts())

        // cleanModelName matches Web & iOS normalization (strips suffixes, routing-group label, and gateway/provider prefixes)
        assertEquals("Claude Opus 4", ComposerSelectionPartition.cleanModelName("Claude Opus 4 (Recommended)"))
        assertEquals("GPT-5", ComposerSelectionPartition.cleanModelName("GPT-5 (Latest)"))
        assertEquals("Claude Opus 4.7", ComposerSelectionPartition.cleanModelName("Claude Opus 4.7 · routing group"))
        assertEquals("gpt-6.3-astra", ComposerSelectionPartition.cleanModelName("custom_provider:magpie/gpt-6.3-astra"))
        assertEquals("gemini-4-carbon", ComposerSelectionPartition.cleanModelName("magpie/gemini-4-carbon"))
        assertEquals("claude-opus-4-7", ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere~claude-opus-4-7"))
        assertEquals("claude-opus-4-7", ComposerSelectionPartition.cleanModelName("aa-tokens/claude-opus-4-7"))
        assertEquals("gpt-5.4", ComposerSelectionPartition.cleanModelName("auto/gpt-5.4"))
        assertEquals("deepseek-r1", ComposerSelectionPartition.cleanModelName("group/deepseek-r1"))
        assertEquals("qwen-3-coder", ComposerSelectionPartition.cleanModelName("custom_provider:openrouter/qwen-3-coder"))
        assertEquals("Claude Sonnet 4.6", ComposerSelectionPartition.cleanModelName("Claude Sonnet 4.6"))

        // Layout solver folds Permission to icon before folding Model
        val medium = ComposerChipLayoutSolver.resolve(
            availableWidth = 170.0,
            hasModel = true,
            modelFullWidth = 120.0,
            hasMode = true,
            modeFullWidth = 90.0,
            iconWidth = 32.0,
        )
        assertFalse(medium.compactModel)
        assertTrue(medium.compactMode)

        // Slash & @file mention matchers
        assertEquals("rev", SlashCommandMatcher.activeQuery("/rev"))
        assertNull(SlashCommandMatcher.activeQuery("/rev extra"))
        val cmd = AapCommand(id = "review", name = "review", title = "Code Review", execution = "send")
        val parsed = assertNotNull(SlashCommandMatcher.parseSubmission("/review src/Main.kt", listOf(cmd)))
        assertEquals("src/Main.kt", parsed.args)

        val mention = assertNotNull(FileMentionMatcher.activeMention("check @src/App", 14))
        assertEquals("src/App", mention.query)
        assertEquals(6, mention.startIndex)

        // Queued message lossless recall (`6a2e873cd`)
        val queued = AapQueuedMessage(
            id = "q1",
            parts = listOf(
                AapContentPart(type = "text", text = "请顺便检查单测"),
                AapContentPart(type = "attachment", name = "screenshot.png", mediaType = "image/png", path = "/tmp/s.png"),
            ),
            command = AapCommandInvocation(id = "review", name = "review"),
            createdAt = "2026-12-12T10:00:00Z",
        )
        val recalled = QueuedMessageRecall.extractDraft(queued)
        assertEquals("/review\n请顺便检查单测", recalled.text)
        assertEquals(1, recalled.attachmentParts.size)
        assertEquals("screenshot.png", recalled.attachmentParts.first().name)
    }

    @Test
    fun interactionDockPlanAPartitionFormGuardAndChecklistVisibility() {
        val actions = listOf(
            AapInteractionAction(id = "allow_once", kind = "button", label = "允许一次", tone = "accent"),
            AapInteractionAction(id = "allow_always", kind = "button", label = "始终允许"),
            AapInteractionAction(id = "deny_once", kind = "button", label = "拒绝", tone = "danger"),
        )
        val planA = InteractionPlanAPartition.partition(actions)
        assertEquals("allow_once", planA.bottomTrailingPrimary?.id)
        assertEquals("deny_once", planA.bottomLeadingButton?.id)
        assertEquals(listOf("allow_always"), planA.secondaryButtons.map { it.id })

        // Multi-step form prevents penultimate-step premature submit
        val fields = listOf(
            AapFormField(id = "f1", label = "选择目标", required = true, input = AapFormFieldInput(type = "text")),
            AapFormField(
                id = "f2",
                label = "确认模式",
                required = true,
                input = AapFormFieldInput(type = "single_select", options = listOf(AapSelectChoice("fast", "Fast"))),
            ),
        )
        val form0 = InteractionFormState(fields)
        val (_, notLast) = form0.validateAndBuildPayload(expectedStep = 0)
        assertIs<FormSubmitOutcome.NotOnLastStep>(notLast)

        val form1 = form0.advanceStep(expectedStep = 0)
        assertEquals(1, form1.currentStep)
        // Missing required f1 jumps back to step 0
        val (jumped, missing) = form1.validateAndBuildPayload(expectedStep = 1)
        assertIs<FormSubmitOutcome.MissingRequired>(missing)
        assertEquals(0, jumped.currentStep)

        val ready = form1.copy(textValues = mapOf("f1" to "android-v3"))
        val (_, ok) = ready.validateAndBuildPayload(expectedStep = 1)
        val submitted = assertIs<FormSubmitOutcome.Submitted>(ok)
        assertEquals("android-v3", submitted.payload["f1"].str)
        assertEquals("fast", submitted.payload["f2"].str)

        // Todo pill hides once all steps are completed
        val slot = AapSlotSummary(
            id = "todos",
            kind = "checklist",
            role = "checklist",
            title = "任务清单",
            status = "running",
            updatedAt = "2026-12-12T10:00:00Z",
            ext = mapOf(
                "aap/checklist_done" to JsonPrimitive(3),
                "aap/checklist_total" to JsonPrimitive(3),
            ),
        )
        val doneProgress = AapChecklistLogic.readProgress(slot)
        assertTrue(AapChecklistLogic.isAllCompleted(doneProgress))
        assertFalse(AapChecklistLogic.shouldDisplayPill(sessionRunning = true, slot = slot, progress = doneProgress))

        val activeSlot = slot.copy(
            ext = mapOf(
                "aap/checklist_done" to JsonPrimitive(1),
                "aap/checklist_total" to JsonPrimitive(3),
                "aap/checklist_active" to JsonPrimitive("运行测试"),
            ),
        )
        val activeProgress = AapChecklistLogic.readProgress(activeSlot)
        assertTrue(AapChecklistLogic.shouldDisplayPill(sessionRunning = true, slot = activeSlot, progress = activeProgress))
    }

    @Test
    fun liveUpdatesAndNotificationIconsEnforcePrivacyEquivalenceAndColorHash() {
        // Encrypted device strictly redacts session, agent, title, todos
        val (encCtx, encState) = LiveUpdatePrivacy.buildSanitized(
            deviceId = "dev-sec",
            deviceName = "Work Mac",
            deviceColor = "violet",
            sessionId = "secret-session",
            agentId = "claude",
            agentName = "Claude",
            encrypted = true,
            phase = LiveUpdatePhase.RUNNING,
            rawTitle = "Top secret plan",
            rawDetail = "Editing passwords",
            todoDone = 2,
            todoTotal = 5,
            updatedAtEpoch = 100.0,
        )
        assertNull(encCtx.sessionId)
        assertNull(encCtx.agentId)
        assertEquals("加密设备 · Work Mac", encState.title)
        assertFalse(encState.hasTodoProgress)

        // Normal running state strips redundant "正在运行" detail and ignores updatedAtEpoch in equality check
        val (_, s1) = LiveUpdatePrivacy.buildSanitized(
            deviceId = "dev-1",
            deviceName = "Mac",
            deviceColor = null,
            sessionId = "s1",
            agentId = "codex",
            agentName = "Codex",
            encrypted = false,
            phase = LiveUpdatePhase.RUNNING,
            rawTitle = "Build Android v3",
            rawDetail = "正在运行",
            todoDone = 1,
            todoTotal = 4,
            updatedAtEpoch = 100.0,
        )
        val (_, s2) = LiveUpdatePrivacy.buildSanitized(
            deviceId = "dev-1",
            deviceName = "Mac",
            deviceColor = null,
            sessionId = "s1",
            agentId = "codex",
            agentName = "Codex",
            encrypted = false,
            phase = LiveUpdatePhase.RUNNING,
            rawTitle = "Build Android v3",
            rawDetail = "正在运行…",
            todoDone = 1,
            todoTotal = 4,
            updatedAtEpoch = 250.0,
        )
        assertNull(s1.detail)
        assertTrue(s1.hasSameVisibleContent(s2))

        // Arbitrator prioritizes waiting_approval over running
        val chosen = LiveUpdateArbitrator.selectPrimary(
            listOf(
                LiveUpdateCandidate("d1", "s1", LiveUpdatePhase.RUNNING, 200.0, isForegroundObserved = true),
                LiveUpdateCandidate("d1", "s2", LiveUpdatePhase.WAITING_APPROVAL, 100.0, isForegroundObserved = false),
            ),
        )
        assertEquals("s2", chosen?.sessionId)

        // Notification icon spec strips agent on encrypted devices & hashes deterministically (16 colors, hash locked to first 8)
        assertEquals(16, NotificationDeviceColor.paletteOrder.size)
        assertEquals(8, NotificationDeviceColor.defaultHashPalette.size)
        for (i in 0 until 64) {
            val hashed = NotificationDeviceColor.resolve("dev-hash-$i", null)
            assertTrue(hashed in NotificationDeviceColor.defaultHashPalette)
        }
        val color1 = NotificationDeviceColor.resolve("dev-alpha", null)
        val color2 = NotificationDeviceColor.resolve("dev-alpha", null)
        assertNotNull(color1)
        assertEquals(color1, color2)
        assertEquals(NotificationDeviceColor.ROSE, NotificationDeviceColor.resolve("dev-alpha", "rose"))
        assertEquals(NotificationDeviceColor.TEAL, NotificationDeviceColor.resolve("dev-alpha", "teal"))
        assertEquals(0xFF0D9488.toInt(), NotificationDeviceColor.TEAL.uiArgb(dark = false))
        assertEquals(0xFF2DD4BF.toInt(), NotificationDeviceColor.TEAL.uiArgb(dark = true))
        assertEquals(0xFF14B8A6.toInt(), NotificationDeviceColor.TEAL.argb)
        assertEquals(NotificationDeviceColor.YELLOW, NotificationDeviceColor.resolve("dev-alpha", "yellow"))
        assertEquals(0xFFFACC15.toInt(), NotificationDeviceColor.YELLOW.uiArgb(dark = true))

        val encIcon = assertNotNull(
            NotificationIconSpec.fromPushExtras(
                mapOf(
                    "aa_device_id" to "dev-enc",
                    "aa_device_color" to "emerald",
                    "aa_agent_id" to "claude",
                    "aa_encrypted" to true,
                ),
            ),
        )
        assertNull(encIcon.agent)
        assertEquals(NotificationDeviceColor.EMERALD, encIcon.resolvedColor)

        // Verify 1:1 parity against shared SSOT contract (`contracts/aa-v3/device-palette.json`)
        val contractsDir = java.io.File(System.getProperty("aa.contracts"))
        val paletteFile = java.io.File(contractsDir, "device-palette.json")
        assertTrue(paletteFile.exists(), "Expected device palette contract at ${paletteFile.absolutePath}")
        val paletteJson = AAJson.parseToJsonElement(paletteFile.readText()).asObj!!
        assertEquals(1, paletteJson["schema_version"].int)
        assertEquals("aa-v3/device-palette", paletteJson["contract"].str)
        assertEquals(paletteJson["default_fallback_count"].int, NotificationDeviceColor.defaultHashPalette.size)
        val contractSwatches = paletteJson["swatches"].asArr!!
        assertEquals(
            contractSwatches.map { it.asObj!!["id"].str!! },
            NotificationDeviceColor.paletteOrder.map { it.wire },
        )
        contractSwatches.zip(NotificationDeviceColor.paletteOrder).forEach { (swatchEl, color) ->
            assertEquals(swatchEl.asObj!!["hex"].str!!, color.hex)
        }
        paletteJson["hash_vectors"].asArr!!.forEach { vecEl ->
            val vec = vecEl.asObj!!
            assertEquals(
                vec["expected_id"].str!!,
                NotificationDeviceColor.resolve(vec["device_id"].str!!, null)?.wire,
            )
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun bridgeLwwCoalescingBlobBypassQrParserAndHonestPushAvailability() = runTest {
        // 1. LWW coalescing collapses repeated chrome.theme during 120Hz IME animation
        val q = BridgeOutboundQueue()
        q.markReady()
        q.enqueue(NativeToWebMessage.ChromeTheme(BridgeTheme("dark", BridgeInsets(bottom = 100.0))))
        q.enqueue(NativeToWebMessage.ChromeTheme(BridgeTheme("dark", BridgeInsets(bottom = 260.0))))
        q.enqueue(NativeToWebMessage.ChromeRoute(BridgeRoute(kind = "chat", deviceId = "d1", sessionId = "s1", paired = true, userId = "u1")))
        val batch = assertNotNull(q.flushIfReady())
        assertEquals("batch", batch["type"].str)
        val msgs = batch["messages"].asArr!!
        assertEquals(2, msgs.size, "Two chrome.theme frames must coalesce into one latest frame")
        assertEquals(260.0, msgs[0].asObj?.get("insets").asObj?.get("bottom").double)
        assertEquals(true, msgs[1].asObj?.get("paired").bool)
        assertEquals("u1", msgs[1].asObj?.get("user_id").str)

        // 2. Zero-Base64 binary bypass in BridgeTransportDispatcher
        val sent = mutableListOf<NativeToWebMessage>()
        val blobBytes = ByteArray(1024) { it.toByte() }
        val dispatcher = BridgeTransportDispatcher(
            scope = this,
            sendToWeb = { sent += it },
            invokeUnary = { _, _, _, _ -> JsonObject(emptyMap()) },
            openStream = { _, _, _, _ -> flowOf() },
            proxyHttp = { _, _, _, _ ->
                ProxiedHttpResponse(200, mapOf("Content-Type" to "image/png"), blobBytes)
            },
            registerHttpBlob = { bytes, mime ->
                assertEquals("image/png", mime)
                assertEquals(1024, bytes.size)
                "https://appassets.androidplatform.net/__aa/blob/tok-1"
            },
        )
        dispatcher.handle(WebToNativeMessage.HttpRequest("req-img", "GET", "/drive/file?path=/a.png"))
        advanceUntilIdle()
        val resp = assertIs<NativeToWebMessage.HttpResponse>(sent.single())
        assertEquals("", resp.bodyBase64)
        assertEquals("https://appassets.androidplatform.net/__aa/blob/tok-1", resp.bodyBlobUrl)

        // 3. New Web -> Native messages parse cleanly
        assertIs<WebToNativeMessage.ChromeModal>(WebToNativeMessage.parseJson("""{"v":3,"type":"chrome.modal","open":true}"""))
        assertIs<WebToNativeMessage.NavOpenSession>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"nav.open_session","device_id":"d1","session_id":"s9"}"""),
        )
        assertIs<WebToNativeMessage.NavPairDevice>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"nav.pair_device","device_id":"d1"}"""),
        )

        // 4. QR Parser handles login JSON, /claim URL, and rejects retired aa-pair://
        val qrLogin = MobileQrParser.parse(
            """{"type":"agents-anywhere.mobile-login","version":3,"serverUrl":"https://aa.example","userId":"u1","userLabel":"Alice","loginToken":"tok-9"}""",
        )
        val parsedQr = assertIs<MobileQrScanOutcome.MobileLogin>(qrLogin)
        assertEquals("https://aa.example", parsedQr.payload.resolvedServerUrl)
        assertIs<MobileQrScanOutcome.ClaimUrl>(MobileQrParser.parse("https://aa.example/claim?code=ABCD"))
        val legacyErr = assertIs<MobileQrScanOutcome.Invalid>(MobileQrParser.parse("aa-pair://v1?device=d1"))
        assertTrue(legacyErr.message.contains("已停用"))

        // 5. Honest PushAvailability via /readyz fallback when /push/config returns 404
        val registrar = object : PushTokenRegistrar {
            override suspend fun fetchPushConfig(): PushConfigResponse =
                throw ControlHttpException(404, "not_found", "Not Found")

            override suspend fun fetchReadyzPushConfig(): PushConfigResponse =
                PushConfigResponse(androidRoute = "disabled")

            override suspend fun putPushToken(clientId: String, token: String, label: String?) = Unit
            override suspend fun deletePushToken(clientId: String) = Unit
        }
        val provider = object : PushTokenProvider {
            override val isConfigured: Boolean = true
            override fun activateAfterConsent(): String = "reg-1"
            override fun currentRegistrationId(): String = "reg-1"
        }
        val coord = PushCoordinator(registrar, provider)
        val st = coord.syncRegistration("cid-1", enabledByUser = true, privacyConsented = true)
        assertEquals(AndroidPushRoute.DISABLED, st.activeRoute)
        assertEquals(PushAvailability.SERVER_DISABLED, st.availability(userEnabled = true, osPermissionGranted = true))

        // 6. PushPayloadParser strips agent on encrypted device
        val encPush = assertNotNull(
            PushPayloadParser.parse(
                mapOf(
                    "aa_device_id" to "d1",
                    "aa_session_id" to "s1",
                    "aa_agent_id" to "claude",
                    "aa_device_color" to "blue",
                    "aa_encrypted" to true,
                ),
            ),
        )
        assertNull(encPush.sessionId)
        assertNull(encPush.agentId)
        assertEquals("blue", encPush.deviceColor)
    }

    @Test
    fun composerSessionAccessCanInteractAllowsMissingAapInteractCapability() {
        fun sessionWithCaps(caps: Map<String, AapCapabilityState>) = AapSession(
            id = "s-approval",
            agent = AapAgentRef(id = "antigravity", title = "Antigravity"),
            title = "Approval test",
            status = "waiting_interaction",
            createdAt = "2026-12-15T00:00:00Z",
            updatedAt = "2026-12-15T00:00:00Z",
            capabilities = caps,
        )

        // Standard AAP v0.1 session: NO "interact" key in capabilities, and "send" is unavailable due to waiting_interaction.
        val standardWaiting = sessionWithCaps(
            mapOf(
                "send" to AapCapabilityState(supported = true, available = false, reason = "waiting_interaction"),
                "interrupt" to AapCapabilityState(supported = true, available = true),
            ),
        )
        assertTrue(ComposerSessionAccess.canInteract(standardWaiting, isOffline = false))
        assertFalse(ComposerSessionAccess.canInteract(standardWaiting, isOffline = true))
        assertFalse(ComposerSessionAccess.canInteract(standardWaiting, isOffline = false, isDeviceDowngraded = true))
        assertFalse(ComposerSessionAccess.canInteract(standardWaiting, isOffline = false, isUnpairedEncrypted = true))

        // Locked by another writer disables interaction.
        val lockedByWriter = sessionWithCaps(
            mapOf(
                "send" to AapCapabilityState(supported = true, available = false, reason = "locked_by_other_writer"),
            ),
        )
        assertFalse(ComposerSessionAccess.canInteract(lockedByWriter, isOffline = false))

        // Explicit optional "interact" capability honors unsupported / locked_by_other_writer, while allowing transient reasons.
        val interactUnsupported = sessionWithCaps(
            mapOf("interact" to AapCapabilityState(supported = false, available = false)),
        )
        assertFalse(ComposerSessionAccess.canInteract(interactUnsupported, isOffline = false))

        val interactLocked = sessionWithCaps(
            mapOf("interact" to AapCapabilityState(supported = true, available = false, reason = "locked_by_other_writer")),
        )
        assertFalse(ComposerSessionAccess.canInteract(interactLocked, isOffline = false))

        val interactTransient = sessionWithCaps(
            mapOf("interact" to AapCapabilityState(supported = true, available = false, reason = "turn_running")),
        )
        assertTrue(ComposerSessionAccess.canInteract(interactTransient, isOffline = false))
    }

    @Test
    fun aapSessionDecodesCodexProviderLockAndLegacyPayloadsCleanly() {
        val lockedJson = """
            {
              "id": "codex:t-1",
              "agent": { "id": "codex", "title": "Codex" },
              "title": "Old AA Thread",
              "cwd": "/tmp/repo",
              "status": "idle",
              "created_at": "2026-12-16T00:00:00Z",
              "updated_at": "2026-12-16T00:00:10Z",
              "capabilities": {
                "send": { "supported": true, "available": false, "reason": "model_provider_not_configured" },
                "fork": { "supported": true, "available": true }
              },
              "ext": {
                "codex/thread_model_provider": "aa",
                "codex/active_model_provider": "custom",
                "codex/available_model_providers": [
                  { "id": "custom", "name": "custom" },
                  { "id": "openai", "name": "OpenAI" }
                ]
              }
            }
        """.trimIndent()
        val locked = AAJson.decodeFromString(AapSession.serializer(), lockedJson)
        assertTrue(locked.isProviderUnavailable)
        assertEquals("aa", locked.providerLock?.threadProvider)
        assertEquals("custom", locked.providerLock?.activeProvider)
        assertEquals(
            listOf(
                dev.agentsanywhere.v3.core.aap.AapProviderOption("custom", "custom"),
                dev.agentsanywhere.v3.core.aap.AapProviderOption("openai", "OpenAI"),
            ),
            locked.providerLock?.availableProviders,
        )
        assertTrue(
            ComposerSessionAccess.isSessionReadOnly(
                session = locked,
                isRunning = false,
                isWaitingInteraction = false,
                canQueue = false,
                canSteer = false,
            ),
        )

        // Backward-compat: older payloads missing ext decode without error.
        val legacyJson = """
            {
              "id": "codex:t-2",
              "agent": { "id": "codex", "title": "Codex" },
              "title": "Legacy Locked",
              "status": "idle",
              "created_at": "2026-12-16T00:00:00Z",
              "updated_at": "2026-12-16T00:00:10Z",
              "capabilities": {
                "send": { "supported": true, "available": false, "reason": "model_provider_not_configured" }
              }
            }
        """.trimIndent()
        val legacy = AAJson.decodeFromString(AapSession.serializer(), legacyJson)
        assertTrue(legacy.isProviderUnavailable)
        assertNull(legacy.providerLock?.threadProvider)
        assertTrue(legacy.providerLock?.availableProviders?.isEmpty() == true)
    }
}
