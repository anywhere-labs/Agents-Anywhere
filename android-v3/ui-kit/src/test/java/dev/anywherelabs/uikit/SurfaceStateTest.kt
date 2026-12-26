package dev.anywherelabs.uikit

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies `:ui-kit` v2 hierarchical [SurfaceState] priority merging
 * (`Hidden > Occluded > Transitioning > Active`), detached sheet isolation, and [SurfaceState.awaitActive].
 */
class SurfaceStateTest {

    @Test
    fun phasePriorityMergesParentAndChildByMaximumPriority() {
        val root = SurfaceState(SurfacePhase.Active)
        val shell = SurfaceState(SurfacePhase.Active, parent = root)
        val stage = SurfaceState(SurfacePhase.Active, parent = shell)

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
        stage.ownPhase = SurfacePhase.Hidden
        assertEquals(SurfacePhase.Hidden, stage.phase)
        assertTrue(stage.isOccludedOrHidden)

        // Clearing leaf & root restores shell's Transitioning; clearing shell restores Active
        stage.ownPhase = SurfacePhase.Active
        root.ownPhase = SurfacePhase.Active
        assertEquals(SurfacePhase.Transitioning, stage.phase)

        shell.ownPhase = SurfacePhase.Active
        assertEquals(SurfacePhase.Active, stage.phase)
        assertTrue(stage.isActive)
    }

    @Test
    fun detachedSheetSurfaceIgnoresWorkspaceOcclusion() {
        val workspace = SurfaceState(SurfacePhase.Occluded)
        val modalSheet = SurfaceState(SurfacePhase.Active, parent = null)
        assertTrue(workspace.isOccludedOrHidden)
        assertTrue(modalSheet.isActive)

        val navInsideSheet = SurfaceState(SurfacePhase.Transitioning, parent = modalSheet)
        assertEquals(SurfacePhase.Transitioning, navInsideSheet.phase)
        navInsideSheet.ownPhase = SurfacePhase.Active
        assertTrue(navInsideSheet.isActive)
    }

    @Test
    fun awaitActiveReturnsImmediatelyWhenActiveAndSuspendsUntilFullChainSettles() = runBlocking {
        val alreadyActive = SurfaceState(SurfacePhase.Active)
        alreadyActive.awaitActive()
        assertTrue(alreadyActive.isActive)

        val parent = SurfaceState(SurfacePhase.Occluded)
        val child = SurfaceState(SurfacePhase.Transitioning, parent = parent)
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
    fun compactDrawerSurfacePhaseReliablyReachesHiddenAfterInitialOpenCloseAndInterruptedReversals() {
        // Initial open -> settled Active
        val initialOpen = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = true,
            dragging = false,
            progress = 1f,
        )
        assertEquals(SurfacePhase.Active, initialOpen.sidebarPhase)
        assertEquals(SurfacePhase.Active, initialOpen.contentPhase)

        // Closing animation mid-flight -> both Transitioning
        val closingMid = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = false,
            dragging = false,
            progress = 0.45f,
        )
        assertEquals(SurfacePhase.Transitioning, closingMid.sidebarPhase)
        assertEquals(SurfacePhase.Transitioning, closingMid.contentPhase)

        // Settled closed -> sidebar MUST become Hidden (releases pyramid VRAM) and content Active
        val closed = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = false,
            dragging = false,
            progress = 0f,
        )
        assertEquals(SurfacePhase.Hidden, closed.sidebarPhase)
        assertEquals(SurfacePhase.Active, closed.contentPhase)

        // Interrupted rapid reversal while closing (re-open from progress = 0.3) -> Transitioning, then Active at 1f
        val reversed = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
            open = true,
            dragging = true,
            progress = 0.3f,
        )
        assertEquals(SurfacePhase.Transitioning, reversed.sidebarPhase)
        assertEquals(SurfacePhase.Transitioning, reversed.contentPhase)

        // Split-pane sidebar mirrors Hidden -> Transitioning -> Active -> Hidden cleanly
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
