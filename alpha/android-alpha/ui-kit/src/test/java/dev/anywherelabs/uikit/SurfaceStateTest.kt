package dev.anywherelabs.uikit

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies `:ui-kit` hierarchical read-only [SurfaceState] / host-owned [MutableSurfaceState],
 * `commitWhenActive` cancellation safety, and independent [ModalFocusCoordinator] stack isolation.
 */
class SurfaceStateTest {

    @Test
    fun phasePriorityMergesParentAndChildByMaximumPriority() {
        val root = MutableSurfaceState(SurfacePhase.Active)
        val shell = MutableSurfaceState(SurfacePhase.Active, parent = root)
        val stage: SurfaceState = MutableSurfaceState(SurfacePhase.Active, parent = shell)
        val stageHost = stage as MutableSurfaceState

        assertEquals(SurfacePhase.Active, stage.phase)
        assertTrue(stage.isActive)
        assertFalse(stage.isTransitioning)
        assertFalse(stage.isFrozen)
        assertFalse(stage.isOccludedOrHidden)

        // Child transitioning overrides Active parent
        shell.ownPhase = SurfacePhase.Transitioning
        assertEquals(SurfacePhase.Transitioning, stage.phase)
        assertFalse(stage.isActive)
        assertTrue(stage.isTransitioning)
        assertTrue(stage.isFrozen)
        assertFalse(stage.isOccludedOrHidden)

        // Root Occluded overrides child Transitioning (2 > 1)
        root.ownPhase = SurfacePhase.Occluded
        assertEquals(SurfacePhase.Occluded, stage.phase)
        assertTrue(stage.isOccludedOrHidden)
        assertTrue(stage.isFrozen)

        // Leaf Hidden overrides Root Occluded (3 > 2)
        stageHost.ownPhase = SurfacePhase.Hidden
        assertEquals(SurfacePhase.Hidden, stage.phase)
        assertTrue(stage.isOccludedOrHidden)

        // Clearing leaf & root restores shell's Transitioning; clearing shell restores Active
        stageHost.ownPhase = SurfacePhase.Active
        root.ownPhase = SurfacePhase.Active
        assertEquals(SurfacePhase.Transitioning, stage.phase)

        shell.ownPhase = SurfacePhase.Active
        assertEquals(SurfacePhase.Active, stage.phase)
        assertTrue(stage.isActive)
    }

    @Test
    fun detachedSheetSurfaceIgnoresWorkspaceOcclusion() {
        val workspace = MutableSurfaceState(SurfacePhase.Occluded)
        val modalSheet = MutableSurfaceState(SurfacePhase.Active, parent = null)
        assertTrue(workspace.isOccludedOrHidden)
        assertTrue(modalSheet.isActive)

        val navInsideSheet = MutableSurfaceState(SurfacePhase.Transitioning, parent = modalSheet)
        assertEquals(SurfacePhase.Transitioning, navInsideSheet.phase)
        navInsideSheet.ownPhase = SurfacePhase.Active
        assertTrue(navInsideSheet.isActive)
    }

    @Test
    fun awaitActiveReturnsImmediatelyWhenActiveAndSuspendsUntilFullChainSettles() = runBlocking {
        val alreadyActive = MutableSurfaceState(SurfacePhase.Active)
        alreadyActive.awaitActive()
        assertTrue(alreadyActive.isActive)

        val parent = MutableSurfaceState(SurfacePhase.Occluded)
        val child = MutableSurfaceState(SurfacePhase.Transitioning, parent = parent)
        val waiter = async(Dispatchers.Default) {
            child.awaitActive()
            true
        }

        delay(25L)
        assertFalse("Must stay suspended while both parent and child are non-Active", waiter.isCompleted)

        child.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        delay(25L)
        assertFalse("Must stay suspended while parent is still Occluded", waiter.isCompleted)

        parent.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        assertTrue(waiter.await())
        assertTrue(child.isActive)
    }

    @Test
    fun commitWhenActiveRunsAfterSettleAndSkipsWhenCancelled() = runBlocking {
        val surface = MutableSurfaceState(SurfacePhase.Transitioning)
        var committedValue = 0

        val job = launch(Dispatchers.Default) {
            surface.commitWhenActive {
                committedValue = 42
            }
        }
        delay(25L)
        assertEquals(0, committedValue)

        surface.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        job.join()
        assertEquals(42, committedValue)

        // Cancelled coroutine while waiting for Active MUST NOT execute commit
        val blocked = MutableSurfaceState(SurfacePhase.Transitioning)
        var staleCommitRan = false
        var caughtCancel = false
        val cancelledJob = launch(Dispatchers.Default) {
            try {
                blocked.commitWhenActive {
                    staleCommitRan = true
                }
            } catch (ce: CancellationException) {
                caughtCancel = true
                throw ce
            }
        }
        delay(25L)
        cancelledJob.cancel()
        cancelledJob.join()
        blocked.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        delay(20L)

        assertTrue(caughtCancel)
        assertFalse("Cancelled commitWhenActive must never execute commit", staleCommitRan)
    }

    @Test
    fun modalFocusCoordinatorIsolatesWorkspaceAndStackedModalsToTopLayerOnly() {
        val stack = ModalFocusStack()
        assertFalse(stack.isWorkspaceBlocked)
        assertNull(stack.activeTopId)
        assertEquals(0, stack.depth)

        val coordinator = ModalFocusCoordinator()
        assertFalse(coordinator.isWorkspaceBlocked)
        assertNull(coordinator.activeTopId)

        // Open sheet 1: workspace is blocked; sheet 1 is active top
        val sheet1 = coordinator.allocateId()
        stack.push(sheet1)
        coordinator.push(sheet1)
        assertTrue(stack.isWorkspaceBlocked)
        assertTrue(coordinator.isWorkspaceBlocked)
        assertEquals(sheet1, coordinator.activeTopId)
        assertTrue(coordinator.isTop(sheet1))
        assertTrue(stack.isTop(sheet1))

        // Open confirm alert (sheet 2) over sheet 1: BOTH workspace and sheet 1 are blocked; only alert is top
        val alert = coordinator.allocateId()
        stack.push(alert)
        coordinator.push(alert)
        assertEquals(alert, coordinator.activeTopId)
        assertFalse(coordinator.isTop(sheet1))
        assertTrue(coordinator.isTop(alert))
        assertEquals(2, stack.depth)

        // Dismiss alert -> sheet 1 regains focus, workspace remains blocked
        stack.pop(alert)
        coordinator.pop(alert)
        assertEquals(sheet1, coordinator.activeTopId)
        assertTrue(coordinator.isWorkspaceBlocked)
        assertTrue(coordinator.isTop(sheet1))

        // Out-of-order pop safety + final dismiss restores workspace
        coordinator.pop(alert) // idempotent no-op
        stack.pop(sheet1)
        coordinator.pop(sheet1)
        assertFalse(stack.isWorkspaceBlocked)
        assertFalse(coordinator.isWorkspaceBlocked)
        assertNull(coordinator.activeTopId)
    }

    @Test
    fun compactDrawerSurfacePhaseReliablyReachesHiddenAfterInitialOpenCloseAndInterruptedReversals() {
        val initialOpen = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = true,
            dragging = false,
            progress = 1f,
        )
        assertEquals(SurfacePhase.Active, initialOpen.sidebarPhase)
        assertEquals(SurfacePhase.Active, initialOpen.contentPhase)

        val closingMid = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = false,
            dragging = false,
            progress = 0.45f,
        )
        assertEquals(SurfacePhase.Transitioning, closingMid.sidebarPhase)
        assertEquals(SurfacePhase.Transitioning, closingMid.contentPhase)

        val closed = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = false,
            dragging = false,
            progress = 0f,
        )
        assertEquals(SurfacePhase.Hidden, closed.sidebarPhase)
        assertEquals(SurfacePhase.Active, closed.contentPhase)

        val reversed = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = true,
            dragging = true,
            progress = 0.3f,
        )
        assertEquals(SurfacePhase.Transitioning, reversed.sidebarPhase)
        assertEquals(SurfacePhase.Transitioning, reversed.contentPhase)

        val splitHidden = SidebarSurfacePhasePolicy.resolveSplitPhases(open = false, progress = 0f)
        assertEquals(SurfacePhase.Hidden, splitHidden.sidebarPhase)
        assertEquals(SurfacePhase.Active, splitHidden.contentPhase)

        val splitOpening = SidebarSurfacePhasePolicy.resolveSplitPhases(open = true, progress = 0.5f)
        assertEquals(SurfacePhase.Transitioning, splitOpening.sidebarPhase)
        assertEquals(SurfacePhase.Transitioning, splitOpening.contentPhase)

        val splitOpen = SidebarSurfacePhasePolicy.resolveSplitPhases(open = true, progress = 1f)
        assertEquals(SurfacePhase.Active, splitOpen.sidebarPhase)
        assertEquals(SurfacePhase.Active, splitOpen.contentPhase)
    }
}
