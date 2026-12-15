import Foundation
import Testing
@testable import AAClientCore

@Suite("DynamicBottomInsetScrollPlanner & ConversationBottomBarHeightModel")
struct DynamicBottomInsetScrollPlannerTests {
    @Test("At bottom (no scroll-to-bottom button): lifts on keyboard open and lowers symmetrically on close")
    func atBottomLiftsAndLowersSymmetrically() {
        var planner = DynamicBottomInsetScrollPlanner()

        // Content 5000pt, viewport 800pt, resting maxY = 4200, user at bottom (4200).
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.previousInset == 0)
        #expect(open.nextInset == 352)
        #expect(open.isShrinking == false)
        #expect(open.targetOffsetY == 4552)
        #expect(planner.appliedLift == 352)

        let close = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4552,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(close.previousInset == 352)
        #expect(close.nextInset == 0)
        #expect(close.isShrinking == true)
        #expect(close.targetOffsetY == 4200)
        #expect(planner.appliedLift == 0)
    }

    @Test("Scrolled up (scroll-to-bottom button visible): NEVER lifts on open or composer growth, NEVER lowers on close")
    func scrolledUpNeverLiftsOrLowers() {
        var planner = DynamicBottomInsetScrollPlanner()

        // User scrolled up to y = 2000 (scroll-to-bottom button IS visible).
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.nextInset == 352)
        #expect(open.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)

        // User types 3 lines -> composer grows +66pt while scrolled up.
        let grow = planner.planTransition(
            targetInset: 418,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(grow.nextInset == 418)
        #expect(grow.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)

        // Keyboard dismisses -> must NOT pull viewport down or jump.
        let close = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(close.nextInset == 0)
        #expect(close.isShrinking == true)
        #expect(close.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)
    }

    @Test("Slightly above bottom (still no scroll-to-bottom button): lifts by exact delta and returns to exact origin")
    func slightlyAboveBottomNoPillPreservesExactReadingOffset() {
        var planner = DynamicBottomInsetScrollPlanner()

        // 90pt above bottom (below 160pt pill threshold -> showsScrollToBottom == false).
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4110,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.targetOffsetY == 4462)
        #expect(planner.appliedLift == 352)

        let close = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4462,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(close.targetOffsetY == 4110)
        #expect(planner.appliedLift == 0)
    }

    @Test("Lifted at bottom then user scrolls up: dismissing keyboard does NOT yank reading position")
    func liftedThenUserScrollsUpDoesNotYankOnDismiss() {
        var planner = DynamicBottomInsetScrollPlanner()

        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.targetOffsetY == 4552)
        #expect(planner.appliedLift == 352)

        // User manually drags upward into history.
        planner.noteUserDidScroll()
        #expect(planner.appliedLift == 0)

        let close = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2600,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(close.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)
    }

    @Test("Scrolled up on open (no lift), then user scrolls into extra inset overhang: smoothly clamps to newMaxY on dismiss")
    func notLiftedButScrolledIntoOverhangClampsSmoothlyToNewMaxY() {
        var planner = DynamicBottomInsetScrollPlanner()

        // Opens while scrolled up -> no lift.
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.targetOffsetY == nil)

        // User scrolls all the way down to bottom (4552) while keyboard is open, then dismisses keyboard.
        let close = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4552,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(close.isShrinking == true)
        #expect(close.targetOffsetY == 4200)
        #expect(planner.appliedLift == 0)
    }

    @Test("Multiline composer growth + keyboard dismiss keeping draft + later draft clear lowers cleanly in two exact stages")
    func multilineComposerLiftAndTwoStageRestore() {
        var planner = DynamicBottomInsetScrollPlanner()

        // 1. Open keyboard at bottom (+352).
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.targetOffsetY == 4552)

        // 2. Type 3 lines -> composer grows +66 (352 -> 418).
        let grow = planner.planTransition(
            targetInset: 418,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4552,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(grow.targetOffsetY == 4618)
        #expect(planner.appliedLift == 418)

        // 3. Dismiss keyboard while keeping 3-line draft (418 -> 116, delta = -302).
        let dismissKeepDraft = planner.planTransition(
            targetInset: 116,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4618,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(dismissKeepDraft.isShrinking == true)
        #expect(dismissKeepDraft.targetOffsetY == 4316)
        #expect(planner.appliedLift == 116)

        // 4. Clear draft while keyboard is closed (116 -> 0, delta = -116).
        let clearDraft = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4316,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(clearDraft.isShrinking == true)
        #expect(clearDraft.targetOffsetY == 4200)
        #expect(planner.appliedLift == 0)
    }

    @Test("Short conversations only lift by exact overlap behind keyboard and restore cleanly")
    func shortConversationLiftAndRestore() {
        var planner = DynamicBottomInsetScrollPlanner()

        // Very short conversation (300pt inside 800pt viewport): keyboard does not reach content -> 0 lift.
        let tinyOpen = planner.planTransition(
            targetInset: 352,
            contentHeight: 300,
            viewportHeight: 800,
            minY: 0,
            currentY: 0,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(tinyOpen.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)

        let tinyClose = planner.planTransition(
            targetInset: 0,
            contentHeight: 300,
            viewportHeight: 800,
            minY: 0,
            currentY: 0,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(tinyClose.targetOffsetY == nil)

        // Medium short conversation (600pt inside 800pt viewport): keyboard overlaps 152pt -> lifts exactly 152pt.
        let medOpen = planner.planTransition(
            targetInset: 352,
            contentHeight: 600,
            viewportHeight: 800,
            minY: 0,
            currentY: 0,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(medOpen.targetOffsetY == 152)
        #expect(planner.appliedLift == 152)

        let medClose = planner.planTransition(
            targetInset: 0,
            contentHeight: 600,
            viewportHeight: 800,
            minY: 0,
            currentY: 152,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(medClose.targetOffsetY == 0)
        #expect(planner.appliedLift == 0)
    }

    @Test("Interactive finger drag never fights touch; only clamps if shrinking leaves currentY past newMaxY")
    func interactiveDragBehavior() {
        var planner = DynamicBottomInsetScrollPlanner()

        _ = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true
        )

        // Finger drags down to y = 4400 while keyboard shrinks to inset 100 (newMaxY = 4300) -> clamps to 4300.
        let dragClamp = planner.planTransition(
            targetInset: 100,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4400,
            showsScrollToBottom: false,
            isUserInteracting: true,
            allowOffsetFollow: true
        )
        #expect(dragClamp.targetOffsetY == 4300)

        // Finger drags further up into history (y = 3000) while keyboard finishes dismissing -> untouched.
        let dragFree = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 3000,
            showsScrollToBottom: true,
            isUserInteracting: true,
            allowOffsetFollow: true
        )
        #expect(dragFree.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)
    }

    @Test("ConversationBottomBarHeightModel predicts exact collapsed & expanded targets with docks and multiline drafts")
    func bottomBarHeightModelAccuracy() {
        var model = ConversationBottomBarHeightModel()

        // 1. Learn resting collapsed baseline (66pt) and single-line expanded baseline (118pt).
        let collapsedChanged = model.observeRestingMeasurement(
            barHeight: 66,
            composerHeight: 66,
            keyboardOverlap: 0,
            composerExpanded: false,
            isDraftEmptySingleLine: true,
            hasUpperDockOrBlocking: false
        )
        #expect(collapsedChanged == true)
        #expect(model.resolvedCollapsedComposerHeight == 66)

        model.observeRestingMeasurement(
            barHeight: 118,
            composerHeight: 118,
            keyboardOverlap: 336,
            composerExpanded: true,
            isDraftEmptySingleLine: true,
            hasUpperDockOrBlocking: false
        )
        #expect(model.resolvedExpandedComposerHeight == 118)

        // 2. Keyboard opening BEFORE SwiftUI updates barFrame (still measured collapsed 66pt) predicts exact 118pt -> 354pt.
        let openBeforeLayout = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 336,
            measuredBarHeight: 66,
            measuredComposerHeight: 66,
            measuredComposerExpanded: false,
            hasUpperDockOrBlocking: false,
            expectExpandedComposer: true
        )
        #expect(openBeforeLayout == 354)

        // 3. Keyboard closing with a queued tray (dockOverhead = 52pt) while composer was 3-line expanded (182pt, total 234pt),
        //    and draft is now empty -> collapses composer cleanly to 66pt while keeping exact 52pt dock overhead!
        let closeWithDock = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 0,
            measuredBarHeight: 234,
            measuredComposerHeight: 182,
            measuredComposerExpanded: true,
            hasUpperDockOrBlocking: true,
            expectExpandedComposer: false
        )
        // liveTotal = 34 + (52 + 66) = 152, restingTotal = 34 + 66 = 100 -> dynamic = 52!
        #expect(closeWithDock == 52)

        // 4. Keyboard closing while KEEPING 3-line draft (182pt expanded) -> keeps exact 182pt height!
        let closeKeepMultiline = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 0,
            measuredBarHeight: 182,
            measuredComposerHeight: 182,
            measuredComposerExpanded: true,
            hasUpperDockOrBlocking: false,
            expectExpandedComposer: true
        )
        // liveTotal = 34 + 182 = 216, restingTotal = 100 -> dynamic = 116!
        #expect(closeKeepMultiline == 116)
    }

    @Test("Sending from scrolled-up state with forceScrollToBottom glides directly to final resting bottom in one pass")
    func sendFromScrolledUpForcesUnifiedGlideToBottom() {
        var planner = DynamicBottomInsetScrollPlanner()

        // 1. User scrolled up (y = 2000, showsScrollToBottom == true) opens keyboard -> NO lift.
        let open = planner.planTransition(
            targetInset: 352,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true
        )
        #expect(open.targetOffsetY == nil)
        #expect(planner.appliedLift == 0)

        // 2. User taps Send: keyboard dismisses + composer collapses (`352 -> 0`) with `forceScrollToBottom: true`.
        let sendDismiss = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true,
            forceScrollToBottom: true
        )
        #expect(sendDismiss.isShrinking == true)
        #expect(sendDismiss.nextInset == 0)
        #expect(sendDismiss.targetOffsetY == 4200)
        #expect(planner.appliedLift == 0)

        // 3. Sending while keyboard was already closed (`inset 0 -> 0`) and scrolled up still targets bottom.
        let sendNoKeyboard = planner.planTransition(
            targetInset: 0,
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 2600,
            showsScrollToBottom: true,
            isUserInteracting: false,
            allowOffsetFollow: true,
            forceScrollToBottom: true
        )
        #expect(sendNoKeyboard.isShrinking == false)
        #expect(sendNoKeyboard.targetOffsetY == 4200)

        // 4. Sending in a very short conversation (300pt < 800pt) stays at y = 0 with zero jump.
        var shortPlanner = DynamicBottomInsetScrollPlanner()
        let shortSend = shortPlanner.planTransition(
            targetInset: 0,
            contentHeight: 300,
            viewportHeight: 800,
            minY: 0,
            currentY: 0,
            showsScrollToBottom: false,
            isUserInteracting: false,
            allowOffsetFollow: true,
            forceScrollToBottom: true
        )
        #expect(shortSend.targetOffsetY == nil)
    }
}
