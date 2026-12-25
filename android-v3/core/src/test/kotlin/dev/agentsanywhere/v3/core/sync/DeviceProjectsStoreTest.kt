package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class DeviceProjectsStoreTest {

    private fun project(
        id: String,
        cwd: String = "/work/$id",
        name: String = id.uppercase(),
        pinned: Boolean = false,
        archived: Boolean = false,
        sortKey: String = "",
        updatedAt: String = "2026-12-19T10:00:00Z",
    ): SidebarProjectInput = SidebarProjectInput(
        id = id,
        cwd = cwd,
        name = name,
        pinned = pinned,
        manual = true,
        sortKey = sortKey,
        archived = archived,
        updatedAt = updatedAt,
    )

    @Test
    fun staleFullRefreshNeverResurrectsDeletedProjectAfterDeleteAndConcurrentWatchUpdate() {
        val acct = "acct-1"
        val dev1 = "dev-1"
        val store = DeviceProjectsStore(acct)
        val projA = project("proj-a", name = "Alpha")
        val projB = project("proj-b", name = "Beta")

        // Initial snapshot: [A, B]
        val initToken = store.beginRefresh(acct, dev1)
        assertTrue(store.commitRefresh(initToken, listOf(projA, projB)))
        assertEquals(listOf("proj-a", "proj-b"), store.projectsForDevice(dev1).map { it.id })

        // 1. Stale full refresh begins BEFORE user deletes A
        val staleRefreshToken = store.beginRefresh(acct, dev1)

        // 2. User deletes A and delete commits
        val delToken = store.beginDelete(acct, dev1, projectId = "proj-a")
        assertEquals(listOf("proj-b"), store.projectsForDevice(dev1).map { it.id })
        assertTrue(store.commitDelete(delToken))

        // 3. Watch stream delivers an update to B (B -> B')
        val projBUpdated = projB.copy(name = "Beta Renamed", pinned = true)
        assertTrue(store.applyWatchProjectsUpdated(acct, dev1, listOf(projBUpdated)))
        assertEquals(listOf(projBUpdated), store.projectsForDevice(dev1))

        // 4. Stale refresh started before delete A finally returns [A, B]
        assertFalse(
            store.commitRefresh(staleRefreshToken, listOf(projA, projB)),
            "Stale refresh started before delete/watch MUST be discarded",
        )

        // Result: A stays deleted, B' is preserved!
        assertEquals(listOf(projBUpdated), store.projectsForDevice(dev1))
    }

    @Test
    fun fullRefreshAcrossMultipleDevicesDiscardsOnlyMutatedDeviceWhileAcceptingUntouchedDevice() {
        val acct = "acct-1"
        val dev1 = "dev-1"
        val dev2 = "dev-2"
        val store = DeviceProjectsStore(acct)

        val projA = project("proj-a")
        val projB = project("proj-b")
        val projC = project("proj-c")

        val initTokens = store.beginFullRefresh(acct, listOf(dev1, dev2))
        store.commitFullRefresh(initTokens, mapOf(dev1 to listOf(projA, projB), dev2 to emptyList()))

        // Full refresh starts across both devices
        val batchTokens = store.beginFullRefresh(acct, listOf(dev1, dev2))

        // Mutate ONLY dev1 (delete A)
        val delToken = store.beginDelete(acct, dev1, projectId = "proj-a")
        store.commitDelete(delToken)

        // Full refresh finishes with stale dev1=[A, B] and fresh dev2=[C]
        val accepted = store.commitFullRefresh(
            batchTokens,
            mapOf(
                dev1 to listOf(projA, projB),
                dev2 to listOf(projC),
            ),
        )

        assertEquals(setOf(dev2), accepted)
        assertEquals(listOf(projB), store.projectsForDevice(dev1))
        assertEquals(listOf(projC), store.projectsForDevice(dev2))
    }

    @Test
    fun scopedFailureRollbackRestoresOnlyFailedProjectAndPreservesConcurrentWatchAndOtherMutations() {
        val acct = "acct-1"
        val dev1 = "dev-1"
        val store = DeviceProjectsStore(acct)
        val projA = project("proj-a", name = "Alpha")
        val projB = project("proj-b", name = "Beta", pinned = false)
        val projC = project("proj-c", name = "Gamma", pinned = false)

        val initToken = store.beginRefresh(acct, dev1)
        assertTrue(store.commitRefresh(initToken, listOf(projA, projB, projC)))

        // 1. User optimistically deletes A (RPC still in flight)
        val delA = store.beginDelete(acct, dev1, projectId = "proj-a")
        assertEquals(listOf("proj-b", "proj-c"), store.projectsForDevice(dev1).map { it.id })

        // 2. Concurrently, watch updates B on server (server still has A because delete hasn't landed)
        val projBWatch = projB.copy(name = "Beta Live")
        assertTrue(store.applyWatchProjectsUpdated(acct, dev1, listOf(projA, projBWatch, projC)))
        // Visible list reflects B's live update while keeping A optimistically hidden until delete resolves
        assertEquals(listOf(projBWatch, projC), store.projectsForDevice(dev1))

        // 3. Concurrently, user pins C and that mutation SUCCEEDS
        val pinC = store.beginUpdate(acct, dev1, projectId = "proj-c", pinned = true)
        val projCPinned = projC.copy(pinned = true)
        assertTrue(store.commitUpdate(pinC, projCPinned))

        // 4. Now delete A FAILS and rolls back -> ONLY A is restored; B's watch update and C's pin stay intact!
        assertTrue(store.rollbackMutation(delA))
        assertEquals(listOf(projA, projBWatch, projCPinned), store.projectsForDevice(dev1))
    }

    @Test
    fun reorderProtectionDoesNotRelyOnUpdatedAtAndScopedRollbackPreservesConcurrentEdits() {
        val acct = "acct-1"
        val dev1 = "dev-1"
        val store = DeviceProjectsStore(acct)
        val sameTs = "2026-12-19T10:00:00Z"
        val projA = project("proj-a", name = "Alpha", sortKey = "100", updatedAt = sameTs)
        val projB = project("proj-b", name = "Beta", sortKey = "200", updatedAt = sameTs)

        store.commitRefresh(store.beginRefresh(acct, dev1), listOf(projA, projB))

        // Stale refresh starts BEFORE reorder
        val staleRefresh = store.beginRefresh(acct, dev1)

        // Reorder A after B with identical updatedAt (no updatedAt bump required)
        val reorderToken = store.beginReorder(
            accountScope = acct,
            deviceId = dev1,
            projectId = "proj-a",
            targetSortKey = "300",
            prevId = "proj-b",
        )
        assertEquals(listOf("proj-b", "proj-a"), store.projectsForDevice(dev1).map { it.id })
        assertEquals("300", store.projectsForDevice(dev1).last().sortKey)

        // Commit reorder with same timestamp
        val projAReordered = projA.copy(sortKey = "300", updatedAt = sameTs)
        assertTrue(store.commitReorder(reorderToken, projAReordered))

        // Even if stale refresh returns old order with a NEWER updatedAt, version counter discards it!
        val staleWithNewerTs = listOf(
            projA.copy(updatedAt = "2026-12-19T11:00:00Z"),
            projB.copy(updatedAt = "2026-12-19T11:00:00Z"),
        )
        assertFalse(store.commitRefresh(staleRefresh, staleWithNewerTs))
        assertEquals(listOf(projB, projAReordered), store.projectsForDevice(dev1))

        // Now test failed reorder rollback while B is concurrently updated via watch
        val failingReorder = store.beginReorder(
            accountScope = acct,
            deviceId = dev1,
            projectId = "proj-a",
            targetSortKey = "050",
            nextId = "proj-b",
        )
        assertEquals(listOf("proj-a", "proj-b"), store.projectsForDevice(dev1).map { it.id })

        val projBWatch = projB.copy(name = "Beta Renamed")
        assertTrue(store.applyWatchProjectsUpdated(acct, dev1, listOf(projBWatch, projAReordered)))

        assertTrue(store.rollbackMutation(failingReorder))
        assertEquals(listOf(projBWatch, projAReordered), store.projectsForDevice(dev1))
    }

    @Test
    fun accountSwitchDeviceRemovalAndStaleInitialWatchSnapshotAreStrictlyIsolated() {
        val store = DeviceProjectsStore("acct-1")
        val dev1 = "dev-1"
        val projA = project("proj-a")
        val projB = project("proj-b")

        // 1. Watch stream opens before delete A -> initial snapshot with A must NOT resurrect A
        store.commitRefresh(store.beginRefresh("acct-1", dev1), listOf(projA, projB))
        val watchToken = store.beginWatchStream("acct-1", dev1)
        val delA = store.beginDelete("acct-1", dev1, projectId = "proj-a")
        store.commitDelete(delA)
        assertFalse(
            store.applyWatchSnapshot(watchToken, listOf(projA, projB)),
            "Initial watch snapshot opened before delete must be discarded",
        )
        assertEquals(listOf(projB), store.projectsForDevice(dev1))

        // 2. Refresh in flight when device is removed/unpaired must NOT resurrect removed device
        val refreshBeforeRemove = store.beginRefresh("acct-1", dev1)
        store.removeDevice("acct-1", dev1)
        assertFalse(store.commitRefresh(refreshBeforeRemove, listOf(projB)))
        assertTrue(store.projectsForDevice(dev1).isEmpty())

        // 3. Account switch (even switching A -> B -> A) invalidates previous account's tokens
        val acct1Refresh = store.beginRefresh("acct-1", dev1)
        store.switchAccount("acct-2")
        assertFalse(store.commitRefresh(acct1Refresh, listOf(projA)))
        store.switchAccount("acct-1")
        assertFalse(
            store.commitRefresh(acct1Refresh, listOf(projA)),
            "Old token from previous session of same account must still be rejected by accountEpoch",
        )
        assertTrue(store.snapshotMap().isEmpty())
    }

    @Test
    fun lateProjectMutationCommitsAfterRemoveDeviceNeverResurrectRemovedDeviceCache() {
        val acct = "acct-1"
        val dev1 = "dev-1"
        val dev2 = "dev-2"
        val store = DeviceProjectsStore(acct)
        val projA = project("proj-a", name = "Alpha", sortKey = "100")
        val projB = project("proj-b", name = "Beta", sortKey = "200")

        // Seed dev-1 and dev-2
        assertTrue(store.commitRefresh(store.beginRefresh(acct, dev1), listOf(projA, projB)))
        assertTrue(store.commitRefresh(store.beginRefresh(acct, dev2), listOf(projA)))

        // Start create, update, reorder, delete mutations and open watch stream on dev-1
        val createToken = store.beginCreate(acct, dev1, cwd = "/work/proj-c", name = "Gamma")
        val updateToken = store.beginUpdate(acct, dev1, projectId = "proj-a", name = "Alpha v2")
        val reorderToken = store.beginReorder(acct, dev1, projectId = "proj-b", targetSortKey = "050", nextId = "proj-a")
        val deleteToken = store.beginDelete(acct, dev1, projectId = "proj-a")
        val watchToken = store.beginWatchStream(acct, dev1)
        val genBeforeRemove = store.deviceGeneration(dev1)

        // Device dev-1 is removed while all those mutations are in flight
        store.removeDevice(acct, dev1)
        assertEquals(genBeforeRemove + 1L, store.deviceGeneration(dev1))
        assertTrue(store.projectsForDevice(dev1).isEmpty())
        assertFalse(dev1 in store.snapshotMap())
        assertFalse(store.isCurrentDeviceLifecycle(createToken))
        assertFalse(store.isCurrentDeviceLifecycle(watchToken))

        // Late RPCs succeed and try to commit -> ALL MUST return false and write ZERO records!
        val createdItem = project("proj-c", name = "Gamma", sortKey = "300")
        val updatedItem = projA.copy(name = "Alpha v2")
        val reorderedItem = projB.copy(sortKey = "050")

        assertFalse(store.commitCreate(createToken, createdItem))
        assertTrue(store.projectsForDevice(dev1).isEmpty())
        assertFalse(dev1 in store.snapshotMap())

        assertFalse(store.commitUpdate(updateToken, updatedItem))
        assertTrue(store.projectsForDevice(dev1).isEmpty())
        assertFalse(dev1 in store.snapshotMap())

        assertFalse(store.commitReorder(reorderToken, reorderedItem))
        assertTrue(store.projectsForDevice(dev1).isEmpty())
        assertFalse(dev1 in store.snapshotMap())

        assertFalse(store.commitDelete(deleteToken))
        assertTrue(store.projectsForDevice(dev1).isEmpty())
        assertFalse(dev1 in store.snapshotMap())

        assertFalse(store.rollbackMutation(updateToken))
        assertFalse(dev1 in store.snapshotMap())

        // Late watch update from removed device's stream must also be rejected
        assertFalse(store.applyWatchProjectsUpdated(watchToken, listOf(projA, projB)))
        assertFalse(dev1 in store.snapshotMap())

        // Even if dev-1 is later re-paired and seeded fresh, old-lifecycle tokens STILL cannot mutate it!
        val freshProj = project("proj-fresh", name = "Fresh")
        assertTrue(store.commitRefresh(store.beginRefresh(acct, dev1), listOf(freshProj)))
        assertFalse(store.commitCreate(createToken, createdItem))
        assertFalse(store.commitUpdate(updateToken, updatedItem))
        assertFalse(store.commitReorder(reorderToken, reorderedItem))
        assertEquals(listOf(freshProj), store.projectsForDevice(dev1))

        // retainDevices also invalidates in-flight mutations on dropped devices
        val retainedCreate = store.beginCreate(acct, dev1, cwd = "/work/proj-d", name = "Delta")
        store.retainDevices(acct, setOf(dev2))
        assertFalse(dev1 in store.snapshotMap())
        assertFalse(store.commitCreate(retainedCreate, project("proj-d", name = "Delta")))
        assertFalse(dev1 in store.snapshotMap())

        // Unaffected dev-2 stays completely intact
        assertEquals(listOf(projA), store.projectsForDevice(dev2))
    }

    @Test
    fun compoundEnsureThenUpdateAbortsBeforeFollowUpRpcOnDeviceRemovalOrAccountSwitch() = runTest {
        // Case 1: Device removed while `ensureProject` is in flight -> follow-up `updateProject` MUST NOT run.
        run {
            var activeScope = "acct-1"
            val presentDevices = mutableSetOf("dev-1")
            val store = DeviceProjectsStore(activeScope)
            val coordinator = DeviceProjectMutationCoordinator(
                store = store,
                currentAccountScope = { activeScope },
                isDevicePresent = { it in presentDevices },
                onSnapshotChanged = {},
            )

            var ensureCalls = 0
            var updateCalls = 0
            val outcome = coordinator.ensureAndUpdateProject(
                deviceId = "dev-1",
                projectId = null,
                cwd = "/work/app",
                fallbackName = "App",
                pinned = false,
                archived = true,
                performEnsure = {
                    ensureCalls += 1
                    presentDevices.remove("dev-1")
                    store.removeDevice(activeScope, "dev-1")
                    "proj-ensured-1"
                },
                performUpdate = { resolvedId ->
                    updateCalls += 1
                    project(resolvedId, cwd = "/work/app", name = "App", archived = true)
                },
                fallbackCommitted = { resolvedId ->
                    project(resolvedId, cwd = "/work/app", name = "App", archived = true)
                },
            )

            assertIs<ProjectMutationResult.AbortedStale>(outcome)
            assertEquals(1, ensureCalls)
            assertEquals(0, updateCalls, "Follow-up updateProject MUST NOT run after device removal")
            assertTrue(store.projectsForDevice("dev-1").isEmpty())
            assertFalse("dev-1" in store.snapshotMap())
        }

        // Case 2: Account switched (`acct-1` -> `acct-2`, and even back to `acct-1`) while `ensureProject` is in flight
        // -> follow-up `updateProject` MUST NOT run.
        run {
            var activeScope = "acct-1"
            val presentDevices = mutableSetOf("dev-1")
            val store = DeviceProjectsStore(activeScope)
            val coordinator = DeviceProjectMutationCoordinator(
                store = store,
                currentAccountScope = { activeScope },
                isDevicePresent = { it in presentDevices },
                onSnapshotChanged = {},
            )

            var updateCalls = 0
            val outcome = coordinator.ensureAndUpdateProject(
                deviceId = "dev-1",
                projectId = null,
                cwd = "/work/app",
                fallbackName = "App",
                name = "Renamed",
                performEnsure = {
                    activeScope = "acct-2"
                    store.switchAccount("acct-2")
                    activeScope = "acct-1"
                    store.switchAccount("acct-1")
                    "proj-ensured-2"
                },
                performUpdate = { resolvedId ->
                    updateCalls += 1
                    project(resolvedId, cwd = "/work/app", name = "Renamed")
                },
                fallbackCommitted = { resolvedId ->
                    project(resolvedId, cwd = "/work/app", name = "Renamed")
                },
            )

            assertIs<ProjectMutationResult.AbortedStale>(outcome)
            assertEquals(0, updateCalls, "Follow-up updateProject MUST NOT run after account switch")
            assertTrue(store.snapshotMap().isEmpty())
        }

        // Case 3: Device removed and re-paired (same ID still present, generation bumped) while `ensureProject` is in flight
        // -> follow-up `updateProject` MUST NOT run and fresh re-paired cache stays untouched.
        run {
            val activeScope = "acct-1"
            val presentDevices = mutableSetOf("dev-1")
            val store = DeviceProjectsStore(activeScope)
            val coordinator = DeviceProjectMutationCoordinator(
                store = store,
                currentAccountScope = { activeScope },
                isDevicePresent = { it in presentDevices },
                onSnapshotChanged = {},
            )

            val freshProj = project("proj-fresh", cwd = "/work/fresh", name = "Fresh")
            var updateCalls = 0
            val outcome = coordinator.ensureAndUpdateProject(
                deviceId = "dev-1",
                projectId = null,
                cwd = "/work/stale",
                fallbackName = "Stale",
                pinned = true,
                performEnsure = {
                    store.removeDevice(activeScope, "dev-1")
                    store.commitRefresh(store.beginRefresh(activeScope, "dev-1"), listOf(freshProj))
                    "proj-stale"
                },
                performUpdate = { resolvedId ->
                    updateCalls += 1
                    project(resolvedId, cwd = "/work/stale", name = "Stale", pinned = true)
                },
                fallbackCommitted = { resolvedId ->
                    project(resolvedId, cwd = "/work/stale", name = "Stale", pinned = true)
                },
            )

            assertIs<ProjectMutationResult.AbortedStale>(outcome)
            assertEquals(0, updateCalls, "Follow-up updateProject MUST NOT run after device generation bump")
            assertEquals(listOf(freshProj), store.projectsForDevice("dev-1"))
        }

        // Case 4: `createProject` on stale generation returns `AbortedStale` without resurrecting removed device.
        run {
            val activeScope = "acct-1"
            val presentDevices = mutableSetOf("dev-1")
            val store = DeviceProjectsStore(activeScope)
            val coordinator = DeviceProjectMutationCoordinator(
                store = store,
                currentAccountScope = { activeScope },
                isDevicePresent = { it in presentDevices },
                onSnapshotChanged = {},
            )

            val outcome = coordinator.createProject(
                deviceId = "dev-1",
                cwd = "/work/new",
                optimisticName = "New",
                updatedAt = "2026-12-19T10:00:00Z",
                performEnsure = {
                    presentDevices.remove("dev-1")
                    store.removeDevice(activeScope, "dev-1")
                    project("proj-created-stale", cwd = "/work/new", name = "New")
                },
            )

            assertIs<ProjectMutationResult.AbortedStale>(outcome)
            assertFalse("dev-1" in store.snapshotMap())
        }

        // Case 5: Happy path commits both `ensureProject` and follow-up `updateProject` cleanly.
        run {
            val activeScope = "acct-1"
            val presentDevices = mutableSetOf("dev-1")
            val store = DeviceProjectsStore(activeScope)
            val coordinator = DeviceProjectMutationCoordinator(
                store = store,
                currentAccountScope = { activeScope },
                isDevicePresent = { it in presentDevices },
                onSnapshotChanged = {},
            )

            var updateCalls = 0
            val outcome = coordinator.ensureAndUpdateProject(
                deviceId = "dev-1",
                projectId = null,
                cwd = "/work/app",
                fallbackName = "App",
                pinned = false,
                archived = true,
                performEnsure = { "proj-live" },
                performUpdate = { resolvedId ->
                    updateCalls += 1
                    assertEquals("proj-live", resolvedId)
                    project(resolvedId, cwd = "/work/app", name = "App", pinned = false, archived = true)
                },
                fallbackCommitted = { resolvedId ->
                    project(resolvedId, cwd = "/work/app", name = "App", pinned = false, archived = true)
                },
            )

            val committed = assertIs<ProjectMutationResult.Committed<SidebarProjectInput?>>(outcome)
            assertEquals("proj-live", committed.value?.id)
            assertEquals(1, updateCalls)
            assertTrue(store.projectsForDevice("dev-1").first { it.id == "proj-live" }.archived)
        }
    }
}
