import Foundation
import MeshCall
import Testing
@testable import AAClientCore

@Suite("InteractionDockLogic")
struct InteractionDockLogicTests {
    private func button(_ id: String, _ label: String, tone: String? = nil) -> AAPInteractionAction {
        AAPInteractionAction(id: id, kind: "button", label: label, tone: tone)
    }

    @Test("Plan A partitions 3+ permission buttons into bottom thumb pair + upper secondary rows")
    func planAPermissionPartition() {
        let actions: [AAPInteractionAction] = [
            button("allow_once", "允许本次", tone: "accent"),
            button("allow_always", "本会话始终允许"),
            button("reject_once", "拒绝", tone: "danger"),
            AAPInteractionAction(id: "feedback", kind: "text_input", label: "拒绝并说明原因", placeholder: "告诉 Agent 原因…"),
        ]
        let part = InteractionPlanAPartition.partition(actions)
        #expect(part.formAction == nil)
        #expect(part.bottomTrailingPrimary?.id == "allow_once")
        #expect(part.bottomLeadingButton?.id == "reject_once")
        #expect(part.secondaryButtons.map(\.id) == ["allow_always"])
        #expect(part.textInputActions.map(\.id) == ["feedback"])
    }

    @Test("Plan A handles 2 neutral buttons cleanly side-by-side and OAuth open_url separation")
    func planATwoButtonsAndOAuth() {
        let two = InteractionPlanAPartition.partition([
            button("approve", "批准执行"),
            button("cancel", "取消"),
        ])
        #expect(two.bottomTrailingPrimary?.id == "approve")
        #expect(two.bottomLeadingButton?.id == "cancel")
        #expect(two.secondaryButtons.isEmpty)

        let oauth = InteractionPlanAPartition.partition([
            AAPInteractionAction(id: "open_oauth", kind: "open_url", label: "打开授权页面", url: "https://github.com/login/device", confirmLabel: "我已完成授权"),
            button("cancel", "取消", tone: "danger"),
        ])
        #expect(oauth.openURLActions.count == 1)
        #expect(oauth.bottomLeadingButton?.id == "cancel")
        #expect(InteractionURLFormatter.displayLabel(for: "https://github.com/login/device?foo=1") == "github.com/login/device")
    }

    @Test("Multi-step form prevents penultimate-step accidental submit and validates required fields")
    func multiStepFormSafetyAndPayload() {
        let fields: [AAPFormField] = [
            AAPFormField(
                id: "q1",
                label: "排布方式",
                required: true,
                input: AAPFormFieldInput(
                    type: "single_select",
                    options: [
                        AAPSelectChoice(value: "single", label: "单一聚合岛"),
                        AAPSelectChoice(value: "per_session", label: "按会话独立"),
                    ],
                    allowCustom: true
                )
            ),
            AAPFormField(
                id: "q2",
                label: "显示信息",
                required: true,
                input: AAPFormFieldInput(
                    type: "multi_select",
                    options: [
                        AAPSelectChoice(value: "timer", label: "计时器"),
                        AAPSelectChoice(value: "phase", label: "阶段"),
                    ],
                    allowCustom: true
                )
            ),
            AAPFormField(
                id: "q3",
                label: "补充备注",
                required: false,
                input: AAPFormFieldInput(type: "text", placeholder: "可选")
            ),
        ]

        var state = InteractionFormState(fields: fields)
        #expect(state.currentStep == 0)
        #expect(state.singleValues["q1"] == "single")
        #expect(state.isMultiStep)
        #expect(!state.isLastStep)

        // Penultimate step guard: attempting to submit on step 1 (index 1 of 3) MUST fail safely.
        let adv0 = state.advanceStep(from: 0)
        #expect(adv0)
        #expect(state.currentStep == 1)
        let premature = state.validateAndBuildPayload(from: 1)
        #expect(premature == .notOnLastStep)

        // Advancing from penultimate step moves to step 2 (last step), NEVER submitting.
        let adv1 = state.advanceStep(from: 1)
        #expect(adv1)
        #expect(state.currentStep == 2)
        #expect(state.isLastStep)

        // Submitting on last step with required q2 empty jumps back to step 1 and reports missing field.
        let missing = state.validateAndBuildPayload(from: 2)
        #expect(missing == .missingRequired(stepIndex: 1, fieldLabel: "显示信息"))
        #expect(state.currentStep == 1)

        // Fill q2 (option + custom) and return to last step to submit cleanly.
        state.multiValues["q2"] = ["timer"]
        state.customInputs["q2"] = "设备色点"
        state.jumpToStep(2)
        state.textValues["q3"] = "先做 iOS"
        let outcome = state.validateAndBuildPayload(from: 2)
        if case .submitted(let payload) = outcome {
            #expect(payload["q1"] == .string("single"))
            #expect(payload["q2"] == .array([.string("timer"), .string("设备色点")]))
            #expect(payload["q3"] == .string("先做 iOS"))
        } else {
            Issue.record("Expected submitted payload, got \(outcome)")
        }
    }

    @Test("InteractionToolContext extracts command, home-abbreviated cwd, and snapshot tool index")
    func toolContextExtraction() {
        let snapshot: JSONValue = .object([
            "turns": .array([
                .object([
                    "items": .array([
                        .object([
                            "id": .string("tool-1"),
                            "type": .string("tool"),
                            "kind": .string("execute"),
                            "title": .string("Run shell"),
                            "input": .object([
                                "command": .string("git push -u origin main"),
                                "cwd": .string("/Users/t4wefan/code/github/Agents-Anywhere"),
                            ]),
                        ]),
                    ]),
                ]),
            ]),
        ])
        let indexed = InteractionToolContext.indexToolItems(fromSnapshot: snapshot)
        let ctx = InteractionToolContext.extract(toolItem: indexed["tool-1"], interactionTitle: "Run shell")
        #expect(ctx.toolKind == "execute")
        #expect(ctx.command == "git push -u origin main")
        #expect(ctx.cwd == "~/code/github/Agents-Anywhere")
        #expect(InteractionToolContext.abbreviateHomePath(#"C:\Users\t4wefan\repo"#) == "~/repo")
    }
}
