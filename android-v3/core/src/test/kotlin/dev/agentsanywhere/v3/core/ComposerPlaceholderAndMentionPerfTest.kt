package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.composer.ComposerSessionAccess
import dev.agentsanywhere.v3.core.composer.MentionCandidateFilter
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarTree
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ComposerPlaceholderAndMentionPerfTest {
    @Test
    fun `readyCandidates returns 4 progressive tiers with agent name or fallback`() {
        assertEquals(
            listOf(
                "@ 添加上下文，/调用技能与指令",
                "@ 添加上下文，/调用指令",
                "@ 上下文，/指令",
                "Codex…",
            ),
            ComposerPlaceholderPolicy.readyCandidates("  Codex  "),
        )
        assertEquals(
            listOf(
                "@ 添加上下文，/调用技能与指令",
                "@ 添加上下文，/调用指令",
                "@ 上下文，/指令",
                "发消息…",
            ),
            ComposerPlaceholderPolicy.readyCandidates(null),
        )
        assertEquals("发消息…", ComposerPlaceholderPolicy.readyCandidates("   ").last())
    }

    @Test
    fun `selectFitting picks longest candidate fitting available width`() {
        val candidates = ComposerPlaceholderPolicy.readyCandidates("Claude Code")
        // Simulate 10px per character: lengths are 16 (160px), 13 (130px), 9 (90px), 12 (fallback).
        val measure: (String) -> Float = { it.length * 10f }

        assertEquals("@ 添加上下文，/调用技能与指令", ComposerPlaceholderPolicy.selectFitting(candidates, 220f, measure))
        assertEquals("@ 添加上下文，/调用技能与指令", ComposerPlaceholderPolicy.selectFitting(candidates, 160f, measure))
        assertEquals("@ 添加上下文，/调用指令", ComposerPlaceholderPolicy.selectFitting(candidates, 159f, measure))
        assertEquals("@ 添加上下文，/调用指令", ComposerPlaceholderPolicy.selectFitting(candidates, 130f, measure))
        assertEquals("@ 上下文，/指令", ComposerPlaceholderPolicy.selectFitting(candidates, 129f, measure))
        assertEquals("@ 上下文，/指令", ComposerPlaceholderPolicy.selectFitting(candidates, 90f, measure))
        assertEquals("Claude Code…", ComposerPlaceholderPolicy.selectFitting(candidates, 89f, measure))
        assertEquals("Claude Code…", ComposerPlaceholderPolicy.selectFitting(candidates, 0f, measure))
    }

    @Test
    fun `isSessionReadOnly distinguishes permanent read-only from running and waiting states`() {
        fun makeSession(sendCap: AapCapabilityState?): AapSession = AapSession(
            id = "s-1",
            agent = AapAgentRef(id = "codex", title = "Codex"),
            title = "Test",
            status = "idle",
            createdAt = "2026-12-14T00:00:00Z",
            updatedAt = "2026-12-14T00:00:00Z",
            capabilities = if (sendCap != null) mapOf("send" to sendCap) else emptyMap(),
        )

        assertFalse(ComposerSessionAccess.isSessionReadOnly(null, false, false, true, false))
        assertFalse(ComposerSessionAccess.isSessionReadOnly(makeSession(null), false, false, true, false))
        assertFalse(
            ComposerSessionAccess.isSessionReadOnly(
                makeSession(AapCapabilityState(supported = true, available = true)),
                isRunning = false,
                isWaitingInteraction = false,
                canQueue = true,
                canSteer = false,
            ),
        )
        assertTrue(
            ComposerSessionAccess.isSessionReadOnly(
                makeSession(AapCapabilityState(supported = false, available = false)),
                isRunning = false,
                isWaitingInteraction = false,
                canQueue = true,
                canSteer = false,
            ),
        )
        assertTrue(
            ComposerSessionAccess.isSessionReadOnly(
                makeSession(AapCapabilityState(supported = true, available = false, reason = "locked_by_other_writer")),
                isRunning = false,
                isWaitingInteraction = false,
                canQueue = true,
                canSteer = false,
            ),
        )
        // Transient turn_running and waiting_interaction MUST NOT be marked read-only.
        assertFalse(
            ComposerSessionAccess.isSessionReadOnly(
                makeSession(AapCapabilityState(supported = true, available = false, reason = "turn_running")),
                isRunning = true,
                isWaitingInteraction = false,
                canQueue = true,
                canSteer = false,
            ),
        )
        assertFalse(
            ComposerSessionAccess.isSessionReadOnly(
                makeSession(AapCapabilityState(supported = true, available = false, reason = "waiting_interaction")),
                isRunning = true,
                isWaitingInteraction = true,
                canQueue = false,
                canSteer = false,
            ),
        )
    }

    @Test
    fun `selectTopSessions empty query fast-paths Top-K without metadata or formatting overhead`() {
        val sessions = buildList {
            // 2 older pinned sessions at front (matching SessionMerge.mergedSessions order)
            add(syntheticSession("dev1", "s-pinned-old", "Pinned old", "2026-12-01T00:00:00Z", pinned = true))
            add(syntheticSession("dev2", "s-pinned-other", "Pinned other", "2026-12-02T00:00:00Z", pinned = true))
            // 600 unpinned sessions sorted descending by updatedAt across dev1 and dev2
            for (i in 600 downTo 1) {
                val dev = if (i % 2 == 0) "dev1" else "dev2"
                val day = (i / 24) + 1
                val hour = i % 24
                val ts = "2026-12-${day.toString().padStart(2, '0')}T${hour.toString().padStart(2, '0')}:00:00Z"
                add(syntheticSession(dev, "s-$i", "Session #$i", ts, pinned = false))
            }
        }

        var metadataCalls = 0
        val top = MentionCandidateFilter.selectTopSessions(
            sessions = sessions,
            activeDeviceId = "dev1",
            currentSessionId = "s-600", // self session MUST be excluded
            parsedQuery = MentionCandidateFilter.parseQuery(""),
            limit = 4,
            deviceNameOf = { metadataCalls++; it },
            agentNameOf = { metadataCalls++; it },
            projectDisplayNameOf = { metadataCalls++; it },
        )

        assertEquals(0, metadataCalls, "Empty query fast-path must not resolve metadata before Top-K")
        assertEquals(listOf("s-598", "s-596", "s-594", "s-592"), top.map { it.id })

        // When active device has fewer than K sessions, fill remainder with latest cross-device sessions.
        val sparse = listOf(
            syntheticSession("dev1", "self", "Current", "2026-12-14T12:00:00Z"),
            syntheticSession("dev1", "local-1", "Local 1", "2026-12-14T11:00:00Z"),
            syntheticSession("dev2", "remote-1", "Remote 1", "2026-12-14T11:30:00Z"),
            syntheticSession("dev2", "remote-2", "Remote 2", "2026-12-14T10:30:00Z"),
            syntheticSession("dev2", "remote-3", "Remote 3", "2026-12-14T09:30:00Z"),
        )
        val filled = MentionCandidateFilter.selectTopSessions(
            sessions = sparse,
            activeDeviceId = "dev1",
            currentSessionId = "self",
            parsedQuery = MentionCandidateFilter.parseQuery(""),
            limit = 3,
            deviceNameOf = { it },
            agentNameOf = { it },
            projectDisplayNameOf = { it },
        )
        assertEquals(listOf("local-1", "remote-1", "remote-2"), filled.map { it.id })
    }

    @Test
    fun `selectTopSessions non-empty query ranks multi-token matches and skips lazy project lookup when unneeded`() {
        val sessions = listOf(
            syntheticSession("dev2", "s-exact", "login", "2026-12-14T08:00:00Z", agent = "codex"),
            syntheticSession("dev1", "s-prefix", "login flow", "2026-12-14T09:00:00Z", agent = "codex"),
            syntheticSession("dev1", "s-contains", "fix login bug", "2026-12-14T10:00:00Z", agent = "claude"),
            syntheticSession("dev1", "s-self", "login", "2026-12-14T12:00:00Z", agent = "codex"),
            syntheticSession("dev2", "s-miss", "unrelated chat", "2026-12-14T11:00:00Z", cwd = "/Users/dev/login-app"),
        )

        var projectLookupCount = 0
        val hits = MentionCandidateFilter.selectTopSessions(
            sessions = sessions,
            activeDeviceId = "dev1",
            currentSessionId = "s-self",
            parsedQuery = MentionCandidateFilter.parseQuery("login"),
            limit = 3,
            deviceNameOf = { if (it == "dev1") "MacBook" else "Linux" },
            agentNameOf = { it },
            projectDisplayNameOf = { cwd ->
                projectLookupCount++
                SidebarTree.formatProjectDisplayName(cwd, null, "主目录")
            },
        )

        // s-exact (4.0) > s-prefix (3.0 + 0.25) > s-contains (2.0 + 0.25); s-self excluded
        assertEquals(listOf("s-exact", "s-prefix", "s-contains"), hits.map { it.id })
        // Only s-miss had to fall back to lazy projectDisplayNameOf? Even s-miss matches cwd directly!
        assertEquals(0, projectLookupCount)
    }

    @Test
    fun `SidebarTree path normalization cache and memoized buildProjects stay consistent`() {
        val worktree = "/Users/alice/code/repo/.claude/worktrees/feature-a/"
        assertEquals("/Users/alice/code/repo", SidebarTree.projectCwdOf(worktree))
        assertEquals("/Users/alice/code/repo", SidebarTree.projectCwdOf(worktree)) // cache hit

        assertEquals("~/code/repo", SidebarTree.tildePath("/Users/alice/code/repo/"))
        assertEquals("~/code/repo", SidebarTree.tildePath("/Users/alice/code/repo/")) // cache hit

        assertTrue(SidebarTree.isThrowawayPath("/private/tmp/scratch"))
        assertTrue(SidebarTree.isThrowawayPath("/private/tmp/scratch")) // cache hit
        assertFalse(SidebarTree.isThrowawayPath("/Users/alice/code/repo"))

        val manySessions = (1..300).map { idx ->
            val cwd = when (idx % 3) {
                0 -> "/Users/alice/code/repo-a"
                1 -> "/Users/alice/code/repo-b/.claude/worktrees/wt-$idx"
                else -> "/tmp/throwaway-$idx"
            }
            syntheticSession(
                deviceId = "dev1",
                id = "sess-$idx",
                title = "Task $idx",
                updatedAt = "2026-12-14T00:${(idx % 60).toString().padStart(2, '0')}:00Z",
                cwd = cwd,
            )
        }
        val sections = SidebarTree.buildProjects(
            deviceIds = listOf("dev1"),
            sessions = manySessions,
            projectsByDevice = mapOf(
                "dev1" to listOf(
                    SidebarProjectInput(id = "p1", cwd = "/Users/alice/code/repo-a", name = "Repo A", pinned = true),
                ),
            ),
        )
        assertEquals(1, sections.pinned.size)
        assertEquals("Repo A", sections.pinned.first().name)
        assertEquals(100, sections.pinned.first().sessions.size)
        assertEquals(1, sections.regular.size)
        assertEquals("/Users/alice/code/repo-b", sections.regular.first().cwd)
        assertEquals(100, sections.regular.first().sessions.size)
        assertEquals(100, sections.recentTemporary.size)
    }

    private fun syntheticSession(
        deviceId: String,
        id: String,
        title: String,
        updatedAt: String,
        agent: String = "codex",
        cwd: String = "/Users/alice/code/app",
        pinned: Boolean = false,
    ): MergedSessionSummary = MergedSessionSummary(
        id = id,
        deviceId = deviceId,
        agent = agent,
        title = title,
        cwd = cwd,
        updatedAt = updatedAt,
        state = "idle",
        pinned = pinned,
        archived = false,
        hidden = false,
        unread = false,
    )
}
