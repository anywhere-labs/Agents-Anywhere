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

    @Test("Blocking ApprovalDock arriving while keyboard is open transitions directly to dock height without dropping to 0pt")
    func blockingApprovalAvoidsYoYoBounceDuringKeyboardDismiss() {
        var model = ConversationBottomBarHeightModel()
        model.observeRestingMeasurement(
            barHeight: 66,
            composerHeight: 66,
            keyboardOverlap: 0,
            composerExpanded: false,
            isDraftEmptySingleLine: true,
            hasUpperDockOrBlocking: false
        )

        // 1. Before any approval dock has ever rendered on this device: keyboard dismisses synchronously
        //    on blocking approval arrival (`hasBlockingInteraction == true`, stale `measuredHasBlockingInteraction == false`).
        //    Must predict `defaultBlockingDockHeight` (250 -> dynamic 184pt), NOT 0pt!
        let firstApprovalDismiss = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 0,
            measuredBarHeight: 118,
            measuredComposerHeight: 118,
            measuredComposerExpanded: true,
            hasUpperDockOrBlocking: true,
            hasBlockingInteraction: true,
            expectExpandedComposer: false,
            measuredHasBlockingInteraction: false
        )
        #expect(firstApprovalDismiss == 184)

        // 2. SwiftUI lays out the real ApprovalDock (260pt) -> model learns exact device baseline (260pt).
        model.observeRestingMeasurement(
            barHeight: 260,
            composerHeight: nil,
            keyboardOverlap: 0,
            composerExpanded: false,
            isDraftEmptySingleLine: true,
            hasUpperDockOrBlocking: true,
            hasBlockingInteraction: true,
            blockingDockHeight: 260
        )
        #expect(model.resolvedBlockingDockHeight == 260)

        // 3. Subsequent blocking approval arriving with keyboard open + queued tray (52pt overhead):
        //    predicts exact `52 + 260 = 312pt` -> dynamic `246pt` with zero bounce!
        let subsequentWithQueue = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 0,
            measuredBarHeight: 170,
            measuredComposerHeight: 118,
            measuredComposerExpanded: true,
            hasUpperDockOrBlocking: true,
            hasBlockingInteraction: true,
            expectExpandedComposer: false,
            measuredHasBlockingInteraction: false
        )
        #expect(subsequentWithQueue == 246)

        // 4. Approval dismissed before SwiftUI re-measures composer (`hasBlocking == false`, stale `measuredHasBlocking == true`):
        //    must NOT leak the disappearing 260pt ApprovalDock into `dockOverhead`!
        let approvalClearedBeforeLayout = model.computeDynamicBottomInset(
            safeBottom: 34,
            keyboardOverlap: 0,
            measuredBarHeight: 312,
            measuredComposerHeight: nil,
            measuredComposerExpanded: false,
            hasUpperDockOrBlocking: true,
            hasBlockingInteraction: false,
            expectExpandedComposer: false,
            measuredHasBlockingInteraction: true,
            measuredBlockingDockHeight: 260
        )
        // Keeps only the 52pt queued tray overhead (`52 + 66 - 66 = 52`), not 260pt!
        #expect(approvalClearedBeforeLayout == 52)
    }

    @Test("Keyboard spring JS suppression and watchdog delays cover full ~500ms system spring tail")
    func keyboardSpringSuppressionCoversFullSpringTail() {
        let springShrinkMs = DynamicBottomInsetScrollPlanner.recommendedJSSuppressIntentMs(
            duration: 0.25,
            isKeyboardSpring: true,
            isShrinking: true
        )
        #expect(springShrinkMs >= 640)

        let springGrowMs = DynamicBottomInsetScrollPlanner.recommendedJSSuppressIntentMs(
            duration: 0.25,
            isKeyboardSpring: true,
            isShrinking: false
        )
        #expect(springGrowMs >= 620)

        let easeOutShrinkMs = DynamicBottomInsetScrollPlanner.recommendedJSSuppressIntentMs(
            duration: 0.18,
            isKeyboardSpring: false,
            isShrinking: true
        )
        #expect(easeOutShrinkMs == 320)

        let springWatchdogMs = DynamicBottomInsetScrollPlanner.recommendedKeyboardWatchdogMs(
            duration: 0.25,
            isKeyboardSpring: true
        )
        #expect(springWatchdogMs >= 700)
    }

    @Test("NativeContentSizeFollowPolicy yields during keyboard transitions and avoids fighting JS once handed off")
    func contentSizeFollowPolicySingleWriterDiscipline() {
        // 1. Mid-keyboard-dismiss send bubble arrival: MUST yield (`.none`) so UIKit keyboard spring is never hijacked.
        let duringKeyboard = NativeContentSizeFollowPolicy.evaluate(
            previousContentHeight: 5000,
            currentContentHeight: 5080,
            viewportHeight: 800,
            minY: 0,
            currentY: 4300,
            dynamicBottomInset: 0,
            isKeyboardTransitioning: true,
            isUserInteracting: false,
            isDecelerating: false,
            isBottomFollowSuppressed: false,
            isFollowingSend: true,
            isSendFollowHandedOffToJS: false,
            isJSScrollIntentSuppressed: true,
            isWithinDirectSmoothScrollRange: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false
        )
        #expect(duringKeyboard == .none)

        // 2. Normal streaming at `dynamicBottomInset == 0` AFTER handoff to JS and suppression expired:
        //    MUST yield (`.none`) so native UIView.animate never fights JS `writeScrollTop`.
        let afterHandoffAtRest = NativeContentSizeFollowPolicy.evaluate(
            previousContentHeight: 5080,
            currentContentHeight: 5110,
            viewportHeight: 800,
            minY: 0,
            currentY: 4280,
            dynamicBottomInset: 0,
            isKeyboardTransitioning: false,
            isUserInteracting: false,
            isDecelerating: false,
            isBottomFollowSuppressed: false,
            isFollowingSend: true,
            isSendFollowHandedOffToJS: true,
            isJSScrollIntentSuppressed: false,
            isWithinDirectSmoothScrollRange: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false
        )
        #expect(afterHandoffAtRest == .none)

        // 3. While JS is still suppressed during post-send settle (`isJSScrollIntentSuppressed == true`),
        //    native smoothly follows the newly mounted user bubble.
        let duringJSSuppression = NativeContentSizeFollowPolicy.evaluate(
            previousContentHeight: 5000,
            currentContentHeight: 5080,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            dynamicBottomInset: 0,
            isKeyboardTransitioning: false,
            isUserInteracting: false,
            isDecelerating: false,
            isBottomFollowSuppressed: false,
            isFollowingSend: true,
            isSendFollowHandedOffToJS: false,
            isJSScrollIntentSuppressed: true,
            isWithinDirectSmoothScrollRange: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false
        )
        #expect(duringJSSuppression == .smoothRetarget(targetY: 4280, duration: 0.18))

        // 4. Inside an active native overhang (`dynamicBottomInset == 194`, e.g., ApprovalDock or queued tray),
        //    small streaming line wraps snap cleanly without stacking 0.20s animations.
        let streamingInOverhang = NativeContentSizeFollowPolicy.evaluate(
            previousContentHeight: 5000,
            currentContentHeight: 5024,
            viewportHeight: 800,
            minY: 0,
            currentY: 4394,
            dynamicBottomInset: 194,
            isKeyboardTransitioning: false,
            isUserInteracting: false,
            isDecelerating: false,
            isBottomFollowSuppressed: false,
            isFollowingSend: true,
            isSendFollowHandedOffToJS: true,
            isJSScrollIntentSuppressed: false,
            isWithinDirectSmoothScrollRange: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false
        )
        #expect(streamingInOverhang == .snap(targetY: 4418))
    }

    @Test("PostKeyboardTransitionPlanner catches up >320pt replies and separates retarget from JS handoff")
    func postKeyboardTransitionHandlesLargeRepliesAndCleanHandoff() {
        // 1. User sent a message and new bubble (+80pt) arrived during keyboard dismiss:
        //    returns `.smoothCatchUpAndHandoffToJS` so `.scroll(to: "bottom")` runs ONLY in completion.
        let sendCatchUp = PostKeyboardTransitionPlanner.evaluate(
            contentHeight: 5080,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            dynamicBottomInset: 0,
            isUserInteracting: false,
            isFollowingSend: true,
            wasAnchoredAtBottomBeforeTransition: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false,
            isWithinDirectSmoothScrollRange: true
        )
        #expect(sendCatchUp == .smoothCatchUpAndHandoffToJS(targetY: 4280, duration: 0.18, forSend: true))

        // 2. User already landed at exact bottom after send -> immediate JS handoff with zero animation.
        let sendLanded = PostKeyboardTransitionPlanner.evaluate(
            contentHeight: 5000,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            dynamicBottomInset: 0,
            isUserInteracting: false,
            isFollowingSend: true,
            wasAnchoredAtBottomBeforeTransition: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false,
            isWithinDirectSmoothScrollRange: true
        )
        #expect(sendLanded == .handoffToJSImmediately)

        // 3. Background resume / streaming grew content by 640pt (> old 320pt cap!) while user was anchored at bottom:
        //    catches up smoothly instead of stranding user above the new reply.
        let largeBackgroundReply = PostKeyboardTransitionPlanner.evaluate(
            contentHeight: 5640,
            viewportHeight: 800,
            minY: 0,
            currentY: 4200,
            dynamicBottomInset: 0,
            isUserInteracting: false,
            isFollowingSend: false,
            wasAnchoredAtBottomBeforeTransition: true,
            webReportedAtBottom: true,
            showsScrollToBottom: false,
            isWithinDirectSmoothScrollRange: true
        )
        #expect(largeBackgroundReply == .smoothCatchUpAndHandoffToJS(targetY: 4840, duration: 0.18, forSend: false))

        // 4. User was NOT anchored at bottom before transition -> never yanks reading position.
        let scrolledUpNoYank = PostKeyboardTransitionPlanner.evaluate(
            contentHeight: 5640,
            viewportHeight: 800,
            minY: 0,
            currentY: 2000,
            dynamicBottomInset: 0,
            isUserInteracting: false,
            isFollowingSend: false,
            wasAnchoredAtBottomBeforeTransition: false,
            webReportedAtBottom: true,
            showsScrollToBottom: false,
            isWithinDirectSmoothScrollRange: true
        )
        #expect(scrolledUpNoYank == .none)

        // 5. Sending while still > 3.5 viewports above bottom triggers long-range relay.
        let sendFarUp = PostKeyboardTransitionPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 500,
            dynamicBottomInset: 194,
            isUserInteracting: false,
            isFollowingSend: true,
            wasAnchoredAtBottomBeforeTransition: false,
            webReportedAtBottom: false,
            showsScrollToBottom: true,
            isWithinDirectSmoothScrollRange: false
        )
        #expect(sendFarUp == .startLongRangeRelay(forSend: true))
    }

    @Test("LongRangeBottomRelayPlanner hands off smoothly from JS leap into keyboard/approval overhang")
    func longRangeBottomRelayFinishesIntoDynamicOverhang() {
        // 1. Far above bottom (10 screens up, keyboard open +354pt): wait for JS leap to hydrate bottom turns.
        let waitingForLeap = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 500,
            dynamicBottomInset: 354,
            isUserInteracting: false,
            isKeyboardTransitioning: false,
            isWithinDirectSmoothScrollRange: false,
            hasJSStalled: false,
            jsReportedAtBottom: false,
            forSend: false
        )
        #expect(waitingForLeap == .waitForJS)

        // 2. JS leaped and glided down to `webMaxY` (11200), hitting WebKit's ceiling 354pt short of `trueMaxY` (11554):
        //    native takes over and smoothly glides the remaining 354pt into the overhang!
        let finishIntoKeyboardOverhang = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 11190,
            dynamicBottomInset: 354,
            isUserInteracting: false,
            isKeyboardTransitioning: false,
            isWithinDirectSmoothScrollRange: true,
            hasJSStalled: false,
            jsReportedAtBottom: false,
            forSend: false
        )
        #expect(finishIntoKeyboardOverhang == .nativeFinishGlide(targetY: 11554, duration: 0.24))

        // 3. ApprovalDock open (+194pt) and JS stalled mid-glide inside smooth range -> native finishes cleanly.
        let finishIntoApprovalDock = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 10900,
            dynamicBottomInset: 194,
            isUserInteracting: false,
            isKeyboardTransitioning: false,
            isWithinDirectSmoothScrollRange: true,
            hasJSStalled: true,
            jsReportedAtBottom: false,
            forSend: true
        )
        #expect(finishIntoApprovalDock == .nativeFinishGlide(targetY: 11394, duration: 0.24))

        // 4. Already landed at `trueMaxY` -> complete immediately.
        let alreadyLanded = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 11553,
            dynamicBottomInset: 354,
            isUserInteracting: false,
            isKeyboardTransitioning: false,
            isWithinDirectSmoothScrollRange: true,
            hasJSStalled: false,
            jsReportedAtBottom: true,
            forSend: true
        )
        #expect(alreadyLanded == .completeImmediately)

        // 5. User touches screen during relay -> cancels immediately, never fights user's finger.
        let userInterrupted = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: 12000,
            viewportHeight: 800,
            minY: 0,
            currentY: 11190,
            dynamicBottomInset: 354,
            isUserInteracting: true,
            isKeyboardTransitioning: false,
            isWithinDirectSmoothScrollRange: true,
            hasJSStalled: true,
            jsReportedAtBottom: false,
            forSend: true
        )
        #expect(userInterrupted == .cancel)
    }
}
